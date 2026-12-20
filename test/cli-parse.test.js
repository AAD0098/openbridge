import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parseCli } from '../bin/cli.js';

const CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url));

test('parseCli: supports attached short flags (-mfoo, -pfoo, -m=foo, -p=foo)', () => {
  const modelList = parseCli(['-mfoo', '--list']);
  assert.equal(modelList.flags.model, 'foo');
  assert.equal(modelList.flags.list, true);
  assert.equal(modelList.command, null);

  const attached = parseCli(['-popenrouter', '-mbig-pickle', 'claude', '-pfoo']);
  assert.equal(attached.flags.provider, 'openrouter');
  assert.equal(attached.flags.model, 'big-pickle');
  assert.equal(attached.command, 'claude');
  assert.deepEqual(attached.claudeArgs, ['-pfoo']);

  const withEquals = parseCli(['-m=opencode/big-pickle', '-p=opencode', '--list']);
  assert.equal(withEquals.flags.model, 'opencode/big-pickle');
  assert.equal(withEquals.flags.provider, 'opencode');

  for (const bad of [['-m='], ['-p=']]) {
    assert.throws(() => parseCli(bad), (err) => err.usageError === true && /requires a value/.test(err.message));
  }
  assert.throws(
    () => parseCli(['-xfoo']),
    (err) => err.usageError === true && /Unknown openbridge flag: -xfoo/.test(err.message),
  );
});

test('parseCli: rejects mutually exclusive subcommand and flag combinations', () => {
  const cases = [
    [['--list', 'doctor'], /Cannot combine --list with the "doctor" subcommand/],
    [['--list', 'claude'], /Cannot combine --list with the "claude" subcommand/],
    [['--list', 'stats'], /Cannot combine --list with the "stats" subcommand/],
    [['--list', 'favorites'], /Cannot combine --list with the "favorites" subcommand/],
    [['--list', '--', '--help'], /Cannot combine --list with the "claude" subcommand/],
    [['--version', 'doctor'], /Cannot combine --version with the "doctor" subcommand/],
    [['version', 'claude'], /Cannot combine --version with the "claude" subcommand/],
    [['--version', '--list'], /Cannot combine --version with --list/],
    [['-mfoo', 'doctor'], /Cannot combine --model with the "doctor" subcommand/],
    [['--provider=openrouter', 'stats'], /Cannot combine --provider with the "stats" subcommand/],
    [['-mfoo', 'favorites', 'list'], /Cannot combine --model with the "favorites" subcommand/],
    [['--favorites', 'claude'], /Cannot combine --favorites with the "claude" subcommand/],
    [['--favorites'], /Flag --favorites requires --list/],
  ];

  for (const [argv, pattern] of cases) {
    assert.throws(
      () => parseCli(argv),
      (err) => err.usageError === true && pattern.test(err.message),
      `expected usageError for ${argv.join(' ')}`,
    );
  }

  assert.equal(parseCli(['--provider=openrouter', 'favorites', 'add', 'openrouter/foo']).command, 'favorites');
  assert.equal(parseCli(['--favorites', '--list']).flags.favorites, true);
  assert.equal(parseCli(['--help', 'doctor']).command, 'doctor');
  assert.equal(parseCli(['version', '-h']).flags.help, true);
});

test('cli: mixed subcommand and flag error exits 1 without stack trace', () => {
  const res = spawnSync(process.execPath, [CLI, '--list', 'doctor'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(res.status, 1);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /Cannot combine --list with the "doctor" subcommand/);
  assert.doesNotMatch(res.stderr, /\n\s+at /);
});
