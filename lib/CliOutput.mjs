import Log from './Log.js';
import { applyJqFilter } from './api/ApiCommandJq.mjs';

export function logJsonError(err, argv = {}) {
  if (argv.json) {
    const error = err?.message ?? String(err);
    console.log(JSON.stringify({ error }, null, 2));
    return;
  }

  Log.error(err);
}

export function printStructuredOutput({ value, argv = {}, printHuman }) {
  if (argv.jq) {
    Log(applyJqFilter(value, argv.jq));
    return;
  }

  if (argv.json) {
    console.log(value === undefined ? 'null' : JSON.stringify(value, null, 2));
    return;
  }

  printHuman(value);
}

// Commands own cancellation and exit status. Route their progress separately
// from the result and supply a failure status only for unhandled errors.
export function withJsonOutput(command) {
  return async (argv) => {
    try {
      if (!argv.json && !argv.jq) {
        await command(argv);
        return;
      }

      const value = await Log.withStderr(command, argv);
      printStructuredOutput({ value, argv });
    } catch (error) {
      logJsonError(error, argv);
      process.exitCode ||= 1;
    }
  };
}

export default {
  logJsonError,
  printStructuredOutput,
};
