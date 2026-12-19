// scripts/lint-syntax.mjs — syntax-check every bin/, src/, and test/ JS file.
//
// The previous `lint:syntax` script listed files by hand and omitted
// src/banner.js (and any future new file). This enumeration picks up every
// `.js` file under the checked directories so the gate cannot fall behind
// the source tree. See issue #31.

import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const CHECKED_DIRS = ['bin', 'src', 'test'];

export function collectJsFiles(dirRoots = CHECKED_DIRS) {
  const files = [];
  for (const root of dirRoots) {
    walk(root, files);
  }
  return files.sort();
}

function walk(dir, files) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, files);
    } else if (entry.name.endsWith('.js')) {
      files.push(full);
    }
  }
}

function main() {
  const files = collectJsFiles();
  const failures = [];

  for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (result.status !== 0) {
      failures.push(file);
      process.stderr.write(`\nSyntax check failed: ${relative('.', file)}\n`);
      if (result.stderr) process.stderr.write(result.stderr);
    }
  }

  if (failures.length > 0) {
    process.stderr.write(`\n${failures.length} of ${files.length} file(s) failed syntax check.\n`);
    process.exit(1);
  }

  console.log(`Syntax check passed for ${files.length} JS file(s) under bin/, src/, test/.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
