import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { type SkillSourceFiles } from './repository.js';

/** Test-only adapter for existing directory fixtures; never imported by production. */
export function readSkillFixture(directory: string): SkillSourceFiles {
  const files = new Map<string, Uint8Array>();
  function walk(dir: string, prefix: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, path);
      else if (entry.isFile()) files.set(path, readFileSync(full));
    }
  }
  walk(directory, '');
  return files;
}
