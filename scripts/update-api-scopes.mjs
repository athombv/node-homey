import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { format, resolveConfig } from 'prettier';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');

// The v4 npm runtime specifications omit visibility and scopes. Read the matching
// release tag from a node-homey-api checkout, without changing its working tree.
const checkout = process.argv[2] ?? '../node-homey-api';
const version = pkg.dependencies['homey-api'];
const tag = 'v' + version;
const scopes = {};

for (const platform of ['Cloud', 'Local']) {
  const file = 'assets/specifications/HomeyAPIV3' + platform + '.json';
  const source = execFileSync('git', ['-C', checkout, 'show', tag + ':' + file], {
    encoding: 'utf8',
    maxBuffer: 10_000_000,
  });
  const { managers } = JSON.parse(source);

  for (const [name, manager] of Object.entries(managers)) {
    scopes[name] ??= {};
    for (const [id, operation] of Object.entries(manager.operations ?? {})) {
      // Only public operations belong in the CLI. An empty array means no required scope.
      if (operation.private) continue;
      scopes[name][id] = operation.scopes ?? [];
    }
  }
}

const filepath = 'assets/api-scopes.json';
const config = await resolveConfig(filepath);
await writeFile(
  filepath,
  await format(JSON.stringify({ version, scopes }), { ...config, filepath }),
);
