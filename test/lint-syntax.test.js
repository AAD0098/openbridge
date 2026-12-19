// test/lint-syntax.test.js — regression coverage for the syntax gate file
// enumeration (issue #31): every bin/, src/, test/ JS file, including
// src/banner.js, must be collected so `node --check` runs against it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { collectJsFiles, CHECKED_DIRS } from '../scripts/lint-syntax.mjs';

function scanOnDisk(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...scanOnDisk(full));
    } else if (entry.name.endsWith('.js')) {
      found.push(full);
    }
  }
  return found;
}

test('collectJsFiles covers every JS file on disk under the checked dirs', () => {
  const expected = CHECKED_DIRS.flatMap(scanOnDisk).sort();
  assert.deepEqual(collectJsFiles(), expected);
});

test('src/banner.js is included (previously omitted from the lint list)', () => {
  const files = collectJsFiles();
  assert.ok(files.includes(join('src', 'banner.js')));
});

test('every collected file parses with node --check', () => {
  for (const file of collectJsFiles()) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${file} failed:\n${result.stderr}`);
  }
});
