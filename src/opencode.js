// src/opencode.js — local OpenCode discovery & auth reader.
//
// Zero-dependency. Every reader is defensive: a missing or malformed file is
// simply "not found", never a crash. All functions accept injected
// { homedir, env, platform } so tests can point discovery at mock files.

import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { resolveExecutablePath, spawnSafe, spawnSyncSafe } from './spawn.js';
import { VERSION as PACKAGE_VERSION } from './version.js';

export const VERSION = PACKAGE_VERSION;
export { spawnSafe, spawnSyncSafe } from './spawn.js';

export const ZEN_BASE_URL = 'https://opencode.ai/zen/v1';

/**
 * OpenCode Go gateway (OpenAI-compatible). OpenCode Console shares workspace
 * API keys between Zen and Go, so a Go session can reuse the "opencode" key.
 */
export const OPENCODE_GO_BASE_URL = 'https://opencode.ai/zen/go/v1';

/**
 * Preferred providers for the initial model when opencode.json has no
 * "model": subscription/paid providers first, the free Zen fallback last
 * (its key may be expired or its free tier may reject bridged traffic).
 */
export const PROVIDER_PRIORITY = ['opencode-go', 'nvidia', 'google', 'openrouter', 'anthropic', 'openai'];

/** Timeout (ms) for the one optional network call (live Zen /models probe). */
export const MODELS_FETCH_TIMEOUT_MS = 1500;

/** Curated Zen free coding models, used only when nothing can be discovered. */
export const CURATED_ZEN_FREE_MODELS = [
  'big-pickle',
  'mimo-v2.6-flash-free',
  'deepseek-v4.1-flash-free',
  'glm-5.3-flash-free',
  'minimax-m3.1-flash-free',
  'beam-free',
  'nemotron-3.5-lightning-free',
  'jev-1.13-free',
  'longcat-2.5-preview-free',
  'cat-jam-free',
];

/** Preference order for automatic default-model selection (free, tool-capable). */
const FREE_MODEL_PREFERENCE = [
  'big-pickle',
  'deepseek-v4.1-flash-free',
  'glm-5.3-flash-free',
  'minimax-m3.1-flash-free',
  'mimo-v2.6-flash-free',
  'beam-free',
  'nemotron-3.5-lightning-free',
  'jev-1.13-free',
  'longcat-2.5-preview-free',
  'cat-jam-free',
];

/**
 * Built-in directory for providers whose base URL / protocol is not in
 * OpenCode's models cache. `compat` is the wire protocol OpenBridge can speak:
 * 'openai' (chat-completions translation) or 'anthropic' (native passthrough).
 */
export const PROVIDER_DIRECTORY = {
  'opencode-go': { baseUrl: OPENCODE_GO_BASE_URL, compat: 'openai' },
  openai: { baseUrl: 'https://api.openai.com/v1', compat: 'openai' },
  google: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', compat: 'openai' },
  groq: { baseUrl: 'https://api.groq.com/openai/v1', compat: 'openai' },
  mistral: { baseUrl: 'https://api.mistral.ai/v1', compat: 'openai' },
  xai: { baseUrl: 'https://api.x.ai/v1', compat: 'openai' },
  perplexity: { baseUrl: 'https://api.perplexity.ai', compat: 'openai' },
  together: { baseUrl: 'https://api.together.xyz/v1', compat: 'openai' },
  anthropic: { baseUrl: 'https://api.anthropic.com/v1', compat: 'anthropic' },
};

/**
 * True when a model entry is a text/chat model. Image-generation, audio/TTS,
 * transcription and embedding models (output modalities without "text") are
 * excluded from default selection and --list.
 */
export function isChatModel(m) {
  const modalities = m?.modalities;
  if (!modalities || typeof modalities !== 'object') return true;
  const out = modalities.output;
  if (Array.isArray(out) && out.length && !out.includes('text')) return false;
  return true;
}

export class OpenBridgeError extends Error {
  constructor(message, { hint, code } = {}) {
    super(message);
    this.name = 'OpenBridgeError';
    this.hint = hint;
    this.code = code;
  }
}

/** User-Agent sent to upstreams (OPENBRIDGE_USER_AGENT overrides). */
export function userAgent(env = process.env) {
  return firstEnv(env, ['OPENBRIDGE_USER_AGENT']) || `openbridge/${VERSION}`;
}

// ---------------------------------------------------------------------------
// Path candidates (macOS / Linux / Windows, XDG-aware)
// ---------------------------------------------------------------------------

function firstEnv(env, names) {
  for (const n of names) {
    const v = env[n];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

/**
 * Base URL for a provider whose endpoint can be overridden from the
 * environment, or null when the provider has no such override. This is the
 * single resolution chain shared by discovery (`providerConnection`) and
 * chat routing (`resolveProviderUpstream`), so the two can never disagree:
 * for `opencode-go`, `OPENCODE_GO_BASE_URL` wins over the built-in Go
 * gateway, and neither the models cache nor `OPENBRIDGE_UPSTREAM_URL`
 * applies to it.
 */
function envBaseUrlFor(pid, env) {
  if (pid === 'opencode-go') {
    return (firstEnv(env, ['OPENCODE_GO_BASE_URL']) || OPENCODE_GO_BASE_URL).replace(/\/+$/, '');
  }
  return null;
}

/**
 * Candidate OpenCode directories on this machine, in preference order.
 * OpenCode respects XDG_*_HOME; on macOS/Windows it also uses the platform
 * app-data locations, and `~/.opencode` is supported as a legacy fallback.
 */
export function candidateDirs({ homedir = osHomedir(), env = process.env, platform = process.platform } = {}) {
  const config = [];
  const data = [];
  const cache = [];
  const add = (arr, p) => {
    if (p && !arr.includes(p)) arr.push(p);
  };

  const win = platform === 'win32';
  const mac = platform === 'darwin';

  // Explicit env overrides always win.
  add(config, firstEnv(env, ['XDG_CONFIG_HOME']));
  add(data, firstEnv(env, ['XDG_DATA_HOME']));
  add(cache, firstEnv(env, ['XDG_CACHE_HOME']));
  add(data, firstEnv(env, ['OPENCODE_HOME'])); // opencode "data root" style override

  const appData = firstEnv(env, win ? ['APPDATA'] : []);
  const localAppData = firstEnv(env, ['LOCALAPPDATA']);
  if (win) {
    add(config, appData);
    add(data, localAppData || appData);
    add(cache, localAppData || appData);
  } else if (mac) {
    add(config, join(homedir, 'Library', 'Application Support'));
    add(data, join(homedir, 'Library', 'Application Support'));
    add(cache, join(homedir, 'Library', 'Caches'));
  }

  // Plain-XDG defaults work on every platform (opencode respects XDG on mac/win too).
  add(config, join(homedir, '.config'));
  add(data, join(homedir, '.local', 'share'));
  add(cache, join(homedir, '.cache'));
  add(data, join(homedir, '.opencode')); // legacy

  return {
    config: config.map((d) => join(d, 'opencode')),
    data: data.map((d) => join(d, 'opencode')),
    cache: cache.map((d) => join(d, 'opencode')),
  };
}

// ---------------------------------------------------------------------------
// JSON / JSONC readers
// ---------------------------------------------------------------------------

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

export function readJsonFile(path) {
  // Windows briefly locks a file while it is being written/replaced, and a
  // reader may catch a partial write; retry a few times before giving up.
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      lastErr = err;
      if (err && err.code === 'ENOENT') return null;
      if (attempt < 4) {
        sleepSync(5 + attempt * 5);
        continue;
      }
    }
  }
  return null;
}

/** Minimal JSONC stripper that never touches string literals. */
export function stripJsoncComments(text) {
  let out = '';
  let mode = null; // null | "'" | '"' | 'line' | 'block'
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (mode === null) {
      if (c === '"' || c === "'") {
        mode = c;
        out += c;
        i++;
      } else if (c === '/' && n === '/') {
        mode = 'line';
        i += 2;
      } else if (c === '/' && n === '*') {
        mode = 'block';
        i += 2;
      } else {
        out += c;
        i++;
      }
    } else if (mode === 'line') {
      if (c === '\n') {
        mode = null;
        out += '\n';
      }
      i++;
    } else if (mode === 'block') {
      if (c === '*' && n === '/') {
        mode = null;
        out += ' ';
        i += 2;
      } else {
        if (c === '\n') out += '\n';
        i++;
      }
    } else {
      out += c;
      if (c === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (c === mode) mode = null;
      i++;
    }
  }
  return out;
}

function stripJsoncTrailingCommas(text) {
  let out = '';
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === '}' || text[j] === ']') continue;
    }
    out += ch;
  }
  return out;
}

export function readJsoncFile(path) {
  try {
    const text = stripJsoncTrailingCommas(stripJsoncComments(readFileSync(path, 'utf8')));
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function firstExisting(paths) {
  for (const p of paths) {
    if (p && existsSync(p)) return p;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/**
 * Locate the local OpenCode installation: auth.json, opencode.json(.jsonc)
 * and the models.json cache. Never throws; `found` is false when neither an
 * auth file nor a config file exists.
 */
/**
 * Every OpenCode config file that exists, lowest precedence first:
 * global config dirs, then the project's working directory (./opencode.json[c]).
 */
export function findConfigPaths({ homedir = osHomedir(), env = process.env, platform = process.platform, cwd = process.cwd() } = {}) {
  const dirs = candidateDirs({ homedir, env, platform });
  const out = [];
  const push = (p) => {
    if (!p || out.includes(p)) return;
    try {
      if (existsSync(p)) out.push(p);
    } catch {
      /* unreadable path: ignore */
    }
  };
  // candidateDirs().config is ordered highest-precedence first; reverse so
  // lower-precedence global dirs load first and higher-precedence ones override.
  for (const d of [...dirs.config].reverse()) {
    push(join(d, 'opencode.json'));
    push(join(d, 'opencode.jsonc'));
  }
  if (cwd) {
    push(join(cwd, 'opencode.json'));
    push(join(cwd, 'opencode.jsonc'));
  }
  return out;
}

function mergeProviderMap(target, source) {
  for (const [pid, p] of Object.entries(source || {})) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    const prev = target[pid] && typeof target[pid] === 'object' ? target[pid] : {};
    const next = { ...prev, ...p };
    for (const key of ['models', 'options']) {
      if (prev[key] && typeof prev[key] === 'object' && p[key] && typeof p[key] === 'object') {
        next[key] = { ...prev[key], ...p[key] };
      }
    }
    target[pid] = next;
  }
  return target;
}

/**
 * Merge one parsed opencode.json[c] into another using OpenCode's precedence:
 * later files (project > global) win for scalars, provider configs merge per
 * key, and disabled_providers accumulate.
 */
export function mergeOpenCodeConfig(target = {}, source = {}) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return target;
  for (const key of ['model', 'small_model', 'smallModel', 'default_agent']) {
    if (source[key] !== undefined && source[key] !== null) target[key] = source[key];
  }
  if (Array.isArray(source.disabled_providers)) {
    target.disabled_providers = [...new Set([...(target.disabled_providers || []), ...source.disabled_providers])];
  }
  if (Array.isArray(source.enabled_providers) && source.enabled_providers.length) {
    target.enabled_providers = [...source.enabled_providers];
  }
  for (const key of ['provider', 'providers']) {
    if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
      const base = target[key] && typeof target[key] === 'object' ? target[key] : {};
      target[key] = mergeProviderMap(base, source[key]);
    }
  }
  return target;
}

/** Load and merge every global + project opencode.json[c]; JSONC comments allowed. */
export function loadOpenCodeConfigs({ homedir, env, platform, cwd } = {}) {
  const paths = findConfigPaths({ homedir, env, platform, cwd });
  const config = {};
  const loaded = [];
  for (const p of paths) {
    const parsed = readJsoncFile(p);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    mergeOpenCodeConfig(config, parsed);
    loaded.push(p);
  }
  return { config, paths: loaded };
}

export function findOpenCode({ homedir, env = process.env, platform = process.platform, cwd = process.cwd() } = {}) {
  const dirs = candidateDirs({ homedir, env, platform });

  const authPath =
    firstExisting([firstEnv(env, ['OPENCODE_AUTH_JSON']), ...dirs.data.map((d) => join(d, 'auth.json'))]) || null;
  const loadedConfigs = loadOpenCodeConfigs({ homedir, env, platform, cwd });
  const configPaths = loadedConfigs.paths;
  const configPath = configPaths.length ? configPaths[configPaths.length - 1] : null;
  const modelsPath =
    firstExisting([
      firstEnv(env, ['OPENCODE_MODELS_PATH']),
      ...dirs.cache.map((d) => join(d, 'models.json')),
      ...dirs.data.map((d) => join(d, 'models.json')),
    ]) || null;

  const auth = authPath ? readJsonFile(authPath) : null;
  const config = loadedConfigs.config;
  const modelsCache = modelsPath ? readJsonFile(modelsPath) : null;

  return {
    found: Boolean(authPath || configPath),
    authPath,
    configPath,
    configPaths,
    modelsPath,
    auth: auth && typeof auth === 'object' && !Array.isArray(auth) ? auth : {},
    config: config && typeof config === 'object' && !Array.isArray(config) ? config : {},
    modelsCache,
    dirs,
  };
}

// ---------------------------------------------------------------------------
// Credential extraction
// ---------------------------------------------------------------------------

const PLACEHOLDER_SECRETS = new Set(['', 'changeme', 'your-key-here', 'xxx', 'null', 'undefined', 'token']);

/** Pull the first plausible secret out of an auth entry, newest schemas first. */
function pickSecret(entry) {
  if (!entry || typeof entry !== 'object') return null;
  for (const key of ['key', 'access', 'access_token', 'apiKey', 'api_key', 'apikey', 'token', 'id_token']) {
    const v = entry[key];
    if (typeof v === 'string') {
      const t = v.trim();
      if (t.length >= 8 && !PLACEHOLDER_SECRETS.has(t.toLowerCase())) return t;
    }
  }
  return null;
}

/** Recursively find a plausible secret in nested auth shapes (legacy tokens.default.access_token). */
function findSecretDeep(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findSecretDeep(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const direct = pickSecret(value);
  if (direct) return direct;
  for (const nested of Object.values(value)) {
    if (nested && typeof nested === 'object') {
      const found = findSecretDeep(nested, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Extract the OpenCode/Zen bearer credential.
 * Priority: env keys > OPENCODE_AUTH_CONTENT blob > auth.json ("opencode"/"zen"
 * provider first, then anything with a usable secret). Supports current
 * ({type:"api",key} / {type:"oauth",access,...}) and legacy nested
 * ({tokens:{default:{access_token}}}) auth.json shapes.
 */
export function extractZenToken(auth, env = process.env) {
  for (const name of ['OPENBRIDGE_ZEN_API_KEY', 'OPENCODE_ZEN_API_KEY', 'OPENCODE_API_KEY']) {
    const v = firstEnv(env, [name]);
    if (v) return { token: v, provider: 'opencode', source: 'env:' + name };
  }

  const blob = firstEnv(env, ['OPENCODE_AUTH_CONTENT']);
  if (blob) {
    try {
      const parsed = JSON.parse(blob);
      const fromBlob = extractZenToken(parsed, {});
      if (fromBlob) return { ...fromBlob, source: 'env:OPENCODE_AUTH_CONTENT' };
    } catch {
      /* fall through to disk */
    }
  }

  if (!auth || typeof auth !== 'object') return null;
  const keys = Object.keys(auth);
  const preferred = ['opencode', 'zen', 'opencode-zen', 'opencode-go'];
  const ordered = [
    ...preferred.filter((p) => keys.includes(p)),
    ...keys.filter((k) => !preferred.includes(k)),
  ];

  for (const providerId of ordered) {
    const entry = auth[providerId];
    if (!entry || typeof entry !== 'object') continue;
    const token = pickSecret(entry) || findSecretDeep(entry);
    if (token) {
      return {
        token,
        provider: providerId,
        kind: entry.type || (token.startsWith('oc_sk_') ? 'api' : 'oauth'),
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Model catalog: OpenCode's local models.json cache + live Zen /models
// ---------------------------------------------------------------------------

/**
 * Read OpenCode's models cache ({providerID:{name,models:{id:meta}}}) into a
 * flat list. With `{ provider }`, scope to that single provider (e.g. the
 * active one) instead of flattening every provider in the cache. Non-chat
 * models (image/audio/embedding output) are always filtered out.
 */
export function modelIdsFromCache(modelsCache, { provider } = {}) {
  const out = [];
  if (!modelsCache || typeof modelsCache !== 'object') return out;
  const entries = provider
    ? [[provider, modelsCache[provider]]]
    : Object.entries(modelsCache);
  for (const [provider, entry] of entries) {
    if (!entry || typeof entry !== 'object') continue;
    let map = entry.models;
    if (!map || typeof map !== 'object') {
      // Tolerate a flat provider->models mapping without the wrapper object.
      map = entry.id || entry.name ? null : entry;
    }
    if (!map || typeof map !== 'object') continue;
    for (const [key, m] of Object.entries(map)) {
      if (!m || typeof m !== 'object') continue;
      if (!isChatModel(m)) continue; // skip image/audio/embedding models
      const id = m.id || key;
      const pricing = m.pricing || m.cost || {};
      // models.dev stores prices as strings ("0", "0.00"); normalize before
      // the zero-price (free) check.
      const numeric = (v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v);
      const priceIn = numeric(pricing.input ?? pricing.text?.input?.price ?? pricing.input_price);
      const priceOut = numeric(pricing.output ?? pricing.text?.output?.price ?? pricing.output_price);
      const freeById = /(-free|big-pickle)$/i.test(id);
      const freeByPrice = priceIn === 0 && priceOut === 0 && (priceIn !== undefined || priceOut !== undefined);
      out.push({
        id,
        name: m.name || id,
        provider,
        free: Boolean(freeById || freeByPrice),
        tools: m.tool_call ?? m.capabilities?.tools?.supported ?? true,
        context: m.limit?.context ?? m.limit_context ?? null,
        source: 'cache',
      });
    }
  }
  return out;
}

/** Fetch a live OpenAI-compatible /models catalog. Never throws; returns {ok, status?, models}. */
export async function fetchZenModels({ baseUrl = ZEN_BASE_URL, token, timeoutMs = MODELS_FETCH_TIMEOUT_MS, fetchImpl = fetch, env = process.env, authScheme = 'bearer', providerId = 'opencode' } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const authHeaders =
    authScheme === 'x-api-key'
      ? { 'x-api-key': token, 'anthropic-version': '2023-06-01' }
      : { authorization: `Bearer ${token}` };
  try {
    const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/models`, {
      headers: {
        ...authHeaders,
        accept: 'application/json',
        'user-agent': userAgent(env),
      },
      signal: ctrl.signal,
    });
    if (!res.ok) return { ok: false, status: res.status };
    const json = await res.json();
    const data = Array.isArray(json?.data) ? json.data : [];
    const models = data
      .filter((m) => m && typeof m.id === 'string')
      .filter((m) => isChatModel(m))
      .map((m) => {
        const cost = m.cost || {};
        const priceIn = cost.text?.input?.price;
        const priceOut = cost.text?.output?.price;
        return {
          id: m.id,
          name: m.name || m.id,
          provider: providerId,
          free: (priceIn === 0 && priceOut === 0) || /(-free|big-pickle)/i.test(m.id),
          tools: m.capabilities?.tools?.supported ?? m.tool_call ?? true,
          context: m.limit?.context ?? null,
          recommendedApi: m.recommended_api ?? null,
          source: 'live',
        };
      });
    return { ok: true, models };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

/** Merge cache + live catalogs; live metadata wins on id collisions. */
export function mergeModelLists(cacheModels, liveModels) {
  const byId = new Map();
  for (const m of cacheModels || []) byId.set(m.id, m);
  for (const m of liveModels || []) byId.set(m.id, { ...byId.get(m.id), ...m, source: 'live' });
  return [...byId.values()].sort((a, b) => Number(b.free) - Number(a.free) || a.id.localeCompare(b.id));
}

/** Pick a reliable free tool-capable coding model from a catalog. */
export function selectDefaultModel(models) {
  const list = (models || []).filter((m) => m.tools !== false);
  const pool = list.length ? list : models || [];
  if (!pool.length) return null;
  // Tier 1: curated free coding models always win when present, in preference order.
  for (const id of FREE_MODEL_PREFERENCE) {
    if (pool.some((m) => m.id === id)) return id;
  }
  // Tier 2: score the rest — free, tool-capable, coding-flavored ids first.
  let best = null;
  let bestScore = -Infinity;
  pool.forEach((m, idx) => {
    const id = (m.id || '').toLowerCase();
    let score = -idx; // stable: earlier catalog entry wins ties
    if (m.free) score += 500;
    if (/-free$/.test(id)) score += 200;
    if (/(coder|code|flash|glm|deepseek|minimax|kimi|qwen|pickle|beam)/.test(id)) score += 20;
    if (m.tools === true) score += 5;
    if (score > bestScore) {
      bestScore = score;
      best = m;
    }
  });
  return best ? best.id : null;
}

// ---------------------------------------------------------------------------
// Upstream resolution (Zen gateway or an OpenAI-compatible custom provider)
// ---------------------------------------------------------------------------

/** Anthropic-family model ids get Zen's native /messages surface; others translate. */
export function modelFamily(modelId) {
  return /claude|anthropic/i.test(modelId || '') ? 'anthropic' : 'openai';
}

/**
 * Find a custom provider in opencode.json. With `wantId`, only that provider
 * is considered; otherwise the first custom/baseURL provider wins.
 * Base URL may live at the top level or under `options` (opencode's config shape).
 */
function findCustomProvider(config, wantId) {
  const providers = config.provider || config.providers || {};
  if (!providers || typeof providers !== 'object') return null;
  for (const [id, p] of Object.entries(providers)) {
    if (!p || typeof p !== 'object') continue;
    if (wantId && id !== wantId) continue;
    const options = p.options && typeof p.options === 'object' ? p.options : {};
    const baseUrl =
      p.baseURL || p.base_url || p.apiBase || p.api_base || p.base ||
      options.baseURL || options.base_url || options.apiBase || options.api_base;
    if (p.type === 'custom' || (baseUrl && typeof baseUrl === 'string')) {
      return {
        id,
        name: p.name || id,
        baseUrl: String(baseUrl).replace(/\/+$/, ''),
        apiKey: p.apiKey || p.api_key || p.apikey || options.apiKey || options.api_key || options.apikey || null,
      };
    }
  }
  return null;
}

/** Classify a models-cache provider entry's wire protocol. */
function classifyProviderCompat(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const npm = entry.npm || '';
  if (/anthropic/i.test(npm)) return 'anthropic';
  if (/openai/i.test(npm)) return 'openai';
  const api = entry.api || '';
  if (api && /\/(openai|v1|inference)/i.test(api)) return 'openai';
  return null;
}

function envKeyNamesFor(pid, cacheEntry) {
  const names = Array.isArray(cacheEntry?.env) ? cacheEntry.env.filter((n) => typeof n === 'string') : [];
  return [...names, `${String(pid).replace(/[^A-Z0-9]/gi, '_').toUpperCase()}_API_KEY`];
}

function stripExactPrefix(modelId, prefix) {
  return modelId && typeof modelId === 'string' && modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId;
}

/**
 * Resolve an explicitly requested `--provider <name>` upstream: credentials
 * from auth.json / env, base URL from the models cache (`api` field),
 * opencode.json custom providers, or the built-in directory. Protocol is
 * detected from the SDK package (`npm`) / URL shape: OpenAI-compatible
 * providers use chat-completions translation; Anthropic uses native
 * passthrough with x-api-key auth.
 */
async function resolveProviderUpstream({ pid, discovery, auth, config, configModelId, configSmallId, modelOverride, haikuOverride, envModel, envHaiku, env, log }) {
  const cacheEntry = discovery.modelsCache && typeof discovery.modelsCache[pid] === 'object' ? discovery.modelsCache[pid] : null;
  const custom = findCustomProvider(config, pid);

  let baseUrl = null;
  let compat = null;
  let token = null;
  let tokenSource = null;

  if (custom) {
    baseUrl = custom.baseUrl;
    compat = 'openai';
    token =
      custom.apiKey ||
      pickSecret(auth[pid]) ||
      findSecretDeep(auth[pid]) ||
      firstEnv(env, envKeyNamesFor(pid, cacheEntry)) ||
      null;
    tokenSource = custom.apiKey ? `opencode.json provider.${pid}` : auth[pid] ? 'auth.json' : 'env';
  } else {
    const directory = PROVIDER_DIRECTORY[pid] || {};
    // Providers with an env-overridable endpoint (opencode-go) resolve the
    // same way as in providerConnection; see envBaseUrlFor for precedence.
    baseUrl = envBaseUrlFor(pid, env) || cacheEntry?.api || directory.baseUrl || firstEnv(env, ['OPENBRIDGE_UPSTREAM_URL']) || null;
    if (!baseUrl) {
      throw new OpenBridgeError(`Unknown provider "${pid}": no API base URL found in OpenCode's models cache or OpenBridge's directory.`, {
        hint: `Built-in providers: ${Object.keys(PROVIDER_DIRECTORY).join(', ')}. For anything else, add a custom provider with a baseURL to opencode.json, or set OPENBRIDGE_UPSTREAM_URL.`,
        code: 'UNKNOWN_PROVIDER',
      });
    }
    compat = directory.compat || classifyProviderCompat(cacheEntry);
    if (!compat) {
      throw new OpenBridgeError(`Provider "${pid}" uses a wire protocol OpenBridge cannot bridge (only OpenAI-compatible and Anthropic endpoints are supported).`, {
        hint: `Pick an OpenAI-compatible provider (e.g. openrouter, nvidia, deepseek, groq) with --provider, or add a custom provider with a baseURL to opencode.json.`,
        code: 'UNSUPPORTED_PROVIDER_PROTOCOL',
      });
    }
    // Same credential rules as discovery (incl. the shared opencode-go key).
    const cred = resolveProviderCredential({ pid, auth, env, cacheEntry });
    token = cred ? cred.token : null;
    tokenSource = cred ? cred.source : null;
  }

  if (!token) {
    throw new OpenBridgeError(`No credentials found for provider "${pid}".`, {
      hint: `Run \`opencode auth login\` and connect ${pid}, or export ${envKeyNamesFor(pid, cacheEntry)[0]}.`,
      code: 'NO_PROVIDER_TOKEN',
    });
  }

  const prefix = `${pid}/`;
  let catalog = [];
  let model = modelOverride || envModel || null;
  let modelSource = model ? (modelOverride ? '--model flag' : 'OPENBRIDGE_MODEL env') : null;
  if (!model && configModelId && configModelId.startsWith(prefix)) {
    model = configModelId.slice(prefix.length);
    modelSource = 'opencode.json "model"';
  }
  if (!model) {
    const scoped = modelIdsFromCache(discovery.modelsCache, { provider: pid });
    const picked = selectDefaultModel(scoped);
    if (picked) {
      model = picked;
      modelSource = 'opencode models cache';
      catalog = scoped;
    } else if (custom) {
      // Custom providers define their models in opencode.json, not the cache.
      const entry = (config.provider || config.providers || {})[pid];
      const map = entry && typeof entry === 'object' ? entry.models : null;
      if (map && typeof map === 'object') {
        catalog = Object.entries(map)
          .filter(([, m]) => isChatModel(m && typeof m === 'object' ? m : {}))
          .map(([id, m]) => ({
            id,
            name: m && typeof m === 'object' && m.name ? m.name : id,
            provider: pid,
            free: false,
            tools: m && typeof m === 'object' ? m.tool_call ?? true : true,
            source: 'config',
          }));
        const picked2 = selectDefaultModel(catalog);
        if (picked2) {
          model = picked2;
          modelSource = 'opencode.json provider models';
        }
      }
    } else if (!scoped.length) {
      // Cache had nothing for this provider: try its live /models endpoint.
      log(`no cached models for ${pid}; probing ${baseUrl}/models`);
      const live = await fetchZenModels({ baseUrl, token, authScheme: 'bearer', providerId: pid });
      if (live.ok && live.models.length) {
        catalog = live.models;
        const pickedLive = selectDefaultModel(catalog);
        if (pickedLive) {
          model = pickedLive;
          modelSource = `${pid} /models`;
        }
      }
    } else {
      catalog = scoped;
    }
  } else if (!custom) {
    catalog = modelIdsFromCache(discovery.modelsCache, { provider: pid });
  }
  if (!model) {
    throw new OpenBridgeError(`No usable chat model found for provider "${pid}".`, {
      hint: `Pass a model explicitly: openbridge --provider ${pid} -m <model-id> claude`,
      code: 'NO_PROVIDER_MODEL',
    });
  }

  return {
    kind: custom ? 'custom' : 'provider',
    providerId: pid,
    providerLabel: cacheEntry?.name || custom?.name || pid,
    baseUrl: String(baseUrl).replace(/\/+$/, ''),
    chatPath: '/chat/completions',
    token,
    tokenSource,
    model,
    modelSource,
    haikuModel: haikuOverride || envHaiku || (configSmallId?.startsWith(prefix) ? configSmallId.slice(prefix.length) : null) || model,
    family: modelFamily(model),
    anthropicNative: compat === 'anthropic',
    authScheme: compat === 'anthropic' ? 'x-api-key' : 'bearer',
    models: catalog,
  };
}

function stripProviderPrefix(modelId) {
  // Zen's raw API ids are bare ("big-pickle", "claude-sonnet-5"); OpenCode's
  // config-facing ids carry a provider prefix ("opencode/big-pickle").
  const i = String(modelId || '').indexOf('/');
  return i > 0 ? modelId.slice(i + 1) : modelId;
}

/**
 * Resolve the upstream OpenBridge will talk to.
 * Returns {kind:'zen'|'custom', baseUrl, chatPath, token, model, haikuModel,
 * family, anthropicNative, models, providerLabel, tokenSource}.
 * Throws OpenBridgeError (with .hint) when nothing usable was found.
 */
export async function resolveUpstream({ discovery, modelOverride, haikuOverride, providerOverride, env = process.env, log = () => {} } = {}) {
  const auth = discovery.auth || {};
  const config = discovery.config || {};
  const envModel = firstEnv(env, ['OPENBRIDGE_MODEL']);
  const envHaiku = firstEnv(env, ['OPENBRIDGE_HAIKU_MODEL']);
  const envBase = firstEnv(env, ['OPENBRIDGE_UPSTREAM_URL']);
  const configModelId = typeof config.model === 'string' ? config.model : null;
  const configSmallId = typeof config.small_model === 'string' ? config.small_model : typeof config.smallModel === 'string' ? config.smallModel : null;

  // --- Explicit --provider <name> (openrouter, google, nvidia, ...) ---
  if (providerOverride) {
    return resolveProviderUpstream({
      pid: providerOverride,
      discovery,
      auth,
      config,
      configModelId,
      configSmallId,
      modelOverride,
      haikuOverride,
      envModel,
      envHaiku,
      env,
      log,
    });
  }

  // --- Custom OpenAI-compatible provider selected by opencode.json "model"? ---
  const custom = findCustomProvider(config);

  if (custom && configModelId && configModelId.startsWith(custom.id + '/')) {
    const model = configModelId.slice(custom.id.length + 1);
    const token =
      custom.apiKey ||
      pickSecret(auth[custom.id]) ||
      firstEnv(env, [`${custom.id.replace(/[^A-Z0-9]/gi, '_').toUpperCase()}_API_KEY`]) ||
      '';
    if (!token) {
      throw new OpenBridgeError(
        `OpenCode config selects custom provider "${custom.id}" (${custom.baseUrl}) but no API key was found.`,
        {
          hint:
            'Add an apiKey to that provider in opencode.json, run `opencode` and reconnect the provider, or pass --model with a Zen model id instead.',
          code: 'NO_CUSTOM_PROVIDER_KEY',
        },
      );
    }
    return {
      kind: 'custom',
      providerId: custom.id,
      providerLabel: custom.name,
      baseUrl: custom.baseUrl,
      chatPath: '/chat/completions',
      token,
      tokenSource: `opencode.json provider.${custom.id}`,
      model: modelOverride || envModel || model,
      haikuModel: haikuOverride || envHaiku || model,
      family: 'openai', // custom OpenAI-compatible upstreams always go through translation
      anthropicNative: false,
      authScheme: 'bearer',
      models: null,
    };
  }

  // --- Zen gateway (default) ---
  const baseUrl = (envBase || ZEN_BASE_URL).replace(/\/+$/, '');
  const creds = extractZenToken(auth, env);
  if (!creds?.token) {
    throw new OpenBridgeError('No OpenCode Zen credential found.', {
      hint: 'Run `opencode` and sign in with your OpenCode account (Zen free tier), or set OPENCODE_ZEN_API_KEY.',
      code: 'NO_ZEN_TOKEN',
    });
  }

  // Model catalog for Claude Code's /model picker (gateway discovery) and for
  // default selection: local cache first, live /models only as fallback.
  let catalog = modelIdsFromCache(discovery.modelsCache, { provider: 'opencode' });

  let model = modelOverride || envModel || (configModelId ? stripProviderPrefix(configModelId) : null);
  let modelSource = model ? (modelOverride ? '--model flag' : envModel ? 'OPENBRIDGE_MODEL env' : 'opencode.json "model"') : null;

  // No explicit model: pick a free tool-capable model from cache, then live,
  // then a curated list. Cache/config paths stay offline and fast.
  if (!model) {
    const fromCache = selectDefaultModel(catalog);
    if (fromCache) {
      model = fromCache;
      modelSource = 'opencode models cache (free tier)';
    } else {
      log('no cached model list; probing Zen /models (1.5s budget)');
      const live = await fetchZenModels({ baseUrl, token: creds.token });
      catalog = mergeModelLists(catalog, live.ok ? live.models : []);
      const fromLive = selectDefaultModel(catalog);
      if (fromLive) {
        model = fromLive;
        modelSource = 'Zen /models (free tier)';
      } else {
        model = CURATED_ZEN_FREE_MODELS[0];
        modelSource = 'built-in fallback (could not reach Zen /models)';
      }
    }
  }

  const haikuModel =
    haikuOverride ||
    envHaiku ||
    (configSmallId ? stripProviderPrefix(configSmallId) : null) ||
    model;

  const family = modelFamily(model);
  // Zen serves Claude-family models on its native Anthropic /messages surface;
  // translating Claude<->OpenAI for those ids risks subtle tool-call drift.
  const anthropicNative = family === 'anthropic' && firstEnv(env, ['OPENBRIDGE_TRANSLATION']) !== 'always-openai';

  return {
    kind: 'zen',
    providerId: 'opencode',
    providerLabel: 'OpenCode Zen',
    baseUrl,
    chatPath: '/chat/completions',
    messagesPath: '/messages',
    token: creds.token,
    tokenSource: creds.source || 'auth.json',
    model,
    modelSource,
    haikuModel,
    family,
    anthropicNative,
    authScheme: 'bearer',
    models: catalog,
  };
}

// ---------------------------------------------------------------------------
// Human-facing output (setup hints, --list)
// ---------------------------------------------------------------------------

export function setupInstructions(discovery) {
  const tried = [];
  if (discovery?.dirs) {
    tried.push('auth.json candidates:');
    for (const d of discovery.dirs.data) tried.push(`  - ${join(d, 'auth.json')}`);
    tried.push('config candidates:');
    for (const d of discovery.dirs.config) tried.push(`  - ${join(d, 'opencode.json')}`);
  }
  return [
    'OpenBridge could not find a local OpenCode installation or credentials.',
    '',
    'To use OpenBridge:',
    '  1. Install OpenCode: https://opencode.ai/docs (e.g. `npm i -g opencode-ai`, brew, or a release binary).',
    '  2. Run `opencode` once and sign in with your OpenCode account (Zen free tier), or connect a provider.',
    '  3. Re-run `openbridge claude`.',
    '',
    'Alternatively, export OPENCODE_ZEN_API_KEY (or OPENBRIDGE_ZEN_API_KEY) with a Zen API key.',
    '',
    ...tried,
  ].join('\n');
}

/** Pretty-print what was detected, for `openbridge --list`. */
export function formatDetection(discovery, upstream, models) {
  const lines = [];
  lines.push('OpenCode installation:');
  lines.push(`  auth.json:  ${discovery.authPath || '(not found)'}`);
  lines.push(`  config:     ${discovery.configPath || '(not found)'}`);
  lines.push(`  models cache: ${discovery.modelsPath || '(not found)'}`);
  lines.push('');
  lines.push('Credentials in auth.json:');
  const authKeys = Object.keys(discovery.auth || {});
  if (!authKeys.length) lines.push('  (none)');
  for (const k of authKeys) {
    const entry = discovery.auth[k];
    const kind = entry && typeof entry === 'object' ? entry.type || 'unknown' : 'unknown';
    lines.push(`  - ${k} (type: ${kind})`);
  }
  lines.push('');
  if (upstream) {
    lines.push(`Upstream: ${upstream.providerLabel} ${upstream.baseUrl}`);
    lines.push(`Default model: ${upstream.model}${upstream.modelSource ? ` (${upstream.modelSource})` : ''}`);
    lines.push(`Haiku/background model: ${upstream.haikuModel}`);
    lines.push(`Routing: ${upstream.anthropicNative ? 'Anthropic-native passthrough (claude family)' : 'Anthropic -> OpenAI translation'}`);
  }
  if (models && models.length) {
    lines.push('');
    lines.push(`Models (${models.length}):`);
    for (const m of models.slice(0, 40)) {
      const tags = [m.free ? 'free' : null, m.tools === false ? null : 'tools'].filter(Boolean).join(', ');
      lines.push(`  ${m.id}${m.name && m.name !== m.id ? ` — ${m.name}` : ''}${tags ? ` [${tags}]` : ''}`);
    }
    if (models.length > 40) lines.push(`  … and ${models.length - 40} more`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Installation detection, connected-provider discovery, live catalog sync
// ---------------------------------------------------------------------------

/** Default per-provider live /models timeout (ms) — keeps startup snappy. */
export const SYNC_TIMEOUT_MS = 2000;

/** Find the `opencode` binary on PATH (PATHEXT-aware on Windows). */
export function findOpenCodeBinary({ env = process.env, platform = process.platform } = {}) {
  const pathStr = env.PATH || '';
  const exts =
    platform === 'win32'
      ? ['', ...(env.PATHEXT || '').split(';').filter(Boolean).map((e) => e.toLowerCase())]
      : [''];
  const seen = new Set();
  for (const dir of pathStr.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, `opencode${ext}`);
      const key = platform === 'win32' ? p.toLowerCase() : p;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        if (statSync(p).isFile()) return p;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

/**
 * Step 1 gate: is OpenCode installed? True only with positive evidence of a
 * usable installation: the binary on PATH, or an auth/config file found by
 * discovery. A leftover config/data directory on its own (stale or empty,
 * e.g. after uninstalling) does not count — `dirsFound` is reported only
 * as a diagnostic for the installation guide.
 */
export function detectInstallation({ homedir, env = process.env, platform = process.platform } = {}) {
  const binary = findOpenCodeBinary({ env, platform });
  const discovery = findOpenCode({ homedir, env, platform });
  const dirsFound = [...discovery.dirs.data, ...discovery.dirs.config].some((d) => existsSync(d));
  const installed = Boolean(binary || discovery.found);
  return { installed, binary, discovery, dirsFound };
}

/**
 * Resolve a provider's upstream connection (base URL + wire protocol) without
 * touching credentials or models. Returns {} when the provider cannot be routed.
 */
export function providerConnection({ pid, discovery, env = process.env }) {
  if (pid === 'opencode' || pid === 'zen') {
    return {
      baseUrl: (firstEnv(env, ['OPENBRIDGE_UPSTREAM_URL']) || ZEN_BASE_URL).replace(/\/+$/, ''),
      compat: 'openai',
      authScheme: 'bearer',
      nativeAnthropic: true, // Zen serves Claude-family ids on /messages
    };
  }
  if (pid === 'opencode-go') {
    return {
      baseUrl: envBaseUrlFor(pid, env),
      compat: 'openai',
      authScheme: 'bearer',
      nativeAnthropic: false,
    };
  }
  const cache = discovery.modelsCache && typeof discovery.modelsCache === 'object' ? discovery.modelsCache : {};
  const config = discovery.config || {};
  const custom = findCustomProvider(config, pid);
  if (custom) {
    return { baseUrl: custom.baseUrl, compat: 'openai', authScheme: 'bearer', nativeAnthropic: false };
  }
  const entry = cache[pid];
  const dir = PROVIDER_DIRECTORY[pid] || {};
  const baseUrl = entry?.api || dir.baseUrl || null;
  const compat = dir.compat || classifyProviderCompat(entry);
  if (!baseUrl || !compat) return {};
  return {
    baseUrl: String(baseUrl).replace(/\/+$/, ''),
    compat,
    authScheme: compat === 'anthropic' ? 'x-api-key' : 'bearer',
    nativeAnthropic: compat === 'anthropic',
  };
}

/**
 * Step 2: every provider that is connected — auth.json secrets, provider env
 * vars, and custom providers from opencode.json. Each entry carries its token,
 * base URL, protocol and a `routable` flag (graded against the five steps).
 */
export function listConnectedProviders({ discovery, env = process.env } = {}) {
  const auth = (discovery && discovery.auth) || {};
  const config = (discovery && discovery.config) || {};
  const cache = discovery && discovery.modelsCache && typeof discovery.modelsCache === 'object' ? discovery.modelsCache : {};
  const byId = new Map();
  const labelOf = (pid) => (cache[pid] && cache[pid].name) || pid;
  // opencode.json[c] is authoritative about which providers may be used.
  const { enabled: onlyProviders, disabled } = configProviderRules(config);

  const add = (pid, info) => {
    if (!pid || byId.has(pid)) return;
    if (disabled.has(pid)) return;
    if (onlyProviders && !onlyProviders.has(pid)) return;
    const conn = providerConnection({ pid, discovery, env });
    byId.set(pid, {
      id: pid,
      label: labelOf(pid),
      connected: Boolean(info.token),
      routable: Boolean(conn.baseUrl && conn.compat && info.token),
      ...conn,
      ...info,
    });
  };

  // 1) auth.json providers with a usable secret
  for (const pid of Object.keys(auth)) {
    const token = pickSecret(auth[pid]) || findSecretDeep(auth[pid]);
    if (!token) continue;
    add(pid, { token, source: 'auth.json', tokenSource: 'auth.json' });
  }

  // 2) provider API keys supplied through the environment
  const candidateIds = new Set([
    ...Object.keys(cache),
    ...Object.keys(PROVIDER_DIRECTORY),
    'opencode',
  ]);
  for (const pid of candidateIds) {
    if (byId.has(pid)) continue;
    const names = envKeyNamesFor(pid, cache[pid]);
    const token = firstEnv(env, names);
    if (!token) continue;
    add(pid, { token, source: 'env', tokenSource: names.find((n) => env[n]) });
  }

  // 3) custom providers configured in opencode.json
  const providersCfg = config.provider || config.providers || {};
  for (const pid of Object.keys(providersCfg)) {
    if (byId.has(pid)) continue;
    const custom = findCustomProvider(config, pid);
    if (!custom) continue;
    const token = custom.apiKey || pickSecret(auth[pid]) || findSecretDeep(auth[pid]) || firstEnv(env, envKeyNamesFor(pid, cache[pid])) || null;
    add(pid, {
      token,
      source: 'opencode.json',
      label: custom.name || labelOf(pid),
      baseUrl: custom.baseUrl,
      compat: 'openai',
      authScheme: 'bearer',
      nativeAnthropic: false,
    });
  }

  // 4) Zen credential (env blobs included) always counts as 'opencode'
  if (!byId.has('opencode')) {
    const zen = extractZenToken(auth, env);
    if (zen) add('opencode', { token: zen.token, source: zen.source || 'auth.json', tokenSource: zen.source || 'auth.json' });
  }

  // 5) OpenCode Go shares the workspace key with Zen. It is listed as
  // routable so `opencode-go/<model>` ids from `opencode models` work; the
  // catalog still decides whether any Go model actually exists.
  if (!byId.has('opencode-go')) {
    const go = resolveProviderCredential({ pid: 'opencode-go', auth, env, cacheEntry: cache['opencode-go'] });
    if (go) add('opencode-go', { token: go.token, source: go.source, tokenSource: go.tokenSource });
  }

  return [...byId.values()];
}

/**
 * Step 3 (single provider): live /models (2s cap) merged over OpenCode's cache
 * metadata. A successful live fetch is authoritative — new models appear, and
 * models the provider no longer serves disappear. On failure the cache is used.
 * Models are tagged `<provider>/<model-id>` and filtered to chat-capable ones.
 */
export async function syncProviderCatalog({ provider, discovery, timeoutMs = SYNC_TIMEOUT_MS, fetchImpl = fetch, allowedIds = null, config = null } = {}) {
  const cfg = config || (discovery && discovery.config) || {};
  // Cache entries are config-filtered (disabled/enabled providers + allowlists).
  const cached = applyConfigFilters(modelIdsFromCache(discovery && discovery.modelsCache, { provider: provider.id }), cfg);
  const live = await fetchZenModels({
    baseUrl: provider.baseUrl,
    token: provider.token,
    authScheme: provider.authScheme,
    providerId: provider.id,
    timeoutMs,
    fetchImpl,
  });

  const cachedById = new Map(cached.map((m) => [m.id, m]));
  const liveById = new Map((live.ok ? live.models : []).map((m) => [m.id, m]));
  const configModels = modelsFromProviderConfig(cfg, provider.id);
  const configById = new Map(configModels.map((m) => [m.id, m]));
  // Provider config models are explicit user choices; they fill gaps when the
  // CLI/live/cache lists do not mention them.
  const configExtras = (seen) => configModels.filter((m) => !seen.has(m.id));

  let entries;
  let source;
  if (allowedIds) {
    // `opencode models` is authoritative: only the ids it lists survive (so
    // disabled/expired/removed models disappear), metadata is enriched from
    // the live endpoint, models.json cache and opencode.json provider config.
    source = 'opencode';
    entries = [...allowedIds].map((id) => {
      const conf = configById.get(id) || {};
      const liveM = liveById.get(id) || {};
      const cacheM = cachedById.get(id) || {};
      // models.dev (cache) names are the friendliest; live/config fill gaps.
      const friendly = (m) => (m.name && m.name !== id ? m.name : null);
      return {
        id,
        live: Boolean(liveM.id),
        name: friendly(cacheM) || friendly(liveM) || friendly(conf) || id,
        free: Boolean(liveM.free || cacheM.free || conf.free || /(-free|big-pickle)$/i.test(id)),
        // `opencode models` already vetted what OpenCode can use, so only the
        // live endpoint may veto a model (stale cache flags must not).
        tools: liveM.tools !== false,
      };
    });
  } else if (live.ok && live.models.length) {
    source = 'live';
    entries = live.models.map((m) => {
      const meta = cachedById.get(m.id) || configById.get(m.id);
      return {
        id: m.id,
        name: meta && meta.name && meta.name !== meta.id ? meta.name : m.name || m.id,
        free: Boolean(m.free || (meta && meta.free)),
        tools: m.tools !== false && (!meta || meta.tools !== false),
      };
    });
    entries.push(...configExtras(new Set(entries.map((m) => m.id))));
  } else {
    source = 'cache';
    entries = [...cached];
    entries.push(...configExtras(new Set(entries.map((m) => m.id))));
  }

  const models = entries
    .filter((m) => m.tools !== false)
    .map((m) => ({
      id: `${provider.id}/${m.id}`,
      modelId: m.id,
      provider: provider.id,
      name: m.name || m.id,
      free: Boolean(m.free),
      tools: m.tools !== false,
      live: Boolean(m.live) || source === 'live',
      source,
    }));

  return { provider: provider.id, ok: live.ok, status: live.status, source, models, count: models.length };
}

/**
 * Step 3: sync every routable connected provider in parallel (2s per provider),
 * merging live results with cache metadata.
 */
export async function syncAllCatalogs({ providers, discovery, timeoutMs = SYNC_TIMEOUT_MS, fetchImpl = fetch, log = () => {}, cliModels = null, config = null } = {}) {
  const routable = (providers || []).filter((p) => p.connected && p.routable);
  const skipped = (providers || []).filter((p) => p.connected && !p.routable);
  for (const p of skipped) log(`skipping ${p.id}: unsupported wire protocol`);

  // When OpenCode's own catalog is available it decides which models exist.
  const hasCliCatalog = Array.isArray(cliModels) && cliModels.length > 0;
  const allowedByProvider = new Map();
  if (hasCliCatalog) {
    for (const m of cliModels) {
      const bucket = allowedByProvider.get(m.provider) || new Set();
      bucket.add(m.modelId);
      allowedByProvider.set(m.provider, bucket);
    }
    const routableIds = new Set(routable.map((p) => p.id));
    for (const pid of allowedByProvider.keys()) {
      if (!routableIds.has(pid)) log(`${pid}: listed by opencode models but not routable here; skipped`);
    }
  }

  const settled = await Promise.allSettled(
    routable.map((p) =>
      syncProviderCatalog({
        provider: p,
        discovery,
        timeoutMs,
        fetchImpl,
        config,
        // `opencode models` is authoritative for providers it lists; providers
        // it omits (e.g. opencode-go) still fall back to live/cache/config so
        // every connected provider contributes models to /v1/models.
        allowedIds: hasCliCatalog ? allowedByProvider.get(p.id) || null : null,
      }),
    ),
  );

  const models = [];
  const summary = [];
  settled.forEach((r, i) => {
    const pid = routable[i].id;
    if (r.status === 'fulfilled') {
      summary.push({ provider: pid, count: r.value.count, source: r.value.source, ok: r.value.ok, status: r.value.status });
      models.push(...r.value.models);
    } else {
      summary.push({ provider: pid, count: 0, source: 'error', ok: false });
      log(`${pid} catalog sync failed: ${r.reason && r.reason.message}`);
    }
  });

  // Provider order follows its configured priority; free models first within a provider.
  models.sort((a, b) => a.provider.localeCompare(b.provider) || Number(b.free) - Number(a.free) || a.modelId.localeCompare(b.modelId));
  return { models, summary };
}

// ---------------------------------------------------------------------------
// OpenCode itself as the model source of truth (`opencode models`)
// ---------------------------------------------------------------------------

/**
 * Parse `opencode models` output: one `provider/model-id` per line. Tolerant of
 * ANSI colour, blank/notice lines and CRLF. OpenCode only lists models that are
 * enabled and available in the user's installation, so this list already
 * reflects auth.json, opencode.json[c] (incl. enabled/disabled providers),
 * project .env files and models.dev updates.
 */
export function parseOpencodeModelsOutput(text, { providerIds } = {}) {
  const out = [];
  const seen = new Set();
  const known = providerIds ? new Set([...providerIds]) : null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').trim();
    if (!line || /\s/.test(line)) continue;
    const slash = line.indexOf('/');
    if (slash <= 0 || slash === line.length - 1) continue;
    const provider = line.slice(0, slash);
    const modelId = line.slice(slash + 1);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(provider)) continue;
    if (known && !known.has(provider)) continue;
    const id = `${provider}/${modelId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, provider, modelId });
  }
  return out;
}

/**
 * Run `opencode models` in the user's working directory so OpenCode resolves
 * its own config, credentials and provider settings. `--refresh` is attempted
 * first when requested; OpenCode versions that do not understand it are
 * retried without the flag. Never throws.
 */
export async function runOpencodeModels({
  binary,
  cwd = process.cwd(),
  refresh = false,
  timeoutMs = 20000,
  env = process.env,
  platform = process.platform,
  spawnImpl = null,
  argv = null,
} = {}) {
  if (!binary) return { ok: false, models: [], error: 'opencode binary not found' };

  // npm installs an extensionless shell shim next to opencode.cmd; resolve it
  // to the .exe/.cmd/.bat variant before spawning.
  const execPath = resolveExecutablePath(binary, platform);

  const exec = (args, ms) =>
    new Promise((resolve) => {
      let child;
      const spawnOpts = { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
      try {
        child = spawnSafe(execPath, args, spawnOpts, {
          platform,
          env,
          ...(spawnImpl ? { spawnImpl } : {}),
        });
      } catch (err) {
        resolve({ ok: false, code: null, stdout: '', stderr: '', error: err.message });
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
        done({ ok: false, code: null, stdout, stderr, error: `opencode models timed out after ${ms}ms` });
      }, ms);
      if (timer.unref) timer.unref();
      child.stdout?.on('data', (d) => {
        stdout += d.toString();
      });
      child.stderr?.on('data', (d) => {
        stderr += d.toString();
      });
      child.on('error', (err) => done({ ok: false, code: null, stdout, stderr, error: err.message }));
      child.on('close', (code) => done({ ok: code === 0, code, stdout, stderr }));
    });

  const args = argv || (refresh ? ['models', '--refresh'] : ['models']);
  let res = await exec(args, timeoutMs);
  let note = null;
  if (!res.ok && !argv && refresh && /unrecognized flag|unknown (flag|option)|invalid option/i.test(res.stderr || '')) {
    // Older OpenCode builds have no --refresh; its cache is still the truth.
    note = 'opencode models --refresh is not supported by this OpenCode build; using its cached catalog';
    res = await exec(['models'], timeoutMs);
  }

  const models = res.ok ? parseOpencodeModelsOutput(res.stdout) : [];
  const error = res.ok
    ? models.length
      ? null
      : 'opencode models returned no models'
    : res.error || (res.stderr || '').trim().split('\n').filter(Boolean).pop() || `opencode models exited with code ${res.code}`;

  return { ok: Boolean(res.ok) && models.length > 0, models, note, error, code: res.code, raw: res.stdout };
}

// ---------------------------------------------------------------------------
// opencode.json[c] rules: enabled/disabled providers and model allowlists
// ---------------------------------------------------------------------------

/** Normalize OpenCode's provider config into filter rules. */
export function configProviderRules(config = {}) {
  const providers = (config && (config.provider || config.providers)) || {};
  const enabled = Array.isArray(config?.enabled_providers) && config.enabled_providers.length
    ? new Set(config.enabled_providers)
    : null;
  const disabled = new Set(Array.isArray(config?.disabled_providers) ? config.disabled_providers : []);
  const allowlist = new Map();
  for (const [pid, p] of Object.entries(providers)) {
    if (!p || typeof p !== 'object' || !p.models || typeof p.models !== 'object') continue;
    const ids = Object.keys(p.models).filter((id) => isChatModel(p.models[id] && typeof p.models[id] === 'object' ? p.models[id] : {}));
    if (ids.length) allowlist.set(pid, new Set(ids));
  }
  return { enabled, disabled, allowlist };
}

/**
 * Drop models that OpenCode's config excludes: disabled providers, providers
 * outside enabled_providers, and models outside a provider's configured
 * `models` allowlist (used for the cache fallback; `opencode models` already
 * applies these rules itself).
 */
export function applyConfigFilters(models, config = {}) {
  const { enabled, disabled, allowlist } = configProviderRules(config);
  if (!enabled && !disabled.size && !allowlist.size) return models || [];
  return (models || []).filter((m) => {
    const pid = m.provider || String(m.id || '').split('/')[0];
    if (disabled.has(pid)) return false;
    if (enabled && !enabled.has(pid)) return false;
    const allow = allowlist.get(pid);
    if (allow && !allow.has(m.modelId || m.id)) return false;
    return true;
  });
}

/** Map a configured `provider.<pid>.models` map into catalog entries. */
export function modelsFromProviderConfig(config = {}, pid) {
  const providers = (config && (config.provider || config.providers)) || {};
  const entry = providers[pid];
  const map = entry && typeof entry === 'object' ? entry.models : null;
  if (!map || typeof map !== 'object') return [];
  return Object.entries(map)
    .filter(([, m]) => isChatModel(m && typeof m === 'object' ? m : {}))
    .map(([id, m]) => {
      const meta = m && typeof m === 'object' ? m : {};
      return {
        id,
        modelId: id,
        provider: pid,
        name: typeof meta.name === 'string' && meta.name ? meta.name : id,
        free: Boolean(meta.cost && Number(meta.cost.input) === 0 && Number(meta.cost.output) === 0),
        tools: meta.tool_call !== false,
        context: meta.limit?.context ?? null,
        source: 'config',
      };
    });
}

// ---------------------------------------------------------------------------
// Credentials (incl. the opencode-go / opencode shared workspace key)
// ---------------------------------------------------------------------------

/**
 * Credential for one provider. OpenCode Go and Zen share workspace API keys,
 * so a Go route falls back to the `opencode`/`zen` key in auth.json and to the
 * OPENCODE_GO_API_KEY / OPENCODE_API_KEY / OPENCODE_ZEN_API_KEY env vars.
 */
export function resolveProviderCredential({ pid, auth = {}, env = process.env, cacheEntry = null } = {}) {
  const fromAuth = pickSecret(auth[pid]) || findSecretDeep(auth[pid]);
  if (fromAuth) return { token: fromAuth, tokenSource: 'auth.json', source: 'auth.json' };
  const fromEnv = firstEnv(env, envKeyNamesFor(pid, cacheEntry));
  if (fromEnv) return { token: fromEnv, tokenSource: envKeyNamesFor(pid, cacheEntry).find((n) => env[n]), source: 'env' };
  if (pid === 'opencode-go') {
    for (const alt of ['opencode', 'zen', 'opencode-zen']) {
      const t = pickSecret(auth[alt]) || findSecretDeep(auth[alt]);
      if (t) return { token: t, tokenSource: `auth.json:${alt}`, source: `auth.json:${alt}` };
    }
    const names = ['OPENCODE_GO_API_KEY', 'OPENCODE_API_KEY', 'OPENCODE_ZEN_API_KEY'];
    const t = firstEnv(env, names);
    if (t) return { token: t, tokenSource: names.find((n) => env[n]), source: 'env' };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Initial model selection (opencode.json "model" > first active provider)
// ---------------------------------------------------------------------------

/**
 * Pick a sensible default inside one provider: its own model family, models
 * the live endpoint confirmed, general chat/coding names — and never
 * vision/audio/embedding/guardrail specialists as a coding default.
 */
function pickProviderModel(candidates, pid) {
  const SPECIALIST = /(vl|vision|omni|cosmos|audio|tts|whisper|embed|guard|rerank|image|safety|transcribe)/i;
  const CHAT = /(instruct|chat|coder|code|reasoning|nemotron|llama|qwen|glm|deepseek|mistral|gemma|gpt|claude)/i;
  let best = null;
  let bestScore = -Infinity;
  for (const m of candidates) {
    const id = String(m.modelId || m.id || '');
    let score = 0;
    if (id.startsWith(`${pid}/`)) score += 3; // provider's own family
    if (m.live) score += 2; // confirmed by the provider's /models
    if (CHAT.test(id)) score += 1;
    if (SPECIALIST.test(id)) score -= 5;
    if (m.free) score += 0;
    if (score > bestScore) {
      bestScore = score;
      best = m;
    }
  }
  return best || candidates[0];
}

function providerRank(pid) {
  if (pid === 'opencode' || pid === 'zen') return 1000; // free fallback last
  const i = PROVIDER_PRIORITY.indexOf(pid);
  return i === -1 ? 500 : i;
}

/** Strip served (`claude-code/`) and legacy (`claude-ob-`) id prefixes. */
function stripModelIdPrefix(ref) {
  let value = String(ref || '');
  while (value.startsWith('claude-code/')) value = value.slice('claude-code/'.length);
  if (value.startsWith('claude-ob-')) value = value.slice('claude-ob-'.length);
  return value;
}

/**
 * Pick the session's initial route, in OpenCode's own order of precedence:
 *   1. an explicit --model / -m value
 *   2. opencode.json[c] "model" (project overrides global)
 *   3. the first model of the highest-ranked active provider
 * A candidate only wins if it is routable and present in the synced catalog.
 */
export function selectInitialModel({ models = [], config = {}, providerIds = null, modelOverride = null, persistedModel = null } = {}) {
  const list = (models || []).filter((m) => m && m.tools !== false);
  if (!list.length) return null;
  const routable = providerIds ? new Set(providerIds) : null;
  const routableOf = (pid) => !routable || routable.has(pid);
  const idOf = (m) => m.modelId || m.id;
  const serves = (provider, modelId) => list.some((m) => m.provider === provider && idOf(m) === modelId);

  const resolve = (ref, source) => {
    const raw = stripModelIdPrefix(String(ref || '').trim());
    if (!raw) return null;
    const slash = raw.indexOf('/');
    const provider = slash > 0 ? raw.slice(0, slash) : null;
    const modelId = slash > 0 ? raw.slice(slash + 1) : raw;
    if (!modelId) return null;
    if (provider) {
      if (!routableOf(provider)) return null;
      if (serves(provider, modelId)) return { provider, modelId, source };
      // Served ids collapse a doubled provider segment (nvidia's raw
      // `nvidia/nemotron-...` becomes `claude-code/nvidia/nemotron-...`);
      // restore the exact raw upstream id when that model is in the catalog.
      const expanded = `${provider}/${modelId}`;
      if (serves(provider, expanded)) return { provider, modelId: expanded, source };
      return null;
    }
    const owners = [...new Set(list.filter((m) => idOf(m) === modelId).map((m) => m.provider))].filter(routableOf);
    if (!owners.length) return null;
    owners.sort((a, b) => providerRank(a) - providerRank(b));
    return { provider: owners[0], modelId, source };
  };

  // 1. explicit flag
  const explicit = resolve(modelOverride, '--model flag');
  if (explicit) return explicit;

  // 2. the user's last /model pick (openbridge's own state file)
  const remembered = resolve(persistedModel, 'saved /model selection');
  if (remembered) return remembered;

  // 3. opencode.json[c] "model"
  const configured = typeof config?.model === 'string' ? resolve(config.model, 'opencode.json "model"') : null;
  if (configured) return configured;

  // 4. best model of the highest-ranked active provider
  const byProvider = new Map();
  for (const m of list) {
    if (!routableOf(m.provider)) continue;
    if (!byProvider.has(m.provider)) byProvider.set(m.provider, []);
    byProvider.get(m.provider).push(m);
  }
  const ranked = [...byProvider.keys()].sort((a, b) => providerRank(a) - providerRank(b) || a.localeCompare(b));
  if (!ranked.length) return null;
  const pid = ranked[0];
  const best = pickProviderModel(byProvider.get(pid), pid);
  return { provider: pid, modelId: idOf(best), source: `first model from ${pid}` };
}

/** opencode.json[c] "small_model" -> the haiku/background route, when usable. */
export function selectSmallModel({ models = [], config = {}, providerIds = null, fallback = null } = {}) {
  const ref = typeof config?.small_model === 'string' ? config.small_model : typeof config?.smallModel === 'string' ? config.smallModel : null;
  if (!ref) return fallback;
  const hit = selectInitialModel({ models, config: { model: ref }, providerIds });
  return hit ? { provider: hit.provider, modelId: hit.modelId, source: 'opencode.json "small_model"' } : fallback;
}

/** Split `provider/model-id` (or a served discovery id) into a route. */
export function splitModelRef(modelId, providerIds) {
  const ref = stripModelIdPrefix(String(modelId || '').trim());
  const slash = ref.indexOf('/');
  if (slash > 0 && providerIds) {
    const provider = ref.slice(0, slash);
    const rest = ref.slice(slash + 1);
    if (providerIds.has ? providerIds.has(provider) : providerIds.includes(provider)) {
      return { provider, modelId: rest };
    }
  }
  return null;
}

/** Installation guide for step 1 (OpenCode missing). */
export function installationGuide(discovery) {
  return [
    'OpenCode is not installed (no `opencode` binary on PATH and no OpenCode config found).',
    '',
    'Install it first:',
    '  npm  i -g opencode-ai          # or: brew install opencode',
    '  curl -fsSL https://opencode.ai/install | bash',
    '  https://opencode.ai/docs        # all installers',
    '',
    'Then sign in once (connects your providers):',
    '  opencode auth login',
    '',
    `Searched: ${(discovery?.dirs?.config || []).join(', ') || '(no candidates)'}`,
  ].join('\n');
}

/** Guidance when OpenCode is installed but no provider is connected. */
export function noProvidersGuide(discovery) {
  return [
    'No connected providers found (auth.json has no usable credentials and no provider env keys are set).',
    '',
    'Connect at least one provider:',
    '  opencode auth login            # sign in to OpenCode / Zen, or connect a provider',
    '',
    'Or export a provider key directly, e.g.:',
    '  OPENCODE_ZEN_API_KEY, OPENROUTER_API_KEY, NVIDIA_API_KEY, GOOGLE_API_KEY',
    '',
    `auth.json: ${discovery?.authPath || '(not found)'}`,
    `config: ${discovery?.configPath || '(not found)'}`,
  ].join('\n');
}


// ---------------------------------------------------------------------------
// Free-tier public lane + local `opencode serve` bridge
// ---------------------------------------------------------------------------
//
// OpenCode's free models are served to *clients* through a keyless public lane
// (Authorization: Bearer public) that expects the OpenCode CLI fingerprint, and
// to the local CLI through its own server. An expired personal `oc_sk_...` key
// must never block them.

/** Keyless public lane for OpenCode's free models (inference first, zen second). */
export const OPENCODE_INFERENCE_BASE_URL = 'https://opencode.ai/inference/v1';
export const OPENCODE_FREE_LANE_BASES = [OPENCODE_INFERENCE_BASE_URL, ZEN_BASE_URL];

/** Tools the free gateway expects to see in an OpenCode CLI request body. */
export const OPENCODE_CORE_TOOLS = [
  {
    name: 'glob',
    description: 'Find files by glob pattern, e.g. "**/*.ts".',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern to match file paths.' },
        path: { type: 'string', description: 'Directory to search in (defaults to cwd).' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'grep',
    description: 'Search file contents with a regular expression.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression to search for.' },
        path: { type: 'string', description: 'Directory to search in (defaults to cwd).' },
        include: { type: 'string', description: 'Only files matching this glob.' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'read',
    description: 'Read a file from disk.',
    input_schema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Path of the file to read.' },
        offset: { type: 'number', description: 'First line (1-indexed).' },
        limit: { type: 'number', description: 'Maximum number of lines.' },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'shell',
    description: 'Run a shell command.',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command to run.' },
        description: { type: 'string', description: 'What the command does.' },
        timeout: { type: 'number', description: 'Timeout in milliseconds.' },
      },
      required: ['command'],
    },
  },
];

/**
 * True for OpenCode free-tier models: an explicit free flag/zero price, a
 * `-free`/`-free-...` suffix, or the big-pickle freebie.
 */
export function isFreeOpencodeModel(modelId, meta = {}) {
  const id = String(modelId || '').toLowerCase();
  if (!id) return false;
  if (meta && (meta.free === true || meta.price === 0 || meta.price === '0')) return true;
  if (id === 'big-pickle') return true;
  if (/(^|[-_/])free([-_/]|$)/.test(id)) return true;
  if (/-free$/.test(id)) return true;
  return false;
}

/** Session/request identifiers the OpenCode CLI sends (ses_..., req_...). */
export function newOpencodeSessionId() {
  return `ses_${randomUUID().replace(/-/g, '')}`;
}

export function newOpencodeRequestId() {
  return `req_${randomUUID().replace(/-/g, '')}`;
}

/**
 * The OpenCode CLI fingerprint. The free lane only serves requests that look
 * like they come from the official CLI.
 */
export function opencodeCliHeaders({ version = 'latest', sessionId, requestId, project = 'global' } = {}) {
  const headers = {
    'user-agent': `opencode/latest/${version || 'latest'}/cli`,
    'x-opencode-client': 'cli',
    'x-opencode-project': project,
  };
  if (sessionId) {
    headers['x-opencode-session'] = sessionId;
    headers['x-opencode-session-id'] = sessionId;
    headers['x-session-affinity'] = sessionId;
    headers['x-session-id'] = sessionId;
  }
  if (requestId) headers['x-opencode-request'] = requestId;
  return headers;
}

let cachedCliVersion = null;

/** `opencode --version`, cached for the process; falls back to "latest". */
export function detectOpencodeCliVersion({ binary, env = process.env, platform = process.platform } = {}) {
  if (cachedCliVersion !== null) return cachedCliVersion;
  cachedCliVersion = 'latest';
  if (!binary) return cachedCliVersion;
  try {
    const exe = resolveExecutablePath(binary, platform);
    // spawnSyncSafe invokes .cmd/.bat shims via cmd.exe /d /s /c with
    // shell:false, avoiding Node's DEP0190 stdin/deprecation warning.
    const res = spawnSyncSafe(
      exe,
      ['--version'],
      { encoding: 'utf8', timeout: 15000, env, windowsHide: true },
      { platform, env },
    );
    const raw = `${res.stdout || ''}${res.stderr || ''}`.trim();
    const m = raw.match(/v?\d+\.\d+\.\d+[\w.+-]*/);
    if (m) cachedCliVersion = m[0].startsWith('v') ? m[0] : `v${m[0]}`;
  } catch {
    /* keep "latest" */
  }
  return cachedCliVersion;
}

/** Reset the version/... caches (tests). */
export function resetOpencodeCaches() {
  cachedCliVersion = null;
}

/**
 * Start a headless `opencode serve` (once per openbridge session) and resolve
 * with its base URL + password. `close()` kills the whole process tree.
 */
export function startOpencodeServer({ binary, env = process.env, platform = process.platform, spawnImpl = null, timeoutMs = 30000, log = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    if (!binary) {
      reject(new OpenBridgeError('The opencode binary is required for the local server fallback.', { code: 'NO_OPENCODE_BINARY' }));
      return;
    }
    const exe = resolveExecutablePath(binary, platform);
    let child;
    try {
      child = spawnSafe(
        exe,
        ['serve', '--hostname', '127.0.0.1', '--port', '0', '--print-logs'],
        { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
        { platform, env, ...(spawnImpl ? { spawnImpl } : {}) },
      );
    } catch (err) {
      reject(new OpenBridgeError(`Could not start \`opencode serve\`: ${err.message}`, { code: 'SERVER_SPAWN_FAILED' }));
      return;
    }

    let buffer = '';
    let settled = false;
    const detach = () => {
      child.stdout?.removeListener('data', onData);
      child.stderr?.removeListener('data', onData);
      buffer = '';
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detach();
      fn(value);
    };
    const onData = (chunk) => {
      buffer += chunk.toString();
      const urlMatch = buffer.match(/server listening on (http:\/\/\S+)/i);
      const pwMatch = buffer.match(/server password (\S+)/i);
      if (urlMatch && pwMatch) {
        const url = urlMatch[1].replace(/\/+$/, '');
        finish(resolve, {
          url,
          password: pwMatch[1],
          pid: child.pid,
          close: () => killProcessTree(child, platform),
        });
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', (err) => finish(reject, new OpenBridgeError(`opencode serve failed: ${err.message}`, { code: 'SERVER_SPAWN_FAILED' })));
    child.on('exit', (code) => finish(reject, new OpenBridgeError(`opencode serve exited early (code ${code})`, { code: 'SERVER_EXITED' })));

    const timer = setTimeout(() => {
      killProcessTree(child, platform);
      finish(reject, new OpenBridgeError(`opencode serve did not report a URL within ${timeoutMs}ms`, { code: 'SERVER_TIMEOUT' }));
    }, timeoutMs);
    if (timer.unref) timer.unref();
    log('[openbridge] started local opencode serve for the free-model fallback');
  });
}

function killProcessTree(child, platform) {
  try {
    if (!child || child.exitCode !== null) return;
    if (platform === 'win32') {
      const killer = spawnSafe('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }, { platform });
      killer?.on?.('error', () => {});
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    /* best effort */
  }
}

/** Basic auth ("opencode:<password>") used by the local serve API. */
function serveHeaders(password) {
  return {
    authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
    'content-type': 'application/json',
    accept: 'application/json',
  };
}

/** Flatten an Anthropic messages payload into the plain text OpenCode needs. */
export function anthropicPromptText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const lastUser = [...messages].reverse().find((m) => m?.role === 'user');
  const blocks = Array.isArray(lastUser?.content) ? lastUser.content : null;
  const userText = !blocks
    ? typeof lastUser?.content === 'string'
      ? lastUser.content
      : ''
    : blocks
        .map((b) => (b && b.type === 'text' ? b.text || '' : b && b.type === 'tool_result' ? '[tool result]' : ''))
        .filter(Boolean)
        .join('\n')
        .trim();
  const system = Array.isArray(body?.system)
    ? body.system
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n\n')
    : typeof body?.system === 'string'
      ? body.system
      : '';
  return [system, userText].filter(Boolean).join('\n\n').trim();
}

/** Flatten an opencode serve message item into its text parts. */
function serveMessageParts(item) {
  if (Array.isArray(item?.content)) return item.content;
  if (Array.isArray(item?.parts)) return item.parts;
  const inner = item?.info || item?.message;
  if (Array.isArray(inner?.content)) return inner.content;
  if (Array.isArray(inner?.parts)) return inner.parts;
  return [];
}

/** Joined visible text of one serve message item (never null). */
export function serveMessageText(item) {
  return serveMessageParts(item)
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('')
    .trim();
}

/**
 * Has this assistant message actually finished streaming? `opencode serve`
 * appends the message as soon as the first token lands and keeps growing it,
 * so reading it too early yields a mid-word truncation. Only an explicit
 * completion marker (time.completed / finish reason / completed state) counts;
 * a generic `status: "idle"` is not a message-level completion marker (the
 * session-level idle check lives in serveChat).
 */
export function serveMessageComplete(item) {
  if (!item) return false;
  const info = item.info || item;
  const time = info.time || item.time;
  if (time && (time.completed || time.completedAt || time.ended || time.end)) return true;
  for (const key of ['finish', 'finishReason', 'finish_reason', 'completedAt', 'endedAt', 'completed']) {
    if (info[key]) return true;
  }
  const status = info.state?.status || info.status;
  return status === 'completed' || status === 'complete';
}

/**
 * Layer 2: drive the request through the local `opencode serve` session API.
 * Creates a temporary session, pins the model, asks, then polls until the
 * LAST assistant message reports explicit completion (time.completed / finish
 * reason) AND the session itself is idle. A timeout throws: a partial
 * fragment is never returned as if it were the answer.
 */
export async function serveChat({
  server,
  providerID = 'opencode',
  modelId,
  body,
  fetchImpl = fetch,
  timeoutMs = 120000,
  pollMs = 750,
  log = () => {},
} = {}) {
  if (!server || !server.url) throw new OpenBridgeError('opencode serve is not running', { code: 'SERVER_UNAVAILABLE' });
  const headers = serveHeaders(server.password);
  const base = server.url;

  const call = async (method, path, payload) => {
    const res = await fetchImpl(base + path, {
      method,
      headers,
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON error body */
    }
    return { ok: res.ok, status: res.status, json, text };
  };

  const created = await call('POST', '/api/session', { title: 'openbridge' });
  const sessionId = created.json?.data?.id || created.json?.id;
  if (!created.ok || !sessionId) {
    throw new OpenBridgeError(`opencode serve could not create a session (HTTP ${created.status})`, {
      code: 'SESSION_CREATE_FAILED',
      hint: created.text.slice(0, 200),
    });
  }

  const BUSY_STATUSES = new Set(['busy', 'running', 'working', 'pending', 'queued', 'streaming']);
  // The status endpoint is optional: when a deployment does not expose it the
  // message-level completion marker is authoritative.
  const sessionBusy = async () => {
    const info = await call('GET', `/api/session/${sessionId}`);
    if (!info.ok || !info.json) return false;
    const data = info.json.data || info.json;
    const status = String(data?.status || data?.info?.status || data?.state?.status || '').toLowerCase();
    return BUSY_STATUSES.has(status);
  };

  try {
    // Model.Ref is { id, providerID }.
    const pinned = await call('POST', `/api/session/${sessionId}/model`, { model: { id: modelId, providerID } });
    if (!pinned.ok) log(`[openbridge] opencode serve could not pin ${providerID}/${modelId} (HTTP ${pinned.status})`);

    const text = anthropicPromptText(body);
    const prompted = await call('POST', `/api/session/${sessionId}/prompt`, { text });
    if (!prompted.ok) {
      throw new OpenBridgeError(`opencode serve rejected the prompt (HTTP ${prompted.status})`, {
        code: 'PROMPT_FAILED',
        hint: prompted.text.slice(0, 200),
      });
    }

    const deadline = Date.now() + timeoutMs;
    let lastText = '';
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, pollMs));
      const listed = await call('GET', `/api/session/${sessionId}/message`);
      const items = Array.isArray(listed.json?.data)
        ? listed.json.data
        : Array.isArray(listed.json)
          ? listed.json
          : [];
      // Only the LAST assistant message can be the final answer: earlier
      // assistant steps may already be complete while the run continues.
      let lastAssistant = null;
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const item = items[i];
        const role = item?.role || item?.info?.role || item?.type;
        if (role !== 'assistant') continue;
        lastAssistant = item;
        break;
      }
      if (!lastAssistant) continue;
      const textOut = serveMessageText(lastAssistant);
      if (textOut) lastText = textOut;
      if (!serveMessageComplete(lastAssistant)) continue;
      if (await sessionBusy()) continue;
      if (!textOut) continue; // completed tool-only step: the answer may still follow
      return { text: textOut, modelId: lastAssistant.model?.id || lastAssistant.info?.model?.id || modelId, sessionId };
    }
    throw new OpenBridgeError('opencode serve did not answer before the timeout', {
      code: 'SERVE_TIMEOUT',
      hint: lastText ? `last partial message: ${lastText.slice(0, 120)}` : undefined,
    });
  } finally {
    // Best-effort cleanup of the temporary session.
    call('DELETE', `/api/session/${sessionId}`).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// openbridge state (~/.cache/openbridge/state.json)
// ---------------------------------------------------------------------------
//
// Claude Code cannot reliably persist a gateway model choice across sessions,
// so openbridge remembers /model picks per Claude Code session id. A fresh
// session always starts on the configured default; resuming a session restores
// that session's own pick. This never touches ~/.claude/settings.json.

/** Most recent sessions kept in state.json. */
export const MAX_REMEMBERED_SESSIONS = 100;

const STATE_SERVED_PREFIX = 'claude-code/';

/** Path of openbridge's own state file (respects XDG_CACHE_HOME). */
export function openbridgeStatePath({ homedir = osHomedir(), env = process.env } = {}) {
  // Exactly ~/.cache/openbridge/state.json, overridable with XDG_CACHE_HOME.
  const base = firstEnv(env, ['XDG_CACHE_HOME']) || join(homedir, '.cache');
  return join(base, 'openbridge', 'state.json');
}

export function readOpenbridgeState({ homedir, env = process.env, platform = process.platform } = {}) {
  const raw = readJsonFile(openbridgeStatePath({ homedir, env, platform }));
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

const STATE_LOCK_TIMEOUT_MS = 15000;
const STATE_LOCK_STALE_MS = 10000;

function pidAlive(pid) {
  if (!pid || !Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !!(err && err.code === 'EPERM');
  }
}

function readLockPid(lockFile) {
  try {
    const raw = readFileSync(lockFile, 'utf8').trim();
    if (!raw) return null;
    const pid = Number.parseInt(raw.split(/\s+/)[0], 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function withStateLock(file, fn) {
  const lockFile = `${file}.lock`;
  try {
    mkdirSync(dirname(file), { recursive: true });
  } catch {
    return false;
  }
  const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      const fd = openSync(lockFile, 'wx');
      try {
        // Include a unique token so we only release the lock we owned.
        writeFileSync(fd, `${process.pid} ${randomUUID()}\n`);
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        try {
          const st = statSync(lockFile);
          const pid = readLockPid(lockFile);
          const stale = Date.now() - st.mtimeMs > STATE_LOCK_STALE_MS;
          const ownerGone = pid !== null && !pidAlive(pid);
          if (stale || ownerGone) {
            try {
              unlinkSync(lockFile);
            } catch {
              /* someone else broke it first */
            }
            continue;
          }
        } catch {
          /* lock released or unreadable; retry */
        }
        sleepSync(10);
        continue;
      }
      if (err && (err.code === 'EACCES' || err.code === 'EROFS' || err.code === 'EPERM')) {
        return false;
      }
      break;
    }
  }
  if (!acquired) return false;
  let result;
  try {
    result = fn();
  } finally {
    try {
      const raw = readFileSync(lockFile, 'utf8');
      if (raw.startsWith(`${process.pid} `)) unlinkSync(lockFile);
    } catch {
      /* already removed */
    }
  }
  return result;
}

export function writeOpenbridgeState(state, { homedir, env = process.env, platform = process.platform } = {}) {
  const file = openbridgeStatePath({ homedir, env, platform });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify(state, null, 2) + String.fromCharCode(10));
    for (let attempt = 0; attempt < 25; attempt++) {
      try {
        renameSync(tmp, file);
        return true;
      } catch (err) {
        // Windows: a concurrent reader/writer briefly locks the target, so the
        // atomic replace can fail with EPERM/EBUSY/EACCES. Back off and retry.
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 24) {
          sleepSync(5 + Math.min(40, attempt * 3));
          continue;
        }
        throw err;
      }
    }
    return false;
  } catch {
    return false; // a read-only cache dir must never break a session
  } finally {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* best effort */
    }
  }
}

/**
 * Canonical served gateway id for state storage:
 * `claude-code/<provider>/<model-id>`, collapsing a doubled provider segment
 * (nvidia + `nvidia/nemotron-...` -> `claude-code/nvidia/nemotron-...`).
 */
export function servedModelForState(provider, modelId) {
  let raw = String(modelId || '').trim();
  while (raw.startsWith(STATE_SERVED_PREFIX)) raw = raw.slice(STATE_SERVED_PREFIX.length);
  const pid = String(provider || '').trim();
  if (!pid) return raw ? `${STATE_SERVED_PREFIX}${raw}` : null;
  const pp = `${pid}/`;
  while (raw.startsWith(pp)) raw = raw.slice(pp.length);
  return raw ? `${STATE_SERVED_PREFIX}${pid}/${raw}` : null;
}

/**
 * Normalize any model reference into the stored served form:
 * `claude-code/<provider>/<model-id>` (accepts raw `provider/model-id`,
 * already-prefixed ids, and explicit provider/modelId pairs).
 */
export function normalizeServedModel(ref, provider = null, modelId = null) {
  if (provider && modelId) return servedModelForState(provider, modelId);
  let raw = String(ref || '').trim();
  if (!raw) return null;
  while (raw.startsWith(STATE_SERVED_PREFIX)) raw = raw.slice(STATE_SERVED_PREFIX.length);
  const slash = raw.indexOf('/');
  if (slash <= 0) return raw ? `${STATE_SERVED_PREFIX}${raw}` : null;
  const pid = raw.slice(0, slash);
  let id = raw.slice(slash + 1);
  const pp = `${pid}/`;
  while (id.startsWith(pp)) id = id.slice(pp.length);
  return id ? `${STATE_SERVED_PREFIX}${pid}/${id}` : null;
}

function prunedSessions(sessions) {
  const entries = Object.entries(sessions).map(([id, entry], index) => ({ id, entry, index }));
  entries.sort((a, b) => {
    const ta = Date.parse(a.entry && a.entry.updatedAt) || 0;
    const tb = Date.parse(b.entry && b.entry.updatedAt) || 0;
    return tb - ta || b.index - a.index;
  });
  const out = {};
  for (const { id, entry } of entries.slice(0, MAX_REMEMBERED_SESSIONS)) out[id] = entry;
  return out;
}

/** Read all per-session model entries (never throws). */
export function readSessionModels({ homedir, env = process.env, platform = process.platform } = {}) {
  const state = readOpenbridgeState({ homedir, env, platform });
  const sessions = state && state.sessions && typeof state.sessions === 'object' && !Array.isArray(state.sessions)
    ? state.sessions
    : {};
  return sessions;
}

/**
 * Remember the /model pick for one Claude Code session without touching the
 * default used by future fresh sessions. Stores
 * `sessions[sessionId] = { model: "claude-code/<provider>/<model-id>", updatedAt }`
 * and prunes to the 100 most recently updated sessions.
 */
export function rememberSessionModel({ sessionId, provider = null, modelId = null, model = null, now = Date.now(), ...opts } = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return false;
  const served = model ? normalizeServedModel(model) : normalizeServedModel(null, provider, modelId);
  if (!served) return false;
  const file = openbridgeStatePath(opts);
  return withStateLock(file, () => {
    const previous = readSessionModels(opts);
    const sessions = { ...previous, [sid]: { model: served, updatedAt: new Date(now).toISOString() } };
    return writeOpenbridgeState({ sessions: prunedSessions(sessions) }, opts);
  });
}

/** Alias kept for callers that prefer the explicit "selection" name. */
export const rememberSessionModelSelection = rememberSessionModel;

/** The saved model for one Claude Code session, or null. */
export function readSessionModel(sessionId, { homedir, env = process.env, platform = process.platform } = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  const sessions = readSessionModels({ homedir, env, platform });
  const entry = sessions[sid];
  if (!entry) return null;
  const raw = typeof entry === 'string' ? entry : entry.model;
  const model = normalizeServedModel(raw);
  if (!model) return null;
  return { sessionId: sid, model, updatedAt: (entry && entry.updatedAt) || null };
}

export const readSessionModelSelection = readSessionModel;

/**
 * Legacy single-pick helper kept for older callers. New code uses
 * rememberSessionModel()/readSessionModel(); the CLI never consults the global
 * pick for fresh sessions.
 */
export function rememberModelSelection({ provider, modelId, now = Date.now(), ...opts } = {}) {
  if (!provider || !modelId) return false;
  return writeOpenbridgeState({ lastModel: provider + '/' + modelId, updatedAt: new Date(now).toISOString() }, opts);
}

/** Legacy global remembered pick, if any (normalized without `claude-code/`). */
export function readRememberedModel(opts = {}) {
  const state = readOpenbridgeState(opts);
  const raw = state && typeof state.lastModel === 'string' ? state.lastModel.trim() : '';
  const lastModel = raw ? stripModelIdPrefix(raw) : null;
  return lastModel ? { lastModel, updatedAt: state.updatedAt || null } : null;
}
