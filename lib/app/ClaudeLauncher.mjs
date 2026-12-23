import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

// npm's claude.cmd needs a shell. Run the packaged binary directly, preserving
// PATH order when the native installer and npm are both present.
export function findClaudeWindowsExecutable(searchPath = '', exists = existsSync) {
  for (const entry of searchPath.split(win32.delimiter)) {
    const directory = entry.replace(/^"|"$/g, '');
    if (!win32.isAbsolute(directory)) continue;

    const native = win32.join(directory, 'claude.exe');
    if (exists(native)) return native;
    if (!exists(win32.join(directory, 'claude.cmd'))) continue;

    const modules =
      win32.basename(directory).toLowerCase() === '.bin'
        ? win32.dirname(directory)
        : win32.join(directory, 'node_modules');
    const packaged = win32.join(modules, '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    if (exists(packaged)) return packaged;
  }

  return null;
}
