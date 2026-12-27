import path from 'node:path';

import fs from 'fs-extra';

import HomeyCompose from '../HomeyCompose.js';

// Compose can replace whole sections (e.g. Flow cards) and localize names.
// Limit file hints to properties with a known source.
const APP_FIELD =
  /^(id|version|compatibility|sdk|runtime|platforms|category|permissions|brandColor|images|support|author)\b/;
const DRIVER_FIELD = /^drivers\[\d+\]\.(class|capabilities|images|platforms|connectivity)\b/;

export function validationErrors(error, appPath) {
  if (error?.sourceFile) {
    const sourceFile = path.relative(appPath, error.sourceFile).split(path.sep).join('/');
    if (error.missingProperties) {
      return error.missingProperties.map((field) => {
        return {
          code: 'REQUIRED_PROPERTY',
          message: `Missing required property '${field}'.`,
          path: field,
          sourceFile,
          sourcePath: field,
        };
      });
    }

    return [{ code: 'INVALID_MANIFEST', message: error.message, sourceFile }];
  }

  if (!error?.diagnostics?.length) {
    return [{ code: 'VALIDATION_FAILED', message: error?.message ?? String(error) }];
  }

  const hasComposeFolder = fs.existsSync(path.join(appPath, '.homeycompose'));
  const { isCompose } = HomeyCompose.resolveManifestSource(appPath);
  const manifestFile = isCompose ? '.homeycompose/app.json' : 'app.json';
  const drivers = new Map();

  return error.diagnostics.map(({ code, message, path: field, driverId }) => {
    const diagnostic = { code, message, path: field };
    if (!hasComposeFolder || APP_FIELD.test(field)) {
      return { ...diagnostic, sourceFile: manifestFile, sourcePath: field };
    }

    const match = DRIVER_FIELD.exec(field);
    if (!match || !driverId || /[\\/]/.test(driverId) || driverId.startsWith('.')) {
      return diagnostic;
    }

    const sourceFile = `drivers/${driverId}/driver.compose.json`;
    if (!drivers.has(driverId)) {
      // A removed or changed driver must not hide the original error.
      const source = fs.readJsonSync(path.join(appPath, sourceFile), { throws: false });
      drivers.set(driverId, source);
    }

    // Inherited properties can come from any of several templates.
    const driver = drivers.get(driverId);
    if (!driver || (driver.$extends && !Object.hasOwn(driver, match[1]))) {
      return diagnostic;
    }

    return { ...diagnostic, sourceFile, sourcePath: field.slice(field.indexOf('.') + 1) };
  });
}
