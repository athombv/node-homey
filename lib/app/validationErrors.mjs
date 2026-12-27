import fs from 'node:fs';
import path from 'node:path';

import HomeyCompose from '../HomeyCompose.js';

// Compose can replace whole sections (e.g. Flow cards) and localize names.
// Limit file hints to properties with a known source.
const APP_FIELD =
  /^(id|version|compatibility|sdk|runtime|platforms|category|permissions|brandColor|images|support|author)\b/;
const DRIVER_FIELD = /^drivers\[\d+\]\.(class|capabilities|images|platforms|connectivity)\b/;

// Homey Lib reports paths into the assembled manifest. Only switch to a
// file-relative path when we can identify the editable source.
export function validationErrors(error, appPath) {
  if (!error?.diagnostics?.length) {
    const message = error?.message ?? String(error);
    if (error?.sourceFile) {
      const sourceFile = path.relative(appPath, error.sourceFile).split(path.sep).join('/');
      return [{ code: 'INVALID_MANIFEST', message, sourceFile }];
    }

    return [{ code: 'VALIDATION_FAILED', message }];
  }

  const compose = fs.existsSync(path.join(appPath, '.homeycompose'));
  return error.diagnostics.map(({ code, message, path: field, driverId }) => {
    if (!compose) {
      return { code, message, path: field, sourceFile: 'app.json' };
    }

    const location = composeLocation(appPath, field, driverId);
    return { code, message, ...location };
  });
}

function composeLocation(appPath, field, driverId) {
  if (APP_FIELD.test(field)) {
    const { isCompose } = HomeyCompose.resolveManifestSource(appPath);
    const sourceFile = isCompose ? '.homeycompose/app.json' : 'app.json';
    return { sourceFile, path: field };
  }

  const match = DRIVER_FIELD.exec(field);
  if (!match || !driverId || /[\\/]/.test(driverId) || driverId.startsWith('.')) {
    return { path: field };
  }

  const sourceFile = `drivers/${driverId}/driver.compose.json`;
  try {
    const contents = fs.readFileSync(path.join(appPath, sourceFile), 'utf8');
    const driver = JSON.parse(contents.replace(/^\uFEFF/, ''));

    // Inherited properties can come from any of several templates.
    if (!driver.$extends || Object.hasOwn(driver, match[1])) {
      return { sourceFile, path: field.slice(field.indexOf('.') + 1) };
    }
  } catch {
    // A changed or removed source must not hide the original validation error.
  }

  return { path: field };
}
