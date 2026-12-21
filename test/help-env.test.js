import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

function names(labels) {
  return new Set(labels.join('\n').match(/\bOPENBRIDGE_[A-Z0-9_]+\b/g));
}

test('cli: environment variable parity between README and --help', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const cli = fileURLToPath(new URL('../bin/cli.js', import.meta.url));
  const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });

  // Examples and descriptions can mention a variable even when its own entry is missing.
  const table = readme.split(/^##\s+Environment variables\s*$/im)[1]?.split(/^## /m)[0];
  const section = help.split(/^ENVIRONMENT[ \t]*\r?$/m)[1]?.split(/\r?\n\s*\r?\n/)[0];
  assert.ok(table, 'README environment table not found');
  assert.ok(section, 'CLI help ENVIRONMENT section not found');

  const documented = names(table.split(/\r?\n/).map(line => line.split('|')[1] ?? ''));
  const listed = names(section.trim().split(/\r?\n/).map(line => line.trim().split(/\s{2,}/)[0]));
  assert.ok(documented.size && listed.size, 'Expected OPENBRIDGE_* entries in both sources');
  assert.deepEqual([...documented].filter(name => !listed.has(name)), [], 'Missing from --help');
  assert.deepEqual([...listed].filter(name => !documented.has(name)), [], 'Missing from README');
});
