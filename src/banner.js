// src/banner.js — openbridge startup banner: lowercase geometric block
// wordmark, curved royal-blue bridge arch with an immediate draw + pulse
// animation, and a compact understated metadata line. Zero dependencies.
//
// Animation safety:
//   - Starts synchronously on the very first frame (no pre-delay), then uses
//     relative cursor moves (ESC[<N>A) + line clears (ESC[2K) so ConPTY and
//     ordinary terminals never scroll/flicker.
//   - Cursor is hidden while animating and restored on completion, cancel,
//     SIGINT/SIGTERM and process exit.
//   - Non-TTY/CI/NO_COLOR/TERM=dumb renders the final frame once with no
//     cursor-control or color escapes.
//   - Narrow terminals (< 64 columns) switch to a compact text + arch header
//     that never wraps.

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

/** OpenBridge logo palette. */
export const LOGO_COLORS = {
  white: [255, 255, 255], // #FFFFFF
  royalBlue: [0, 102, 255], // #0066FF
  spark: [56, 189, 248], // #38BDF8
  meta: [148, 163, 184], // #94A3B8 — understated slate metadata
};

export const BANNER_SUBTITLE = 'Zero-Config Gateway for Claude Code';
export const BANNER_TAGLINE = BANNER_SUBTITLE;
export const COMPACT_MIN_COLUMNS = 64;
export const BANNER_ANIMATION_MS = 550;
export const BANNER_REVEAL_MS = 300;

const clamp01 = (v) => Math.max(0, Math.min(1, v));

function mixRgb(a, b, t) {
  const k = clamp01(t);
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
  ];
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

function ansiFg(rgb, depth = 24) {
  if (depth >= 24) return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
  if (depth >= 8) return `\x1b[38;5;${rgbTo256(rgb)}m`;
  // Nearest 16-color approximation for arbitrary RGB.
  const palette = [
    ['30', [0, 0, 0]],
    ['31', [205, 49, 49]],
    ['32', [13, 188, 121]],
    ['33', [229, 229, 16]],
    ['34', [36, 114, 200]],
    ['35', [188, 63, 188]],
    ['36', [17, 168, 205]],
    ['37', [229, 229, 229]],
    ['90', [102, 102, 102]],
    ['91', [241, 76, 76]],
    ['92', [35, 209, 139]],
    ['93', [245, 245, 67]],
    ['94', [59, 142, 234]],
    ['95', [214, 112, 214]],
    ['96', [41, 184, 219]],
    ['97', [255, 255, 255]],
  ];
  let best = palette[0];
  let bestDist = Infinity;
  for (const entry of palette) {
    const c = entry[1];
    const d = (rgb[0] - c[0]) ** 2 + (rgb[1] - c[1]) ** 2 + (rgb[2] - c[2]) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = entry;
    }
  }
  return `\x1b[${best[0]}m`;
}

/** Royal blue with the canonical 256-color fallback 27 (#0066FF). */
function royalBlueFg(depth = 24) {
  if (depth >= 24) return '\x1b[38;2;0;102;255m';
  if (depth >= 8) return '\x1b[38;5;27m';
  return '\x1b[34m';
}

/** Bright bold white wordmark style. */
function whiteWordmarkFg(depth = 24) {
  if (depth >= 24) return '\x1b[1;97m\x1b[38;2;255;255;255m';
  return '\x1b[1;97m';
}

/** Bright cyan/electric-blue spark style (#38BDF8). */
function sparkFg(depth = 24) {
  if (depth >= 24) return `\x1b[1m${ansiFg(LOGO_COLORS.spark, 24)}`;
  if (depth >= 8) return '\x1b[1m\x1b[38;5;81m';
  return '\x1b[1;96m';
}

/** Understated metadata style (foreground only — no background boxes). */
function metaFg(depth = 24) {
  if (depth >= 24) return `\x1b[2m\x1b[38;2;${LOGO_COLORS.meta.join(';')}m`;
  if (depth >= 8) return `\x1b[2m${ansiFg(LOGO_COLORS.meta, 8)}`;
  return '\x1b[2m\x1b[37m';
}

// ---------------------------------------------------------------------------
// Lowercase geometric wordmark (6 rows tall, 56 columns wide, <= 64 cols)
// ---------------------------------------------------------------------------

const GLYPH_HEIGHT = 6;
const WORDMARK_GLYPHS = {
  o: ['     ', '▄▀▀▀▄', '█   █', '█   █', '▀▄▄▄▀', '     '],
  p: ['     ', '█▀▀▀▄', '█   █', '█   █', '█▄▄▄▀', '█    '],
  e: ['     ', '▄▀▀▀▄', '█▄▄▄█', '█    ', '▀▄▄▄▀', '     '],
  n: ['     ', '█▀▀▀▄', '█   █', '█   █', '█   █', '     '],
  b: ['█    ', '█▀▀▀▄', '█   █', '█   █', '█▄▄▄▀', '     '],
  r: ['    ', '█▀▀▄', '█   ', '█   ', '█   ', '    '],
  i: [' ▀ ', ' █ ', ' █ ', ' █ ', ' █ ', '   '],
  d: ['    █', '▄▀▀▀█', '█   █', '█   █', '▀▄▄▄█', '     '],
  g: ['     ', '▄▀▀▀▄', '█   █', '█   █', '▀▄▄▄█', '▄▄▄▄▀'],
};

/** Build the block-art rows for a lowercase word (default: openbridge). */
export function buildWordmarkRows(word = 'openbridge') {
  const glyphs = [...String(word)].map((ch) => WORDMARK_GLYPHS[ch] || WORDMARK_GLYPHS.o);
  const rows = [];
  for (let r = 0; r < GLYPH_HEIGHT; r++) {
    const line = glyphs.map((g) => g[r]).join(' ').replace(/\s+$/, '');
    rows.push(line);
  }
  return rows;
}

export const WORDMARK_ROWS = buildWordmarkRows('openbridge');
export const WORDMARK_WIDTH = Math.max(...WORDMARK_ROWS.map((r) => [...r].length));
export const LOGO_ROWS = WORDMARK_ROWS;

// ---------------------------------------------------------------------------
// Curved royal-blue bridge arch (generated on a half-block sub-pixel grid)
// ---------------------------------------------------------------------------

function buildArchRows(width, height, { thickness, rise, base, overlap }) {
  const cols = Math.max(1, Math.floor(width));
  const subRows = height * 2;
  const grid = Array.from({ length: subRows }, () => Array(cols).fill(false));
  for (let x = 0; x < cols; x++) {
    const t = cols === 1 ? 0 : (x - (cols - 1) / 2) / ((cols - 1) / 2);
    const center = base + rise * t * t;
    for (let y = 0; y < subRows; y++) {
      const overlapAmount = Math.min(y + 1, center + thickness) - Math.max(y, center);
      if (overlapAmount > overlap) grid[y][x] = true;
    }
  }
  const rows = [];
  for (let r = 0; r < height; r++) {
    let line = '';
    for (let x = 0; x < cols; x++) {
      const top = grid[2 * r][x];
      const bottom = grid[2 * r + 1][x];
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
    }
    rows.push(line);
  }
  return rows;
}

/** Full-width bridge arch directly under the wordmark (56 cols, 3 rows). */
export const ARCH_ROWS = buildArchRows(WORDMARK_WIDTH, 3, {
  thickness: 2.2,
  rise: 2.2,
  base: 0.8,
  overlap: 0.35,
});
export const BRIDGE_ARCH_ROWS = ARCH_ROWS;
/** Kept for compatibility with older imports; points at the arch band row. */
export const BRIDGE_BAR = ARCH_ROWS[1];

export function metadataLine(version = VERSION) {
  return `${BANNER_SUBTITLE}  ·  openbridge v${version}`;
}

export const BANNER_WIDTH = Math.max(
  WORDMARK_WIDTH,
  ...ARCH_ROWS.map((r) => [...r].length),
  [...metadataLine()].length,
);

// ---------------------------------------------------------------------------
// Compact layout for narrow terminals (< 64 columns)
// ---------------------------------------------------------------------------

const COMPACT_LABEL = 'openbridge';

function fitMetadata(version, maxColumns) {
  const full = metadataLine(version);
  const candidates = [
    full,
    `Zero-Config Gateway  ·  openbridge v${version}`,
    `openbridge v${version}`,
    `v${version}`,
  ];
  for (const c of candidates) {
    if ([...c].length <= maxColumns) return c;
  }
  const fallback = `v${version}`;
  return [...fallback].slice(0, Math.max(1, maxColumns)).join('');
}

function compactLayout(version, columns) {
  const cols = Math.max(1, Math.floor(columns));
  const artWidth = Math.max(1, Math.min(cols, 32));
  const archRows = buildArchRows(artWidth, 2, {
    thickness: 1.6,
    rise: 2.0,
    base: 0.3,
    overlap: 0.45,
  });
  const label = cols >= [...COMPACT_LABEL].length ? COMPACT_LABEL : [...COMPACT_LABEL].slice(0, cols).join('');
  const labelPad = Math.max(0, Math.floor((artWidth - [...label].length) / 2));
  const meta = fitMetadata(version, cols);
  const metaPad = Math.max(0, Math.floor((artWidth - [...meta].length) / 2));
  // If metadata is wider than the compact art, keep it left-aligned within the
  // terminal instead of adding a negative indent.
  const metaIndent = [...meta].length <= artWidth ? metaPad : 0;
  return {
    compact: true,
    artWidth,
    label,
    labelPad,
    archRows,
    meta,
    metaIndent,
    rows: 1 + archRows.length + 1,
  };
}

function fullLayout(version) {
  return {
    compact: false,
    artWidth: WORDMARK_WIDTH,
    wordmarkRows: WORDMARK_ROWS,
    archRows: ARCH_ROWS,
    meta: metadataLine(version),
    rows: WORDMARK_ROWS.length + ARCH_ROWS.length + 1,
  };
}

export function layoutFor({ version = VERSION, columns = 80, compact = null } = {}) {
  const cols = Number.isFinite(Number(columns)) && Number(columns) > 0 ? Number(columns) : 80;
  const useCompact = compact === null || compact === undefined ? cols < COMPACT_MIN_COLUMNS : Boolean(compact);
  return useCompact ? compactLayout(version, cols) : fullLayout(version);
}

// ---------------------------------------------------------------------------
// Frame rendering
// ---------------------------------------------------------------------------

/** Visible width helper (strips ANSI SGR/CSI sequences). */
export function visibleWidth(text) {
  return String(text || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').length;
}

function pulseRgbAt(column, centerColumn, radius) {
  const dist = Math.abs(column - centerColumn);
  if (dist >= radius) return null;
  const k = 1 - dist / radius;
  if (k <= 0) return null;
  // Mix royal blue -> spark cyan; center hits exact #38BDF8.
  return mixRgb(LOGO_COLORS.royalBlue, LOGO_COLORS.spark, Math.pow(k, 0.8));
}

function renderArchRows(archRows, opts) {
  const { color, depth, reveal, pulsePosition, sparkColumn, pulseRadius, artWidth } = opts;
  const span = Math.max(1, artWidth);
  const showAll = reveal >= 1;
  const revealCol = showAll ? artWidth - 1 : Math.min(artWidth - 1, Math.max(0, Math.floor(clamp01(reveal) * span)));
  const baseStyle = royalBlueFg(depth);
  const sparkStyle = sparkFg(depth);
  const reset = ANSI.reset;

  return archRows.map((row) => {
    const chars = [...row];
    // Determine last visible non-space column so we can trim trailing blanks.
    let last = -1;
    for (let c = 0; c < chars.length; c++) {
      if (chars[c] === ' ') continue;
      if (!showAll && c > revealCol) continue;
      last = c;
    }
    if (last < 0) return '';

    if (!color) {
      let out = '';
      for (let c = 0; c <= last; c++) {
        const ch = chars[c];
        const visible = showAll || c <= revealCol;
        out += visible ? ch : ' ';
      }
      return out.replace(/\s+$/, '');
    }

    let out = '';
    let active = null;
    const emit = (styleKey, sgr, ch) => {
      if (styleKey !== active) {
        if (active !== null) out += reset;
        if (styleKey !== 'space') out += sgr;
        active = styleKey;
      }
      out += ch;
    };

    let pulseCenter = null;
    if (pulsePosition !== null && pulsePosition !== undefined) {
      pulseCenter = clamp01(pulsePosition) * Math.max(0, artWidth - 1);
    }

    for (let c = 0; c <= last; c++) {
      const ch = chars[c];
      const visible = showAll || c <= revealCol;
      if (!visible || ch === ' ') {
        emit('space', '', ' ');
        continue;
      }
      // Leading spark while the arch draws in from left to right.
      if (!showAll && sparkColumn !== null && sparkColumn !== undefined && c === sparkColumn) {
        emit('spark', sparkStyle, ch);
        continue;
      }
      if (!showAll && sparkColumn !== null && sparkColumn !== undefined) {
        const d = sparkColumn - c;
        if (d > 0 && d <= 2) {
          const strength = 1 - d / 3;
          const rgb = mixRgb(LOGO_COLORS.royalBlue, LOGO_COLORS.spark, strength);
          emit(`mix:${rgb.join(',')}`, `${ANSI.bold}${ansiFg(rgb, depth)}`, ch);
          continue;
        }
      }
      // Completed-arch luminous pulse sweeping left -> right.
      if (pulseCenter !== null) {
        const rgb = pulseRgbAt(c, pulseCenter, pulseRadius);
        if (rgb) {
          const isCore = Math.abs(c - pulseCenter) < 0.75;
          const sgr = isCore ? sparkStyle : `${ANSI.bold}${ansiFg(rgb, depth)}`;
          emit(isCore ? 'spark' : `pulse:${rgb.join(',')}`, sgr, ch);
          continue;
        }
      }
      emit('blue', baseStyle, ch);
    }
    if (active !== null) out += reset;
    return out;
  });
}

function renderWordmarkFull({ color, depth, rows }) {
  const white = whiteWordmarkFg(depth);
  const reset = ANSI.reset;
  return rows.map((row) => {
    const trimmed = row.replace(/\s+$/, '');
    if (!trimmed) return '';
    return color ? `${white}${trimmed}${reset}` : trimmed;
  });
}

function renderCompactLabel(layout, { color, depth }) {
  const pad = ' '.repeat(layout.labelPad);
  if (!layout.label) return '';
  if (!color) return `${pad}${layout.label}`;
  return `${pad}${whiteWordmarkFg(depth)}${layout.label}${ANSI.reset}`;
}

function renderMeta(layout, { color, depth }) {
  if (!layout.meta) return '';
  if (layout.compact) {
    const indent = ' '.repeat(layout.metaIndent || 0);
    return color ? `${indent}${metaFg(depth)}${layout.meta}${ANSI.reset}` : `${indent}${layout.meta}`;
  }
  return color ? `${metaFg(depth)}${layout.meta}${ANSI.reset}` : layout.meta;
}

/**
 * Render the openbridge banner.
 *
 * Options:
 *   color          include ANSI SGR colors (default false -> plain text)
 *   depth          color depth: 24, 8 or 4
 *   version        version string shown in the metadata line
 *   columns        terminal width used for compact/narrow layout selection
 *   compact        force compact layout (null/undefined -> auto when columns < 64)
 *   reveal         0..1 arch draw progress (phase 1); 1 = complete arch
 *   pulsePosition  0..1 luminous pulse position along the arch (phase 2), or null
 *   sparkColumn    leading spark column override during reveal
 *   showSubtitle   include metadata line (default true; false keeps a blank line)
 */
export function renderBanner({
  color = false,
  depth = 24,
  version = VERSION,
  columns = 80,
  compact = null,
  reveal = 1,
  pulsePosition = null,
  sparkColumn = undefined,
  pulseRadius = 7,
  showSubtitle = true,
  title = null,
} = {}) {
  const layout = layoutFor({ version, columns, compact });
  if (title) {
    // Optional custom wordmark text: keep it simple and predictable.
    const rows = buildWordmarkRows(String(title).toLowerCase());
    const width = Math.max(...rows.map((r) => [...r].length), 1);
    const arch = buildArchRows(width, layout.compact ? 2 : 3, layout.compact
      ? { thickness: 1.6, rise: 2.0, base: 0.3, overlap: 0.45 }
      : { thickness: 2.2, rise: 2.2, base: 0.8, overlap: 0.35 });
    layout.wordmarkRows = rows;
    layout.archRows = arch;
    layout.artWidth = width;
  }

  const artWidth = layout.artWidth;
  const normalizedReveal = clamp01(Number.isFinite(reveal) ? reveal : 1);
  let effectiveSpark = sparkColumn;
  if (effectiveSpark === undefined) {
    effectiveSpark = normalizedReveal < 1
      ? Math.min(artWidth - 1, Math.max(0, Math.floor(normalizedReveal * artWidth)))
      : null;
  }

  const lines = [];
  if (layout.compact) {
    lines.push(renderCompactLabel(layout, { color, depth }));
  } else {
    lines.push(...renderWordmarkFull({ color, depth, rows: layout.wordmarkRows || WORDMARK_ROWS }));
  }
  lines.push(
    ...renderArchRows(layout.archRows, {
      color,
      depth,
      reveal: normalizedReveal,
      pulsePosition,
      sparkColumn: effectiveSpark,
      pulseRadius,
      artWidth,
    }),
  );
  lines.push(showSubtitle ? renderMeta(layout, { color, depth }) : '');
  return lines.join('\n');
}

/** Plain settled banner text (wordmark + arch + metadata). */
export function banner(options = {}) {
  return renderBanner({ color: false, ...options });
}

// ---------------------------------------------------------------------------
// Environment guards + animation orchestration
// ---------------------------------------------------------------------------

export function isCI(env = process.env) {
  const raw = env?.CI;
  if (raw === undefined || raw === null || raw === '') return false;
  const v = String(raw).trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'no' || v === 'off');
}

export function isColorDisabled(env = process.env) {
  if (!env) return false;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== null && String(env.NO_COLOR) !== '') return true;
  if (String(env.TERM || '').trim().toLowerCase() === 'dumb') return true;
  if (String(env.OPENBRIDGE_NO_UI || '') === '1') return true;
  return false;
}

function safeWrite(stream, text) {
  try {
    stream?.write?.(text);
  } catch {
    /* stream closed mid-flight — ignore */
  }
}

/**
 * Immediately draw and animate the banner.
 *
 * Returns { promise, cancel } where the first frame is written synchronously
 * (zero pre-delay) before this function returns. cancel({ redraw = true })
 * settles the animation synchronously and restores the cursor.
 */
export function animateBanner({
  stream = process.stdout,
  env = process.env,
  version = VERSION,
  columns = undefined,
  depth = 24,
  animate = true,
  durationMs = BANNER_ANIMATION_MS,
  fps = 60,
  compact = null,
  onCursorHidden = null,
  onCursorShown = null,
} = {}) {
  const streamColumns =
    Number.isFinite(Number(columns)) && Number(columns) > 0
      ? Number(columns)
      : Number.isFinite(Number(stream?.columns)) && Number(stream?.columns) > 0
        ? Number(stream?.columns)
        : 80;
  const cols = Math.max(1, Math.floor(streamColumns));
  const isTTY = Boolean(stream && stream.isTTY);
  const plainOnly = !isTTY || isCI(env) || isColorDisabled(env);
  const useCompact = compact === null || compact === undefined ? cols < COMPACT_MIN_COLUMNS : Boolean(compact);

  const totalMs = Number.isFinite(Number(durationMs)) ? Math.max(0, Number(durationMs)) : BANNER_ANIMATION_MS;

  // Static paths: non-TTY / piped / CI / NO_COLOR / TERM=dumb / --no-animation.
  if (plainOnly || !animate || totalMs <= 0) {
    const color = !plainOnly;
    const frame = renderBanner({
      color,
      depth,
      version,
      columns: cols,
      compact: useCompact,
    });
    safeWrite(stream, `${frame}\n`);
    return { promise: Promise.resolve(), cancel() {} };
  }

  // Interactive TTY animation.
  const phase1Ms = Math.max(1, Math.round(totalMs * (BANNER_REVEAL_MS / BANNER_ANIMATION_MS)));
  const layout = layoutFor({ version, columns: cols, compact: useCompact });
  const lineCount = layout.rows;
  const frameFor = (elapsed) => {
    if (elapsed < phase1Ms) {
      const progress = clamp01(elapsed / phase1Ms);
      return renderBanner({
        color: true,
        depth,
        version,
        columns: cols,
        compact: useCompact,
        reveal: progress,
        pulsePosition: null,
        showSubtitle: false,
      });
    }
    const pulseProgress = clamp01((elapsed - phase1Ms) / Math.max(1, totalMs - phase1Ms));
    return renderBanner({
      color: true,
      depth,
      version,
      columns: cols,
      compact: useCompact,
      reveal: 1,
      pulsePosition: pulseProgress,
      showSubtitle: false,
    });
  };

  const finalFrame = renderBanner({
    color: true,
    depth,
    version,
    columns: cols,
    compact: useCompact,
    reveal: 1,
    pulsePosition: null,
    showSubtitle: true,
  });

  let resolvePromise;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });

  let settled = false;
  let cursorHidden = false;
  let interval = null;
  let guard = null;
  let startTime = Date.now();

  const onExit = () => {
    if (cursorHidden) {
      cursorHidden = false;
      safeWrite(stream, ANSI.showCursor);
    }
  };
  const signalHandlers = new Map();
  const removeProcessListeners = () => {
    process.removeListener('exit', onExit);
    for (const [sig, handler] of signalHandlers) {
      process.removeListener(sig, handler);
    }
    signalHandlers.clear();
  };
  const addSignalGuard = (sig) => {
    const handler = () => {
      onExit();
      if (process.listenerCount(sig) === 0) {
        // No other handler (e.g. standalone use): restore default signal exit.
        try {
          process.kill(process.pid, sig);
        } catch {
          /* ignore */
        }
      }
    };
    signalHandlers.set(sig, handler);
    process.once(sig, handler);
  };

  const hideCursor = () => {
    if (cursorHidden) return;
    cursorHidden = true;
    safeWrite(stream, ANSI.hideCursor);
    process.once('exit', onExit);
    addSignalGuard('SIGINT');
    addSignalGuard('SIGTERM');
    if (typeof onCursorHidden === 'function') onCursorHidden();
  };
  const showCursor = () => {
    if (!cursorHidden) {
      removeProcessListeners();
      return;
    }
    cursorHidden = false;
    safeWrite(stream, ANSI.showCursor);
    removeProcessListeners();
    if (typeof onCursorShown === 'function') onCursorShown();
  };

  const drawFresh = (rendered) => {
    for (const line of rendered.split('\n')) safeWrite(stream, `${line}\n`);
  };
  const redrawInPlace = (rendered, count) => {
    safeWrite(stream, `\x1b[${count}A\r`);
    for (const line of rendered.split('\n')) safeWrite(stream, `\x1b[2K${line}\n`);
  };

  const finish = ({ redraw = true } = {}) => {
    if (settled) return;
    settled = true;
    if (interval) {
      clearInterval(interval);
      interval = null;
    }
    if (guard) {
      clearTimeout(guard);
      guard = null;
    }
    if (redraw) {
      redrawInPlace(finalFrame, lineCount);
      safeWrite(stream, '\n');
    }
    showCursor();
    resolvePromise();
  };

  // First frame is written synchronously right now — no artificial pre-delay.
  hideCursor();
  drawFresh(frameFor(0));

  const intervalMs = Math.max(16, Math.round(1000 / (Number.isFinite(fps) && fps > 0 ? fps : 60)));
  interval = setInterval(() => {
    if (settled) return;
    const elapsed = Date.now() - startTime;
    if (elapsed >= totalMs) {
      finish({ redraw: true });
      return;
    }
    redrawInPlace(frameFor(elapsed), lineCount);
  }, intervalMs);

  guard = setTimeout(() => {
    const elapsed = Date.now() - startTime;
    if (elapsed >= totalMs) finish({ redraw: true });
  }, totalMs + 60);
  // Keep timers referenced so Node never exits before the short animation ends.
  if (typeof interval.ref === 'function' && interval.hasRef && !interval.hasRef()) interval.ref();
  if (typeof guard.ref === 'function' && guard.hasRef && !guard.hasRef()) guard.ref();

  return {
    promise,
    cancel(opts) {
      finish({ redraw: opts?.redraw !== false });
    },
    get settled() {
      return settled;
    },
  };
}
