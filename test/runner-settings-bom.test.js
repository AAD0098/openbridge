// test/runner-settings-bom.test.js — issue #141 regressions.
// UTF-8 BOM-prefixed ~/.claude/settings.json must be read and repaired just
// like a BOM-free file, while genuinely malformed JSON stays a safe no-op.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  claudeUserSettingsPath,
  createClaudeSettingsGuard,
  readClaudeUserModel,
} from '../src/runner.js';

async function makeSettingsFile(t, content) {
  const home = await mkdtemp(join(tmpdir(), 'openbridge-settings-bom-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = claudeUserSettingsPath({ env: {}, homedir: home });
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
  return { home, file };
}

test('readClaudeUserModel parses a BOM-prefixed settings.json', async (t) => {
  const { home } = await makeSettingsFile(
    t,
    `\uFEFF${JSON.stringify({ model: 'sonnet', theme: 'dark' }, null, 2)}`,
  );
  assert.equal(readClaudeUserModel({ env: {}, homedir: home }), 'sonnet');
});

test('settings guard repairs a leaked gateway model in a BOM-prefixed settings.json', async (t) => {
  const { home, file } = await makeSettingsFile(
    t,
    `\uFEFF${JSON.stringify({ model: 'claude-code/opencode/big-pickle', theme: 'dark' }, null, 2)}`,
  );

  const guard = createClaudeSettingsGuard({ env: {}, homedir: home });
  guard.cleanup();

  const repaired = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  assert.equal(repaired.model, undefined);
  assert.equal(repaired.theme, 'dark');
});

test('settings guard restores the original model from a BOM-prefixed snapshot', async (t) => {
  const { home, file } = await makeSettingsFile(
    t,
    `\uFEFF${JSON.stringify({ model: 'sonnet', theme: 'dark' }, null, 2)}`,
  );

  const guard = createClaudeSettingsGuard({ env: {}, homedir: home });
  await writeFile(
    file,
    `\uFEFF${JSON.stringify({ model: 'claude-code/opencode/big-pickle', theme: 'dark' }, null, 2)}`,
  );
  guard.cleanup();

  const repaired = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  assert.equal(repaired.model, 'sonnet');
  assert.equal(repaired.theme, 'dark');
});

test('malformed BOM-prefixed settings.json remains a safe no-op', async (t) => {
  const raw = '\uFEFF{broken';
  const { home, file } = await makeSettingsFile(t, raw);

  assert.equal(readClaudeUserModel({ env: {}, homedir: home }), null);
  assert.doesNotThrow(() => {
    const guard = createClaudeSettingsGuard({ env: {}, homedir: home });
    guard.cleanup();
  });
  assert.equal(await readFile(file, 'utf8'), raw);
});