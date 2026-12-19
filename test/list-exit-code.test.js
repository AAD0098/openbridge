import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url));

test('--list exits non-zero when no default model can be resolved', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const home = await mkdtemp(join(tmpdir(), 'openbridge-list-empty-'));
  try {
    const binDir = join(home, 'bin');
    const cfgDir = join(home, '.config', 'opencode');
    const dataDir = join(home, '.local', 'share', 'opencode');
    await mkdir(binDir, { recursive: true });
    await mkdir(cfgDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(cfgDir, 'opencode.json'),
      JSON.stringify({
        provider: {
          empty: {
            npm: '@ai-sdk/openai-compatible',
            options: { baseURL: `http://127.0.0.1:${port}/v1` },
            models: {},
          },
        },
      }),
      'utf8',
    );
    await writeFile(
      join(dataDir, 'auth.json'),
      JSON.stringify({ empty: { type: 'api', key: 'test-key-empty' } }),
      'utf8',
    );

    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [CLI, '--list'], {
          cwd: home,
          env: {
            PATH: binDir,
            HOME: home,
            USERPROFILE: home,
            XDG_CONFIG_HOME: join(home, '.config'),
            XDG_DATA_HOME: join(home, '.local', 'share'),
            XDG_CACHE_HOME: join(home, '.cache'),
            OPENBRIDGE_OFFLINE: '1',
            OPENBRIDGE_LIVE_CATALOG: '0',
          },
        }),
      (err) => {
        assert.equal(err.code, 1);
        assert.match(err.stdout, /Default route: \(none resolved\)/);
        assert.match(err.stdout, /--model <provider>\/<model>/);
        return true;
      },
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  }
});
