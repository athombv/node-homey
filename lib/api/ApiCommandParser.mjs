import fs from 'node:fs';
import path from 'node:path';

import { camelToKebab } from './ApiCommandDefinition.mjs';

function getOptionKey(operation, parameterName) {
  if (
    parameterName === 'version' &&
    (operation.id === 'getDeviceFirmwareDetails' || operation.id === 'startDeviceFirmwareUpdate')
  ) {
    return 'firmwareVersion';
  }

  // --timeout belongs to the HTTP client on every generated command.
  if (operation.id === 'createAndUploadDiagnosticReport' && parameterName === 'timeout') {
    return 'reportTimeout';
  }

  return parameterName;
}

function getOptionConfig(parameter) {
  if (parameter.type === 'boolean') {
    // Yargs coerces --required=1 to false. Only optional switches can be bare.
    if (parameter.required) return { type: 'string', choices: ['true', 'false'] };
    // Untyped options preserve bare and negated switches as booleans. Explicit
    // values reach parseBooleanValue without yargs turning invalid text into false.
    return {};
  }

  // Keep numeric text intact until parseNumberValue can distinguish blanks from zero.
  return { type: 'string' };
}

function getArgValue(argv, flagName, parameterName) {
  if (typeof argv[flagName] !== 'undefined') return argv[flagName];
  if (typeof argv[parameterName] !== 'undefined') return argv[parameterName];

  return undefined;
}

function readInputSource(value, optionName) {
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${optionName} value. Expected a string or @file path.`);
  }

  let source = value;

  if (source.startsWith('@')) {
    const filePath = path.resolve(process.cwd(), source.slice(1));
    try {
      source = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      throw new Error(`Cannot read file for ${optionName}: ${err.message}`);
    }
  }

  return source;
}

export function parseJsonInput(value, optionName) {
  const source = readInputSource(value, optionName);

  try {
    return JSON.parse(source);
  } catch (err) {
    throw new Error(`Invalid JSON for ${optionName}: ${err.message}`);
  }
}

export function parseRawInput(value, optionName) {
  return readInputSource(value, optionName);
}

export function parseHeaders(rawHeaders, optionName = '--header') {
  const headers = {};
  const headerEntries = Array.isArray(rawHeaders)
    ? rawHeaders
    : typeof rawHeaders === 'undefined'
      ? []
      : [rawHeaders];

  for (const rawHeader of headerEntries) {
    if (typeof rawHeader !== 'string') {
      throw new Error(`Invalid ${optionName} value. Expected a "name:value" pair.`);
    }

    const separatorIndex = rawHeader.indexOf(':');

    if (separatorIndex <= 0) {
      throw new Error(`Invalid ${optionName} value "${rawHeader}". Expected "name:value".`);
    }

    const name = rawHeader.slice(0, separatorIndex).trim();
    const value = rawHeader.slice(separatorIndex + 1).trim();

    if (!name) {
      throw new Error(`Invalid ${optionName} value "${rawHeader}". Header name cannot be empty.`);
    }

    headers[name] = value;
  }

  return headers;
}

function getRootBodyParameters(operation) {
  return Object.entries(operation.parameters || {}).filter(
    ([, parameter]) => parameter.in === 'body' && parameter.root === true,
  );
}

function assertSingleRootBodyParameter(operation, rootBodyParameters) {
  if (rootBodyParameters.length > 1) {
    throw new Error(`Unsupported operation: ${operation.id} has multiple root body parameters.`);
  }
}

function parseBooleanValue(rawValue, optionName) {
  if (typeof rawValue === 'boolean') return rawValue;

  if (typeof rawValue === 'string') {
    if (rawValue === 'true') return true;
    if (rawValue === 'false') return false;
  }

  throw new Error(`Invalid boolean value for ${optionName}. Expected true or false.`);
}

function parseNumberValue(rawValue, optionName) {
  if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
    return rawValue;
  }

  if (typeof rawValue === 'string' && rawValue.trim().length > 0) {
    const numberValue = Number(rawValue);
    if (Number.isFinite(numberValue)) {
      return numberValue;
    }
  }

  throw new Error(`Invalid number value for ${optionName}.`);
}

function parseParameterValue(rawValue, parameter, optionName) {
  const parameterType = parameter.type;

  if (Array.isArray(parameterType)) {
    const allowedTypes = new Set(parameterType);

    // A bare "null" has always been literal text on string-valued capabilities.
    if (rawValue === 'null' && allowedTypes.has('null') && !allowedTypes.has('string')) {
      return null;
    }

    if (allowedTypes.has('object') || allowedTypes.has('array')) {
      const parsed = parseJsonInput(rawValue, optionName);
      if (parsed === null && allowedTypes.has('null')) return null;
      if (Array.isArray(parsed) && allowedTypes.has('array')) return parsed;
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        allowedTypes.has('object')
      ) {
        return parsed;
      }
    }

    if (allowedTypes.has('boolean')) {
      try {
        return parseBooleanValue(rawValue, optionName);
      } catch (err) {
        // Ignore and continue.
      }
    }

    if (allowedTypes.has('number')) {
      try {
        return parseNumberValue(rawValue, optionName);
      } catch (err) {
        // Ignore and continue.
      }
    }

    if (allowedTypes.has('string') && typeof rawValue === 'string') {
      return rawValue;
    }

    throw new Error(
      `Invalid value for ${optionName}. Expected one of: ${parameterType.join(', ')}.`,
    );
  }

  switch (parameterType) {
    case 'boolean':
      // Scripts can override a default switch later in the command. Validate
      // every occurrence before using the last one.
      if (!parameter.required && Array.isArray(rawValue)) {
        const values = rawValue.map((value) => {
          return parseBooleanValue(value, optionName);
        });
        return values.at(-1);
      }
      return parseBooleanValue(rawValue, optionName);
    case 'number':
      return parseNumberValue(rawValue, optionName);
    case 'object': {
      const value = parseJsonInput(rawValue, optionName);
      if (value === null || Array.isArray(value) || typeof value !== 'object') {
        throw new Error(`Invalid object value for ${optionName}.`);
      }

      return value;
    }
    case 'array': {
      const value = parseJsonInput(rawValue, optionName);
      if (!Array.isArray(value)) {
        throw new Error(`Invalid array value for ${optionName}.`);
      }

      return value;
    }
    case 'string':
    default:
      if (typeof rawValue !== 'string') {
        throw new Error(`Invalid string value for ${optionName}.`);
      }

      return rawValue;
  }
}

export function applyOperationOptions(yargs, operation) {
  const rootBodyParameters = getRootBodyParameters(operation);
  assertSingleRootBodyParameter(operation, rootBodyParameters);
  const hasRootBodyParameter = rootBodyParameters.length === 1;
  const rootBodyParameterRequired = hasRootBodyParameter
    ? rootBodyParameters[0][1].required === true
    : false;

  if (operation.id === 'installNodeAvailableFirmwareUpdate') {
    // Older scripts requested a specific firmware. Never silently install another one.
    yargs.option('software-version', {
      type: 'string',
      hidden: true,
      coerce() {
        throw new Error(
          'Matter no longer supports --software-version. Omit it only to install the available firmware.',
        );
      },
    });
  }

  for (const [parameterName, parameter] of Object.entries(operation.parameters || {})) {
    if (parameter.in === 'body' && parameter.root === true) {
      continue;
    }

    const optionKey = getOptionKey(operation, parameterName);
    // Reject a misplaced --version instead of printing the CLI version and exiting successfully.
    if (optionKey === 'firmwareVersion') yargs.version(false);
    const optionName = camelToKebab(optionKey);
    let description = `${parameter.in ?? 'unknown'} parameter`;
    if (parameter.required) description += ' (required)';
    else if (parameter.type === 'boolean') description += ' (switch or true/false)';
    if (parameter.type === 'number') description += ' (number)';
    yargs.option(optionName, {
      ...getOptionConfig(parameter),
      demandOption: parameter.required === true,
      description,
    });
  }

  if (hasRootBodyParameter) {
    yargs.option('body', {
      type: 'string',
      demandOption: rootBodyParameterRequired,
      description: 'JSON request body as string or @file path',
    });
  }

  return yargs;
}

export function buildOperationArgs(argv, operation) {
  const args = {};
  const rootBodyParameters = getRootBodyParameters(operation);
  assertSingleRootBodyParameter(operation, rootBodyParameters);

  for (const [parameterName, parameter] of Object.entries(operation.parameters || {})) {
    if (parameter.in === 'body' && parameter.root === true) {
      if (typeof argv.body === 'undefined') {
        if (parameter.required === true) throw new Error('Missing required option: --body');
        continue;
      }

      // Some legacy operations declare a root body without specifying its type.
      if (parameter.type === 'object' || parameter.type === 'array') {
        args[parameterName] = parseParameterValue(argv.body, parameter, '--body');
      } else {
        args[parameterName] = parseJsonInput(argv.body, '--body');
      }
      continue;
    }

    const optionKey = getOptionKey(operation, parameterName);
    const optionName = camelToKebab(optionKey);
    const rawValue = getArgValue(argv, optionName, optionKey);

    if (typeof rawValue === 'undefined') {
      if (parameter.required === true) {
        throw new Error(`Missing required option: --${optionName}`);
      }

      continue;
    }

    const value = parseParameterValue(rawValue, parameter, `--${optionName}`);
    if (optionKey === 'firmwareVersion' && !value.trim()) {
      throw new Error('Expected a non-empty --firmware-version.');
    }

    args[parameterName] = value;
  }

  return args;
}

export default {
  applyOperationOptions,
  buildOperationArgs,
  parseHeaders,
  parseJsonInput,
  parseRawInput,
};
