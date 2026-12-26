#!/usr/bin/env node
/**
 * Starts Vitest from a path with an upper-case drive letter.
 *
 * VS Code terminals on Windows start in `d:\`, while Vite resolves modules to
 * `D:\`. Vitest 4 then loads its runner twice and every suite fails before
 * running a test. By the time vitest.config.ts is read it is too late to fix.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  .replace(/^[a-z]:/, (drive) => drive.toUpperCase());

const run = spawnSync(
  process.execPath,
  [path.join(root, 'node_modules', 'vitest', 'vitest.mjs'), ...process.argv.slice(2)],
  { cwd: root, stdio: 'inherit' },
);
process.exit(run.status ?? 1);
