import { once } from 'node:events';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { io } from 'socket.io-client';

import DockerHelper from '../../lib/DockerHelper.js';
import AthomApi from '../../services/AthomApi.js';
import { createFakeHomey } from '../app/fakes.mjs';

delete process.env.NODE_OPTIONS;
const scenario = process.env.HOMEY_TEST_SESSION;
const { homey } = createFakeHomey({
  devkit: {
    async runApp() {
      throw new Error('Installation refused');
    },
  },
});

AthomApi.getActiveHomey = async () => {
  return homey;
};

if (scenario !== 'install') {
  const http = createServer();
  const server = new Server(http);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  homey.baseUrl = `http://127.0.0.1:${http.address().port}`;
  server.of('/devkit').on('connection', (socket) => {
    socket.on('start', (options, callback) => {
      if (scenario === 'queued-crash') {
        const replies = ['event', 'getImage'].map((name) => {
          return new Promise((resolve) => {
            socket.emit(name, {}, (error) => {
              console.log(`${name} reply: ${error}`);
              resolve();
            });
          });
        });
        homey.devkit.uninstallApp = async () => {
          await Promise.all(replies);
        };
      }

      callback();
    });
  });

  DockerHelper.deleteContainerByManifestAppId = async () => {};
  DockerHelper.deleteContainerBySessionId = async () => {};
  DockerHelper.determineHost = async () => {
    return '127.0.0.1';
  };
  DockerHelper.ensureDocker = async () => {
    return {
      async run(image, command, output, options) {
        if (scenario === 'crash' || scenario === 'queued-crash') {
          const url = options.Env.find((entry) => {
            return entry.startsWith('SERVER=');
          });
          const runner = io(url.slice('SERVER='.length), { transports: ['websocket'] });
          runner.on('createClient', (data, callback) => {
            callback('Runner crashed');
          });
          await once(runner, 'disconnect');
        }

        if (scenario === 'interrupt') {
          process.emit('SIGINT');
        }

        return [{ StatusCode: 42 }];
      },
    };
  };
}
