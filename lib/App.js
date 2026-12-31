'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const http = require('http');
const stream = require('stream');
const { isDeepStrictEqual, promisify } = require('util');
const sharp = require('sharp');

const { AthomAppsAPI, HomeyAPIV2 } = require('homey-api');
const { getAppLocales } = require('homey-lib');
const HomeyLibApp = require('homey-lib').App;
const HomeyLibDevice = require('homey-lib').Device;
const HomeyLibUtil = require('homey-lib').Util;
const colors = require('colors');
const inquirer = require('inquirer');
const tmp = require('tmp-promise');
const tar = require('tar-fs');
const semver = require('semver');
const ignoreWalk = require('ignore-walk');
const fse = require('fs-extra');
const lockfile = require('proper-lockfile');
const filesize = require('filesize');
const querystring = require('querystring');
const SocketIOServer = require('socket.io');
const SocketIOClient = require('socket.io-client');
const express = require('express');
const childProcess = require('child_process');
const OpenAI = require('openai');
const PQueue = require('p-queue').default;

const AthomApi = require('../services/AthomApi');
const Settings = require('../services/Settings');
const Util = require('./Util');
const Log = require('./Log');
const HomeyCompose = require('./HomeyCompose');
const GitCommands = require('./GitCommands');
const NpmCommands = require('./NpmCommands');
const ZWave = require('./ZWave');
const DockerHelper = require('./DockerHelper');
const { withTemporaryBuild } = require('./app/temporaryBuild');
const StacklessError = require('./StacklessError');

const exec = promisify(childProcess.exec);
const statAsync = promisify(fs.stat);
const mkdirAsync = promisify(fs.mkdir);
const readFileAsync = promisify(fs.readFile);
const writeFileAsync = promisify(fs.writeFile);
const copyFileAsync = promisify(fs.copyFile);
const readDirAsync = promisify(fs.readdir);

const pipeline = promisify(stream.pipeline);

const INVALID_CHARACTERS = /[^a-zA-Z0-9-_]/g;
const FLOW_TYPES = ['triggers', 'conditions', 'actions'];
const BUILD_MARKER = '.homey-build-complete';

class App {
  #validationDir;

  constructor(appPath, { buildPath } = {}) {
    this.path = path.resolve(appPath);
    this._homeyBuildPath = buildPath ?? path.join(this.path, '.homeybuild');
    this.#validationDir = path.join(this.path, '.homeybuild-validation');
    this._homeyComposePath = path.join(this.path, '.homeycompose');
    this._exiting = false;
    this._std = {};
    this._git = new GitCommands(appPath);
  }

  static usesTypeScript({ appPath }) {
    const pkgPath = path.join(appPath, 'package.json');

    try {
      const pkg = fse.readJSONSync(pkgPath);
      return Boolean(pkg && pkg.devDependencies && pkg.devDependencies.typescript);
    } catch (error) {
      // Ignore
    }

    return false;
  }

  static usesModules({ appPath }) {
    const pkgPath = path.join(appPath, 'package.json');

    try {
      const pkg = fse.readJSONSync(pkgPath);
      return Boolean(pkg && pkg.type === 'module');
    } catch (error) {
      // Ignore
    }

    return false;
  }

  static async transpileToTypescript({ appPath, signal }) {
    Log.success('Typescript detected. Compiling...');

    try {
      let tsconfig;
      try {
        const { stdout } = await exec('npx tsc --showConfig', { cwd: appPath });
        tsconfig = JSON.parse(stdout);
      } catch (error) {
        if (error.stdout) {
          Log(error.stdout.trimEnd());
        }
        throw new Error(
          'Tsconfig validation failed: unable to read configuration from `npx tsc --showConfig`.',
          { cause: error },
        );
      }
      const actualOutDir = tsconfig.compilerOptions?.outDir;
      const expectedOutDir = './.homeybuild';
      if (actualOutDir !== expectedOutDir) {
        throw new Error(
          `Expected \`outDir\` to be \`${expectedOutDir}\`, but found \`${actualOutDir || 'undefined'}\``,
        );
      }
      signal?.throwIfAborted();
      await exec('npm run build', { cwd: appPath });

      Log.success('Typescript compilation successful');
    } catch (error) {
      signal?.throwIfAborted();
      Log.error(error.message);
      // tsc writes compilation diagnostics to stdout. Log keeps JSON output separate.
      if (error.stdout) {
        Log(error.stdout.trimEnd());
      }
      throw new Error('Typescript compilation failed.', { cause: error });
    }
  }

  static async monitorCtrlC(callback) {
    process.once('SIGINT', callback); // CTRL+C
    process.once('SIGQUIT', callback); // Keyboard quit
    process.once('SIGTERM', callback); // `kill` command
  }

  async _getLocalFileResponse({ serverPort, assetPath }) {
    const res = await fetch(`http://localhost:${serverPort}${assetPath}`);
    const headers = {
      'Content-Type': res.headers.get('Content-Type') || undefined,
      'X-Homey-Hash': res.headers.get('X-Homey-Hash') || undefined,
    };
    const body = Buffer.from(await res.arrayBuffer());

    return {
      status: res.status,
      headers,
      body,
    };
  }

  async _uploadBuildArchive({ url, method, headers, archiveStream, size }) {
    const response = await fetch(url, {
      method,
      headers: {
        'Content-Length': size,
        ...headers,
      },
      body: archiveStream,
      duplex: 'half',
    });

    if (!response.ok) {
      throw new Error(response.statusText);
    }
  }

  // Every command that replaces or reuses .homeybuild must finish reading its
  // validated output before another command can replace it.
  async #withBuildLock(operation) {
    let release;
    try {
      release = await lockfile.lock(this._homeyBuildPath, { realpath: false });
    } catch (error) {
      if (error.code !== 'ELOCKED') throw error;
      throw new StacklessError('Another command is using .homeybuild/. Retry when it finishes.', {
        cause: error,
      });
    }

    try {
      if (fs.lstatSync(this.#validationDir, { throwIfNoEntry: false })) {
        throw new StacklessError(
          `Check for a saved build in ${this.#validationDir} and move the directory aside before retrying.`,
        );
      }

      return await operation();
    } finally {
      await release();
    }
  }

  async validateProject(options = {}) {
    return await this.#withBuildLock(async () => {
      if (this.constructor.usesTypeScript({ appPath: this.path })) {
        return await this.#validateTypeScript(options);
      }

      return await withTemporaryBuild(this.path, async (buildPath) => {
        const validation = new this.constructor(this.path, { buildPath });
        return await validation.#validateSources({ ...options, useTypeScript: false });
      });
    });
  }

  async #validateSources({ level, copyAppProductionDependencies = false, ...options }) {
    await this.preprocess({ ...options, copyAppProductionDependencies });
    options.signal?.throwIfAborted();
    await this.validate({ level });
    return App.getManifest({ appPath: this._homeyBuildPath });
  }

  async #validateTypeScript(options) {
    // Ctrl+C also reaches npm. Let the script finish before restoring the
    // previous .homeybuild so a compiler cannot write into the restored build.
    const controller = new AbortController();
    const cancel = () => {
      controller.abort(new StacklessError('Validation cancelled.'));
    };
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    try {
      const manifest = await this.#validateInBuildDirectory({
        ...options,
        useTypeScript: true,
        signal: controller.signal,
      });
      controller.signal.throwIfAborted();
      return manifest;
    } finally {
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
    }
  }

  // Custom TypeScript scripts expect .homeybuild/ as their output directory.
  async #validateInBuildDirectory(options) {
    const savedBuild = path.join(this.#validationDir, '.homeybuild');
    const previousBuild = fs.lstatSync(this._homeyBuildPath, { throwIfNoEntry: false });
    if (previousBuild) {
      await fs.promises.mkdir(this.#validationDir);
      try {
        await writeFileAsync(path.join(this.#validationDir, '.gitignore'), '*\n');
        await fs.promises.rename(this._homeyBuildPath, savedBuild);
      } catch (error) {
        await fse.remove(this.#validationDir);
        throw error;
      }
    }

    try {
      return await this.#validateSources(options);
    } finally {
      await fs.promises.rm(this._homeyBuildPath, { recursive: true, force: true, maxRetries: 3 });
      if (previousBuild) {
        await fs.promises.rename(savedBuild, this._homeyBuildPath);
        await fse.remove(this.#validationDir);
      }
    }
  }

  async prepareBuild({ skipBuild = false, level, ...options } = {}, useBuild) {
    return await this.#withBuildLock(async () => {
      let completionMarker;
      if (skipBuild) {
        this.#requireCompleteBuild();
      } else {
        completionMarker = await this.preprocess(options);
      }

      await this.validate({ level });
      if (completionMarker) {
        await writeFileAsync(completionMarker, '');
      }

      if (useBuild) return await useBuild();
    });
  }

  async #packBuild() {
    Log.success('Packing Homey App...');
    return await this._getPackStream({ appPath: this._homeyBuildPath });
  }

  async validate({ level = 'debug' } = {}) {
    Log.success('Validating app...');

    try {
      const validator = new HomeyLibApp(this._homeyBuildPath);
      await validator.validate({ level });
    } catch (err) {
      Log.error(`App did not validate against level \`${level}\`:`);
      throw err;
    }

    Log.success(`App validated successfully against level \`${level}\``);
  }

  #requireCompleteBuild() {
    const remedy = 'Run `homey app build` first or omit `--skip-build`.';
    const marker = fs.statSync(path.join(this._homeyBuildPath, BUILD_MARKER), {
      throwIfNoEntry: false,
    });
    if (!marker?.isFile()) {
      throw new StacklessError(`No complete Node.js build found in \`.homeybuild/\`. ${remedy}`);
    }

    const { manifest: project } = App.getSourceManifest({ appPath: this.path });
    const { id, version } = App.getManifest({ appPath: this._homeyBuildPath });
    if (id !== project.id) {
      throw new StacklessError(
        `The build is for ${id}, but this project is ${project.id}. ${remedy}`,
      );
    }

    Log.info(`Reusing ${id} v${version} from .homeybuild/`);
  }

  async build(options) {
    Log.success('Building app...');
    await this.prepareBuild(options);
    Log.success('App built successfully');
  }

  async run({
    clean = false,
    remote = false,
    skipBuild = false,
    linkModules = '',
    network,
    dockerSocketPath,
    dockerExposedPorts = [],
  } = {}) {
    const homey = await AthomApi.getActiveHomey({
      remote,
    });

    // Homey Cloud does not support running apps remotely.
    if (homey.platform === 'cloud' && remote === true) {
      throw new Error(
        'Homey Cloud does not support running apps remotely. Try again without --remote.',
      );
    }

    // Force remote for Homey Pro (2016 — 2019)
    if (homey instanceof HomeyAPIV2) {
      remote = true;
    }

    if (remote) {
      return this.runRemote({
        homey,
        clean,
        skipBuild,
        dockerSocketPath,
      });
    }

    return this.runDocker({
      homey,
      clean,
      skipBuild,
      linkModules,
      network,
      dockerSocketPath,
      dockerExposedPorts,
    });
  }

  async runRemote({ homey, clean, skipBuild, dockerSocketPath, findLinks }) {
    homey.devkit.on('std', this._onStd.bind(this));
    homey.devkit.on('disconnect', () => {
      Log.error('Connection has been lost, attempting to reconnect...');

      // reconnect event isn't forwarded from athom api
      homey.devkit.once('connect', () => {
        Log.success('Connection restored, some logs might be missing');
      });
    });

    await homey.devkit.connect();

    this._session = await this.install({
      homey,
      clean,
      skipBuild,
      debug: true,
      dockerSocketPath,
      findLinks,
    });

    if (clean) {
      Log.warning('Purged all Homey App settings');
    }

    Log.success(`Running \`${this._session.appId}\`, press CTRL+C to quit`);
    Log.info(
      ` — Profile your app's performance at https://go.athom.com/app-profiling?homey=${homey.id}&app=${this._session.appId}`,
    );
    Log('─────────────── Logging stdout & stderr ───────────────');

    App.monitorCtrlC(this._onCtrlC.bind(this));
  }

  async buildForLocalRunner(options, runnerPath) {
    return await this.prepareBuild(options, async () => {
      await DockerHelper.copyRunnerBuild(this._homeyBuildPath, runnerPath);
      return App.getManifest({ appPath: runnerPath });
    });
  }

  static collectRunnerEnv(inspectPort) {
    return {
      HOMEY_APP_RUNNER_DEVMODE: process.env.HOMEY_APP_RUNNER_DEVMODE === '1',
      HOMEY_APP_RUNNER_PATH: process.env.HOMEY_APP_RUNNER_PATH, // e.g. /Users/username/Git/homey-app-runner/src
      HOMEY_APP_RUNNER_CMD: ['node', `--inspect=0.0.0.0:${inspectPort}`, 'index.js'],
      HOMEY_APP_RUNNER_ID:
        process.env.HOMEY_APP_RUNNER_ID || 'ghcr.io/athombv/homey-app-runner:latest',
      HOMEY_APP_RUNNER_SDK_PATH: process.env.HOMEY_APP_RUNNER_SDK_PATH, // e.g. /Users/username/Git/node-homey-apps-sdk-v3
    };
  }

  async runDocker({ skipBuild, dockerSocketPath, findLinks, dockerExposedPorts, ...options }) {
    const dockerPortConfiguration = DockerHelper.createPortConfiguration(dockerExposedPorts);
    const docker = await DockerHelper.ensureDocker({ dockerSocketPath });

    await withTemporaryBuild(this.path, async (runnerPath) => {
      const manifest = await this.buildForLocalRunner(
        { skipBuild, dockerSocketPath, findLinks },
        runnerPath,
      );

      await this.#runDockerSession({
        ...options,
        docker,
        dockerPortConfiguration,
        manifest,
        runnerPath,
      });
    });

    process.exit(0);
  }

  async #runDockerSession({
    homey,
    clean,
    linkModules,
    network,
    docker,
    dockerPortConfiguration,
    manifest,
    runnerPath,
  }) {
    const getPort = await import('get-port');

    // Install the App
    Log.success('Creating Remote Session...');
    const { sessionId } = await homey.devkit
      .installApp({
        clean,
        manifest,
      })
      .catch((err) => {
        if (err.cause && err.cause.error) {
          err.message = err.cause.error;
        }
        throw err;
      });

    const baseUrl = await homey.baseUrl;
    const socketUrl = `${baseUrl}/devkit`;

    // Find Inspect Port
    const inspectPort = await getPort.default({
      port: getPort.portNumbers(9229, 9229 + 100),
      exclude: dockerPortConfiguration.publishedTcpPorts,
    });

    // Get Environment Variables
    Log.success('Preparing Environment Variables...');
    const env = await this._getEnv();
    if (Object.keys(env).length) {
      Log.info(' — Homey.env (env.json)');
      Object.keys(env).forEach((key) => {
        const value = env[key];
        Log.info(`   — ${key}=${Util.ellipsis(value)}`);
      });
    }

    let cleanupPromise;
    const cleanup = async () => {
      if (!cleanupPromise) {
        cleanupPromise = Promise.resolve().then(async () => {
          Log('───────────────────────────────────────────────────────');

          await Promise.all([
            // Uninstall the App
            Promise.resolve().then(async () => {
              Log.success(`Uninstalling \`${manifest.id}\`...`);
              try {
                await homey.devkit.uninstallApp({ sessionId });
                Log.success(`Uninstalled \`${manifest.id}\``);
              } catch (err) {
                Log.error('Error Uninstalling:', err.message || err.toString());
              }
            }),

            // Delete the Container
            DockerHelper.deleteContainerBySessionId(sessionId),
          ]).catch((err) => {
            Log.error(err.message || err.toString());
          });
        });
      }

      return cleanupPromise;
    };

    // Delete already existing containers
    await DockerHelper.deleteContainerByManifestAppId(manifest.id);

    // Stopping the container also settles docker.run(). Keep the original exit reason.
    let exiting = false;
    const stopSession = (code) => {
      if (cleanupPromise) {
        return;
      }

      exiting = true;
      cleanup().finally(() => {
        process.exit(code);
      });
    };

    App.monitorCtrlC(() => {
      if (exiting) {
        process.exit(1);
      }

      stopSession(0);
    });

    const serverPort = await getPort.default({
      port: getPort.portNumbers(30000, 40000),
      exclude: dockerPortConfiguration.publishedTcpPorts,
    });

    const serverApp = express();
    const serverHTTP = http.createServer(serverApp);

    // Proxy Icons, add a X-Homey-Hash header
    serverApp.get('*.svg', (req, res, next) => {
      Util.getFileHash(path.join(runnerPath, req.path))
        .then((hash) => {
          res.header('X-Homey-Hash', hash);
          next();
        })
        .catch((err) => {
          if (err.code === 'ENOENT') {
            res.status(404);
            res.end(`Not Found: ${req.path}`);
          } else {
            res.status(400);
            res.end(err.message || err.toString());
          }
        });
    });

    // Proxy local assets

    const middlewares = {};

    // During development with docker we get the widget public files from the source folder so that
    // the app does not have to be restarted when the widget files change. Making a change and
    // reloading the widget should fetch the new file.
    serverApp.use('/widgets/:widgetId/public', (req, res, next) => {
      const widgetId = req.params.widgetId;
      if (!middlewares[widgetId]) {
        const widgetPath = path.join(this.path, 'widgets', widgetId, 'public');
        middlewares[widgetId] = express.static(widgetPath);
      }

      return middlewares[widgetId](req, res, next);
    });
    serverApp.use('/', express.static(runnerPath));

    // Start the HTTP Server
    await new Promise((resolve, reject) => {
      serverHTTP.listen(serverPort, (err) => {
        if (err) return reject(err);
        return resolve();
      });
    });

    // Start Socket.IO ServerIO & clientIO
    // The app inside Docker talks to 'serverIO'
    // The 'clientIO' talks to Homey
    Log.success(`Connecting to Homey...`);
    Log.info(` — Homey ID: ${homey.id}`);
    Log.info(` — Homey Name: ${homey.name}`);
    Log.info(` — Homey URL: ${await homey.baseUrl}`);

    const runner = Promise.withResolvers();
    // A crash can happen before the first event is waiting for the runner.
    runner.promise.catch(() => {});

    const clientIO = await new Promise((resolve, reject) => {
      const clientIO = SocketIOClient(socketUrl, {
        transports: ['websocket'],
      });
      clientIO
        .on('connect', () => {
          resolve(clientIO);
        })
        .on('connect_error', (err) => {
          Log.error(`Error connecting to \`${homey.name}\``);
          Log.error(err);
          reject(err);
        })
        .on('error', reject)
        .on('disconnect', () => {
          Log.error(`Disconnected from \`${homey.name}\``);
          stopSession(1);
        })
        .on('event', ({ event, data }, callback) => {
          runner.promise
            .then((homeyIO) => {
              homeyIO.emit(
                'event',
                {
                  homeyId: homey.id,
                  event,
                  data,
                },
                callback,
              );
            })
            .catch((err) => callback(err));
        })
        .on('getFile', ({ path }, callback) => {
          Promise.resolve()
            .then(() => this._getLocalFileResponse({ serverPort, assetPath: path }))
            .then((result) => callback(null, result))
            .catch((error) => callback(error.message || error.toString()));
        })
        .on('getImage', ({ ...args }, callback) => {
          runner.promise
            .then((homeyIO) => {
              homeyIO.emit(
                'getImage',
                {
                  homeyId: homey.id,
                  ...args,
                },
                callback,
              );
            })
            .catch((err) => callback(err));
        });
    });

    const serverIO = SocketIOServer(serverHTTP, {
      transports: ['websocket'],
      reconnect: false,
      pingTimeout: 10000,
      pingInterval: 30000,
      maxHttpBufferSize: 10e6,
    });
    serverIO.on('connection', (socket) => {
      socket
        .on('event', ({ homeyId, ...props }, callback) => {
          if (homeyId !== homey.id) {
            return callback('Invalid Homey ID');
          }

          // Override 'Homey.api.getLocalUrl'.
          // Homey Pro returns the Docker-host, but Homey CLI is not running on the same machine.
          if (
            props.type === 'request' &&
            props.uri === 'homey:manager:api' &&
            props.event === 'getLocalUrl'
          ) {
            return homey.baseUrl
              .then((result) => callback(null, result))
              .catch((err) => callback(err));
          }

          return clientIO.emit(
            'event',
            {
              sessionId,
              ...props,
            },
            callback,
          );
        })
        .emit(
          'createClient',
          {
            homeyId: homey.id,
            homeyVersion: homey.version,
            homeyPlatform: homey.platform,
            homeyPlatformVersion: homey.platformVersion,
            homeyPlatformFeatures:
              homey.platform === 'local'
                ? HomeyLibUtil.getPlatformLocalFeatures(homey.model)
                : ['camera-streaming', 'ble-advertisements'],
            homeyLanguage: homey.language,
          },
          (err) => {
            if (err) {
              Log.error('App Crashed. Stack Trace:');
              Log.error(err);

              runner.reject(err);
              stopSession(1);
              return;
            }
            runner.resolve(socket);
          },
        );
    });

    // Add Icon Hashes to Manifest
    // App Icon Hash
    manifest.iconHash = await Util.getFileHash(path.join(runnerPath, 'assets', 'icon.svg'));

    // Driver Icon Hashes
    if (Array.isArray(manifest.drivers)) {
      await Promise.all(
        manifest.drivers.map(async (driver) => {
          const iconPath = path.join(runnerPath, 'drivers', driver.id, 'assets', 'icon.svg');
          if (await fse.pathExists(iconPath)) {
            driver.iconHash = await Util.getFileHash(iconPath);
          }
        }),
      );
    }

    // Capability Icon Hashes
    if (manifest.capabilities) {
      await Promise.all(
        Object.values(manifest.capabilities).map(async (capability) => {
          if (capability.icon) {
            const iconPath = path.join(runnerPath, capability.icon);
            capability.iconHash = await Util.getFileHash(iconPath);
          }
        }),
      );
    }

    // Settings
    if (await fse.pathExists(path.join(runnerPath, 'settings', 'index.html'))) {
      manifest.hasSettings = true;
    }

    // Start the App on Homey
    Log.success(`Starting \`${manifest.id}@${manifest.version}\` remotely...`);
    await Promise.race([
      new Promise((resolve, reject) => {
        clientIO.emit(
          'start',
          {
            sessionId,
            manifest,
            homeyId: homey.id,
            appId: manifest.id,
          },
          (err) => {
            if (err) return reject(new Error(err));
            return resolve();
          },
        );
      }),
      new Promise((_, reject) => {
        setTimeout(() => {
          reject(new Error('App Start Timeout From Homey'));
        }, 10000);
      }),
    ]);

    const tmpDir = path.join(os.tmpdir(), 'apps-tmp', manifest.id);
    if (homey.platform === 'local') {
      await fse.ensureDir(tmpDir);
      await fse.emptyDir(tmpDir);

      fse.watch(tmpDir, (_, filename) => {
        Log.info(`Modified: ${path.join(tmpDir, filename)}`);
      });
    }

    let userdataDirWarned = false;
    const userdataDir = path.join(Settings.getSettingsDirectory(), 'apps-userdata', manifest.id);
    if (homey.platform === 'local') {
      // Ensure the directory exists
      await fse.ensureDir(userdataDir);

      // Empty userdata when --clean is set
      if (clean === true) {
        await fse.emptyDir(userdataDir);
      }

      // Watch /userdata/ for changes, and notify the user the files might become out of sync.
      fse.watch(userdataDir, (_, filename) => {
        if (userdataDirWarned === false) {
          userdataDirWarned = true;
          Log.warning(
            'Warning: The /userdata folder is not synced with Homey Pro while developing.\nAfter running the app from the Homey App Store, your /userdata may be out of sync.',
          );
        }

        Log.info(`Modified: ${path.join(userdataDir, filename)}`);
      });

      // Mount /userdata/ to webserver
      serverApp.use('/userdata/', express.static(userdataDir));
    }

    // Create & Run Container
    try {
      const statusCode = await this.startRunnerContainer({
        sessionId,
        manifest,
        runnerPath,
        env,
        serverPort,
        inspectPort,
        network,
        homey,
        tmpDir,
        userdataDir,
        linkModules,
        docker,
        dockerPortConfiguration,
      });

      if (!exiting && statusCode !== 0) {
        throw new StacklessError(`App runner exited with code ${statusCode}.`);
      }
    } finally {
      await cleanup();
    }
  }

  async startRunnerContainer({
    sessionId,
    manifest,
    runnerPath,
    env,
    serverPort,
    inspectPort,
    network,
    homey,
    tmpDir,
    userdataDir,
    linkModules = '',
    docker,
    dockerPortConfiguration = DockerHelper.createPortConfiguration(),
  }) {
    const {
      HOMEY_APP_RUNNER_DEVMODE,
      HOMEY_APP_RUNNER_PATH,
      HOMEY_APP_RUNNER_CMD,
      HOMEY_APP_RUNNER_ID,
      HOMEY_APP_RUNNER_SDK_PATH,
    } = App.collectRunnerEnv(inspectPort);

    // Download Image (if there is no local override)
    if (!process.env.HOMEY_APP_RUNNER_ID) {
      // Check if the image exists, or needs refresh pull
      if (
        !(await DockerHelper.imageExists(HOMEY_APP_RUNNER_ID)) ||
        (await DockerHelper.imageNeedPull(HOMEY_APP_RUNNER_ID))
      ) {
        await DockerHelper.imagePull(HOMEY_APP_RUNNER_ID);
      }
    }

    const host = await DockerHelper.determineHost();

    const containerEnv = [
      'APP_PATH=/app',
      `APP_ENV=${JSON.stringify(env)}`,
      `SERVER=ws://${host}:${serverPort}`,
      'DEBUG=1',
    ];

    if (HOMEY_APP_RUNNER_DEVMODE) {
      containerEnv.push('DEVMODE=1');
    }

    const containerBinds = [`${runnerPath}:/app:ro,z`];

    if (HOMEY_APP_RUNNER_PATH !== undefined) {
      containerBinds.push(`${HOMEY_APP_RUNNER_PATH}:/homey-app-runner:ro,z`);
    }

    if (HOMEY_APP_RUNNER_SDK_PATH !== undefined) {
      containerBinds.push(
        `${HOMEY_APP_RUNNER_SDK_PATH}:/homey-app-runner/node_modules/@athombv/homey-apps-sdk-v3:ro,z`,
      );
    }

    // Mount /userdata & /tmp for platform local
    if (homey.platform === 'local') {
      containerBinds.push(`${tmpDir}:/tmp:rw,z`, `${userdataDir}:/userdata:rw,z`);
    }

    const moduleBinds = App.#prepareModuleBinds(runnerPath, linkModules);
    containerBinds.push(...moduleBinds);

    const createOpts = {
      name: `homey-app-runner-${sessionId}-${manifest.id}-v${manifest.version}`,
      Env: containerEnv,
      ExposedPorts: {
        ...dockerPortConfiguration.exposedPorts,
        [`${inspectPort}/tcp`]: {},
      },
      Labels: {
        'com.athom.session': sessionId,
        'com.athom.port': String(serverPort),
        'com.athom.app-id': manifest.id,
        'com.athom.app-version': manifest.version,
        'com.athom.app-runtime': manifest.runtime,
      },
      HostConfig: {
        ReadonlyRootfs: true,
        NetworkMode: network,
        PortBindings: {
          ...dockerPortConfiguration.portBindings,
          [`${inspectPort}/tcp`]: [
            {
              HostPort: String(inspectPort),
            },
          ],
        },
        Binds: containerBinds,
      },
    };

    Log.success(`Starting debugger at 0.0.0.0:${inspectPort}...`);
    Log.info(' — Open `about://inspect` in Google Chrome and select the remote target.');
    Log.success(`Starting \`${manifest.id}@${manifest.version}\` in a Docker container...`);
    for (const publishedPort of dockerPortConfiguration.publishedPorts) {
      Log.info(` — Publishing Docker port ${publishedPort} on the local machine...`);
    }
    Log.info(' — Press CTRL+C to quit.');
    Log('─────────────── Logging stdout & stderr ───────────────');

    const passThrough = new stream.PassThrough();
    passThrough.pipe(process.stdout);

    // On Raspberry Pi, an outdated libseccomp crashes the container.
    // Help the developer by letting them know to upgrade.
    if (process.platform === 'linux') {
      passThrough.on('data', (chunk) => {
        chunk = chunk.toString();

        if (chunk.includes('# Fatal error in , line 0')) {
          setTimeout(() => {
            Log.error(`
Oops! Node.js inside Docker has crashed. This is a known issue due to an outdated package on Linux.
To fix, simply run:

$ wget http://ftp.debian.org/debian/pool/main/libs/libseccomp/libseccomp2_2.5.3-2_armhf.deb
$ sudo dpkg -i libseccomp2_2.5.3-2_armhf.deb
$ rm libseccomp2_2.5.3-2_armhf.deb
$ sudo systemctl restart docker
`);
          }, 1000);
        }
      });
    }

    const [result] = await docker.run(
      HOMEY_APP_RUNNER_ID,
      HOMEY_APP_RUNNER_CMD,
      passThrough,
      createOpts,
    );
    return result.StatusCode;
  }

  static #prepareModuleBinds(runnerPath, linkModules) {
    const modulesPath = path.join(runnerPath, 'node_modules');
    const targets = new Set([modulesPath]);
    const binds = [`${modulesPath}:/app/node_modules/:rw,z`];

    for (const entry of linkModules.split(',')) {
      const source = entry.trim();
      if (!source) {
        continue;
      }

      const { name } = fse.readJSONSync(path.join(source, 'package.json'));
      if (typeof name !== 'string' || !/^(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*$/.test(name)) {
        throw new Error(`Invalid linked module name in ${source}/package.json`);
      }

      const target = path.join(modulesPath, name);
      targets.add(path.dirname(target));
      targets.add(target);
      binds.push(`${path.resolve(source)}:/app/node_modules/${name}`);
    }

    // Check each parent before creating anything. A symlink could redirect
    // the write outside the private copy.
    const missing = [];
    for (const target of targets) {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat) {
        missing.push(target);
      } else if (!stat.isDirectory()) {
        throw new Error(`Expected a directory for the Docker mount at ${target}`);
      }
    }

    // Otherwise Docker can create root-owned scope directories that prevent cleanup.
    for (const target of missing) {
      fs.mkdirSync(target);
    }

    return binds;
  }

  async install({
    homey,
    clean = false,
    skipBuild = false,
    debug = false,
    dockerSocketPath,
    findLinks,
  } = {}) {
    if (homey.platform === 'cloud') {
      throw new Error(
        'Installing apps is not available on Homey Cloud.\nPlease run your app instead.',
      );
    }

    const app = await this.prepareBuild({ skipBuild, dockerSocketPath, findLinks }, () => {
      return this.#packBuild();
    });
    const env = await this._getEnv();

    Log.success(`Installing Homey App on \`${homey.name}\` (${await homey.baseUrl})...`);

    const result = await homey.devkit.runApp({
      app,
      env,
      debug,
      clean,
    });

    Log.success(`Homey App \`${result.appId}\` successfully installed`);

    return result;
  }

  async preprocess({
    copyAppProductionDependencies = true,
    useTypeScript = App.usesTypeScript({ appPath: this.path }),
    signal,
  } = {}) {
    if (App.hasHomeyCompose({ appPath: this.path }) === false) {
      // Note: this checks that we are in a valid homey app folder
      App.getManifest({ appPath: this.path });
    }

    Log.success('Pre-processing app...');

    const composed = await HomeyCompose.buildIfUsed(App, this.path);

    // Keep the previous build reusable until we start replacing its files.
    await fs.promises.rm(path.join(this._homeyBuildPath, BUILD_MARKER), { force: true });
    await fse.remove(this._homeyBuildPath).catch(async (err) => {
      // It helps to wait a bit when ENOTEMPTY is thrown.
      if (err.code === 'ENOTEMPTY') {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        return fse.remove(this._homeyBuildPath);
      }

      throw err;
    });

    // Copy app source over to .homeybuild/
    await this._copyAppSourceFiles(composed);

    // Copy production dependencies to .homeybuild/
    if (copyAppProductionDependencies) {
      await this._copyAppProductionDependencies();
    }

    // Compile TypeScript files to .homeybuild/
    if (useTypeScript) {
      signal?.throwIfAborted();
      await App.transpileToTypescript({ appPath: this.path, signal });

      // Custom build scripts can replace the staged manifest.
      if (composed) {
        await this._writeBuildManifest(composed, { afterBuild: true });
      }
    }

    const manifest = composed ?? App.getManifest({ appPath: this._homeyBuildPath });
    if (manifest.esm === true) {
      const packageJson = await fse.readJson(path.join(this.path, 'package.json'));
      packageJson.type = 'module';
      await fse.writeJson(path.join(this._homeyBuildPath, 'package.json'), packageJson, {
        spaces: 2,
      });
    }

    // Ensure `/.homeybuild` is added to `.gitignore`, if it exists
    const gitIgnorePath = path.join(this.path, '.gitignore');
    if (await fse.pathExists(gitIgnorePath)) {
      const gitIgnore = await fse.readFile(gitIgnorePath, 'utf8');
      if (!gitIgnore.includes('.homeybuild')) {
        Log.success('Automatically added `/.homeybuild/` to .gitignore');
        await fse.writeFile(gitIgnorePath, `${gitIgnore}\n\n# Added by Homey CLI\n/.homeybuild/`);
      }
    }

    // Only a build with production dependencies can be reused by --skip-build.
    if (copyAppProductionDependencies) return path.join(this._homeyBuildPath, BUILD_MARKER);
  }

  async _writeBuildManifest(manifest, { afterBuild = false } = {}) {
    const file = path.join(this._homeyBuildPath, 'app.json');
    const contents = JSON.stringify(manifest, null, 2);
    if (afterBuild) {
      const output = fs.lstatSync(file, { throwIfNoEntry: false });
      let changed = true;
      if (output?.isFile() && output.nlink === 1) {
        const actual = await fs.promises.readFile(file, 'utf8');
        if (actual === contents) return;

        // TypeScript reformats imported JSON. Restore canonical formatting quietly.
        try {
          changed = !isDeepStrictEqual(JSON.parse(actual), manifest);
        } catch {
          // Invalid JSON also needs to be replaced.
        }
      }

      if (changed) {
        Log.warning(
          'The build changed .homeybuild/app.json. Restoring the Compose manifest. Make changes in your Compose sources instead.',
        );
      }
      // Build scripts can link the output to a source file. Replace the entry itself.
      await fs.promises.rm(file, { force: true });
    }

    await fse.outputFile(file, contents, { flag: 'wx' });
  }

  async _copyAppSourceFiles(composed) {
    const sourceFiles = await this._getAppSourceFiles();

    for (const filePath of sourceFiles) {
      if (composed && filePath === 'app.json') {
        continue;
      }

      const fullSrc = path.join(this.path, filePath);
      const fullDest = path.join(this._homeyBuildPath, filePath);

      await fse.copy(fullSrc, fullDest);
    }

    // Build scripts may already need the assembled manifest during compilation.
    if (composed) {
      await this._writeBuildManifest(composed);
    }

    const appJson = composed ?? App.getManifest({ appPath: this._homeyBuildPath });

    if (appJson.widgets) {
      for (const [widgetId] of Object.entries(appJson.widgets)) {
        const previewLightPath = path.join(this.path, 'widgets', widgetId, 'preview-light.png');
        const previewDarkPath = path.join(this.path, 'widgets', widgetId, 'preview-dark.png');

        // eslint-disable-next-line no-useless-catch
        try {
          await fs.promises.access(previewLightPath);
          await fs.promises.access(previewDarkPath);

          const imageLight = sharp(previewLightPath);
          const imageDark = sharp(previewDarkPath);

          await fs.promises.mkdir(
            path.join(this._homeyBuildPath, 'widgets', widgetId, '__assets__'),
            { recursive: true },
          );
          await Promise.all([
            fs.promises.copyFile(
              previewLightPath,
              path.join(
                this._homeyBuildPath,
                'widgets',
                widgetId,
                '__assets__',
                'preview-light.png',
              ),
            ),
            imageLight
              .resize(128, 128)
              .toFile(
                path.join(
                  this._homeyBuildPath,
                  'widgets',
                  widgetId,
                  '__assets__',
                  'preview-light@1x.png',
                ),
              ),
            imageLight
              .resize(192, 192)
              .toFile(
                path.join(
                  this._homeyBuildPath,
                  'widgets',
                  widgetId,
                  '__assets__',
                  'preview-light@1.5x.png',
                ),
              ),
            imageLight
              .resize(256, 256)
              .toFile(
                path.join(
                  this._homeyBuildPath,
                  'widgets',
                  widgetId,
                  '__assets__',
                  'preview-light@2x.png',
                ),
              ),
            imageLight
              .resize(384, 384)
              .toFile(
                path.join(
                  this._homeyBuildPath,
                  'widgets',
                  widgetId,
                  '__assets__',
                  'preview-light@3x.png',
                ),
              ),
            imageLight
              .resize(512, 512)
              .toFile(
                path.join(
                  this._homeyBuildPath,
                  'widgets',
                  widgetId,
                  '__assets__',
                  'preview-light@4x.png',
                ),
              ),
            fs.promises.copyFile(
              previewDarkPath,
              path.join(
                this._homeyBuildPath,
                'widgets',
                widgetId,
                '__assets__',
                'preview-dark.png',
              ),
            ),
            imageDark
              .resize(128, 128)
              .toFile(
                path.join(
                  this._homeyBuildPath,
                  'widgets',
                  widgetId,
                  '__assets__',
                  'preview-dark@1x.png',
                ),
              ),
            imageDark
              .resize(192, 192)
              .toFile(
                path.join(
                  this._homeyBuildPath,
                  'widgets',
                  widgetId,
                  '__assets__',
                  'preview-dark@1.5x.png',
                ),
              ),
            imageDark
              .resize(256, 256)
              .toFile(
                path.join(
                  this._homeyBuildPath,
                  'widgets',
                  widgetId,
                  '__assets__',
                  'preview-dark@2x.png',
                ),
              ),
            imageDark
              .resize(384, 384)
              .toFile(
                path.join(
                  this._homeyBuildPath,
                  'widgets',
                  widgetId,
                  '__assets__',
                  'preview-dark@3x.png',
                ),
              ),
            imageDark
              .resize(512, 512)
              .toFile(
                path.join(
                  this._homeyBuildPath,
                  'widgets',
                  widgetId,
                  '__assets__',
                  'preview-dark@4x.png',
                ),
              ),
          ]);
        } catch (error) {
          throw error;
        }
      }
    }
  }

  async _copyAppProductionDependencies() {
    const hasNodeModules = fs.existsSync(path.join(this.path, 'node_modules'));
    const hasPackageJSON = fs.existsSync(path.join(this.path, 'package.json'));

    fse.ensureDirSync(path.join(this._homeyBuildPath, 'node_modules'));

    if (hasNodeModules === true && hasPackageJSON === false) {
      // `npm ls` (in getProductionDependencies) needs a package.json to list dependencies
      // If an app has a node_modules folder but no pacakge.json we just copy it wholesale.
      const src = path.join(this.path, 'node_modules');
      const dest = path.join(this._homeyBuildPath, 'node_modules');
      await fse.copy(src, dest);
      return;
    }

    const dependencies = await NpmCommands.getProductionDependencies({ appPath: this.path }).catch(
      (error) => {
        Log.error(error.message);
        throw new Error('This error may be fixed by running `npm install` in your app.');
      },
    );

    for (const filePath of dependencies) {
      const fullSrc = path.join(this.path, filePath);
      const fullDest = path.join(this._homeyBuildPath, filePath);

      await fse.copy(fullSrc, fullDest, {
        filter(src) {
          // Do not copy node_modules of dependencies, if we need a sub-dependency it
          // will itself be listed by `NpmCommands.getProductionDependencies()`
          const subPath = src.replace(fullSrc, '');
          // The first character is either `/` or `\` so we start looking at position 1
          return subPath.startsWith('node_modules', 1) === false;
        },
      });
    }

    // Overwrite the `node_modules/homey` module with the one from the CLI. This is so that apps can
    // import ... from 'homey';
    fse.ensureDirSync(path.join(this._homeyBuildPath, 'node_modules', 'homey'));
    fse.emptyDirSync(path.join(this._homeyBuildPath, 'node_modules', 'homey'));
    const homeyModulePath = path.join(__dirname, '..', 'assets', 'homey');
    await fse.copy(homeyModulePath, path.join(this._homeyBuildPath, 'node_modules', 'homey'));
  }

  async version(version, { commit = false } = {}) {
    const source = HomeyCompose.resolveManifestSource(this.path);
    const { manifestPath, isCompose } = source;
    const original = await readFileAsync(manifestPath);
    const manifest = App.#readManifest(source, original);

    const prevVersion = manifest.version;
    const increment = ['minor', 'major', 'patch'].includes(version);
    const candidate = increment ? semver.inc(prevVersion, version) : version;
    const parsed = semver.parse(candidate);

    if (increment && !parsed) {
      throw new Error(`Cannot increment invalid version "${prevVersion}" in ${manifestPath}.`);
    }

    if (!parsed || parsed.prerelease.length > 0) {
      throw new Error(
        'Invalid version. Use patch, minor, major or a release version such as 1.2.3 without a prerelease suffix.',
      );
    }

    const nextVersion = parsed.version;

    if (
      commit &&
      isCompose &&
      (await GitCommands.isGitRepo({ path: this.path })) &&
      (await this._git.hasPendingDeletion('app.json'))
    ) {
      throw new Error(
        'Commit the removal of app.json or restore the file before running version --commit.',
      );
    }

    // Check Compose inputs before editing either file, without generating locales or views.
    const composed = App.hasHomeyCompose({ appPath: this.path })
      ? await HomeyCompose.composeManifest(this.constructor, this.path)
      : undefined;
    if (!fs.readFileSync(manifestPath).equals(original)) {
      throw new Error(
        `The manifest changed while checking the version. Review ${manifestPath} and retry.`,
      );
    }

    manifest.version = nextVersion;
    const updated = Buffer.from(JSON.stringify(manifest, null, 2));
    const files = [{ path: manifestPath, original, updated }];
    const generatedManifestPath = isCompose
      ? HomeyCompose.getGeneratedManifestPath(this.path)
      : undefined;
    if (generatedManifestPath) {
      files.push({
        path: generatedManifestPath,
        original: fs.readFileSync(generatedManifestPath),
        updated: Buffer.from(JSON.stringify({ ...composed, version: nextVersion }, null, 2)),
      });
    }

    const written = [];
    try {
      for (const file of files) {
        fs.writeFileSync(file.path, file.updated);
        written.push(file);
      }
    } catch (error) {
      for (const file of written) fs.writeFileSync(file.path, file.original);
      throw error;
    }

    const undo = async () => {
      for (const file of files) {
        const exists =
          file.path === generatedManifestPath
            ? HomeyCompose.getGeneratedManifestPath(this.path)
            : fs.existsSync(file.path);
        if (!exists || !fs.readFileSync(file.path).equals(file.updated)) {
          Log.warning(
            `Skipped version rollback because ${file.path} has changed. Check its version before retrying.`,
          );
          continue;
        }

        fs.writeFileSync(file.path, file.original);
      }
    };

    Log.success(`Updated app.json version to \`${manifest.version}\``);

    return {
      id: manifest.id,
      previousVersion: prevVersion,
      version: nextVersion,
      manifestPath,
      generatedManifestPath,
      undo,
    };
  }

  async changelog(text) {
    const changelogJsonPath = path.join(this.path, '.homeychangelog.json');
    const changelogJson = (await fse.pathExists(changelogJsonPath))
      ? await fse.readJson(changelogJsonPath)
      : {};

    const { manifest } = App.getSourceManifest({ appPath: this.path });
    const { version } = manifest;

    changelogJson[version] = changelogJson[version] || {};

    if (typeof text === 'string') {
      changelogJson[version]['en'] = text;
    } else if (typeof text === 'object') {
      const validLocales = getAppLocales();

      for (const [languageCode, changelog] of Object.entries(text)) {
        if (!validLocales.includes(languageCode)) {
          throw new Error(
            `Invalid language code: ${languageCode}. Valid codes are: ${validLocales.join(', ')}`,
          );
        }

        changelogJson[version][languageCode] = changelog;
      }
    } else {
      throw new Error('Invalid changelog format. Must be a string or an object.');
    }

    await fse.writeJson(changelogJsonPath, changelogJson, {
      spaces: 2,
    });

    Log.success(`Updated changelog for version \`${version}\``);
  }

  async commit(update, { updatedChangelog, interactive = false }) {
    const { version: appVersion, manifestPath } = update;

    if (
      !(await GitCommands.isGitInstalled()) ||
      !(await GitCommands.isGitRepo({ path: this.path }))
    ) {
      if (interactive) return;
      throw new Error(
        'A git executable or repository was not found, could not commit version bump',
      );
    }

    if (interactive) {
      const { confirm } = await Log.prompt([
        {
          type: 'confirm',
          name: 'confirm',
          message: `Do you want to commit the version bump ${updatedChangelog ? 'and updated changelog' : ''}?`,
          default: true,
        },
      ]);
      if (!confirm) return;
    }

    const commitFiles = [manifestPath];
    if (update.generatedManifestPath && (await this._git.isTracked(update.generatedManifestPath))) {
      commitFiles.push(update.generatedManifestPath);
    }

    const changelogPath = path.join(this.path, '.homeychangelog.json');
    if (updatedChangelog) commitFiles.push(changelogPath);

    const changelog = (await fse.pathExists(changelogPath))
      ? await fse.readJson(changelogPath)
      : {};
    const notes = changelog[appVersion]?.en;
    const message = `Bump version to v${appVersion}`;

    await this._git.commitFiles({
      files: commitFiles,
      message,
      description: updatedChangelog && notes ? `Changelog: ${notes}` : undefined,
    });

    const files = commitFiles.map((file) => {
      return path.relative(this.path, file);
    });
    Log.success(`Committed ${files.join(', and ')} with version bump`);

    try {
      await this._git.createTag({
        version: appVersion,
        message: notes || message,
        ignoreUntracked: update.generatedManifestPath ? 'app.json' : undefined,
      });
      Log.success(`Successfully created Git tag \`${appVersion}\``);
    } catch (error) {
      throw new Error(
        `Committed v${appVersion} but could not create tag v${appVersion}. ${error.message}`,
        { cause: error },
      );
    }

    if (process.env.HOMEY_HEADLESS === '1' || !process.stdin.isTTY) return;
    if (!(await this._git.hasRemoteOrigin())) return;

    const { push } = await Log.prompt([
      {
        type: 'confirm',
        name: 'push',
        message: 'Do you want to push the local changes to `remote "origin"`?',
        default: false,
      },
    ]);
    if (!push) return;

    await this._git.pushTag({ version: appVersion });
    await this._git.push();
    Log.success('Successfully pushed changes to remote.');
  }

  async publish({ findLinks, dockerSocketPath } = {}) {
    let archiveStream;
    let undoVersion;

    try {
      const env = await this._getEnv();

      if (
        (await GitCommands.isGitInstalled()) &&
        (await GitCommands.isGitRepo({ path: this.path }))
      ) {
        if ((await this._git.hasUncommittedChanges()) && process.env.HOMEY_HEADLESS !== '1') {
          const { shouldContinue } = await Log.prompt([
            {
              type: 'confirm',
              name: 'shouldContinue',
              message: 'There are uncommitted changes. Are you sure you want to continue?',
              default: false,
            },
          ]);
          if (!shouldContinue) return;
        }
      }

      if (process.env.HOMEY_HEADLESS !== '1' && !(await Settings.get('hasReadGuidelines'))) {
        Log('');
        Log.info('Before publishing, please review the Homey App Store guidelines:');
        Log.info('https://apps.developer.homey.app/app-store/guidelines');
        Log('');
        const { hasReadGuidelines } = await Log.prompt([
          {
            type: 'confirm',
            name: 'hasReadGuidelines',
            message: 'I have read the Homey App Store guidelines',
            default: false,
          },
        ]);
        if (!hasReadGuidelines) return;
        await Settings.set('hasReadGuidelines', true);
      }

      const { manifest } = App.getSourceManifest({ appPath: this.path });
      const { id: appId } = manifest;
      let { version: appVersion } = manifest;

      const versionBumpChoices = {
        patch: {
          value: 'patch',
          targetVersion: `${semver.inc(appVersion, 'patch')}`,
          get name() {
            return `Patch (to v${this.targetVersion})`;
          },
        },
        minor: {
          value: 'minor',
          targetVersion: `${semver.inc(appVersion, 'minor')}`,
          get name() {
            return `Minor (to v${this.targetVersion})`;
          },
        },
        major: {
          value: 'major',
          targetVersion: `${semver.inc(appVersion, 'major')}`,
          get name() {
            return `Major (to v${this.targetVersion})`;
          },
        },
      };

      // First ask if version bump is desired
      const shouldUpdateVersion =
        process.env.HOMEY_HEADLESS === '1'
          ? { value: false }
          : await Log.prompt([
              {
                type: 'confirm',
                name: 'value',
                message: `Do you want to update your app's version number? (current v${appVersion})`,
                default: true,
              },
            ]);

      let update;
      if (shouldUpdateVersion.value) {
        const { version } = await Log.prompt([
          {
            type: 'list',
            name: 'version',
            message: 'Select the desired version number',
            choices: Object.values(versionBumpChoices),
          },
        ]);
        update = await this.version(version);
        undoVersion = update.undo;
        appVersion = update.version;
      }

      const profile = await AthomApi.getProfile();
      const level = profile.roleIds.includes('app_developer_trusted') ? 'verified' : 'publish';
      const prepared = await this.prepareBuild({ level, findLinks, dockerSocketPath }, async () => {
        const built = App.getManifest({ appPath: this._homeyBuildPath });
        if (built.id !== appId || built.version !== appVersion) {
          throw new Error('The app ID or version changed while preparing the upload.');
        }

        const archive = await this.#packBuild();
        return { archive, name: built.name };
      });
      archiveStream = prepared.archive;

      undoVersion = undefined;

      // Get or create changelog
      let updatedChangelog = false;
      const changelog = await Promise.resolve().then(async () => {
        const changelogJsonPath = path.join(this.path, '.homeychangelog.json');
        const changelogJson = (await fse.pathExists(changelogJsonPath))
          ? await fse.readJson(changelogJsonPath)
          : {};

        if (!changelogJson[appVersion] || !changelogJson[appVersion]['en']) {
          if (process.env.HOMEY_HEADLESS === '1') {
            throw new Error(`Missing changelog for v${appVersion}, and running in headless mode.`);
          }

          const { text } = await Log.prompt([
            {
              type: 'input',
              name: 'text',
              message: `(Changelog) What's new in ${prepared.name.en} v${appVersion}?`,
              validate: (input) => {
                return input.length > 3;
              },
            },
          ]);

          changelogJson[appVersion] = changelogJson[appVersion] || {};
          changelogJson[appVersion]['en'] = text;
          await fse.writeJson(changelogJsonPath, changelogJson, {
            spaces: 2,
          });

          Log.info(` — Changelog: ${text}`);

          updatedChangelog = true;
        }

        return changelogJson[appVersion];
      });

      // Get readme
      const en = await readFileAsync(path.join(this.path, 'README.txt'))
        .then((buf) => buf.toString())
        .catch((err) => {
          throw new Error(
            'Missing file `/README.txt`. Please provide a README for your app. The contents of this file will be visible in the App Store.',
          );
        });

      const readme = { en };

      // Read files in app dir
      const files = await readDirAsync(this.path, { withFileTypes: true });

      // Loop all paths to check for matching readme names
      for (const file of files) {
        if (Object.prototype.hasOwnProperty.call(file, 'name') && typeof file.name === 'string') {
          // Check for README.<code>.txt file name
          if (file.name.startsWith('README.') && file.name.endsWith('.txt')) {
            const languageCode = file.name.replace('README.', '').replace('.txt', '');

            // Check language code against homey-lib supported language codes
            if (getAppLocales().includes(languageCode)) {
              // Read contents of file into readme object
              readme[languageCode] = await readFileAsync(path.join(this.path, file.name)).then(
                (buf) => buf.toString(),
              );
            }
          }
        }
      }

      // Get delegation token
      Log.success(`Submitting ${appId}@${appVersion}...`);
      if (Object.keys(env).length) {
        Log.info(' — Homey.env (env.json)');
        for (const key of Object.keys(env)) {
          Log.info(`   — ${key}`);
        }
      }

      const athomAppsApi = new AthomAppsAPI();
      const { url, method, headers, buildId } = await athomAppsApi.createBuild({
        $token: await AthomApi.createDelegationToken({
          audience: 'apps',
        }),
        env,
        appId,
        changelog,
        version: appVersion,
        readme,
      });

      const { size } = await fse.stat(archiveStream.path);

      Log.success(`Created Build ID ${buildId}`);
      Log.success(`Uploading ${appId}@${appVersion}...`);

      await this._uploadBuildArchive({
        url,
        method,
        headers,
        archiveStream,
        size,
      });

      if (update) {
        try {
          await this.commit(update, { updatedChangelog, interactive: true });
        } catch (error) {
          Log.warning(`Upload succeeded, but the optional Git step failed. ${error.message}`);
        }
      }

      Log.success(`App ${appId}@${appVersion} successfully uploaded.`);
      const buildUrl = `https://tools.developer.homey.app/apps/app/${appId}/build/${buildId}`;
      Log(colors.white(`\nVisit ${buildUrl} to publish your app.`));

      return { id: appId, version: appVersion, buildId, url: buildUrl };
    } catch (error) {
      archiveStream?.destroy();
      if (undoVersion) {
        await undoVersion().catch((err) => {
          Log.error(err);
        });
      }

      throw error;
    }
  }

  _onStd(std) {
    if (!this._session || std.session !== this._session.session) return;
    if (this._std[std.id]) return;

    if (std.type === 'stdout') process.stdout.write(std.chunk);
    if (std.type === 'stderr') process.stderr.write(std.chunk);

    // mark std as received to prevent duplicates
    this._std[std.id] = true;
  }

  async _onCtrlC() {
    if (this._exiting) return;
    this._exiting = true;

    Log('───────────────────────────────────────────────────────');
    Log.success(`Uninstalling \`${this._session.appId}\`...`);

    try {
      const homey = await AthomApi.getActiveHomey();
      await homey.devkit.stopApp({ session: this._session.session });
      Log.success(`Homey App \`${this._session.appId}\` successfully uninstalled`);
    } catch (err) {
      Log(err);
    }

    process.exit();
  }

  async _getEnv() {
    try {
      const data = await readFileAsync(path.join(this.path, 'env.json'));
      return JSON.parse(data);
    } catch (err) {
      return {};
    }
  }

  async _getPackStream({ appPath = this._homeyBuildPath } = {}) {
    let appSize = 0;
    let numFiles = 0;
    const markerPath = path.join(appPath, BUILD_MARKER);

    const tmpFile = await tmp.file({ postfix: '.tgz' });

    await pipeline(
      tar
        .pack(appPath, {
          dereference: true,
          map(header) {
            if (header.type === 'file') numFiles += 1;
          },
          ignore(name) {
            if (name === markerPath) return true;
            if (name.startsWith('.')) return true;
            if (name.includes('/.git/')) return true;
            return false;
          },
        })
        .on('data', (chunk) => {
          appSize += chunk.length;
        }),
      zlib.createGzip(),
      fs.createWriteStream(tmpFile.path),
    );

    Log.info(` — App archive size: ${filesize(appSize)}, ${numFiles} files`);

    const readFileStream = fs.createReadStream(tmpFile.path);

    stream.finished(readFileStream, () => {
      tmpFile.cleanup().catch((error) => {
        // ignore
      });
    });

    return readFileStream;
  }

  async _getAppSourceFiles() {
    const DEFAULT_IGNORE_RULES_FILE = '$default-ignore-rules';

    const walker = new ignoreWalk.Walker({
      path: this.path,
      ignoreFiles: ['.homeyignore', DEFAULT_IGNORE_RULES_FILE],
      includeEmpty: true,
      follow: true,
    });

    const ignoreRules = [
      '.*',
      '.homeybuild',
      '*.{ts,mts,cts}',
      'tsconfig.json',
      'env.json',
      '*.compose.json',
      // Docs for AI coding agents, not needed at runtime
      'CLAUDE.md',
      'AGENTS.md',
      'node_modules',
    ];
    // Add a "file" containing our default ignore rules for dotfiles, env.json and node_modules
    walker.onReadIgnoreFile(DEFAULT_IGNORE_RULES_FILE, ignoreRules.join('\r\n'), () => {});

    const fileEntries = await new Promise((resolve, reject) => {
      walker.on('done', resolve).on('error', reject).start();
    });

    return fileEntries;
  }

  /**
   * Function to get al drivers from the current path.
   * Returns: String array containing the driver id's.
   */
  async _getDrivers() {
    const driverPath = path.join(this.path, 'drivers');
    try {
      await fse.ensureDir(driverPath);
    } catch (error) {
      throw new Error("Your app doesn't contain any drivers!");
    }

    const folderContents = await readDirAsync(driverPath, { withFileTypes: true });
    const drivers = [];

    folderContents.forEach((content) => {
      if (content.isDirectory()) {
        drivers.push(content.name);
      }
    });

    return drivers;
  }

  async migrateToCompose() {
    if (App.hasHomeyCompose({ appPath: this.path }))
      throw new Error('You already have the Compose enabled, no need to run this command.');

    // Check if the current folder is a git repo. If it is, check for uncommitted changes.
    if (
      (await GitCommands.isGitInstalled()) &&
      (await GitCommands.isGitRepo({ path: this.path }))
    ) {
      if (await this._git.hasUncommittedChanges()) {
        throw new Error('Please commit changes first!');
      }
    }

    const appJson = App.getManifest({ appPath: this.path });

    const drivers = await this._getDrivers();
    let appFlowJson;
    if (appJson.flow) {
      appFlowJson = appJson.flow;
      // Delete the flow section from the app JSON.
      delete appJson.flow;
    }

    try {
      if (!(await fse.exists(this._homeyComposePath))) await mkdirAsync(this._homeyComposePath);
    } catch (err) {
      Log.error('Error creating folder', this._homeyComposePath, err);
    }

    if (drivers && appJson.drivers) {
      drivers.forEach((driver) => {
        appJson.drivers.forEach(async (driverObject) => {
          if (driverObject.id === driver) {
            // Create a driver Flow JSON object.
            const driverFlowJson = {};

            if (appFlowJson) {
              FLOW_TYPES.forEach((type) => {
                if (!appFlowJson[type]) return; // Return when this type is not found in the JSON.

                appFlowJson[type].forEach((flowCard) => {
                  if (!flowCard.args) return; // Return when this flow card has no args.

                  let removeThisFlow = false;

                  flowCard.args.forEach((argument, index, flowCardArgs) => {
                    if (argument.type === 'device') {
                      const filteredArgument = querystring.parse(argument.filter);

                      // Check if the driver_id matches the current driver.
                      // If so, remove the arg  and add the Flowcard to the Flow
                      // JSON for this driver.
                      if (filteredArgument.driver_id === driver) {
                        flowCardArgs.splice(index, 1);
                        if (driverFlowJson[type]) {
                          driverFlowJson[type].push(flowCard);
                        } else {
                          driverFlowJson[type] = [flowCard];
                        }
                        removeThisFlow = true;
                      }
                    }
                  });

                  if (removeThisFlow) {
                    appFlowJson[type] = appFlowJson[type].filter((filterFlowCard) => {
                      return filterFlowCard !== flowCard;
                    });
                  }
                });
              });

              // If there are driver Flows write them to a JSON file.
              if (Object.keys(driverFlowJson).length > 0) {
                await writeFileAsync(
                  path.join(this.path, 'drivers', driver, 'driver.flow.compose.json'),
                  JSON.stringify(driverFlowJson, false, 2),
                );
                Log.success(`Created driver Flow compose file for ${driver}`);
              }
            }

            // Driver compose stuff
            delete driverObject.id; // id Should not be in the compose driver JSON.
            await writeFileAsync(
              path.join(this.path, 'drivers', driver, 'driver.compose.json'),
              JSON.stringify(driverObject, false, 2),
            );
            Log.success(`Created driver compose file for ${driver}`);
          }
        });
      });

      // Delete the driver section from the app JSON.
      delete appJson.drivers;
    }

    // Flow seperation
    if (appFlowJson) {
      try {
        if (!(await fse.exists(path.join(this._homeyComposePath, 'flow'))))
          await mkdirAsync(path.join(this._homeyComposePath, 'flow'));
      } catch (err) {
        Log('Error creating folder', err);
      }

      FLOW_TYPES.forEach(async (type) => {
        if (!appFlowJson[type]) return; // Return when this type is not found in the JSON.

        try {
          if (!(await fse.exists(path.join(this._homeyComposePath, 'flow', type))))
            await mkdirAsync(path.join(this._homeyComposePath, 'flow', type));
        } catch (err) {
          Log.error('Error creating folder', err);
        }

        // Loop over all flow cards
        appFlowJson[type].forEach(async (flowCard) => {
          try {
            await writeFileAsync(
              path.join(this._homeyComposePath, 'flow', type, `${flowCard.id}.json`),
              JSON.stringify(flowCard, false, 2),
            );
            Log.success(`Created Flow Card '${flowCard.id}.json'`);
          } catch (err) {
            Log.error('Error writing flow trigger JSON', err);
          }
        });
      });
    }

    // Handle custom capabilities
    if (appJson.capabilities) {
      // Create capabilities folder
      try {
        if (!(await fse.exists(path.join(this._homeyComposePath, 'capabilities'))))
          await mkdirAsync(path.join(this._homeyComposePath, 'capabilities'));
      } catch (err) {
        Log('Error creating folder', err);
      }

      Object.entries(appJson.capabilities).forEach(async ([name, capability]) => {
        try {
          await writeFileAsync(
            path.join(this._homeyComposePath, 'capabilities', `${name.toLowerCase()}.json`),
            JSON.stringify(capability, false, 2),
          );
          Log.success(`Created Capability ${name}.json`);
        } catch (err) {
          Log.error('Error writing Capability json', err);
        }
      });

      delete appJson.capabilities;
    }

    if (appJson.discovery) {
      try {
        if (!(await fse.exists(path.join(this._homeyComposePath, 'discovery'))))
          await mkdirAsync(path.join(this._homeyComposePath, 'discovery'));
      } catch (err) {
        Log.error('Error creating folder', err);
      }

      Object.entries(appJson.discovery).forEach(async ([name, strategy]) => {
        try {
          await writeFileAsync(
            path.join(this._homeyComposePath, 'discovery', `${name.toLowerCase()}.json`),
            JSON.stringify(strategy, false, 2),
          );
          Log.success(`Created Discovery ${name}.json`);
        } catch (err) {
          Log.error('Error writing Discovery json', err);
        }
      });

      // Remove the discovery section from the app JSON.
      delete appJson.discovery;
    }

    try {
      await writeFileAsync(
        path.join(this._homeyComposePath, 'app.json'),
        JSON.stringify(appJson, false, 2),
      );
    } catch (err) {
      Log.error('Error writing app.json', err);
    }

    Log.success(`Successfully migrated app ${appJson.id} to compose`);
  }

  async _askComposeMigration() {
    const answers = await inquirer.prompt({
      type: 'confirm',
      name: 'switch_compose',
      message:
        'Do you want to use Homey compose? It will split the app.json file into separate files for Drivers, Flow Cards and Discovery Strategies.',
      default: true,
    });

    return answers.switch_compose;
  }

  async createDriver() {
    if (App.hasHomeyCompose({ appPath: this.path }) === false) {
      // Note: this checks that we are in a valid homey app folder
      App.getManifest({ appPath: this.path });

      if (await this._askComposeMigration()) {
        await this.migrateToCompose();
      } else {
        throw new Error('This command requires Homey compose, run `homey app compose` to migrate!');
      }
    }

    const manifest = App.getComposeManifest({ appPath: this.path });

    const { driverName } = await inquirer.prompt([
      {
        type: 'input',
        name: 'driverName',
        message: "What is your Driver's Name?",
        validate: (input) => input.length > 0,
      },
    ]);

    const { driverId, driverClass, driverCapabilities } = await inquirer.prompt([
      this.getDriverIdPrompt(driverName),
      {
        type: 'list',
        name: 'driverClass',
        message: "What is your Driver's Device Class?",
        choices: () => {
          const classes = HomeyLibDevice.getClasses();
          return Object.keys(classes)
            .sort((a, b) => {
              a = classes[a];
              b = classes[b];
              return a.title.en.localeCompare(b.title.en);
            })
            .map((classId) => {
              return {
                name: classes[classId].title.en + colors.grey(` (${classId})`),
                value: classId,
              };
            });
        },
      },
      {
        type: 'checkbox',
        name: 'driverCapabilities',
        message: "What are your Driver's Capabilities?",
        choices: () => {
          const capabilities = HomeyLibDevice.getCapabilities();
          return Object.keys(capabilities)
            .sort((a, b) => {
              a = capabilities[a];
              b = capabilities[b];
              return a.title.en.localeCompare(b.title.en);
            })
            .map((capabilityId) => {
              const capability = capabilities[capabilityId];
              return {
                name: capability.title.en + colors.grey(` (${capabilityId})`),
                value: capabilityId,
              };
            });
        },
      },
    ]);

    const driverWireless = await this.questionDriverWireless();

    const { confirm } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'confirm',
        message: 'Seems good?',
        default: true,
      },
    ]);

    if (!confirm) return;

    const driverPath = path.join(this.path, 'drivers', driverId);
    await fse.ensureDir(driverPath);

    const driverJson = {
      name: { en: driverName },
      class: driverClass,
      capabilities: driverCapabilities,
      platforms: driverWireless.platforms || manifest.platforms,
      connectivity: driverWireless.connectivity,
      discovery: driverWireless.discovery,
      images: {
        small: '{{driverAssetsPath}}/images/small.png',
        large: '{{driverAssetsPath}}/images/large.png',
        xlarge: '{{driverAssetsPath}}/images/xlarge.png',
      },
      zwave: driverWireless.zwave,
      matter: driverWireless.matter,
    };

    await writeFileAsync(
      path.join(driverPath, 'driver.compose.json'),
      JSON.stringify(driverJson, false, 2),
    );

    if (driverWireless.settings) {
      await writeFileAsync(
        path.join(driverPath, 'driver.settings.compose.json'),
        JSON.stringify(driverWireless.settings, false, 2),
      );
    }

    const templatePath = path.join(__dirname, '..', 'assets', 'templates', 'app', 'drivers');

    // Matter devices do not need a device/driver file. As apps cannot add functionality to Matter devices.
    if (!driverWireless.matter) {
      await this.copyDriverAndDeviceTemplate(templatePath, driverPath);
    }

    await fse.ensureDir(path.join(driverPath, 'assets'));
    await fse.ensureDir(path.join(driverPath, 'assets', 'images'));
    Log.success(`Driver created in \`${driverPath}\``);

    switch (driverJson.connectivity[0]) {
      case 'infrared': {
        Log(
          `\n\tLearn more about Infrared app development at: ${colors.underline('https://apps.developer.homey.app/wireless/infrared')}\n`,
        );
        break;
      }

      case 'rf433':
      case 'rf868': {
        Log(
          `\n\tLearn more about 433 Mhz/868 Mhz app development at: ${colors.underline('https://apps.developer.homey.app/wireless/rf-433mhz-868mhz')}\n`,
        );
        break;
      }

      case 'ble': {
        Log(
          `\n\tLearn more about BLE app development at: ${colors.underline('https://apps.developer.homey.app/wireless/bluetooth')}\n`,
        );
        break;
      }

      case 'zigbee': {
        Log(
          `\n\tLearn more about Zigbee app development at: ${colors.underline('https://apps.developer.homey.app/wireless/zigbee')}\n`,
        );
        break;
      }

      case 'zwave': {
        Log(
          `\n\tLearn more about Z-Wave app development at: ${colors.underline('https://apps.developer.homey.app/wireless/z-wave')}\n`,
        );
        break;
      }

      case 'cloud': {
        Log(
          `\n\tLearn more about OAuth2 app development at: ${colors.underline('https://apps.developer.homey.app/cloud/oauth2')}\n`,
        );
        break;
      }

      case 'lan': {
        Log(
          `\n\tLearn more about LAN app development at: ${colors.underline('https://apps.developer.homey.app/wireless/wi-fi')}\n`,
        );
        break;
      }

      case 'matter': {
        Log(
          `\n\tLearn more about Matter app development at: ${colors.underline('https://apps.developer.homey.app/wireless/matter')}\n`,
        );
        break;
      }

      default: {
        break;
      }
    }
  }

  getDriverIdPrompt(driverName) {
    return {
      type: 'input',
      name: 'driverId',
      message: "What is your Driver's ID?",
      default: () => {
        let name = driverName;
        name = name.toLowerCase();
        name = name.replace(/ /g, '-');
        name = name.replace(INVALID_CHARACTERS, '');
        return name;
      },
      validate: (input) => {
        if (input.match(INVALID_CHARACTERS)) {
          throw new Error(
            'Invalid characters: only use letters, numbers, minus (-) and underscore (_)',
          );
        }

        if (fs.existsSync(path.join(this.path, 'drivers', input))) {
          throw new Error('Driver directory already exists!');
        }

        return true;
      },
    };
  }

  async copyDriverAndDeviceTemplate(templatePath, driverPath) {
    const { templateExtension, targetExtension } = this.getAppExtensions();

    await copyFileAsync(
      path.join(templatePath, `driver${templateExtension}`),
      path.join(driverPath, `driver${targetExtension}`),
    );
    await copyFileAsync(
      path.join(templatePath, `device${templateExtension}`),
      path.join(driverPath, `device${targetExtension}`),
    );
  }

  async questionDriverWireless() {
    const { wirelessType } = await inquirer.prompt([
      {
        type: 'list',
        name: 'wirelessType',
        message: 'What type of device is this?',
        choices: [
          { name: 'Other', value: 'other' },
          { name: 'LAN', value: 'lan' },
          { name: 'OAuth2', value: 'oauth2' }, // becomes `"connectivity": ["cloud"]`
          { name: 'Bluetooth Low Energy', value: 'ble' },
          { name: 'Infrared', value: 'infrared' },
          { name: '433 Mhz', value: 'rf433' },
          { name: '868 Mhz', value: 'rf868' },
          { name: 'Zigbee', value: 'zigbee' },
          { name: 'Z-Wave', value: 'zwave' },
          { name: 'Matter', value: 'matter' },
        ],
      },
    ]);

    switch (wirelessType) {
      case 'infrared': {
        const { shouldInstallRFDriver } = await inquirer.prompt([
          {
            type: 'confirm',
            name: 'shouldInstallRFDriver',
            message: 'Do you want to install homey-rfdriver?',
            default: true,
          },
        ]);

        if (shouldInstallRFDriver) {
          await this.installRfLibrary();
        }

        return {
          connectivity: ['infrared'],
        };
      }

      case 'rf433': {
        const { shouldInstallRFDriver } = await inquirer.prompt([
          {
            type: 'confirm',
            name: 'shouldInstallRFDriver',
            message: 'Do you want to install homey-rfdriver?',
            default: true,
          },
        ]);

        if (shouldInstallRFDriver) {
          await this.installRfLibrary();
        }

        return {
          connectivity: ['rf433'],
        };
      }

      case 'rf868': {
        const { shouldInstallRFDriver } = await inquirer.prompt([
          {
            type: 'confirm',
            name: 'shouldInstallRFDriver',
            message: 'Do you want to install homey-rfdriver?',
            default: true,
          },
        ]);

        if (shouldInstallRFDriver) {
          await this.installRfLibrary();
        }

        return {
          platforms: ['local'],
          connectivity: ['rf868'],
        };
      }

      case 'zigbee': {
        const { shouldInstallZigbeeDriver } = await inquirer.prompt([
          {
            type: 'confirm',
            name: 'shouldInstallZigbeeDriver',
            message: 'Do you want to install homey-zigbeedriver?',
            default: true,
          },
        ]);

        if (shouldInstallZigbeeDriver) {
          await this.installZigbeeLibrary();
        }

        return {
          connectivity: ['zigbee'],
        };
      }

      case 'zwave': {
        const { shouldInstallZwaveDriver } = await inquirer.prompt([
          {
            type: 'confirm',
            name: 'shouldInstallZwaveDriver',
            message: 'Do you want to install homey-zwavedriver?',
            default: true,
          },
        ]);

        if (shouldInstallZwaveDriver) {
          await this.installZWaveLibrary();
        }

        const { zwave, settings } = await ZWave.autocompleteDriver();

        return {
          connectivity: ['zwave'],
          zwave,
          settings,
        };
      }

      case 'oauth2': {
        const { shouldInstallOAuth2App } = await inquirer.prompt([
          {
            type: 'confirm',
            name: 'shouldInstallOAuth2App',
            message: 'Do you want to install homey-oauth2app?',
            default: true,
          },
        ]);

        if (shouldInstallOAuth2App) {
          await this.installOAuth2Library();
        }

        return {
          connectivity: ['cloud'],
        };
      }

      case 'ble': {
        return {
          connectivity: ['ble'],
        };
      }

      case 'lan': {
        const { createDiscovery } = await inquirer.prompt([
          {
            type: 'confirm',
            name: 'createDiscovery',
            default: false,
            message:
              'Do you want to create a Discovery strategy to find your device automatically in the LAN?',
          },
        ]);

        let discovery;

        if (createDiscovery) {
          discovery = await this.createDiscoveryStrategy();
        }

        return {
          platforms: ['local'],
          connectivity: ['lan'],
          discovery,
        };
      }

      case 'matter': {
        const { isBridgedDevice } = await inquirer.prompt([
          {
            type: 'confirm',
            name: 'isBridgedDevice',
            default: false,
            message: 'Is this a Matter device connected through a Matter bridge?',
          },
        ]);

        const driver = {
          platforms: ['local'],
          connectivity: ['matter'],
          matter: {},
        };

        if (isBridgedDevice) {
          const { deviceVendorId, deviceProductName } = await inquirer.prompt([
            {
              type: 'string',
              name: 'deviceVendorId',
              message: 'What is the Vendor ID of the bridged Matter device?',
              validate: (input) => {
                input = Number(input);

                if (Number.isNaN(input)) {
                  return 'Vendor ID must be a number';
                }

                // See spec 2.5.2, don't allow apps for test vendors
                // TODO: Maybe do allow test vendors, but don't allow test vendors to be published to the store?
                if (input < 0x0001 || input > 0xfff0) {
                  return 'Vendor ID must be between 0x0001 (1) and 0xfff0 (65520)';
                }

                return true;
              },
            },
            {
              type: 'string',
              name: 'deviceProductName',
              message: 'What is the product name of the bridged Matter device?',
              validate: (input) => {
                if (input.length === 0) {
                  return 'Product name cannot be empty';
                }

                if (input.length > 32) {
                  return 'Product name cannot be longer than 32 characters';
                }

                return true;
              },
            },
          ]);

          driver.matter.deviceVendorId = Number(deviceVendorId);
          driver.matter.deviceProductName = deviceProductName;
        }

        const { vendorId, productId } = await inquirer.prompt([
          {
            type: 'string',
            name: 'vendorId',
            message: `What is the Vendor ID of the Matter ${isBridgedDevice ? 'bridge' : 'device'}`,
            validate: (input) => {
              input = Number(input);

              if (Number.isNaN(input)) {
                return 'Vendor ID must be a number';
              }

              // See spec 2.5.2, don't allow apps for test vendors
              if (input < 0x0001 || input > 0xfff0) {
                return 'Vendor ID must be between 0x0001 (1) and 0xfff0 (65520)';
              }

              return true;
            },
          },
          {
            type: 'string',
            name: 'productId',
            message: `What is the product ID of the Matter ${isBridgedDevice ? 'bridge' : 'device'}?`,
            validate: (input) => {
              input = Number(input);

              if (Number.isNaN(input)) {
                return 'Vendor ID must be a number';
              }

              if (input < 0x0001 || input > 0xffff) {
                return 'Product ID must be between 0x0001 (1) and 0xffff (65535)';
              }

              return true;
            },
          },
        ]);

        driver.matter.vendorId = Number(vendorId);
        driver.matter.productId = Number(productId);

        return driver;
      }

      default: {
        return {
          connectivity: [],
        };
      }
    }
  }

  async installRfLibrary() {
    await NpmCommands.install(['homey-rfdriver'], { appPath: this.path });
  }

  async installZigbeeLibrary() {
    await NpmCommands.install(['homey-zigbeedriver'], { appPath: this.path });
  }

  async installZWaveLibrary() {
    await NpmCommands.install(['homey-zwavedriver'], { appPath: this.path });
  }

  async installOAuth2Library() {
    await NpmCommands.install(['homey-oauth2app'], { appPath: this.path });
  }

  async changeDriverCapabilities() {
    if (App.hasHomeyCompose({ appPath: this.path }) === false) {
      if (await this._askComposeMigration()) {
        await this.migrateToCompose();
      } else {
        throw new Error('This command requires Homey compose, run `homey app compose` to migrate!');
      }
    }

    const drivers = await this._getDrivers();

    const selectedDriverAnswer = await inquirer.prompt([
      {
        type: 'list',
        name: 'driverId',
        message: 'For which driver do you want to change the capabilities?',
        choices: () => {
          return drivers;
        },
      },
    ]);

    const driverJsonPath = path.join(
      this.path,
      'drivers',
      selectedDriverAnswer.driverId,
      'driver.compose.json',
    );

    let driverJson;
    try {
      driverJson = await readFileAsync(driverJsonPath, 'utf8');
      driverJson = JSON.parse(driverJson);
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw new Error(`Could not find a valid driver.compose JSON at \`${driverJsonPath}\``);
      }

      throw new Error(`Error in \`driver.compose.json.json\`:\n${err}`);
    }

    Log(`Current Driver capabilities: ${driverJson.capabilities}`);

    const capabilitesAnswers = await inquirer.prompt([
      {
        type: 'checkbox',
        name: 'capabilities',
        message: "What are your Driver's Capabilities?",
        choices: () => {
          const capabilities = HomeyLibDevice.getCapabilities();
          return Object.keys(capabilities)
            .sort((a, b) => {
              a = capabilities[a];
              b = capabilities[b];
              return a.title.en.localeCompare(b.title.en);
            })
            .map((capabilityId) => {
              const capability = capabilities[capabilityId];
              return {
                name: capability.title.en + colors.grey(` (${capabilityId})`),
                value: capabilityId,
              };
            });
        },
        default: driverJson.capabilities,
      },
    ]);

    // Since we've used the existing capabilities as a default and therefore
    // loaded them into the array,
    // we can just overwrite the capabilities array in the JSON
    driverJson.capabilities = capabilitesAnswers.capabilities;

    await writeFileAsync(driverJsonPath, JSON.stringify(driverJson, false, 2));

    Log.success(`Driver capabilities updated for \`${driverJson.id}\``);
  }

  async createDriverFlow() {
    if (App.hasHomeyCompose({ appPath: this.path }) === false) {
      // Note: this checks that we are in a valid homey app folder
      App.getManifest({ appPath: this.path });

      if (await this._askComposeMigration()) {
        await this.migrateToCompose();
      } else {
        throw new Error('This command requires Homey compose, run `homey app compose` to migrate!');
      }
    }

    const drivers = await this._getDrivers();

    const driverFlowAnswers = await inquirer.prompt([
      {
        type: 'list',
        name: 'driverId',
        message: 'For which driver do you want to create a Flow?',
        choices: () => {
          return drivers;
        },
      },
    ]);
    const chosenDriver = driverFlowAnswers.driverId;

    const flowJson = await this.createFlowJson();
    if (!flowJson) return;

    const flowPath = path.join(this.path, 'drivers', chosenDriver, 'driver.flow.compose.json');

    let driverFlowJson;
    try {
      driverFlowJson = await readFileAsync(flowPath, 'utf8');
      driverFlowJson = JSON.parse(driverFlowJson);
    } catch (err) {
      if (err.code === 'ENOENT') {
        driverFlowJson = {}; // File not found so init empty JSON
      } else {
        throw new Error(`Error in \`driver.flow.compose.json.\`:\n${err}`);
      }
    }

    // Check if the chosen flow type entry is available
    driverFlowJson[flowJson.type] = driverFlowJson[flowJson.type] || [];
    driverFlowJson[flowJson.type].push({ id: flowJson.id, ...flowJson.manifest });

    await writeFileAsync(flowPath, JSON.stringify(driverFlowJson, false, 2));

    Log.success(`Driver Flow created in \`${flowPath}\``);
  }

  async createFlowJson() {
    const { flowType } = await inquirer.prompt([
      {
        type: 'list',
        name: 'flowType',
        message: 'What is the type of your Flow card?',
        choices: [
          { name: 'Trigger (When)', value: 'triggers' },
          { name: 'Condition (And)', value: 'conditions' },
          { name: 'Action (Then)', value: 'actions' },
        ],
      },
    ]);

    const { flowTitle, flowHint } = await inquirer.prompt([
      {
        type: 'input',
        name: 'flowTitle',
        message: 'What is the title of your Flow Card?',
        validate: (input) => input.length > 0,
      },
      {
        type: 'input',
        name: 'flowHint',
        message: 'What is the hint for your Flow Card? (optional)',
      },
    ]);

    const { flowId } = await inquirer.prompt([
      {
        type: 'input',
        name: 'flowId',
        message: "What is your Flow Card's ID?",
        default: () => {
          let name = flowTitle;
          name = name.toLowerCase();
          name = name.replace(/ /g, '-');
          name = name.replace(INVALID_CHARACTERS, '');
          return name;
        },
        validate: (input) => {
          if (input.match(INVALID_CHARACTERS)) {
            throw new Error(
              'Invalid characters: only use letters, numbers, minus (-) and underscore (_)',
            );
          }

          // Check if the flow entry already exists in the .homeycompose/flow folder
          if (
            fs.existsSync(path.join(this.path, '.homeycompose', 'flow', flowType, `${input}.json`))
          ) {
            throw new Error('Flow already exists!');
          }

          return true;
        },
      },
    ]);

    const flowArguments = await App._questionFlowArguments();

    const flowTokens = flowType === 'triggers' ? await App._questionFlowTokens() : [];

    const { confirm } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'confirm',
        message: 'Seems good?',
        default: true,
      },
    ]);

    if (!confirm) return undefined;

    const flowManifest = {
      title: { en: flowTitle },
    };

    if (flowHint) {
      flowManifest.hint = { en: flowHint };
    }

    if (flowArguments.length) {
      flowManifest.args = flowArguments;
    }

    if (flowTokens.length) {
      flowManifest.tokens = flowTokens;
    }

    return {
      id: flowId,
      type: flowType,
      manifest: flowManifest,
    };
  }

  static async _questionFlowArguments() {
    const flowCardArguments = [];

    let { addArgument } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'addArgument',
        message: 'Do you want to use arguments for this Flow Card?',
        default: false,
      },
    ]);

    while (addArgument) {
      // Create an empty object
      const flowCardArgument = {};

      const { argumentType, argumentName } = await inquirer.prompt([
        {
          type: 'list',
          name: 'argumentType',
          message: 'What is the type of the argument?',
          choices: [
            { name: 'Text', value: 'text' },
            { name: 'Number', value: 'number' },
            { name: 'Autocomplete', value: 'autocomplete' },
            { name: 'Range', value: 'range' },
            { name: 'Date', value: 'date' },
            { name: 'Time', value: 'time' },
            { name: 'Dropdown', value: 'dropdown' },
            { name: 'Multiselect', value: 'multiselect' },
            { name: 'Color', value: 'color' },
            { name: 'Droptoken', value: 'droptoken' },
          ],
        },
        {
          type: 'input',
          name: 'argumentName',
          message: 'What is the name of your argument?',
          validate: async (input) => {
            if (input.match(INVALID_CHARACTERS)) {
              throw new Error(
                'Invalid characters: only use letters, numbers, minus (-) and underscore (_)',
              );
            }

            return true;
          },
        },
      ]);

      flowCardArgument.type = argumentType;
      flowCardArgument.name = argumentName;

      if (
        ['text', 'autocomplete', 'number', 'date', 'time', 'device'].includes(flowCardArgument.type)
      ) {
        const { argumentPlaceholder } = await inquirer.prompt([
          {
            type: 'input',
            name: 'argumentPlaceholder',
            message: 'Enter the placeholder for the argument',
            validate: (input) => input.length > 0,
          },
        ]);

        flowCardArgument.placeholder = { en: argumentPlaceholder };
      }

      if (['number', 'range'].includes(flowCardArgument.type)) {
        const { argumentMin, argumentMax, argumentStep } = await inquirer.prompt([
          {
            type: 'input',
            name: 'argumentMin',
            message: 'What is the minimum value?',
            default: 0,
            validate: (input) => !Number.isNaN(Number(input)),
          },
          {
            type: 'input',
            name: 'argumentMax',
            message: 'What is the maximum value?',
            default: 100,
            validate: (input) => !Number.isNaN(Number(input)),
          },
          {
            type: 'input',
            name: 'argumentStep',
            message: 'What is the step size?',
            default: 1,
            validate: (input) => !Number.isNaN(Number(input)),
          },
        ]);

        flowCardArgument.min = Number(argumentMin);
        flowCardArgument.max = Number(argumentMax);
        flowCardArgument.step = Number(argumentStep);
      }

      if (flowCardArgument.type === 'dropdown') {
        let { confirmDropdownValues } = await inquirer.prompt([
          {
            type: 'confirm',
            name: 'confirmDropdownValues',
            message: 'Do you want to add values to the dropdown?',
            default: false,
          },
        ]);

        const dropdownValues = [];

        while (confirmDropdownValues) {
          const { title } = await inquirer.prompt([
            {
              type: 'input',
              name: 'title',
              message: 'What is the title of the value?',
              validate: (input) => input.length > 0,
            },
          ]);
          const { id } = await inquirer.prompt([
            {
              type: 'input',
              name: 'id',
              message: 'What is the ID of the value?',
              default: () => {
                let name = title;
                name = name.toLowerCase();
                name = name.replace(/ /g, '-');
                name = name.replace(INVALID_CHARACTERS, '');
                return name;
              },
              validate: (input) => input.length > 0,
            },
          ]);

          dropdownValues.push({ id, label: { en: title } });

          const { confirmMoreDropdownValues } = await inquirer.prompt([
            {
              type: 'confirm',
              name: 'confirmMoreDropdownValues',
              message: 'Add another value to the dropdown?',
              default: false,
            },
          ]);

          confirmDropdownValues = confirmMoreDropdownValues;
        }

        flowCardArgument.values = dropdownValues;
      }

      const { addAnotherArgument } = await inquirer.prompt([
        {
          type: 'confirm',
          name: 'addAnotherArgument',
          message: 'Add another argument?',
          default: false,
        },
      ]);
      flowCardArguments.push(flowCardArgument);

      addArgument = addAnotherArgument;
    }

    return flowCardArguments;
  }

  static async _questionFlowTokens() {
    const flowTokens = [];

    let { addToken } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'addToken',
        message: 'Do you want to use tokens for this Flow Card?',
        default: false,
      },
    ]);

    while (addToken) {
      const { tokenTitle, tokenExample } = await inquirer.prompt([
        {
          type: 'input',
          name: 'tokenTitle',
          message: 'Enter the user title of your token',
          validate: (input) => input.length > 0,
        },
        {
          type: 'input',
          name: 'tokenExample',
          message: 'Give a brief example of what your token can provide',
          validate: (input) => input.length > 0,
        },
      ]);

      const { tokenType, tokenName } = await inquirer.prompt([
        {
          type: 'list',
          name: 'tokenType',
          message: 'What is the type of your token?',
          choices: [
            { name: 'Text', value: 'string' },
            { name: 'Number', value: 'number' },
            { name: 'Boolean', value: 'boolean' },
            { name: 'Image', value: 'image' },
          ],
        },
        {
          type: 'input',
          name: 'tokenName',
          message: "What is your token's ID?",
          default: () => {
            let name = tokenTitle;
            name = name.toLowerCase();
            name = name.replace(/ /g, '-');
            name = name.replace(INVALID_CHARACTERS, '');
            return name;
          },
          validate: async (input) => {
            if (input.match(INVALID_CHARACTERS)) {
              throw new Error(
                'Invalid characters: only use letters, numbers, minus (-) and underscore (_)',
              );
            }

            return true;
          },
        },
      ]);

      flowTokens.push({
        type: tokenType,
        name: tokenName,
        title: { en: tokenTitle },
        example: { en: tokenExample },
      });

      const { addAnotherToken } = await inquirer.prompt([
        {
          type: 'confirm',
          name: 'addAnotherToken',
          message: 'Add more tokens?',
          default: false,
        },
      ]);

      addToken = addAnotherToken;
    }

    return flowTokens;
  }

  async createFlow() {
    if (App.hasHomeyCompose({ appPath: this.path }) === false) {
      // Note: this checks that we are in a valid homey app folder
      App.getManifest({ appPath: this.path });

      if (await this._askComposeMigration()) {
        await this.migrateToCompose();
      } else {
        throw new Error('This command requires Homey compose, run `homey app compose` to migrate!');
      }
    }

    const flowJson = await this.createFlowJson();
    if (!flowJson) return;

    const flowFolder = path.join(this.path, '.homeycompose', 'flow');
    const flowPath = path.join(this.path, '.homeycompose', 'flow', flowJson.type);

    // Check if the folder already exists, if not create it
    if (fs.existsSync(flowFolder) === false) await mkdirAsync(flowFolder);
    if (fs.existsSync(flowPath) === false) await mkdirAsync(flowPath);

    await writeFileAsync(
      path.join(flowPath, `${flowJson.id}.json`),
      JSON.stringify(flowJson.manifest, false, 2),
    );

    Log.success(`Flow created in \`${flowPath}\``);
  }

  async createFirmwareUpdate({ driverPath, firmwareFiles } = {}) {
    if (App.hasHomeyCompose({ appPath: this.path }) === false) {
      // Note: this checks that we are in a valid homey app folder
      App.getManifest({ appPath: this.path });

      if (await this._askComposeMigration()) {
        await this.migrateToCompose();
      } else {
        throw new Error('This command requires Homey compose, run `homey app compose` to migrate!');
      }
    }

    // Load driver
    if (!driverPath) {
      throw new Error('A driver path is required. Use --driver to specify the path to the driver.');
    }

    driverPath = path.isAbsolute(driverPath) ? driverPath : path.resolve(this.path, driverPath);
    const selectedDriverId = path.basename(driverPath);

    const driverJsonPath = path.join(driverPath, 'driver.compose.json');
    let driverJson;
    try {
      const driverJsonString = await readFileAsync(driverJsonPath, 'utf8');
      driverJson = JSON.parse(driverJsonString);
    } catch (err) {
      throw new Error(`Failed to load driver from \`${driverJsonPath}\`: ${err.message}`);
    }

    const isZigbeeDriver =
      driverJson.zigbee && typeof driverJson.zigbee === 'object' && driverJson.zigbee !== null;
    const isZwaveDriver =
      driverJson.zwave && typeof driverJson.zwave === 'object' && driverJson.zwave !== null;

    if (!isZigbeeDriver && !isZwaveDriver) {
      throw new Error(
        `Driver \`${selectedDriverId}\` is not a Zigbee or Z-Wave driver. Firmware updates are only supported for Zigbee or Z-Wave drivers.`,
      );
    }

    // Dynamic import required: CJS cannot require() an ESM (.mjs) module
    const { default: DeviceFirmwareUpdatesHelper } =
      await import('./DeviceFirmwareUpdatesHelper.mjs');

    // Validate firmware files
    if (!firmwareFiles || firmwareFiles.length === 0) {
      throw new Error(
        'At least one firmware file path is required. Use --firmware to specify the path to the firmware file.',
      );
    }
    for (const firmwareFile of firmwareFiles) {
      await DeviceFirmwareUpdatesHelper.validateFirmwareFile({ firmwareFile, isZigbeeDriver });
    }

    // Collect changelog and version constraints
    const { changelog, requireSpecificVersion } =
      await DeviceFirmwareUpdatesHelper.collectChangelog();

    // Collect per-update Z-Wave constraints
    let applicableTo;
    if (requireSpecificVersion && isZwaveDriver) {
      applicableTo = await DeviceFirmwareUpdatesHelper.collectZwaveApplicableTo();
    }

    // Collect device targeting (once per update)
    let device;
    if (isZigbeeDriver) {
      device = await DeviceFirmwareUpdatesHelper.collectZigbeeDevice({ driverJson });
    } else if (isZwaveDriver) {
      device = await DeviceFirmwareUpdatesHelper.collectZwaveDevice({ driverJson });
    }

    // Collect Z-Wave version (once per update)
    let zwaveVersion;
    if (isZwaveDriver) {
      zwaveVersion = await DeviceFirmwareUpdatesHelper.collectZwaveVersion();
    }

    const files = [];
    for (const firmwareFile of firmwareFiles) {
      if (isZwaveDriver) {
        Log.info(`\nEntering details for: ${path.basename(firmwareFile)}`);
      }
      await DeviceFirmwareUpdatesHelper.copyFirmwareFile({
        firmwarePath: firmwareFile,
        appPath: this.path,
        selectedDriverId,
      });

      let fileEntry;
      if (isZigbeeDriver) {
        // Collect per-file Zigbee version constraints
        let minFileVersion;
        let maxFileVersion;
        if (requireSpecificVersion) {
          ({ minFileVersion, maxFileVersion } =
            await DeviceFirmwareUpdatesHelper.collectZigbeeVersionConstraints());
        }
        fileEntry = await DeviceFirmwareUpdatesHelper.collectZigbeeFileMetadata({
          firmwarePath: firmwareFile,
          minFileVersion,
          maxFileVersion,
        });
      } else {
        fileEntry = await DeviceFirmwareUpdatesHelper.collectZwaveFileMetadata({
          firmwarePath: firmwareFile,
        });
      }
      files.push(fileEntry);
    }

    // Build update JSON
    const updateJson = {
      changelog: { en: changelog },
      device,
      files,
    };

    if (isZwaveDriver) {
      updateJson.version = zwaveVersion;
      updateJson.applicableTo = applicableTo;
    }

    // Write to driver.firmware.compose.json
    const updatesFilePath = path.join(
      this.path,
      'drivers',
      selectedDriverId,
      'driver.firmware.compose.json',
    );

    const isNewFile = !fs.existsSync(updatesFilePath);
    const firmwareUpdatesJson = await DeviceFirmwareUpdatesHelper.readFirmwareUpdatesJson({
      updatesFilePath,
    });

    if (isNewFile) {
      const { wakeUpInstruction } = await DeviceFirmwareUpdatesHelper.collectSleepMode();
      if (wakeUpInstruction) {
        firmwareUpdatesJson.wakeInstruction = { en: wakeUpInstruction };
      }
    }

    firmwareUpdatesJson.updates.push(updateJson);
    await DeviceFirmwareUpdatesHelper.writeFirmwareUpdatesJson({
      updatesFilePath,
      firmwareUpdatesJson,
    });

    Log.success(`Firmware update created in \`${updatesFilePath}\``);
  }

  async createWidget() {
    if (App.hasHomeyCompose({ appPath: this.path }) === false) {
      // Note: this checks that we are in a valid homey app folder
      App.getManifest({ appPath: this.path });

      if (await this._askComposeMigration()) {
        await this.migrateToCompose();
      } else {
        throw new Error('This command requires Homey compose, run `homey app compose` to migrate!');
      }
    }

    const { widgetName } = await inquirer.prompt([
      {
        type: 'input',
        name: 'widgetName',
        message: "What is your Widget's Name?",
        validate: (input) => input.length > 0,
      },
    ]);

    const { widgetId } = await inquirer.prompt([
      {
        type: 'input',
        name: 'widgetId',
        message: "What is your Widget's ID?",
        default: () => {
          let name = widgetName;
          name = name.toLowerCase();
          name = name.replace(/ /g, '-');
          name = name.replace(INVALID_CHARACTERS, '');
          return name;
        },
        validate: (input) => {
          if (input.match(INVALID_CHARACTERS)) {
            throw new Error(
              'Invalid characters: only use letters, numbers, minus (-) and underscore (_)',
            );
          }

          if (fs.existsSync(path.join(this.path, 'widgets', input))) {
            throw new Error('Widget directory already exists!');
          }

          return true;
        },
      },
    ]);

    const { confirm } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'confirm',
        message: 'Seems good?',
      },
    ]);

    if (!confirm) return;

    const widgetPath = path.join(this.path, 'widgets', widgetId);
    await this.copyWidgetTemplate(widgetPath, widgetName);

    Log.success(`Widget created in \`${widgetPath}\``);
  }

  async copyWidgetTemplate(widgetPath, widgetName) {
    await fse.ensureDir(widgetPath);

    const widgetJson = {
      name: { en: widgetName },
      height: 188,
      settings: [],
      api: {
        getSomething: {
          method: 'GET',
          path: '/',
        },
        addSomething: {
          method: 'POST',
          path: '/',
        },
        updateSomething: {
          method: 'PUT',
          path: '/:id',
        },
        deleteSomething: {
          method: 'DELETE',
          path: '/:id',
        },
      },
    };

    await writeFileAsync(
      path.join(widgetPath, 'widget.compose.json'),
      JSON.stringify(widgetJson, false, 2),
    );

    const { templateExtension, targetExtension } = this.getAppExtensions();
    const templatePath = path.join(__dirname, '..', 'assets', 'templates', 'app', 'widgets');
    await fse.ensureDir(path.join(widgetPath, 'public'));
    await copyFileAsync(
      path.join(templatePath, 'public/index.html'),
      path.join(widgetPath, 'public/index.html'),
    );
    await copyFileAsync(
      path.join(templatePath, 'public/homey-logo.png'),
      path.join(widgetPath, 'public/homey-logo.png'),
    );
    await copyFileAsync(
      path.join(templatePath, `api${templateExtension}`),
      path.join(widgetPath, `api${targetExtension}`),
    );
    await copyFileAsync(
      path.join(templatePath, 'preview-dark.png'),
      path.join(widgetPath, 'preview-dark.png'),
    );
    await copyFileAsync(
      path.join(templatePath, 'preview-light.png'),
      path.join(widgetPath, 'preview-light.png'),
    );
  }

  async createDiscoveryStrategy() {
    if (App.hasHomeyCompose({ appPath: this.path }) === false) {
      // Note: this checks that we are in a valid homey app folder
      App.getManifest({ appPath: this.path });

      if (await this._askComposeMigration()) {
        await this.migrateToCompose();
      } else {
        throw new Error('This command requires Homey compose, run `homey app compose` to migrate!');
      }
    }

    const discoveryPath = path.join(this.path, '.homeycompose', 'discovery');
    const discoveryBase = await inquirer.prompt([
      {
        type: 'input',
        name: 'title',
        message: 'What is your Discovery strategy ID?',
        validate: async (input) => {
          input.replace(INVALID_CHARACTERS, '');

          if (await fse.exists(path.join(discoveryPath, `${input}.json`))) {
            throw new Error('Discovery strategy already exists!');
          }

          return true;
        },
      },
      {
        type: 'list',
        name: 'type',
        message: 'What is the type of your Discovery strategy?',
        choices: () => {
          return [
            {
              name: 'mDNS-SD',
              value: 'mdns-sd',
            },
            {
              name: 'SSDP',
              value: 'ssdp',
            },
            {
              name: 'MAC Address range',
              value: 'mac',
            },
          ];
        },
      },
    ]);

    // Create new questions based on the Discovery type selected
    let discoveryJson;
    let answers;

    // All added MAC addresses from the addMacAddress recursive function
    // will be stored in this array.
    const macAddresses = [];

    // Recursive function to input, parse and store MAC addresses.
    async function addMacAddress() {
      answers = await inquirer.prompt([
        {
          type: 'input',
          name: 'mac',
          message: 'Enter a full MAC address or the first three bytes',
          validate: async (input) => {
            if (
              input.length === 17 &&
              input.search(/^([0-9A-Fa-f]{2}[:-]){5}([0-9A-Fa-f]{2})$/) === 0
            )
              return true;
            if (
              input.length === 8 &&
              input.search(/^([0-9A-Fa-f]{2}[:-]){2}([0-9A-Fa-f]{2})$/) === 0
            )
              return true;

            return false;
          },
        },
        {
          type: 'confirm',
          name: 'more',
          message: 'Add more MAC addresses?',
          default: false,
        },
      ]);

      // Parse and store the address
      macAddresses.push(Util.parseMacToDecArray(answers.mac));

      // If the user wants to add more addresses, call this function again.
      if (answers.more) {
        await addMacAddress();
      }
    }

    switch (discoveryBase.type) {
      case 'mdns-sd':
        answers = await inquirer.prompt([
          {
            type: 'input',
            name: 'name',
            message: 'What is the name of the mDNS query?',
            validate: (input) => {
              return input.length > 0;
            },
          },
          {
            type: 'list',
            name: 'protocol',
            message: 'What is the protocol of your mDNS query?',
            choices: ['tcp', 'udp'],
          },
          {
            type: 'input',
            name: 'id',
            message:
              "What is the identifier to identify the device? For example, 'name' or 'txt.id'",
            validate: (input) => {
              return input.length > 0;
            },
          },
        ]);

        if (!answers.id.startsWith('{{') && !answers.id.endsWith('}}')) {
          answers.id = `{{${answers.id}}}`;
        }

        discoveryJson = {
          type: 'mdns-sd',
          'mdns-sd': {
            name: answers.name,
            protocol: answers.protocol,
          },
          id: answers.id,
        };

        break;
      case 'ssdp':
        answers = await inquirer.prompt([
          {
            type: 'input',
            name: 'search',
            message: 'What is the search scheme?',
            validate: (input) => {
              return input.length > 0;
            },
          },
          {
            type: 'input',
            name: 'id',
            message:
              "What is the identifier to identify the device? For example, 'name' or 'headers.usn'",
            validate: (input) => {
              if (input.match(INVALID_CHARACTERS)) {
                throw new Error(
                  'Invalid characters: only use letters, numbers, minus (-) and underscore (_)',
                );
              }
              return true;
            },
          },
        ]);

        discoveryJson = {
          type: 'ssdp',
          ssdp: {
            name: answers.name,
            search: answers.search,
          },
          id: `{{${answers.id}}}`,
        };

        break;
      case 'mac': {
        await addMacAddress();

        if (macAddresses.length < 1) return;

        discoveryJson = {
          type: 'mac',
          mac: {
            manufacturer: macAddresses,
          },
        };

        break;
      }
      default: {
        break;
      }
    }

    const confirmCreate = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'confirm',
        message: 'Seems good?',
        default: true,
      },
    ]);

    if (!confirmCreate.confirm) return;

    // Check if the folder already exists, if not create it
    if (!(await fse.exists(discoveryPath))) await mkdirAsync(discoveryPath);

    await writeFileAsync(
      path.join(discoveryPath, `${discoveryBase.title}.json`),
      JSON.stringify(discoveryJson, false, 2),
    );

    Log.success(`Discovery strategy created in \`${discoveryPath}\``);

    return discoveryBase.title;
  }

  static async create({ appPath: cwd, answers: givenAnswers }) {
    const stat = await statAsync(cwd);
    if (!stat.isDirectory()) {
      throw new Error('Invalid path, must be a directory');
    }

    const answers = {
      ...givenAnswers,
      typescript: givenAnswers['programming-language'] === 'typescript',
    };

    const appPath = path.join(cwd, answers.id);
    // Create the app folder (and fail if it already exists)
    await mkdirAsync(appPath);

    // Create package.json first so we can use NpmCommands
    const packageJson = {
      name: answers.id,
      version: '1.0.0',
      main: 'app.js',
      scripts: {
        build: undefined,
        lint: answers.eslint ? 'eslint --ext .js,.ts --ignore-path .gitignore .' : undefined,
      },
    };

    if (answers.typescript) {
      delete packageJson.main;
      packageJson.scripts.build = 'tsc';
      packageJson.type = 'module';
    }

    await writeFileAsync(path.join(appPath, 'package.json'), JSON.stringify(packageJson, false, 2));

    const appJson = {
      id: answers.id,
      version: '1.0.0',
      compatibility: '>=12.4.0',
      sdk: 3,
      runtime: 'nodejs',
      platforms: answers.platforms,
      name: { en: answers.appName },
      description: { en: answers.appDescription },
      category: [answers.category],
      permissions: [],
      images: {
        small: '/assets/images/small.png',
        large: '/assets/images/large.png',
        xlarge: '/assets/images/xlarge.png',
      },
    };

    try {
      const profile = await AthomApi.getProfile();
      appJson.author = {
        name: `${profile.firstname} ${profile.lastname}`,
        email: profile.email,
      };
    } catch (err) {}

    // make dirs
    const dirs = ['locales', 'drivers', 'assets', path.join('assets', 'images')];
    for (let i = 0; i < dirs.length; i++) {
      const dir = dirs[i];
      try {
        await mkdirAsync(path.join(appPath, dir));
      } catch (err) {
        Log(err);
      }
    }

    await HomeyCompose.createComposeDirectories({ appPath });

    if (answers.typescript) {
      // eslint-config-athom currently relies on tooling that isn't compatible with TypeScript 7 yet.
      // As a workaround, install TypeScript 6 under the `typescript` package name for ESLint,
      // and also install the latest TypeScript under an alias for running `tsc`.
      if (answers.eslint) {
        await NpmCommands.installDev(
          ['typescript@npm:@typescript/typescript6', '@typescript/native@npm:typescript'],
          { appPath },
        );
      } else {
        await NpmCommands.installDev(['typescript'], { appPath });
      }
    }

    if (answers.eslint) {
      await NpmCommands.installDev(['eslint@~8.57.1', 'eslint-config-athom@~4.0.2'], { appPath });

      const eslintConfig = {
        extends: 'athom/homey-app',
      };
      await writeFileAsync(
        path.join(appPath, '.eslintrc.json'),
        JSON.stringify(eslintConfig, false, 2),
      );
    }

    if (answers['github-workflows']) {
      await App.addGitHubWorkflows({ appPath });
    }

    await writeFileAsync(
      path.join(appPath, '.homeycompose', 'app.json'),
      JSON.stringify(appJson, false, 2),
    );

    await writeFileAsync(path.join(appPath, 'locales', 'en.json'), JSON.stringify({}, false, 2));
    await writeFileAsync(path.join(appPath, 'README.txt'), `${appJson.description.en}\n`);

    // i18n pre-support
    // TODO check if this works after creating i18n inquirer stuff
    if (appJson.description.nl) {
      await writeFileAsync(path.join(appPath, 'README.nl.txt'), `${appJson.description.nl}\n`);
    }

    // copy files
    const templatePath = path.join(__dirname, '..', 'assets', 'templates', 'app');
    const files = [path.join('assets', 'icon.svg')];

    // eslint-disable-next-line no-constant-condition
    if (false) {
      // Add question.
      await copyFileAsync(path.join(templatePath, 'app.mjs'), path.join(appPath, 'app.js'));
    } else {
      files.push(answers.typescript ? 'app.ts' : packageJson.main);
    }

    if (answers.license) {
      files.push('LICENSE');
      files.push('CODE_OF_CONDUCT.md');
      files.push('CONTRIBUTING.md');
    }

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      try {
        await copyFileAsync(path.join(templatePath, file), path.join(appPath, file));
      } catch (err) {
        Log(err);
      }
    }

    await App.addTypes({ appPath, useTs: answers.typescript });

    const gitIgnore = `/env.json
/node_modules/
/.homeybuild/`;

    await writeFileAsync(path.join(appPath, '.gitignore'), gitIgnore.toString());
    await writeFileAsync(
      path.join(appPath, '.homeychangelog.json'),
      JSON.stringify(
        {
          [appJson.version]: {
            en: 'First version!',
          },
        },
        false,
        2,
      ),
    );

    return appPath;
  }

  skipFolderForOpenAI(file) {
    return file === 'locales' || file === 'node_modules' || file === '.homeybuild';
  }

  async translateWithOpenAI({
    languages = [],
    apiKey = process.env.OPENAI_API_KEY,
    model = 'gpt-4o',
    file = null,
  }) {
    // Validate languages
    if (languages.includes('en')) {
      throw new Error('You cannot translate to English, as it is the default language.');
    }

    // Validate API Key
    if (!apiKey) {
      throw new Error(`Missing OPENAI_API_KEY in the environment variables. Try running 'OPENAI_API_KEY="..." homey app translate'.

You can create an API Key on https://platform.openai.com/api-keys.`);
    }

    // Create OpenAI instance
    const openai = new OpenAI({ apiKey });
    const pqueue = new PQueue({ concurrency: 10 });

    // Find & translate all .json files recursively
    const jsonFiles = new Set();

    if (file) {
      if (!file.endsWith('.json')) {
        throw new Error('--file only supports a .json file.');
      }

      jsonFiles.add(file);
    } else {
      if (App.hasHomeyCompose({ appPath: this.path })) {
        jsonFiles.add(path.join(this.path, '.homeycompose', 'app.json'));
      } else {
        jsonFiles.add(path.join(this.path, 'app.json'));
      }

      const walkSync = async (dir) => {
        const files = await fs.promises.readdir(dir);
        await Promise.all(
          files.map(async (file) => {
            const filePath = `${dir}/${file}`;
            const fileStats = await fs.promises.stat(filePath);

            if (fileStats.isDirectory()) {
              if (this.skipFolderForOpenAI(file)) {
                return;
              }

              await walkSync(filePath);
            }

            if (dir === this.path) {
              // Skip root directory files
              return;
            }

            if (fileStats.isFile() && filePath.endsWith('.json')) {
              if (file.startsWith('.')) return;

              jsonFiles.add(path.normalize(filePath));
            }
          }),
        );
      };

      await walkSync(this.path);
    }

    Log(`Found ${jsonFiles.size} JSON files to translate...`);

    await Promise.all(
      [...jsonFiles].map(async (file) => {
        return pqueue.add(async () => {
          try {
            const content = await fs.promises.readFile(file, 'utf8');

            const chatResult = await openai.chat.completions.create({
              model,
              messages: [
                {
                  role: 'user',
                  content: `
This JSON structure may or may note have JSON Objects with "en", "nl", etc. as keys. We call them translation objects.
Your job is to translate these to the following languages: ${languages.join(', ')}
These are your constraints:
— Only translate objects where an "en" property is present. Use "en" as the base translation.
— Don't overwrite a key if one of these already exists. For example "nl".
— Never translate IDs between [[ and ]].
— Tone of voice: casual, friendly, helpful.
— Always return the original file exactly as submitted. The only changes may be newly added languages.
— Only output the new JSON file. No text. Don't format it as JSON. Don't output === START FILE ===.

=== START FILE ===
${content}`,
                },
              ],
            });

            await fs.promises.writeFile(
              file,
              JSON.stringify(JSON.parse(chatResult.choices[0].message.content), false, 2),
            );

            Log(`✅ Translated ${file}`);
          } catch (err) {
            Log(`❌ Error translating ${file}`);
            Log(err);
          }
        });
      }),
    );

    if (file) return;

    // Translate /locales/en.json to /locales/{language}.json
    const enLocalePath = path.join(this.path, 'locales', 'en.json');
    const enLocalePathExists = !!(await fs.promises.stat(enLocalePath).catch(() => null));
    if (enLocalePathExists) {
      const enLocale = await fs.promises.readFile(enLocalePath, 'utf8');

      await Promise.all(
        Object.values(languages).map(async (language) => {
          return pqueue.add(async () => {
            const translatedLocalePath = path.join(this.path, 'locales', `${language}.json`);

            try {
              const translationExists = !!(await fs.promises
                .stat(translatedLocalePath)
                .catch(() => null));
              if (translationExists) return;

              const chatResult = await openai.chat.completions.create({
                model,
                messages: [
                  {
                    role: 'user',
                    content: `
      This JSON structure is a translation file for a Homey App.
      Your job is to translate this file to the following language: ${language}
      These are your constraints:
      — Tone of voice: casual, friendly, helpful.
      — Only change the values that are strings. Never add, remove or change keys.
      — Only output the new JSON file. No text. Don't format it as JSON. Don't output === START FILE ===.

      === START FILE ===
      ${enLocale}`,
                  },
                ],
              });
              await fs.promises.writeFile(
                translatedLocalePath,
                JSON.stringify(JSON.parse(chatResult.choices[0].message.content), false, 2),
              );
              Log(`✅ Translated ${translatedLocalePath}`);
            } catch (err) {
              Log(`❌ Error translating ${translatedLocalePath}`);
              Log(err);
            }
          });
        }),
      );
    }

    // Translate README.txt
    const readme = await fs.promises.readFile(path.join(this.path, 'README.txt'), 'utf8');
    await Promise.all(
      Object.values(languages).map(async (language) => {
        return pqueue.add(async () => {
          const translatedReadmePath = path.join(this.path, `README.${language}.txt`);

          try {
            const translationExists = !!(await fs.promises
              .stat(translatedReadmePath)
              .catch(() => null));
            if (translationExists) return;

            const chatResult = await openai.chat.completions.create({
              model,
              messages: [
                {
                  role: 'user',
                  content: `       
This text is a description of an integration published on the Homey App Store.
Your job is to translate this text to the following language: ${language}
These are your constraints:
— Tone of voice: casual, friendly, helpful.
— Only output the new text. No other words. Don't format it. Don't output === START FILE ===.

=== START FILE ===
${readme}`,
                },
              ],
            });

            await fs.promises.writeFile(
              translatedReadmePath,
              chatResult.choices[0].message.content,
            );
            Log(`✅ Translated ${translatedReadmePath}`);
          } catch (err) {
            Log(`❌ Error translating ${translatedReadmePath}`);
            Log(err);
          }
        });
      }),
    );
  }

  static async addTypes({ appPath, useTs }) {
    const tsConfigJson = {
      compilerOptions: {
        allowJs: true,
        outDir: '.homeybuild/',
      },
    };

    if (useTs) {
      await NpmCommands.installDev(
        ['@types/homey@npm:homey-apps-sdk-v3-types', '@types/node', '@tsconfig/node16'],
        { appPath },
      );

      tsConfigJson.extends = '@tsconfig/node16/tsconfig.json';
    } else {
      await NpmCommands.installDev(['@types/homey@npm:homey-apps-sdk-v3-types'], { appPath });
    }

    await writeFileAsync(
      path.join(appPath, 'tsconfig.json'),
      JSON.stringify(tsConfigJson, false, 2),
    );
  }

  static async addGitHubWorkflows({ appPath }) {
    const workflowsPath = path.join(
      __dirname,
      '..',
      'assets',
      'templates',
      'app',
      '.github',
      'workflows',
    );
    const targetPath = path.join(appPath, '.github', 'workflows');
    const workflows = ['homey-app-publish.yml', 'homey-app-validate.yml', 'homey-app-version.yml'];
    await fse.ensureDir(targetPath);
    for (const file of workflows) {
      await copyFileAsync(path.join(workflowsPath, file), path.join(targetPath, file));
    }
    Log.success(`Added GitHub Workflows: ${workflows.join(', ')}.`);
    Log.info(
      'Save your developer token from https://tools.developer.homey.app/me as the HOMEY_DEVELOPER_TOKEN repository secret. Existing HOMEY_PAT secrets also work.',
    );
  }

  static hasHomeyCompose({ appPath }) {
    const hasComposeFolder = fs.existsSync(path.join(appPath, '.homeycompose'));

    if (
      hasComposeFolder &&
      !this.__warnedAboutMissingHomeyComposeManifest &&
      !fs.existsSync(path.join(appPath, '.homeycompose/app.json'))
    ) {
      Log.warning('Warning: Could not find a Homey Compose app.json manifest!');
      Log.warning('Using app.json in the root of your app is supported for now,');
      Log.warning('but it is recommended to move your manifest to .homeycompose/app.json');
      this.__warnedAboutMissingHomeyComposeManifest = true;
    }

    return hasComposeFolder;
  }

  static getSourceManifest({ appPath, allowMissing = false }) {
    const source = HomeyCompose.resolveManifestSource(appPath);
    if (allowMissing && !fs.existsSync(source.manifestPath)) return null;

    try {
      const manifest = App.#readManifest(source);
      return { manifest, ...source };
    } catch (error) {
      // Only project inputs are editable. A staged manifest may already be gone.
      error.sourceFile = source.manifestPath;
      throw error;
    }
  }

  static async getSourceName({ appPath, manifest }) {
    const { name } = manifest;
    if (typeof name === 'string') return name;
    if (name?.en) return name.en;

    // Compose can supply the name before a generated manifest exists.
    const localePath = path.join(appPath, '.homeycompose', 'locales', 'en.json');
    try {
      const locale = await fse.readJson(localePath);
      return locale.$app?.name;
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
  }

  static getManifest({ appPath }) {
    return App.#readManifest({ manifestPath: path.join(appPath, 'app.json') });
  }

  static getComposeManifest({ appPath }) {
    return App.#readManifest({
      manifestPath: path.join(appPath, '.homeycompose', 'app.json'),
      isCompose: true,
    });
  }

  static #readManifest({ manifestPath, isCompose = false }, bytes) {
    const context = `Could not find a valid Homey App at '${manifestPath}':`;
    let manifest;

    try {
      const contents = bytes ?? fs.readFileSync(manifestPath);
      manifest = JSON.parse(contents.toString('utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new Error(`${context}\n${error.message}`, { cause: error });
    }

    // Compose can supply the app name through $app.name in locale files.
    const required = ['id', 'version', 'compatibility'];
    if (!isCompose) {
      required.push('name');
    }

    const missing = required.filter((key) => {
      return manifest == null || !Object.hasOwn(manifest, key);
    });

    if (missing.length > 0) {
      const error = new Error(
        `${context}\nFound 'app.json' file does not contain the required properties: ${missing.join(', ')}.`,
      );
      error.missingProperties = missing;
      throw error;
    }

    return manifest;
  }

  async installDependencies() {
    await exec('npm install');

    Log.success('Installed dependencies');
    await this.listDependencies();
  }

  async addDependencies({ dependencies, dev = false }) {
    const command = dev ? 'npm install -D' : 'npm install';
    await exec(`${command} ${dependencies.join(' ')}`);

    let successMessage = 'Added packages';
    if (dev) successMessage += ' for development';
    Log.success(successMessage);
    await this.listDependencies();
  }

  async removeDependencies({ dependencies, dev = false }) {
    const command = dev ? 'npm uninstall -D' : 'npm uninstall';
    await exec(`${command} ${dependencies.join(' ')}`);

    let successMessage = 'Removed packages';
    if (dev) successMessage += ' for development';
    Log.success(successMessage);
    await this.listDependencies();
  }

  async listDependencies() {
    const result = await exec('npm list');
    Log(result.stdout);
  }

  getAppExtensions() {
    if (App.usesTypeScript({ appPath: this.path }))
      return { templateExtension: '.ts', targetExtension: '.ts' };
    if (App.usesModules({ appPath: this.path }))
      return { templateExtension: '.mjs', targetExtension: '.js' };
    return { templateExtension: '.js', targetExtension: '.js' };
  }
}

module.exports = App;
