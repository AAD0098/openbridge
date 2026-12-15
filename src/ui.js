// src/ui.js — terminal preflight UI: 5-line Unicode half-block OPENBRIDGE
// wordmark, OpenCode → Claude Code gradient bridge, shimmer + spinner
// animations and a structured summary panel. Zero external dependencies.
//
// Windows Terminal safety: the shimmer never uses absolute cursor save/restore
// (ESC[s / ESC[u) because ConPTY stores absolute viewport rows there, which
// duplicates frames when the terminal scrolls. Instead the N banner lines are
// printed once, then every frame moves up relatively with ESC[<N>A and clears
// each line with ESC[2K before rewriting it.
//
// Safety: animations and colors are disabled automatically when stderr is not
// a TTY (pipes, CI, JSON consumers), when NO_COLOR / OPENBRIDGE_NO_UI is set,
// or when the caller opts out (claude -p / --print / --output-format). In that
// mode every step degrades to one plain `[openbridge]` stderr line so stdout
// and structured output are never corrupted.

import { VERSION } from './version.js';

export const UI_VERSION = VERSION;

export const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  brightCyan: '\x1b[96m',
  brightGreen: '\x1b[92m',
  brightWhite: '\x1b[97m',
  clearLine: '\r\x1b[2K',
  hideCursor: '\x1b[?25l',
  showCursor: '\x1b[?25h',
};

/** Braille spinner frames (10-step smooth rotation). */
export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/** OpenCode → Claude Code dual-theme palette. */
export const THEME = {
  opencodeMint: [16, 185, 129], // #10B981
  opencodeCyan: [56, 189, 248], // #38BDF8
  bridgeSilver: [203, 213, 225], // #CBD5E1
  bridgeSand: [231, 198, 182], // #E7C6B6
  claudePeach: [224, 159, 125], // #E09F7D
  claudeCoral: [217, 119, 87], // #D97757
  shimmerMint: [167, 243, 208], // #A7F3D0
  shimmerSand: [245, 208, 197], // #F5D0C5
  shimmerCoral: [253, 186, 116], // #FDBA74
  errorRed: [248, 113, 113],
  warnAmber: [251, 191, 36],
  white: [255, 255, 255],
};

/** Horizontal gradient stops: OpenCode mint/cyan → silver-sand → Claude coral. */
export const GRADIENT_STOPS = [
  { at: 0, rgb: THEME.opencodeMint },
  { at: 0.25, rgb: THEME.opencodeCyan },
  { at: 0.48, rgb: THEME.bridgeSilver },
  { at: 0.6, rgb: THEME.bridgeSand },
  { at: 0.8, rgb: THEME.claudePeach },
  { at: 1, rgb: THEME.claudeCoral },
];

/** Shimmer glow colors: bright mint (OpenCode) → coral-peach (Claude). */
export const SHIMMER_STOPS = [
  { at: 0, rgb: THEME.shimmerMint },
  { at: 0.5, rgb: THEME.shimmerSand },
  { at: 1, rgb: THEME.shimmerCoral },
];

const clamp01 = (v) => Math.max(0, Math.min(1, v));

export function mixRgb(a, b, t) {
  const k = clamp01(t);
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
  ];
}

function sampleStops(stops, t) {
  const p = clamp01(t);
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (p <= b.at) {
      const span = b.at - a.at || 1;
      return mixRgb(a.rgb, b.rgb, (p - a.at) / span);
    }
  }
  return stops[stops.length - 1].rgb.slice();
}

/** Smooth 24-bit RGB at position t (0..1) along the banner gradient. */
export function gradientRgb(t) {
  return sampleStops(GRADIENT_STOPS, t);
}

/** Shimmer glow color at horizontal position t (0=OpenCode, 1=Claude). */
export function shimmerRgb(t) {
  return sampleStops(SHIMMER_STOPS, t);
}

const PALETTE16 = [
  ['30', '40', [0, 0, 0]],
  ['31', '41', [205, 49, 49]],
  ['32', '42', [13, 188, 121]],
  ['33', '43', [229, 229, 16]],
  ['34', '44', [36, 114, 200]],
  ['35', '45', [188, 63, 188]],
  ['36', '46', [17, 168, 205]],
  ['37', '47', [229, 229, 229]],
  ['90', '100', [102, 102, 102]],
  ['91', '101', [241, 76, 76]],
  ['92', '102', [35, 209, 139]],
  ['93', '103', [245, 245, 67]],
  ['94', '104', [59, 142, 234]],
  ['95', '105', [214, 112, 214]],
  ['96', '106', [41, 184, 219]],
  ['97', '107', [255, 255, 255]],
];

function nearest16(rgb) {
  let best = PALETTE16[0];
  let bestDist = Infinity;
  for (const entry of PALETTE16) {
    const c = entry[2];
    const d = (rgb[0] - c[0]) ** 2 + (rgb[1] - c[1]) ** 2 + (rgb[2] - c[2]) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = entry;
    }
  }
  return best;
}

function rgbTo256([r, g, b]) {
  const q = (v) => Math.round((v / 255) * 5);
  const r6 = q(r);
  const g6 = q(g);
  const b6 = q(b);
  const cubeIndex = 16 + 36 * r6 + 6 * g6 + b6;
  const cubeRgb = [r6 * 51, g6 * 51, b6 * 51];
  const cubeDist = (r - cubeRgb[0]) ** 2 + (g - cubeRgb[1]) ** 2 + (b - cubeRgb[2]) ** 2;
  const grayStep = Math.round(((r + g + b) / 3 / 255) * 23);
  const grayVal = 8 + grayStep * 10;
  const grayIndex = 232 + grayStep;
  const grayDist = (r - grayVal) ** 2 + (g - grayVal) ** 2 + (b - grayVal) ** 2;
  return grayDist < cubeDist ? grayIndex : cubeIndex;
}

/** Detect supported color depth: 24 (TrueColor), 8 (256-color) or 4 (16-color). */
export function detectColorDepth(env = process.env) {
  const ct = String(env?.COLORTERM || '').toLowerCase();
  if (ct.includes('truecolor') || ct.includes('24bit')) return 24;
  const term = String(env?.TERM || '').toLowerCase();
  if (term.includes('truecolor') || term.includes('24bit') || term.includes('direct')) return 24;
  if (
    term.includes('256color') ||
    term.includes('kitty') ||
    term.includes('alacritty') ||
    term.includes('wezterm') ||
    env?.TERM_PROGRAM === 'iTerm.app' ||
    env?.TERM_PROGRAM === 'vscode'
  ) {
    return 8;
  }
  return 4;
}

export function ansiFg(rgb, depth = 24) {
  if (depth >= 24) return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
  if (depth >= 8) return `\x1b[38;5;${rgbTo256(rgb)}m`;
  return `\x1b[${nearest16(rgb)[0]}m`;
}

export function ansiBg(rgb, depth = 24) {
  if (depth >= 24) return `\x1b[48;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
  if (depth >= 8) return `\x1b[48;5;${rgbTo256(rgb)}m`;
  return `\x1b[${nearest16(rgb)[1]}m`;
}

// ---------------------------------------------------------------------------
// Crisp 5-line Unicode half-block OPENBRIDGE wordmark (width 59 ≤ 68 cols)
// ---------------------------------------------------------------------------

const WORDMARK_HEIGHT = 5;
const WORDMARK_GLYPHS = {
  O: ['▄███▄', '█   █', '█   █', '█   █', '▀███▀'],
  P: ['████▄', '█   █', '████▀', '█    ', '█    '],
  E: ['█████', '█    ', '████▀', '█    ', '█████'],
  N: ['█   █', '██  █', '█ █ █', '█  ██', '█   █'],
  B: ['████▄', '█   █', '████▀', '█   █', '████▀'],
  R: ['████▄', '█   █', '████▀', '█  █ ', '█   █'],
  I: ['█████', '  █  ', '  █  ', '  █  ', '█████'],
  D: ['████▄', '█   █', '█   █', '█   █', '████▀'],
  G: ['▄███▄', '█    ', '█  ██', '█   █', '▀███▀'],
};

function buildWordmarkRows(word = 'OPENBRIDGE') {
  const letters = [...word].map((ch) => WORDMARK_GLYPHS[ch] || WORDMARK_GLYPHS.O);
  const rows = [];
  for (let r = 0; r < WORDMARK_HEIGHT; r++) {
    let line = '';
    for (let i = 0; i < letters.length; i++) {
      line += letters[i][r] + (i < letters.length - 1 ? ' ' : '');
    }
    rows.push(line.replace(/\s+$/, ''));
  }
  return rows;
}

/** Plain 5-line half-block wordmark, max width 59 columns. */
export const WORDMARK_ROWS = buildWordmarkRows();
export const WORDMARK_WIDTH = Math.max(...WORDMARK_ROWS.map((r) => [...r].length));
export const BANNER_WIDTH = Math.max(59, WORDMARK_WIDTH);

export const BANNER_SUBTITLE = 'Zero-Config Multi-Provider Gateway for Claude Code';
export const BRIDGE_BAR = 'opencode  ╰──────────────◈──────────────╯  claude code';

/** Visible width helper (strips ANSI SGR/CSI sequences). */
export function visibleWidth(text) {
  return String(text || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').length;
}

function colorByColumn(text, totalWidth, { depth, shimmerColumn = null, shimmerRadius = 5 } = {}) {
  const chars = [...String(text || '')];
  const lastCol = Math.max(1, totalWidth - 1);
  return chars
    .map((ch, i) => {
      if (ch === ' ') return ' ';
      const t = clamp01(i / lastCol);
      // Snap the nearest column to each palette stop so the exact OpenCode
      // cyan / bridge silver-sand / Claude coral stops are present on screen.
      const stop = GRADIENT_STOPS.find((s) => Math.round(s.at * lastCol) === i);
      let rgb = stop ? stop.rgb.slice() : gradientRgb(t);
      if (shimmerColumn !== null) {
        const dist = Math.abs(i - shimmerColumn);
        const strength = Math.max(0, 1 - dist / Math.max(1, shimmerRadius));
        if (strength >= 0.999) {
          rgb = shimmerRgb(t);
        } else if (strength > 0) {
          rgb = mixRgb(rgb, shimmerRgb(t), strength * 0.95);
        }
      }
      return `${ansiFg(rgb, depth)}\x1b[1m${ch}\x1b[0m`;
    })
    .join('');
}

function renderSubtitleBar({ depth, version }) {
  const badge = `openbridge v${version}`;
  const beforeBadge = ` ${BANNER_SUBTITLE}  ·  `;
  const badgeText = `${badge} `;
  const fullLen = [...beforeBadge].length + [...badgeText].length;
  const barLen = Math.max(59, fullLen);
  const padLeft = Math.max(0, Math.floor((barLen - fullLen) / 2));
  const padRight = Math.max(0, barLen - padLeft - fullLen);
  const barRgb = mixRgb(gradientRgb(0.35), [2, 6, 23], 0.7);
  const badgeBg = ansiBg(THEME.claudeCoral, depth);
  const badgeFg = ansiFg([255, 255, 255], depth);
  const barBg = ansiBg(barRgb, depth);
  const barFg = ansiFg([226, 232, 240], depth);
  // Keep text runs contiguous (no per-character escapes) while still
  // rendering a glowing full-width subtitle bar with a terracotta badge.
  return (
    `  ${barBg}${' '.repeat(padLeft)}` +
    `${barFg}\x1b[1m${beforeBadge}` +
    `${badgeBg}${badgeFg}\x1b[1m${badgeText}` +
    `${barBg}${' '.repeat(padRight)}\x1b[0m`
  );
}

/**
 * Render the banner. Plain when color=false; otherwise the horizontal
 * OpenCode → Claude Code TrueColor gradient with automatic 256/16-color
 * fallback and optional shimmer highlight column.
 */
export function renderBanner({
  color = false,
  depth = 24,
  shimmerColumn = null,
  shimmerRadius = 5,
  version = UI_VERSION,
  title = null,
} = {}) {
  const rows = title ? buildWordmarkRows(title) : WORDMARK_ROWS;
  if (!color) {
    return [...rows, BRIDGE_BAR, `  ${BANNER_SUBTITLE}  ·  openbridge v${version}`].join('\n');
  }
  const opts = { depth, shimmerColumn, shimmerRadius };
  const art = rows.map((row) => colorByColumn(row, BANNER_WIDTH, opts));
  const bridge = colorByColumn(BRIDGE_BAR, BANNER_WIDTH, opts);
  const subtitle = renderSubtitleBar({ depth, version });
  return [...art, bridge, subtitle].join('\n');
}

/** Plain banner text (wordmark + bridge bar + subtitle). */
export function banner() {
  return renderBanner({ color: false });
}

export function supportsAnsi(stream = process.stderr, env = process.env) {
  if (!stream || !stream.isTTY) return false;
  if (env?.TERM === 'dumb') return false;
  if (env?.NO_COLOR) return false;
  if (env?.OPENBRIDGE_NO_UI === '1') return false;
  return true;
}

// ---------------------------------------------------------------------------
// Provider pills + summary panel
// ---------------------------------------------------------------------------

export function providerStatus(provider = {}) {
  if (provider.routable === false || provider.status === 'unavailable') {
    return { code: 'NO_KEY', text: '✖ NO KEY / UNSUPPORTED', tone: 'red', rgb: THEME.errorRed };
  }
  if (provider.freeLane === true || provider.id === 'opencode' || provider.status === 'free-lane') {
    return { code: 'FREE', text: '◈ FREE LANE', tone: 'cyan', rgb: THEME.opencodeCyan };
  }
  return { code: 'READY', text: '● READY', tone: 'green', rgb: THEME.opencodeMint };
}

function padPlain(text, width) {
  const len = visibleWidth(text);
  return `${text}${' '.repeat(Math.max(0, width - len))}`;
}

function wrapPlainText(text, max) {
  const value = String(text || '');
  if (visibleWidth(value) <= max) return [value];
  const indentMatch = /^(\s*)/.exec(value);
  const contIndent = `${indentMatch ? indentMatch[1] : ''}  `;
  const words = value.split(/(\s+)/).filter((w) => w.length); // keep spaces
  const lines = [];
  let current = '';
  const flush = () => {
    if (current.trim() !== '') lines.push(current.replace(/\s+$/, ''));
    current = '';
  };
  for (const word of words) {
    if (/^\s+$/.test(word)) {
      if (current) current += ' ';
      continue;
    }
    if (visibleWidth(current + word) <= max) {
      current += word;
      continue;
    }
    if (current.trim() !== '') {
      flush();
      current = contIndent;
    }
    // Hard-split a token longer than the line (e.g. a long path).
    let rest = word;
    while (visibleWidth((current ? '' : contIndent) + rest) > max) {
      const room = Math.max(8, max - visibleWidth(current || contIndent));
      lines.push(`${current || contIndent}${rest.slice(0, room)}`);
      rest = rest.slice(room);
      current = contIndent;
    }
    current = (current || contIndent) + rest;
  }
  if (current.trim() !== '') lines.push(current);
  return lines.length ? lines : [value];
}

function truncatePlain(text, max) {
  if (visibleWidth(text) <= max) return text;
  const plain = String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  return plain.slice(0, Math.max(0, max - 1)) + '…';
}

function colorizeLine(text, rgb, depth) {
  return `${ansiFg(rgb, depth)}\x1b[1m${text}\x1b[0m`;
}

function boxLines(contents, width, depth) {
  const inner = width - 2;
  const borderRgb = gradientRgb(0.42);
  const border = (s) => `${ansiFg(borderRgb, depth)}${s}`;
  const reset = '\x1b[0m';
  const out = [];
  const title = ' OPENBRIDGE PREFLIGHT ';
  out.push(`${border(`╭─${title}`)}${border('─'.repeat(Math.max(0, inner - title.length - 1)))}${border('╮')}${reset}`);
  for (let i = 0; i < contents.length; i++) {
    const item = contents[i];
    if (item && item.kind === 'sep') {
      out.push(`${border('├')}${border('─'.repeat(inner))}${border('┤')}${reset}`);
      continue;
    }
    const plain = truncatePlain(item.plain, inner - 4);
    const colored = item.colored && visibleWidth(plain) < visibleWidth(item.plain) ? plain : item.colored || item.plain;
    const padded = padPlain(colored, inner - 4);
    out.push(`${border('│')}${reset}  ${padded}  ${border('│')}${reset}`);
  }
  out.push(`${border('╰')}${border('─'.repeat(inner))}${border('╯')}${reset}`);
  return out.join('\n');
}

function buildSummaryItems(info = {}) {
  const items = [];
  const depth = info.__depth || 24;
  const push = (plain, colored = null, kind = 'line') => items.push({ kind, plain, colored: colored || plain });
  const pushSep = () => items.push({ kind: 'sep' });

  const inst = info.installation || info.environment || {};
  push('OpenCode Environment', null, 'header');
  if (inst.installed === false || (inst.installed === undefined && inst.binary === null)) {
    push('✖ Not installed', colorizeLine('✖ Not installed', THEME.errorRed, depth));
  } else {
    const version = inst.version ? `  ${inst.version}` : '';
    const line = `✔ Installed${version}`;
    push(line, colorizeLine(line, THEME.opencodeMint, depth));
  }
  if (inst.binary) push(`  Binary   ${inst.binary}`);
  if (inst.configDir || inst.configPath || (Array.isArray(inst.configPaths) && inst.configPaths.length)) {
    const cfg = inst.configDir || (Array.isArray(inst.configPaths) ? inst.configPaths.join(', ') : inst.configPath);
    push(`  Config   ${cfg}`);
  }
  if (inst.authPath || inst.authStatus) {
    const status = inst.authStatus ? ` · ${inst.authStatus}` : '';
    push(`  auth.json ${inst.authPath || '(env)'}${status}`);
  }
  if (inst.claudePath) push(`  Claude   ${inst.claudePath}`);

  pushSep();
  push('Connected Providers', null, 'header');
  const providers = Array.isArray(info.providers) ? info.providers : [];
  if (!providers.length) push('  (none detected)');
  for (const p of providers) {
    const status = providerStatus(p);
    const source = p.authSource || p.tokenSource || p.source || 'auth.json';
    const count = Number.isFinite(p.modelCount) ? p.modelCount : Number(p.models) || 0;
    const id = String(p.id || p.provider || 'unknown').padEnd(16);
    const plain = `${status.text}  ${id} ${source}  ${count} model${count === 1 ? '' : 's'}`;
    const colored = `${ansiFg(status.rgb, depth)}\x1b[1m${status.text}\x1b[0m  ${id} ${source}  ${count} model${count === 1 ? '' : 's'}`;
    push(plain, colored);
  }

  pushSep();
  push('Live Catalog & Active Session Route', null, 'header');
  const catalog = info.catalog || {};
  const total = Number.isFinite(catalog.total) ? catalog.total : Number(catalog.models) || 0;
  const free = Number.isFinite(catalog.free) ? catalog.free : Number(catalog.freeCount) || 0;
  push(`  Chat models   ${total} synced · ${free} free-tier available`);
  const routeLine = info.route ? `  Default route ${info.route}` : null;
  if (routeLine) push(routeLine, colorizeLine(routeLine, THEME.claudeCoral, depth));
  const haikuLine = info.haikuRoute ? `  Haiku route   ${info.haikuRoute}` : null;
  if (haikuLine) push(haikuLine, colorizeLine(haikuLine, THEME.claudeCoral, depth));
  const endpoint = info.proxy?.url || (info.port ? `http://127.0.0.1:${info.port}` : null);
  const proxyLine = endpoint ? `  Proxy         ${endpoint}` : null;
  if (proxyLine) push(proxyLine, colorizeLine(proxyLine, THEME.claudeCoral, depth));
  const session = info.session || {};
  const mode = session.mode || (session.resumed ? 'resumed' : 'new');
  const model = session.model || session.label || '(resolving…)';
  const sessionLine =
    mode === 'resumed'
      ? `Resumed Session · Restored: ${model}`
      : `New Session · Default: ${model}`;
  const fullSessionLine = `  ${sessionLine}`;
  push(fullSessionLine, colorizeLine(fullSessionLine, THEME.claudeCoral, depth));
  return items;
}

/**
 * Create the preflight UI.
 * enabled=false (default when stderr is not a TTY, NO_COLOR is set, or the
 * caller opts out for -p/--print) prints plain one-line `[openbridge]` statuses
 * to stderr with no ANSI codes and no carriage returns.
 */
export function createPreflight(options = {}) {
  const env = options.env || process.env;
  const stream = options.stream || process.stderr;
  const enabled =
    typeof options.enabled === 'boolean' ? options.enabled : supportsAnsi(stream, env);
  const animate = enabled && options.animate !== false;
  const depth = options.depth || detectColorDepth(env);
  const shimmerMs = Number.isFinite(options.shimmerMs) ? options.shimmerMs : 450;
  const fps = Number.isFinite(options.fps) && options.fps > 0 ? options.fps : 15;
  const version = options.version || UI_VERSION;

  let spinner = null;
  let cursorHidden = false;
  let bannerCancel = null;

  const write = (s) => {
    try {
      stream.write(s);
    } catch {
      /* stream closed mid-flight — ignore */
    }
  };
  const stopSpinner = () => {
    if (spinner) {
      clearInterval(spinner);
      spinner = null;
    }
  };
  const hideCursor = () => {
    if (!enabled || cursorHidden) return;
    cursorHidden = true;
    write(ANSI.hideCursor);
  };
  const showCursor = () => {
    if (!enabled || !cursorHidden) return;
    cursorHidden = false;
    write(ANSI.showCursor);
  };
  const formatMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`);

  const ui = {
    enabled,
    depth,
    /** Render the banner (animated shimmer on interactive TTYs). */
    banner() {
      if (!enabled) {
        write('[openbridge] preflight\n');
        return Promise.resolve();
      }
      const render = (shimmerColumn = null) =>
        renderBanner({ color: true, depth, shimmerColumn, version });
      const linesOf = (rendered) => rendered.split('\n');
      const drawFresh = (rendered) => {
        const lines = linesOf(rendered);
        for (const line of lines) write(`${line}\n`);
        return lines.length;
      };
      const redrawInPlace = (rendered, lineCount) => {
        const lines = linesOf(rendered);
        write(`\x1b[${lineCount}A\r`);
        for (const line of lines) write(`\x1b[2K${line}\n`);
      };
      if (!animate || shimmerMs <= 0) {
        write('\n');
        drawFresh(render(null));
        write('\n');
        return Promise.resolve();
      }
      const radius = 5;
      const interval = Math.max(16, Math.round(1000 / fps));
      const started = Date.now();
      hideCursor();
      // Start at the OpenCode (left) edge so the first visible frame carries the
      // bright mint glow, then sweep right and settle on the static gradient.
      let lineCount = drawFresh(render(0));
      return new Promise((resolve) => {
        let settled = false;
        let sawEndGlow = false;
        let timer = null;
        let guardTimer = null;
        const finish = ({ redraw = true } = {}) => {
          if (settled) return;
          settled = true;
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          if (guardTimer) {
            clearTimeout(guardTimer);
            guardTimer = null;
          }
          bannerCancel = null;
          if (redraw) {
            if (!sawEndGlow && Date.now() - started >= shimmerMs) {
              sawEndGlow = true;
              redrawInPlace(render(BANNER_WIDTH - 1), lineCount);
            }
            redrawInPlace(render(null), lineCount);
            write('\n');
          }
          showCursor();
          resolve();
        };
        bannerCancel = (opts) => finish({ redraw: opts?.redraw !== false });
        const tick = () => {
          const progress = Math.min(1, (Date.now() - started) / Math.max(1, shimmerMs));
          if (progress >= 1) {
            finish({ redraw: true });
            return;
          }
          const col = -radius + progress * (BANNER_WIDTH + radius * 2);
          redrawInPlace(render(col), lineCount);
        };
        // Keep both timers referenced while the banner is animating: the CLI
        // awaits this promise before doing any other work, so unref'ing them
        // would let Node exit before the shimmer completes.
        timer = setInterval(tick, interval);
        guardTimer = setTimeout(() => finish({ redraw: true }), shimmerMs + 120);
      });
    },

    /** Start a step; returns { update, succeed, fail, warn }. */
    beginStep(label) {
      const started = Date.now();
      if (!enabled) {
        write(`[openbridge] ${label}...\n`);
        return {
          update() {},
          succeed(detail) {
            const ms = Date.now() - started;
            write(`[openbridge] ok: ${label}${detail ? ' — ' + detail : ''} (${formatMs(ms)})\n`);
          },
          fail(detail) {
            const ms = Date.now() - started;
            write(`[openbridge] failed: ${label}${detail ? ' — ' + detail : ''} (${formatMs(ms)})\n`);
          },
          warn(detail) {
            const ms = Date.now() - started;
            write(`[openbridge] warn: ${label}${detail ? ' — ' + detail : ''} (${formatMs(ms)})\n`);
          },
        };
      }

      stopSpinner();
      let frame = 0;
      let suffix = '';
      const spinnerRgb = [THEME.opencodeCyan, THEME.opencodeMint, THEME.white];
      const render = () => {
        const rgb = spinnerRgb[frame % spinnerRgb.length];
        const glyph = SPINNER_FRAMES[frame % SPINNER_FRAMES.length];
        write(
          `${ANSI.clearLine}${ansiFg(rgb, depth)}\x1b[1m${glyph}\x1b[0m ${label}${suffix}`,
        );
      };
      render();
      spinner = setInterval(() => {
        frame = (frame + 1) % SPINNER_FRAMES.length;
        render();
      }, 80);
      if (typeof spinner.unref === 'function') spinner.unref();

      return {
        update(text) {
          if (text) {
            suffix = `  \x1b[2m${text}\x1b[0m`;
            render();
          }
        },
        succeed(detail) {
          stopSpinner();
          const ms = Date.now() - started;
          const tick = `${ansiFg(THEME.opencodeMint, depth)}\x1b[1m✔\x1b[0m`;
          const timing = `\x1b[2m${formatMs(ms)}\x1b[0m`;
          write(`${ANSI.clearLine}${tick} ${label}${detail ? `  \x1b[2m${detail}\x1b[0m` : ''}  ${timing}\n`);
        },
        fail(detail) {
          stopSpinner();
          const ms = Date.now() - started;
          const tick = `${ansiFg(THEME.errorRed, depth)}\x1b[1m✖\x1b[0m`;
          const timing = `\x1b[2m${formatMs(ms)}\x1b[0m`;
          write(`${ANSI.clearLine}${tick} ${label}${detail ? `  ${detail}` : ''}  ${timing}\n`);
        },
        warn(detail) {
          stopSpinner();
          const ms = Date.now() - started;
          const tick = `${ansiFg(THEME.warnAmber, depth)}\x1b[1m▲\x1b[0m`;
          const timing = `\x1b[2m${formatMs(ms)}\x1b[0m`;
          write(`${ANSI.clearLine}${tick} ${label}${detail ? `  ${detail}` : ''}  ${timing}\n`);
        },
      };
    },

    /** A plain detail line under the steps. */
    line(text) {
      if (enabled) write(`  ${text}\n`);
      else write(`[openbridge] ${text}\n`);
    },

    /** Connected-provider status block (kept for callers that only list). */
    providers(providers) {
      for (const p of providers || []) {
        const status = providerStatus(p);
        const detail = p.routable === false ? 'unsupported protocol' : 'connected';
        if (enabled) {
          write(
            `  ${ansiFg(status.rgb, depth)}\x1b[1m${status.text}\x1b[0m ${p.id} \x1b[2m(${detail})\x1b[0m\n`,
          );
        } else {
          write(`[openbridge] ${p.id} (${detail})\n`);
        }
      }
    },

    /** Structured summary box (or clean single-line logs when disabled). */
    summary(info = {}) {
      if (!enabled) {
        const safe = (s) => String(s || '').replace(/[\r\n]+/g, ' ').trim();
        const inst = info.installation || {};
        const parts = [];
        if (inst.installed !== false) {
          parts.push(`OpenCode${inst.version ? ' ' + inst.version : ''} installed`);
        } else {
          parts.push('OpenCode not installed');
        }
        if (inst.binary) parts.push(`binary=${inst.binary}`);
        if (inst.configDir) parts.push(`config=${inst.configDir}`);
        if (inst.authPath) parts.push(`auth.json=${inst.authPath}${inst.authStatus ? ' (' + inst.authStatus + ')' : ''}`);
        if (info.claude?.path || inst.claudePath) parts.push(`claude=${info.claude?.path || inst.claudePath}`);
        write(`[openbridge] environment: ${safe(parts.join(' · '))}\n`);
        for (const p of info.providers || []) {
          const status = providerStatus(p);
          const source = p.authSource || p.tokenSource || p.source || 'auth.json';
          const count = Number.isFinite(p.modelCount) ? p.modelCount : Number(p.models) || 0;
          write(
            `[openbridge] provider ${p.id}: ${status.text.replace(/^[^A-Z]+/, '')} · ${source} · ${count} model${count === 1 ? '' : 's'}\n`,
          );
        }
        const catalog = info.catalog || {};
        const total = Number.isFinite(catalog.total) ? catalog.total : Number(catalog.models) || 0;
        const free = Number.isFinite(catalog.free) ? catalog.free : Number(catalog.freeCount) || 0;
        write(`[openbridge] catalog: ${total} chat models, ${free} free-tier available\n`);
        if (info.route) write(`[openbridge] default route: ${info.route}\n`);
        if (info.haikuRoute) write(`[openbridge] haiku route: ${info.haikuRoute}\n`);
        const endpoint = info.proxy?.url || (info.port ? `http://127.0.0.1:${info.port}` : null);
        if (endpoint) write(`[openbridge] proxy: ${endpoint}\n`);
        const session = info.session || {};
        const mode = session.mode || (session.resumed ? 'resumed' : 'new');
        const model = session.model || session.label || '(resolving)';
        write(
          `[openbridge] session: ${
            mode === 'resumed' ? `Resumed Session · Restored: ${model}` : `New Session · Default: ${model}`
          }\n`,
        );
        return;
      }
      const infoWithDepth = { ...info, __depth: depth };
      const items = buildSummaryItems(infoWithDepth);
      // Section headers get OpenCode mint/cyan treatment.
      for (const item of items) {
        if (item.kind === 'header') {
          const original = item.plain;
          item.plain = `▸ ${original}`;
          item.colored = colorizeLine(`▸ ${original}`, THEME.opencodeCyan, depth);
        }
      }
      const maxContentWidth = Math.max(58, Math.min(100, (Number(stream.columns) || 110) - 8));
      const wrappedItems = [];
      for (const item of items) {
        if (item.kind === 'sep' || item.colored !== item.plain || visibleWidth(item.plain) <= maxContentWidth) {
          wrappedItems.push(item);
          continue;
        }
        for (const part of wrapPlainText(item.plain, maxContentWidth)) {
          wrappedItems.push({ kind: 'line', plain: part, colored: part });
        }
      }
      items.length = 0;
      items.push(...wrappedItems);
      let maxLen = 0;
      for (const item of items) {
        if (item.kind === 'sep') continue;
        maxLen = Math.max(maxLen, visibleWidth(item.colored));
      }
      const width = Math.max(68, maxLen + 6);
      write(`\n${boxLines(items, width, depth)}\n\n`);
    },

    /** Formatted help/error block (always plain, never animated). */
    block(text, tone = 'error') {
      const lines = Array.isArray(text) ? text : String(text).split('\n');
      showCursor();
      if (tone === 'error') {
        write(`\n${enabled ? ANSI.red + ANSI.bold : ''}openbridge:${enabled ? ANSI.reset : ''}\n`);
      } else {
        write('\n');
      }
      for (const l of lines) write(`${l}\n`);
    },

    cleanup() {
      stopSpinner();
      if (bannerCancel) {
        const cancel = bannerCancel;
        bannerCancel = null;
        cancel({ redraw: true });
      }
      showCursor();
      if (enabled) {
        // Belt-and-braces: always leave the terminal cursor visible.
        if (cursorHidden) {
          cursorHidden = false;
          write(ANSI.showCursor);
        }
      }
    },
  };
  return ui;
}

/** Non-interactive claude invocations: -p / --print / --output-format json. */
export function isPrintMode(claudeArgs = []) {
  return (claudeArgs || []).some(
    (a) =>
      a === '-p' ||
      a === '--print' ||
      a.startsWith('--print=') ||
      a === '--output-format' ||
      a.startsWith('--output-format=') ||
      a === '--output-format=json' ||
      a === '--output-format=stream-json',
  );
}

export const uiAnsi = ANSI;
