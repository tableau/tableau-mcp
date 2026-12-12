import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { type SkillsSnapshot } from './repository.js';

/** Test-only adapter for existing directory fixtures; never imported by production. */
export function readSkillFixture(directory: string): SkillsSnapshot {
  function walk(dir: string, prefix: string, files: Map<string, Uint8Array>): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, path, files);
      else if (entry.isFile()) files.set(path, readFileSync(full));
    }
  }
  const snapshot: Array<SkillsSnapshot[number]> = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const files = new Map<string, Uint8Array>();
    walk(join(directory, entry.name), '', files);
    snapshot.push({ directoryName: entry.name, files });
  }
  return snapshot;
}
