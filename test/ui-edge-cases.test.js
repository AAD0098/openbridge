// test/ui-edge-cases.test.js — regression tests for terminal/UI edge cases:
// narrow summary boxes with ANSI-safe wrapping, mixed TTY streams and the
// OPENBRIDGE_COLOR_DEPTH override.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { preflightTarget } from '../bin/cli.js';
import {
  createPreflight,
  detectColorDepth,
  supportsAnsi,
  visibleWidth,
  wrapAnsiText,
} from '../src/ui.js';

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const plain = (s) => String(s).replace(ANSI_RE, '');
const ttyEnv = { TERM: 'xterm-256color', COLORTERM: 'truecolor' };

function makeStream({ isTTY = true, columns = 100 } = {}) {
  const chunks = [];
  return { isTTY, columns, chunks, write: (s) => chunks.push(s) };
}

function summaryFixture(overrides = {}) {
  return {
    installation: {
      installed: true,
      version: 'v1.2.3',
      binary: '/opt/opencode/bin/opencode',
      configDir: '/home/u/.config/opencode',
      authPath: '/home/u/.local/share/opencode/auth.json',
      authStatus: '4 providers connected',
      claudePath: '/home/u/.local/bin/claude',
    },
    providers: [
      {
        id: 'openrouter',
        routable: true,
        authSource: 'auth.json + public free lane with a deliberately long description',
        modelCount: 330,
      },
      { id: 'nvidia', routable: false, authSource: 'env:NVIDIA_API_KEY', modelCount: 24 },
    ],
    catalog: { total: 439, free: 44 },
    proxy: { url: 'http://127.0.0.1:57079' },
    route: 'claude-code/nvidia/glm-5.3',
    session: { mode: 'new', model: 'claude-code/opencode/iceman-free' },
    ...overrides,
  };
}

test('wrapAnsiText: wraps by visible width, keeps escapes intact and re-opens styles', () => {
  const colored =
    '\x1b[38;2;217;119;87m\x1b[1m  New Session · Default: claude-code/some-really-long-provider/some-really-long-model-name\x1b[0m';
  const parts = wrapAnsiText(colored, 32);
  assert.ok(parts.length > 1, 'long colored line is wrapped');
  for (const part of parts) {
    assert.ok(visibleWidth(part) <= 32, `visible width ${visibleWidth(part)} stays within 32`);
  }
  assert.equal(
    plain(parts.join('')).replace(/\s+/g, ''),
    plain(colored).replace(/\s+/g, ''),
    'wrapping loses no visible characters',
  );
  assert.ok(
    parts.slice(1).every((p) => p.includes('\x1b[38;2;217;119;87m')),
    'continuation lines re-open the active SGR style',
  );
  assert.ok(parts.every((p) => !p.includes('\x1b[38;2;217;119;87m\x1b[38;2;')), 'styles are not duplicated');
});

test('narrow summary box wraps colored lines and never exceeds the terminal width', () => {
  for (const columns of [50, 60]) {
    const stream = makeStream({ columns });
    const ui = createPreflight({ stream, env: ttyEnv });
    assert.equal(ui.enabled, true);
    ui.summary(summaryFixture());
    const out = stream.chunks.join('');
    assert.ok(out.includes('\x1b['), 'narrow TTY summary is still colored');

    const lines = plain(out).split('\n').filter((line) => line.trim() !== '');
    assert.ok(lines.length > 6, 'summary rendered multiple lines');
    for (const line of lines) {
      assert.ok(
        [...line].length <= columns,
        `line fits ${columns} columns (${[...line].length}): ${JSON.stringify(line)}`,
      );
    }
    const boxTop = lines.find((line) => line.startsWith('╭'));
    assert.ok(boxTop, 'box border rendered');
    assert.ok([...boxTop].length <= columns && [...boxTop].length < 68, 'box shrank below the old 68-col floor');

    // The long provider line (colored status + plain tail) is wrapped rather
    // than skipped: every distinctive word survives in the output.
    for (const word of ['openrouter', 'deliberately', 'description', '330', 'nvidia']) {
      assert.ok(plain(out).includes(word), `wrapped summary keeps ${JSON.stringify(word)}`);
    }
  }
});

test('wide summary box keeps the classic 68-column footprint', () => {
  const stream = makeStream({ columns: 120 });
  const ui = createPreflight({ stream, env: ttyEnv });
  ui.summary({
    installation: { installed: true, version: 'v1.2.3' },
    catalog: { total: 439, free: 44 },
    session: { mode: 'new', model: 'claude-code/opencode/iceman-free' },
  });
  const boxLines = plain(stream.chunks.join(''))
    .split('\n')
    .filter((line) => /^[╭│╰├]/.test(line));
  assert.ok(boxLines.length > 4);
  for (const line of boxLines) {
    assert.equal([...line].length, 68, `wide terminal keeps the 68-col box: ${JSON.stringify(line)}`);
  }
});

test('mixed TTY streams: interactive preflight requires both streams; banner follows its target', async () => {
  // Both TTYs: normal interactive preflight.
  const bothTty = preflightTarget({ stdout: makeStream({ columns: 100 }), stderr: makeStream({ columns: 100 }), env: ttyEnv });
  assert.equal(bothTty.interactive, true, 'two TTY streams enable interactive preflight');

  // TTY stderr + piped stdout: the banner goes to stdout and must stay plain.
  const ttyErr = makeStream({ columns: 100 });
  const pipedOut = makeStream({ isTTY: false });
  const target = preflightTarget({ stdout: pipedOut, stderr: ttyErr, env: ttyEnv });
  assert.equal(target.bannerStream, pipedOut);
  assert.equal(target.interactive, false, 'piped stdout disables interactive preflight even with a TTY stderr');
  assert.equal(supportsAnsi(pipedOut, ttyEnv), false);
  assert.equal(supportsAnsi(ttyErr, ttyEnv), true);

  const ui = createPreflight({
    enabled: target.interactive,
    stream: ttyErr,
    bannerStream: target.bannerStream,
    env: ttyEnv,
  });
  await ui.banner();
  const pipedBanner = pipedOut.chunks.join('');
  assert.ok(pipedBanner.length > 0, 'a banner is still written to the pipe');
  assert.ok(!pipedBanner.includes('\x1b['), 'piped stdout gets no ANSI/color sequences');
  assert.ok(!pipedBanner.includes('\x1b[?25l') && !pipedBanner.includes('\x1b[?25h'), 'no cursor animation on a pipe');
  assert.ok(pipedBanner.includes('Zero-Config Gateway for Claude Code'), 'plain settled banner is printed');

  // Vice versa: TTY stdout + piped stderr keeps the banner animated on stdout
  // but disables interactive preflight so piped stderr stays plain/clean.
  const ttyOut = makeStream({ columns: 100 });
  const pipedErr = makeStream({ isTTY: false });
  const reverse = preflightTarget({ stdout: ttyOut, stderr: pipedErr, env: ttyEnv });
  assert.equal(reverse.bannerStream, ttyOut);
  assert.equal(reverse.interactive, false, 'piped stderr disables interactive preflight even with TTY stdout');
  const animated = createPreflight({
    enabled: reverse.interactive,
    stream: pipedErr,
    bannerStream: reverse.bannerStream,
    env: ttyEnv,
    durationMs: 60,
    fps: 60,
  });
  await animated.banner();
  const ttyBanner = ttyOut.chunks.join('');
  assert.ok(ttyBanner.includes('\x1b[?25l') && ttyBanner.includes('\x1b[?25h'), 'TTY stdout animates and restores the cursor');
  assert.equal(pipedErr.chunks.join(''), '', 'piped stderr receives no banner bytes');

  animated.beginStep('Checking').succeed('ok');
  animated.summary(summaryFixture());
  const pipedErrOut = pipedErr.chunks.join('');
  assert.ok(pipedErrOut.length > 0, 'plain preflight logs still go to stderr');
  assert.ok(!pipedErrOut.includes('\x1b['), 'piped stderr receives no ANSI even with a TTY stdout');
  assert.ok(pipedErrOut.includes('[openbridge]'), 'piped stderr uses plain [openbridge] lines');

  // Print mode: banner moves to stderr and never animates, even on TTYs.
  const printOut = makeStream();
  const printErr = makeStream();
  const printTarget = preflightTarget({ printMode: true, stdout: printOut, stderr: printErr, env: ttyEnv });
  assert.equal(printTarget.bannerStream, printErr);
  assert.equal(printTarget.interactive, false, 'print mode disables the animated preflight');
});

test('color depth: OPENBRIDGE_COLOR_DEPTH override, modern terminals and NO_COLOR precedence', () => {
  assert.equal(detectColorDepth({ OPENBRIDGE_COLOR_DEPTH: '24' }), 24);
  assert.equal(detectColorDepth({ OPENBRIDGE_COLOR_DEPTH: '8' }), 8);
  assert.equal(detectColorDepth({ OPENBRIDGE_COLOR_DEPTH: '4' }), 4);
  // Concise aliases.
  assert.equal(detectColorDepth({ OPENBRIDGE_COLOR_DEPTH: '256' }), 8);
  assert.equal(detectColorDepth({ OPENBRIDGE_COLOR_DEPTH: '16' }), 4);
  assert.equal(detectColorDepth({ OPENBRIDGE_COLOR_DEPTH: 'truecolor' }), 24);
  // Invalid override falls back to terminal sniffing.
  assert.equal(detectColorDepth({ OPENBRIDGE_COLOR_DEPTH: 'nonsense', TERM: 'xterm-256color' }), 8);

  // Modern terminal fallbacks.
  assert.equal(detectColorDepth({ TERM: 'xterm-ghostty' }), 24);
  assert.equal(detectColorDepth({ TERM: 'xterm-kitty' }), 24);
  assert.equal(detectColorDepth({ TERM: 'wezterm' }), 24);
  assert.equal(detectColorDepth({ TERM: 'alacritty' }), 24);
  assert.equal(detectColorDepth({ TERM: 'xterm-256color' }), 8);
  assert.equal(detectColorDepth({}), 4);

  // The override changes the escapes the summary actually emits.
  const depth8 = makeStream({ columns: 120 });
  createPreflight({ stream: depth8, env: { OPENBRIDGE_COLOR_DEPTH: '8' } }).summary(summaryFixture());
  const out8 = depth8.chunks.join('');
  assert.ok(out8.includes('\x1b[38;5;'), 'depth 8 emits 256-color SGR');
  assert.ok(!out8.includes('\x1b[38;2;'), 'depth 8 emits no TrueColor SGR');

  const depth4 = makeStream({ columns: 120 });
  createPreflight({ stream: depth4, env: { OPENBRIDGE_COLOR_DEPTH: '4' } }).summary(summaryFixture());
  const out4 = depth4.chunks.join('');
  assert.ok(!out4.includes('\x1b[38;2;') && !out4.includes('\x1b[38;5;'), 'depth 4 uses 16-color SGR only');
  assert.ok(/\x1b\[(3[0-7]|9[0-7])m/.test(out4), 'depth 4 emits basic 16-color SGR');

  // NO_COLOR still wins over an explicit depth override.
  const noColor = makeStream({ columns: 120 });
  const ui = createPreflight({ stream: noColor, env: { NO_COLOR: '1', OPENBRIDGE_COLOR_DEPTH: '24' } });
  assert.equal(ui.enabled, false);
  ui.summary(summaryFixture());
  assert.ok(!noColor.chunks.join('').includes('\x1b['), 'NO_COLOR disables all ANSI despite the depth override');
  assert.equal(supportsAnsi({ isTTY: true }, { NO_COLOR: '1' }), false);
  assert.equal(supportsAnsi({ isTTY: false }, { OPENBRIDGE_COLOR_DEPTH: '24' }), false);
});
