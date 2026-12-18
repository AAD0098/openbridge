// test/proxy.test.js — node:test suite for OpenBridge.
// Covers: (1) OpenCode discovery/auth with mock files, (2) non-streaming
// Anthropic -> OpenAI -> Anthropic translation incl. tool_use/tool_result,
// (3) SSE streaming translation incl. fragmented tool-call arguments.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { access, chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyConfigFilters,
  candidateDirs,
  detectInstallation,
  detectOpencodeCliVersion,
  extractZenToken,
  findOpenCode,
  installationGuide,
  isChatModel,
  isFreeOpencodeModel,
  listConnectedProviders,
  modelIdsFromCache,
  noProvidersGuide,
  parseOpencodeModelsOutput,
  readJsoncFile,
  readRememberedModel,
  readSessionModel,
  readSessionModels,
  rememberSessionModel,
  providerConnection,
  resolveUpstream,
  resetOpencodeCaches,
  runOpencodeModels,
  selectDefaultModel,
  selectInitialModel,
  selectSmallModel,
  serveChat,
  setupInstructions,
  splitModelRef,
  startOpencodeServer,
  stripJsoncComments,
  syncAllCatalogs,
  OpenBridgeError,
} from '../src/opencode.js';
import {
  anthropicToOpenai,
  bridgeOpenaiStreamToAnthropic,
  buildModelCatalog,
  collectSseToOpenai,
  estimateTokens,
  extractClaudeSessionId,
  mergeOpencodeCoreTools,
  modelFamily,
  normalizeModelId,
  openaiToAnthropic,
  parseModelRef,
  parseSseEvents,
  repairJson,
  sanitizeModelIdentityText,
  servedModelId,
  startProxy,
  stripThinkTags,
} from '../src/proxy.js';
import {
  buildClaudeEnv,
  claudeUserSettingsPath,
  createClaudeSettingsGuard,
  createLaunchSettings,
  extractResumeSessionId,
  hasResumeFlag,
  runClaude,
  withInitialModel,
  withSettingsFile,
} from '../src/runner.js';
import { spawnSafe, spawnSyncSafe } from '../src/spawn.js';
import {
  ANSI,
  ARCH_ROWS,
  BANNER_SUBTITLE,
  BANNER_WIDTH,
  BRIDGE_BAR,
  LOGO_COLORS,
  SPINNER_FRAMES,
  THEME,
  UI_VERSION,
  WORDMARK_ROWS,
  WORDMARK_WIDTH,
  animateBanner,
  banner,
  createPreflight,
  gradientRgb,
  isCI,
  isPrintMode,
  metadataLine,
  renderBanner,
  shimmerRgb,
  supportsAnsi,
  visibleWidth,
} from '../src/ui.js';
import { parseCli } from '../bin/cli.js';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function makeHome(t, { auth, config, models } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'openbridge-test-'));
  const write = async (rel, content) => {
    const p = join(home, rel);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  };
  if (auth) await write(join('.local', 'share', 'opencode', 'auth.json'), auth);
  if (config) await write(join('.config', 'opencode', 'opencode.json'), config);
  if (models) await write(join('.cache', 'opencode', 'models.json'), models);
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const portOf = (server) => server.address().port;

/** Minimal HTTP client used to talk to the proxy under test. */
function request(port, { method = 'POST', path = '/v1/messages', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode,
            headers: res.headers,
            raw: text,
            json: () => JSON.parse(text),
          });
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const sse = (obj) => `data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`;

/** A representative Claude Code request: system, image, tool_use, tool_result. */
function fullAnthropicBody(overrides = {}) {
  return {
    model: 'claude-sonnet-4-5',
    max_tokens: 1024,
    system: [{ type: 'text', text: 'You are concise.' }],
    temperature: 0.7,
    stop_sequences: ['STOP'],
    tools: [
      { name: 'get_weather', description: 'Get weather', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } },
    ],
    tool_choice: { type: 'any' },
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Weather in Paris?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me check.' },
          { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Paris' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: '18C and sunny' }] }],
      },
    ],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. OpenCode discovery & auth (mock files)
// ---------------------------------------------------------------------------

test('discovery: finds a XDG-layout OpenCode installation', async (t) => {
  const home = await makeHome(t, {
    auth: { opencode: { type: 'api', key: 'oc_sk_test_1234567890' } },
    config: { model: 'opencode/big-pickle', small_model: 'opencode/mimo-v2.6-flash-free' },
    models: {
      opencode: {
        name: 'OpenCode',
        models: {
          'big-pickle': { id: 'big-pickle', name: 'Big Pickle', tool_call: true },
          'mimo-v2.6-flash-free': { id: 'mimo-v2.6-flash-free', name: 'MiMo', tool_call: true },
        },
      },
    },
  });

  const d = findOpenCode({ homedir: home, env: {}, platform: 'linux' });
  assert.equal(d.found, true);
  assert.ok(d.authPath.endsWith(join('.local', 'share', 'opencode', 'auth.json')));
  assert.ok(d.configPath.endsWith(join('.config', 'opencode', 'opencode.json')));
  assert.ok(d.modelsPath.endsWith(join('.cache', 'opencode', 'models.json')));
  assert.equal(d.auth.opencode.key, 'oc_sk_test_1234567890');
  assert.equal(d.config.model, 'opencode/big-pickle');
  assert.equal(d.config.small_model, 'opencode/mimo-v2.6-flash-free');

  const ids = modelIdsFromCache(d.modelsCache).map((m) => m.id);
  assert.ok(ids.includes('big-pickle'));
  assert.ok(ids.includes('mimo-v2.6-flash-free'));
});

test('discovery: XDG env overrides take precedence over default paths', async (t) => {
  const home = await makeHome(t, {
    // Decoy in the default location — must NOT be picked.
    auth: { opencode: { type: 'api', key: 'oc_sk_decoy_decoy_decoy' } },
  });
  const xdg = await mkdtemp(join(tmpdir(), 'openbridge-xdg-'));
  t.after(() => rm(xdg, { recursive: true, force: true }));
  const dataDir = join(xdg, 'data');
  await mkdir(join(dataDir, 'opencode'), { recursive: true });
  await writeFile(
    join(dataDir, 'opencode', 'auth.json'),
    JSON.stringify({ opencode: { type: 'api', key: 'oc_sk_from_xdg_env_1234' } }),
  );

  const d = findOpenCode({
    homedir: home,
    env: { XDG_DATA_HOME: dataDir, XDG_CONFIG_HOME: join(xdg, 'config'), XDG_CACHE_HOME: join(xdg, 'cache') },
    platform: 'linux',
  });
  assert.equal(d.found, true);
  assert.ok(d.authPath.startsWith(dataDir), `authPath ${d.authPath} should be under XDG_DATA_HOME`);
  assert.equal(d.auth.opencode.key, 'oc_sk_from_xdg_env_1234');
});

test('discovery: clean not-found state (no throw)', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'openbridge-empty-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const d = findOpenCode({ homedir: home, env: {}, platform: 'linux' });
  assert.equal(d.found, false);
  assert.equal(d.authPath, null);
  assert.equal(extractZenToken(d.auth, {}), null);
  assert.ok(setupInstructions(d).includes('Install OpenCode'));
});

test('credentials: env override, oauth/legacy/wellknown shapes, placeholders rejected', () => {
  // Env var wins over auth.json.
  assert.equal(
    extractZenToken({ opencode: { type: 'api', key: 'oc_sk_file_12345678' } }, { OPENCODE_ZEN_API_KEY: 'oc_sk_env_12345678' }).token,
    'oc_sk_env_12345678',
  );
  // Current oauth shape.
  assert.equal(extractZenToken({ opencode: { type: 'oauth', access: 'oa_oauth_token_1234', refresh: 'r', expires: 0 } }, {}).token, 'oa_oauth_token_1234');
  // Legacy nested shape: tokens.default.access_token.
  assert.equal(extractZenToken({ opencode: { tokens: { default: { access_token: 'oc_sk_legacy_token_1234' } } } }, {}).token, 'oc_sk_legacy_token_1234');
  // wellknown shape, non-opencode provider id.
  assert.equal(extractZenToken({ zen: { type: 'wellknown', key: 'wk_wellknown_key_1234', token: 'tk' } }, {}).token, 'wk_wellknown_key_1234');
  // Placeholders are not credentials.
  assert.equal(extractZenToken({ opencode: { type: 'api', key: 'your-key-here' } }, {}), null);
  assert.equal(extractZenToken({}, {}), null);
});

test('config: JSONC comments are stripped without touching strings', () => {
  const jsonc = `{
  // main model
  "model": "opencode/big-pickle", /* block comment */
  "docs": "see https://opencode.ai/docs"
}`;
  const parsed = JSON.parse(stripJsoncComments(jsonc));
  assert.equal(parsed.model, 'opencode/big-pickle');
  assert.equal(parsed.docs, 'see https://opencode.ai/docs');
});

test('models cache: free-tier detection and provider scoping', () => {
  const cache = {
    opencode: {
      models: {
        'big-pickle': { id: 'big-pickle', name: 'Big Pickle', tool_call: true },
        'deepseek-v4.1-flash-free': { id: 'deepseek-v4.1-flash-free', tool_call: true },
      },
    },
    anthropic: {
      models: { 'claude-sonnet-4-5': { id: 'claude-sonnet-4-5', pricing: { input: '3', output: '15' } } },
    },
  };
  const byId = Object.fromEntries(modelIdsFromCache(cache).map((m) => [m.id, m]));
  assert.equal(byId['big-pickle'].free, true); // curated free id
  assert.equal(byId['deepseek-v4.1-flash-free'].free, true); // -free suffix
  assert.equal(byId['claude-sonnet-4-5'].free, false); // priced
  assert.equal(byId['claude-sonnet-4-5'].provider, 'anthropic');
});

test('default model selection prefers curated free tool-capable models', () => {
  const models = [
    { id: 'claude-sonnet-4-5', free: false, tools: true },
    { id: 'mimo-v2.6-flash-free', free: true, tools: true },
    { id: 'big-pickle', free: true, tools: true },
  ];
  assert.equal(selectDefaultModel(models), 'big-pickle');
  assert.equal(selectDefaultModel([{ id: 'only-model', tools: false }]), 'only-model');
  assert.equal(selectDefaultModel([]), null);
});

test('candidateDirs: windows APPDATA/LOCALAPPDATA layout', () => {
  const dirs = candidateDirs({
    homedir: 'C:\\Users\\T',
    env: { APPDATA: 'C:\\Users\\T\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\T\\AppData\\Local' },
    platform: 'win32',
  });
  // The fixture uses Windows separators but join() follows the host platform,
  // so normalise both sides before comparing (the suite also runs on POSIX CI).
  const norm = (p) => p.replace(/\\/g, '/');
  assert.ok(dirs.config.some((p) => norm(p).includes('AppData/Roaming/opencode')));
  assert.ok(dirs.data.some((p) => norm(p).includes('AppData/Local/opencode')));
});

// ---------------------------------------------------------------------------
// 2. Non-streaming translation: Anthropic -> OpenAI -> Anthropic
// ---------------------------------------------------------------------------

test('anthropicToOpenai: full conversation translation (system, image, tool_use, tool_result)', () => {
  const out = anthropicToOpenai(fullAnthropicBody(), { model: 'zen-main', haikuModel: 'zen-haiku' });

  assert.equal(out.model, 'zen-main');
  assert.equal(out.stream, false);
  assert.equal(out.max_tokens, 1024);
  assert.equal(out.temperature, 0.7);
  assert.deepEqual(out.stop, ['STOP']);
  assert.deepEqual(out.tools, [
    {
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Get weather',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    },
  ]);
  assert.equal(out.tool_choice, 'required'); // anthropic "any" -> openai "required"

  const [sys, user, asst, tool] = out.messages;
  assert.equal(sys.role, 'system');
  assert.equal(sys.content, 'You are concise.');

  assert.equal(user.role, 'user');
  assert.equal(user.content[0].type, 'text');
  assert.equal(user.content[0].text, 'Weather in Paris?');
  assert.equal(user.content[1].type, 'image_url');
  assert.equal(user.content[1].image_url.url, 'data:image/png;base64,aGVsbG8=');

  assert.equal(asst.role, 'assistant');
  assert.equal(asst.content, 'Let me check.');
  assert.deepEqual(asst.tool_calls, [
    { id: 'toolu_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } },
  ]);

  assert.equal(tool.role, 'tool');
  assert.equal(tool.tool_call_id, 'toolu_1');
  assert.equal(tool.content, '18C and sunny');
});

test('anthropicToOpenai: model tier mapping and dropped thinking blocks', () => {
  // haiku-tier request -> haiku model
  const haiku = anthropicToOpenai(fullAnthropicBody({ model: 'claude-haiku-4-5-20251001' }), {
    model: 'zen-main',
    haikuModel: 'zen-haiku',
  });
  assert.equal(haiku.model, 'zen-haiku');

  // sonnet/opus tiers -> main model
  assert.equal(anthropicToOpenai(fullAnthropicBody({ model: 'claude-opus-4-5' }), { model: 'zen-main', haikuModel: 'zen-haiku' }).model, 'zen-main');
  assert.equal(anthropicToOpenai(fullAnthropicBody({ model: 'claude-sonnet-4-5' }), { model: 'zen-main', haikuModel: 'zen-haiku' }).model, 'zen-main');

  // thinking blocks have no OpenAI-chat representation and are dropped
  const out = anthropicToOpenai(
    {
      model: 'claude-sonnet-4-5',
      messages: [
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'ok' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'boom' }] },
      ],
    },
    { model: 'zen-main', haikuModel: 'zen-haiku' },
  );
  assert.equal(out.messages[0].content, 'ok');
  assert.equal(out.messages[0].tool_calls, undefined);
  assert.equal(out.messages[1].role, 'tool');
  assert.equal(out.messages[1].content, 'Error: boom');
});

test('anthropicToOpenai: tool_choice variants, url images, stop slicing, defaults', () => {
  const mk = (toolChoice, stop) =>
    anthropicToOpenai(
      {
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
        ...(stop !== undefined ? { stop_sequences: stop } : {}),
      },
      { model: 'zen-main', haikuModel: 'zen-haiku' },
    );
  assert.equal(mk('auto').tool_choice, 'auto');
  assert.equal(mk('none').tool_choice, 'none');
  assert.deepEqual(mk({ type: 'tool', name: 'deploy' }).tool_choice, { type: 'function', function: { name: 'deploy' } });
  assert.equal(mk(undefined).tool_choice, undefined);
  assert.deepEqual(mk(undefined, ['a', 'b', 'c', 'd', 'e', 'f']).stop, ['a', 'b', 'c', 'd']); // OpenAI caps at 4

  // url-based image source passes through
  const out = anthropicToOpenai(
    { model: 'm', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://x/y.png' } }] }] },
    { model: 'zen-main', haikuModel: 'zen-haiku' },
  );
  assert.equal(out.messages[0].content[0].image_url.url, 'https://x/y.png');

  // missing max_tokens gets a sane default; string system becomes a system message
  const out2 = anthropicToOpenai({ model: 'm', system: 'be brief', messages: [{ role: 'user', content: 'hi' }] }, { model: 'zen-main', haikuModel: 'zen-haiku' });
  assert.equal(out2.max_tokens, 8192);
  assert.equal(out2.messages[0].role, 'system');
  assert.equal(out2.messages[0].content, 'be brief');
});

test('openaiToAnthropic: content + tool_calls with usage and stop_reason mapping', () => {
  const resp = {
    id: 'chatcmpl-9',
    model: 'zen-main',
    choices: [
      {
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: 'I will check.',
          tool_calls: [{ id: 'call_7', type: 'function', function: { name: 'search', arguments: '{"q":"hi"}' } }],
        },
      },
    ],
    usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
  };
  const m = openaiToAnthropic(resp, 'claude-sonnet-4-5');
  assert.equal(m.type, 'message');
  assert.equal(m.role, 'assistant');
  assert.equal(m.id, 'msg_chatcmpl-9');
  assert.equal(m.model, 'claude-sonnet-4-5');
  assert.equal(m.stop_reason, 'tool_use');
  assert.deepEqual(m.usage, { input_tokens: 11, output_tokens: 5 });
  assert.equal(m.content[0].type, 'text');
  assert.equal(m.content[0].text, 'I will check.');
  assert.equal(m.content[1].type, 'tool_use');
  assert.equal(m.content[1].id, 'call_7');
  assert.equal(m.content[1].name, 'search');
  assert.deepEqual(m.content[1].input, { q: 'hi' });
});

test('openaiToAnthropic: finish_reason mapping, reasoning fallback, empty guard', () => {
  assert.equal(openaiToAnthropic({ choices: [{ finish_reason: 'length', message: { content: 'x' } }] }, 'm').stop_reason, 'max_tokens');
  assert.equal(openaiToAnthropic({ choices: [{ finish_reason: 'stop', message: { content: 'x' } }] }, 'm').stop_reason, 'end_turn');
  assert.equal(openaiToAnthropic({ choices: [{ finish_reason: 'content_filter', message: { content: 'x' } }] }, 'm').stop_reason, 'refusal');

  // Some free models answer in reasoning_content with empty content.
  const reasoning = openaiToAnthropic({ choices: [{ finish_reason: 'stop', message: { content: '', reasoning_content: 'the answer' } }] }, 'm');
  assert.equal(reasoning.content[0].text, 'the answer');

  // Never emit an empty content array — Claude Code requires >= 1 block.
  const empty = openaiToAnthropic({ choices: [{ finish_reason: 'stop', message: { content: '' } }] }, 'm');
  assert.equal(empty.content.length, 1);
  assert.equal(empty.content[0].type, 'text');
});

test('repairJson: tolerates truncation, chatter, quotes, commas', () => {
  assert.deepEqual(repairJson('{"a":1}'), { a: 1 });
  assert.deepEqual(repairJson('{"a":1,}'), { a: 1 });
  assert.deepEqual(repairJson('{"a":1,"b":[2,'), { a: 1, b: [2] });
  assert.deepEqual(repairJson('Sure! Here it is: {"a": 1}'), { a: 1 });
  assert.deepEqual(repairJson("{'a': 1}"), { a: 1 });
  assert.deepEqual(repairJson('{a: 1}'), { a: 1 });
  assert.deepEqual(repairJson(''), {});
  assert.deepEqual(repairJson('complete garbage'), {});
  assert.deepEqual(repairJson('{"a"'), {});
});

test('modelFamily / estimateTokens / parseSseEvents', () => {
  assert.equal(modelFamily('claude-sonnet-5'), 'anthropic');
  assert.equal(modelFamily('big-pickle'), 'openai');
  assert.ok(estimateTokens({ system: 'sys', messages: [{ role: 'user', content: 'hello world this is a sentence' }] }) > 0);

  const events = parseSseEvents('event: message_start\ndata: {"type":"message_start"}\n\ndata: {"a":1}\n\n: comment\n\n');
  assert.equal(events.length, 2);
  assert.equal(events[0].event, 'message_start');
  assert.deepEqual(events[1].data, { a: 1 });
});

// ---------------------------------------------------------------------------
// 2b. Integration: non-streaming round trip through the real proxy server
// ---------------------------------------------------------------------------

test('integration: non-stream round trip incl. tool_use and tool_result', async (t) => {
  const seen = [];
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push({ url: req.url, headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-xyz',
          object: 'chat.completion',
          model: body.model,
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: 'I will check.',
                tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Lyon","unit":"C"}' } }],
              },
            },
          ],
          usage: { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 },
        }),
      );
    });
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
    token: 'test-token-123',
    model: 'zen-main',
    haikuModel: 'zen-haiku',
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, { body: fullAnthropicBody() });
  assert.equal(res.status, 200);

  // What the upstream actually received (the Anthropic->OpenAI half).
  const up = seen[0];
  assert.equal(up.url, '/chat/completions');
  assert.equal(up.headers.authorization, 'Bearer test-token-123');
  assert.equal(up.body.model, 'zen-main');
  assert.equal(up.body.stream, false);
  assert.equal(up.body.messages[0].role, 'system');
  assert.equal(up.body.messages[0].content, 'You are concise.');
  assert.equal(up.body.messages[1].content[1].image_url.url, 'data:image/png;base64,aGVsbG8=');
  assert.deepEqual(up.body.messages[2].tool_calls[0].function, { name: 'get_weather', arguments: '{"city":"Paris"}' });
  assert.equal(up.body.messages[3].role, 'tool');
  assert.equal(up.body.messages[3].tool_call_id, 'toolu_1');
  assert.equal(up.body.messages[3].content, '18C and sunny');
  assert.equal(up.body.tool_choice, 'required');
  assert.deepEqual(up.body.stop, ['STOP']);

  // What Claude Code received back (the OpenAI->Anthropic half).
  const msg = res.json();
  assert.equal(msg.type, 'message');
  assert.equal(msg.role, 'assistant');
  assert.equal(msg.model, 'claude-sonnet-4-5');
  assert.equal(msg.stop_reason, 'tool_use');
  assert.equal(msg.content[0].type, 'text');
  assert.equal(msg.content[0].text, 'I will check.');
  assert.equal(msg.content[1].type, 'tool_use');
  assert.equal(msg.content[1].id, 'call_9');
  assert.equal(msg.content[1].name, 'get_weather');
  assert.deepEqual(msg.content[1].input, { city: 'Lyon', unit: 'C' });
  assert.deepEqual(msg.usage, { input_tokens: 42, output_tokens: 7 });
});

test('integration: haiku-tier requests route to the haiku model', async (t) => {
  const seen = [];
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'cc', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: {} }));
    });
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
    token: 'tok',
    model: 'zen-main',
    haikuModel: 'zen-haiku',
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, { body: fullAnthropicBody({ model: 'claude-haiku-4-5-20251001' }) });
  assert.equal(res.status, 200);
  assert.equal(seen[0].model, 'zen-haiku');
});

test('integration: count_tokens answers locally, upstream errors and outages map cleanly', async (t) => {
  // count_tokens
  const errServer = await startServer((req, res) => {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: '403 FreeTierError: free tier is restricted' } }));
  });
  t.after(() => errServer.close());

  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(errServer)}`,
    token: 'tok',
    model: 'zen-main',
    haikuModel: 'zen-haiku',
  });
  t.after(() => proxy.close());

  const ct = await request(proxy.port, { path: '/v1/messages/count_tokens', body: fullAnthropicBody() });
  assert.equal(ct.status, 200);
  assert.ok(ct.json().input_tokens > 0);

  // upstream 403 with Zen's free-tier error
  const forbidden = await request(proxy.port, { body: fullAnthropicBody() });
  assert.equal(forbidden.status, 403);
  const errBody = forbidden.json();
  assert.equal(errBody.type, 'error');
  assert.equal(errBody.error.type, 'permission_error');
  assert.match(errBody.error.message, /FreeTierError/);
  assert.match(errBody.error.message, /free tier/i);

  // upstream unreachable -> 502 api_error
  const deadProxy = await startProxy({ baseUrl: 'http://127.0.0.1:1', token: 'tok', model: 'm', haikuModel: 'm' });
  t.after(() => deadProxy.close());
  const dead = await request(deadProxy.port, { body: fullAnthropicBody() });
  assert.equal(dead.status, 502);
  assert.equal(dead.json().error.type, 'api_error');
});

// ---------------------------------------------------------------------------
// 3. SSE streaming translation
// ---------------------------------------------------------------------------

test('SSE preserves first-seen block order across interleaved tools and text', async () => {
  const deltas = [
    { tool_calls: [{ index: 0, id: 'a', function: { name: 'write_file', arguments: '{"path":' } }] },
    { content: 'between' },
    { tool_calls: [{ index: 1, id: 'b', function: { name: 'list', arguments: '{}' } }] },
    { content: 'after' },
    { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] },
  ];
  const raw = deltas.map((delta) => sse({ choices: [{ delta }] })).join('') + sse('[DONE]');
  const events = [];
  await bridgeOpenaiStreamToAnthropic(new Response(raw).body, (_, data) => events.push(data));

  assert.deepEqual(events.map((e) => [e.type, e.index]), [
    ['message_start', undefined], ['ping', undefined],
    ...[0, 1, 2, 3].flatMap((i) => [
      ['content_block_start', i], ['content_block_delta', i], ['content_block_stop', i],
    ]),
    ['message_delta', undefined], ['message_stop', undefined],
  ]);
  const blocks = events.filter((e) => e.content_block).map((e) => e.content_block);
  assert.deepEqual(blocks.map((b) => b.id ?? b.type), ['a', 'text', 'b', 'text']);
  const parts = events.filter((e) => e.type === 'content_block_delta').map((e) => e.delta);
  assert.deepEqual(parts.map((d) => d.text ?? JSON.parse(d.partial_json)), [{ path: 'a.txt' }, 'between', {}, 'after']);
});

test('integration: SSE streaming with fragmented tool-call arguments', async (t) => {
  const seen = [];
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (o) => res.write(sse(o));
      send({ id: 'cc1', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'Hel' }, finish_reason: null }] });
      send({ id: 'cc1', model: body.model, choices: [{ index: 0, delta: { content: 'lo' }, finish_reason: null }] });
      // tool call 1: name first, then fragmented arguments
      send({ id: 'cc1', model: body.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] }, finish_reason: null }] });
      send({ id: 'cc1', model: body.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"ci' } }] }, finish_reason: null }] });
      send({ id: 'cc1', model: body.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'ty": "Paris"}' } }] }, finish_reason: null }] });
      // tool call 2 (different index)
      send({ id: 'cc1', model: body.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'call_2', function: { name: 'search_web', arguments: '{"q":"bri' } }] }, finish_reason: null }] });
      send({ id: 'cc1', model: body.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: 'dge"}' } }] }, finish_reason: null }] });
      send({ id: 'cc1', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
    token: 'tok',
    model: 'zen-main',
    haikuModel: 'zen-haiku',
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, { body: fullAnthropicBody({ stream: true }) });
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /text\/event-stream/);
  assert.equal(seen[0].stream, true); // upstream saw the translated stream flag

  const events = parseSseEvents(res.raw);
  const names = events.map((e) => e.event);
  const data = (e) => e.data;

  // Event skeleton
  assert.equal(names[0], 'message_start');
  assert.equal(data(events[0]).message.role, 'assistant');
  assert.ok(names.includes('ping'));
  assert.equal(names[names.length - 1], 'message_stop');

  // Text streams live as text_delta on block 0, and closes before tools start.
  const textStartIdx = events.findIndex((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'text');
  const toolStartIdx = events.findIndex((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use');
  const textStopIdx = events.findIndex((e) => e.event === 'content_block_stop' && e.data.index === 0);
  assert.ok(textStartIdx < toolStartIdx, 'text block must start before tool blocks');
  assert.ok(textStopIdx < toolStartIdx, 'text block must close before tool blocks');
  const textDeltas = events.filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta').map((e) => e.data.delta.text);
  assert.deepEqual(textDeltas, ['Hel', 'lo']);

  // Tool blocks: started in first-seen index order with correct ids/names.
  const toolStarts = events.filter((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use');
  assert.deepEqual(
    toolStarts.map((e) => [e.data.content_block.name, e.data.content_block.id]),
    [
      ['get_weather', 'call_1'],
      ['search_web', 'call_2'],
    ],
  );

  // Tool arguments arrive as complete, valid JSON (buffered + repaired).
  const argDeltas = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'input_json_delta')
    .map((e) => e.data.delta.partial_json);
  assert.deepEqual(
    argDeltas.map((s) => JSON.parse(s)),
    [
      { city: 'Paris' },
      { q: 'bridge' },
    ],
  );

  // Block indices are unique and ordered; stop reasons map correctly.
  const toolStops = events.filter((e) => e.event === 'content_block_stop').map((e) => e.data.index);
  assert.deepEqual(toolStops, [0, 1, 2]);
  const msgDelta = events.find((e) => e.event === 'message_delta');
  assert.equal(msgDelta.data.delta.stop_reason, 'tool_use');
  assert.equal(typeof msgDelta.data.usage.output_tokens, 'number');
});

test('integration: SSE with truncated tool arguments is repaired, not fatal', async (t) => {
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_t', function: { name: 'edit_file', arguments: '{"path": "/tmp/x", "content": "trunc' } }] }, finish_reason: null }] }));
      res.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }));
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({ baseUrl: `http://127.0.0.1:${portOf(upstream)}`, token: 'tok', model: 'zen-main', haikuModel: 'zen-haiku' });
  t.after(() => proxy.close());

  const res = await request(proxy.port, { body: fullAnthropicBody({ stream: true }) });
  assert.equal(res.status, 200);
  const events = parseSseEvents(res.raw);
  const toolStart = events.find((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use');
  assert.equal(toolStart.data.content_block.name, 'edit_file');
  const argDelta = events.find((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'input_json_delta');
  const parsed = JSON.parse(argDelta.data.delta.partial_json); // must not throw
  assert.equal(typeof parsed, 'object');
  const msgDelta = events.find((e) => e.event === 'message_delta');
  assert.equal(msgDelta.data.delta.stop_reason, 'tool_use');
  assert.equal(events[events.length - 1].event, 'message_stop');
});

test('integration: SSE empty completion yields a well-formed empty assistant message', async (t) => {
  const upstream = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: [DONE]\n\n');
    res.end();
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({ baseUrl: `http://127.0.0.1:${portOf(upstream)}`, token: 'tok', model: 'zen-main', haikuModel: 'zen-haiku' });
  t.after(() => proxy.close());

  const res = await request(proxy.port, { body: fullAnthropicBody({ stream: true }) });
  assert.equal(res.status, 200);
  const events = parseSseEvents(res.raw);
  const names = events.map((e) => e.event);
  assert.ok(names.includes('message_start'));
  assert.ok(names.includes('content_block_start'));
  assert.equal(events.find((e) => e.event === 'message_delta').data.delta.stop_reason, 'end_turn');
  assert.equal(names[names.length - 1], 'message_stop');
});

test('integration: upstream error object mid-stream becomes an Anthropic error event', async (t) => {
  const upstream = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse({ choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] }));
    res.write(sse({ error: { message: 'upstream exploded' } }));
    res.end();
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({ baseUrl: `http://127.0.0.1:${portOf(upstream)}`, token: 'tok', model: 'zen-main', haikuModel: 'zen-haiku' });
  t.after(() => proxy.close());

  const res = await request(proxy.port, { body: fullAnthropicBody({ stream: true }) });
  assert.equal(res.status, 200);
  const events = parseSseEvents(res.raw);
  const errEvent = events.find((e) => e.event === 'error');
  assert.ok(errEvent, 'expected an SSE error event');
  assert.match(errEvent.data.error.message, /upstream exploded/);
  assert.equal(events[events.length - 1].event, 'message_stop');
});

// ---------------------------------------------------------------------------
// 3b. Anthropic-native passthrough (Zen claude-family routing)
// ---------------------------------------------------------------------------

test('integration: claude-family ids passthrough natively, others translate', async (t) => {
  const hits = [];
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      hits.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) });
      if (req.url === '/messages') {
        // Anthropic-native surface: relay verbatim SSE.
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_native","role":"assistant","model":"claude-sonnet-5","content":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n');
        res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"native-ok"}}\n\n');
        res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'cc2', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'translated-ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      }
    });
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
    token: 'zen-token-xyz',
    model: 'claude-sonnet-5',
    haikuModel: 'mimo-free',
    allowNativeAnthropic: true,
  });
  t.after(() => proxy.close());

  // A: claude-family request -> verbatim passthrough to /messages
  const a = await request(proxy.port, {
    body: { model: 'claude-sonnet-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }], stream: true },
    headers: { 'anthropic-version': '2023-06-01' },
  });
  assert.equal(a.status, 200);
  assert.match(a.raw, /native-ok/);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].url, '/messages');
  assert.equal(hits[0].headers.authorization, 'Bearer zen-token-xyz');
  assert.equal(hits[0].headers['anthropic-version'], '2023-06-01');
  assert.equal(hits[0].body.model, 'claude-sonnet-5');

  // B: haiku-tier request maps to a non-claude id -> translation path
  const b = await request(proxy.port, {
    body: { model: 'claude-haiku-4-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(b.status, 200);
  assert.equal(b.json().content[0].text, 'translated-ok');
  assert.equal(hits[1].url, '/chat/completions');
  assert.equal(hits[1].body.model, 'mimo-free');
  assert.equal(hits[1].headers.authorization, 'Bearer zen-token-xyz');
});

// ---------------------------------------------------------------------------
// 4. CLI smoke tests
// ---------------------------------------------------------------------------

test('cli: --version, --help, unknown flag, and no-command behaviors', () => {
  const cli = join(PROJECT_ROOT, 'bin', 'cli.js');
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

  const v = run(['--version']);
  assert.equal(v.status, 0);
  assert.match(v.stdout, /^openbridge 0\.1\.0/);

  const h = run(['--help']);
  assert.equal(h.status, 0);
  assert.match(h.stdout, /USAGE/);

  const bad = run(['--bogus', 'claude']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Unknown openbridge flag/);
  // Usage errors must be clean and actionable — no stack traces, no silent exit.
  assert.doesNotMatch(bad.stderr, /node:internal|unexpected error/);

  const none = run([]);
  assert.equal(none.status, 1);
  assert.match(none.stderr + none.stdout, /openbridge claude/);
});

// ---------------------------------------------------------------------------
// 5. Provider scoping, chat-only filtering, --provider support
// ---------------------------------------------------------------------------

test('models cache: provider scoping and chat-only filtering', () => {
  const cache = {
    opencode: {
      models: {
        'big-pickle': { id: 'big-pickle', tool_call: true },
        'flux-image-gen': { id: 'flux-image-gen', modalities: { input: ['text'], output: ['image'] } },
        'tts-voice': { id: 'tts-voice', modalities: { input: ['text'], output: ['audio'] } },
        'chat-ok': { id: 'chat-ok', modalities: { input: ['text', 'image'], output: ['text'] } },
        'no-modality-info': { id: 'no-modality-info', tool_call: true },
      },
    },
    openrouter: {
      models: {
        'deepseek/deepseek-chat': { id: 'deepseek/deepseek-chat', modalities: { output: ['text'] } },
        'openai/whisper-1': { id: 'openai/whisper-1', modalities: { input: ['audio'], output: ['text'] } },
      },
    },
  };

  // Scoped to opencode: only opencode entries, image/audio models excluded.
  const zen = modelIdsFromCache(cache, { provider: 'opencode' }).map((m) => m.id);
  assert.ok(zen.includes('big-pickle'));
  assert.ok(zen.includes('chat-ok'));
  assert.ok(zen.includes('no-modality-info')); // no modality info -> keep (conservative)
  assert.ok(!zen.includes('flux-image-gen'));
  assert.ok(!zen.includes('tts-voice'));
  assert.ok(!zen.includes('deepseek/deepseek-chat'));

  // Scoped to openrouter: whisper is audio input but text output -> kept.
  const or = modelIdsFromCache(cache, { provider: 'openrouter' }).map((m) => m.id);
  assert.deepEqual(or, ['deepseek/deepseek-chat', 'openai/whisper-1']);

  // Unscoped: still filters non-chat models everywhere.
  const all = modelIdsFromCache(cache).map((m) => m.id);
  assert.ok(!all.includes('flux-image-gen'));
  assert.ok(!all.includes('tts-voice'));

  assert.equal(isChatModel({ modalities: { output: ['text'] } }), true);
  assert.equal(isChatModel({ modalities: { output: ['image'] } }), false);
  assert.equal(isChatModel({ modalities: { output: [] } }), true);
  assert.equal(isChatModel({}), true);
});

test('resolveUpstream: --provider openrouter uses cache api url + auth.json key + scoped models', async () => {
  const discovery = {
    found: true,
    auth: { openrouter: { type: 'api', key: 'sk-or-test-1234567890' } },
    config: {},
    modelsCache: {
      openrouter: {
        api: 'https://openrouter.ai/api/v1',
        npm: '@openrouter/ai-sdk-provider',
        env: ['OPENROUTER_API_KEY'],
        name: 'OpenRouter',
        models: {
          'deepseek/deepseek-chat': { id: 'deepseek/deepseek-chat', tool_call: true, modalities: { output: ['text'] } },
          'black-forest-labs/flux-image': { id: 'black-forest-labs/flux-image', modalities: { output: ['image'] } },
        },
      },
    },
  };
  const up = await resolveUpstream({ discovery, providerOverride: 'openrouter', env: {} });
  assert.equal(up.kind, 'provider');
  assert.equal(up.providerId, 'openrouter');
  assert.equal(up.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(up.token, 'sk-or-test-1234567890');
  assert.equal(up.authScheme, 'bearer');
  assert.equal(up.model, 'deepseek/deepseek-chat'); // image model filtered out of default selection
  assert.equal(up.anthropicNative, false);
  assert.equal(up.haikuModel, 'deepseek/deepseek-chat');
});

test('resolveUpstream: provider env-key fallback, model from config prefix, custom provider options', async () => {
  // env fallback via the cache entry's env names
  const nvidiaUp = await resolveUpstream({
    discovery: {
      found: true,
      auth: {},
      config: {},
      modelsCache: {
        nvidia: {
          api: 'https://integrate.api.nvidia.com/v1',
          npm: '@ai-sdk/openai-compatible',
          env: ['NVIDIA_API_KEY'],
          models: { 'meta/llama-3': { id: 'meta/llama-3', tool_call: true } },
        },
      },
    },
    providerOverride: 'nvidia',
    env: { NVIDIA_API_KEY: 'nvapi-key-123456789' },
  });
  assert.equal(nvidiaUp.token, 'nvapi-key-123456789');
  assert.equal(nvidiaUp.baseUrl, 'https://integrate.api.nvidia.com/v1');
  assert.equal(nvidiaUp.model, 'meta/llama-3');

  // config model with provider prefix is honored (prefix stripped, slashes kept)
  const cfgUp = await resolveUpstream({
    discovery: {
      found: true,
      auth: { openrouter: { type: 'api', key: 'sk-or-cfg-1234567890' } },
      config: { model: 'openrouter/deepseek/deepseek-r1' },
      modelsCache: { openrouter: { api: 'https://openrouter.ai/api/v1', models: {} } },
    },
    providerOverride: 'openrouter',
    env: {},
  });
  assert.equal(cfgUp.model, 'deepseek/deepseek-r1');

  // custom provider in opencode.json (options.baseURL shape) wins for its own id
  const customUp = await resolveUpstream({
    discovery: {
      found: true,
      auth: {},
      config: {
        provider: {
          'my-gateway': { type: 'custom', name: 'My Gateway', options: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'gw-key-123456789' }, models: { m1: { id: 'm1', tool_call: true } } },
        },
      },
      modelsCache: {},
    },
    providerOverride: 'my-gateway',
    env: {},
  });
  assert.equal(customUp.kind, 'custom');
  assert.equal(customUp.baseUrl, 'http://127.0.0.1:9/v1');
  assert.equal(customUp.token, 'gw-key-123456789');
});

test('resolveUpstream: anthropic provider gets native passthrough with x-api-key', async () => {
  const up = await resolveUpstream({
    discovery: {
      found: true,
      auth: { anthropic: { type: 'api', key: 'sk-ant-test-123456' } },
      config: {},
      modelsCache: {
        anthropic: { npm: '@ai-sdk/anthropic', models: { 'claude-sonnet-4-5': { id: 'claude-sonnet-4-5', tool_call: true } } },
      },
    },
    providerOverride: 'anthropic',
    env: {},
  });
  assert.equal(up.kind, 'provider');
  assert.equal(up.authScheme, 'x-api-key');
  assert.equal(up.anthropicNative, true);
  assert.equal(up.model, 'claude-sonnet-4-5');
  assert.equal(up.baseUrl, 'https://api.anthropic.com/v1'); // built-in directory fallback
});

test('resolveUpstream: OPENCODE_GO_BASE_URL routes opencode-go chat to the same URL as discovery', async () => {
  const discovery = {
    found: true,
    auth: { opencode: { type: 'api', key: 'oc_sk_go_1234567890' } },
    config: {},
    modelsCache: {
      'opencode-go': {
        api: 'https://stale-cache.example/v1',
        npm: '@ai-sdk/openai-compatible',
        models: { 'glm-5.3': { id: 'glm-5.3', tool_call: true } },
      },
    },
  };
  const env = { OPENCODE_GO_BASE_URL: 'https://my-proxy.example/v1/', OPENBRIDGE_UPSTREAM_URL: 'https://generic.example/v1' };
  const up = await resolveUpstream({ discovery, providerOverride: 'opencode-go', env });
  assert.equal(up.baseUrl, 'https://my-proxy.example/v1');
  // Discovery resolves the identical URL (same precedence chain).
  assert.equal(providerConnection({ pid: 'opencode-go', discovery, env }).baseUrl, up.baseUrl);

  // Unset: built-in Go gateway, unchanged from before (cache/generic env ignored).
  const fallback = await resolveUpstream({ discovery, providerOverride: 'opencode-go', env: {} });
  assert.equal(fallback.baseUrl, 'https://opencode.ai/zen/go/v1');
  assert.equal(providerConnection({ pid: 'opencode-go', discovery, env: {} }).baseUrl, fallback.baseUrl);
});

test('resolveUpstream: unknown provider and missing credentials fail with actionable hints', async () => {
  const emptyDiscovery = { found: true, auth: {}, config: {}, modelsCache: {} };
  await assert.rejects(
    resolveUpstream({ discovery: emptyDiscovery, providerOverride: 'mystery-provider', env: {} }),
    (err) => err instanceof OpenBridgeError && err.code === 'UNKNOWN_PROVIDER' && /base URL/i.test(err.message),
  );

  const nvidiaNoCreds = {
    found: true,
    auth: {},
    config: {},
    modelsCache: {
      nvidia: { api: 'https://integrate.api.nvidia.com/v1', npm: '@ai-sdk/openai-compatible', env: ['NVIDIA_API_KEY'], models: { 'meta/llama-3': { tool_call: true } } },
    },
  };
  await assert.rejects(
    resolveUpstream({ discovery: nvidiaNoCreds, providerOverride: 'nvidia', env: {} }),
    (err) => err instanceof OpenBridgeError && /opencode auth login/.test(err.hint) && /NVIDIA_API_KEY/.test(err.hint),
  );
});

test('integration: foreground upstream 401/403 triggers the stderr hint exactly once', async (t) => {
  const upstream = await startServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
  });
  t.after(() => upstream.close());

  const warns = [];
  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
    token: 'tok',
    model: 'zen-main',
    haikuModel: 'zen-haiku',
    providerLabel: 'OpenRouter',
    warn: (m) => warns.push(m),
  });
  t.after(() => proxy.close());

  const body = { model: 'm1', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
  const r1 = await request(proxy.port, { body });
  const r2 = await request(proxy.port, { body });
  assert.equal(r1.status, 401);
  assert.equal(r2.status, 401);
  assert.equal(warns.length, 1, 'hint must be logged once, not per request');
  assert.match(warns[0], /opencode auth login/);
  assert.match(warns[0], /--provider/);
});

test('cli args: --provider/-p before claude is openbridge\'s; -p after claude is claude\'s', () => {
  const { flags, command, claudeArgs } = parseCli(['--provider', 'openrouter', 'claude', '-p', 'write tests']);
  assert.equal(flags.provider, 'openrouter');
  assert.equal(command, 'claude');
  assert.deepEqual(claudeArgs, ['-p', 'write tests']);

  const short = parseCli(['-p', 'nvidia', 'claude']);
  assert.equal(short.flags.provider, 'nvidia');

  const after = parseCli(['claude', '--provider', 'x']);
  assert.equal(after.flags.provider, null);
  assert.deepEqual(after.claudeArgs, ['--provider', 'x']);

  const eq = parseCli(['--provider=openrouter', 'claude']);
  assert.equal(eq.flags.provider, 'openrouter');

  assert.throws(() => parseCli(['--provider']), /requires a value/);
});

test('cli args: --claude is an exact alias for the claude subcommand', () => {
  const withFlags = parseCli(['--provider', 'openrouter', '--claude', '-p', 'hello']);
  assert.equal(withFlags.flags.provider, 'openrouter');
  assert.equal(withFlags.command, 'claude');
  assert.deepEqual(withFlags.claudeArgs, ['-p', 'hello']);

  const bare = parseCli(['--claude', '--continue']);
  assert.equal(bare.command, 'claude');
  assert.deepEqual(bare.claudeArgs, ['--continue']);

  const leading = parseCli(['-m', 'big-pickle', '--claude']);
  assert.equal(leading.flags.model, 'big-pickle');
  assert.deepEqual(leading.claudeArgs, []);
});

test('model catalog: claude-code/<provider>/<model-id> served ids, free badges, first/last ids', () => {
  assert.equal(servedModelId('opencode', 'big-pickle'), 'claude-code/opencode/big-pickle');
  assert.equal(
    servedModelId('nvidia', 'nvidia/nemotron-3-ultra-550b-a55b'),
    'claude-code/nvidia/nemotron-3-ultra-550b-a55b',
    'doubled provider segment is collapsed in the served id',
  );
  assert.equal(
    servedModelId('nvidia', 'meta/llama-3.3-70b-instruct'),
    'claude-code/nvidia/meta/llama-3.3-70b-instruct',
  );
  assert.equal(normalizeModelId('claude-code/opencode/big-pickle'), 'opencode/big-pickle');
  assert.equal(normalizeModelId('opencode/big-pickle'), 'opencode/big-pickle');
  assert.equal(normalizeModelId(normalizeModelId('claude-code/opencode/big-pickle')), 'opencode/big-pickle');

  const { data, aliasMap, first_id, last_id } = buildModelCatalog([
    { id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle', name: 'Big Pickle', free: true },
    { id: 'nvidia/meta/llama-3.3-70b-instruct', provider: 'nvidia', modelId: 'meta/llama-3.3-70b-instruct', name: 'Llama 3.3 70B' },
    { id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle' }, // deduped
  ]);
  assert.equal(data.length, 2);
  assert.equal(data[0].type, 'model');
  assert.equal(data[0].id, 'claude-code/opencode/big-pickle');
  assert.equal(data[0].display_name, 'opencode \u00b7 Big Pickle [free]');
  assert.equal(data[1].id, 'claude-code/nvidia/meta/llama-3.3-70b-instruct');
  assert.equal(data[1].display_name, 'nvidia \u00b7 Llama 3.3 70B');
  assert.equal(first_id, 'claude-code/opencode/big-pickle');
  assert.equal(last_id, 'claude-code/nvidia/meta/llama-3.3-70b-instruct');
  assert.deepEqual(aliasMap.get('claude-code/opencode/big-pickle'), { provider: 'opencode', modelId: 'big-pickle' });
  assert.deepEqual(aliasMap.get('claude-code/nvidia/meta/llama-3.3-70b-instruct'), {
    provider: 'nvidia',
    modelId: 'meta/llama-3.3-70b-instruct',
  });
  // Clean/raw forms resolve to the same catalog entry.
  assert.deepEqual(aliasMap.get('opencode/big-pickle'), { provider: 'opencode', modelId: 'big-pickle' });
  assert.deepEqual(aliasMap.get('nvidia/meta/llama-3.3-70b-instruct'), {
    provider: 'nvidia',
    modelId: 'meta/llama-3.3-70b-instruct',
  });
});

test('parseModelRef: served ids, raw provider/model ids, haiku tier, [1m] suffix, fallbacks', () => {
  const providers = new Map([
    ['opencode', { baseUrl: 'https://zen', token: 't1', compat: 'openai' }],
    ['nvidia', { baseUrl: 'https://nv', token: 't2', compat: 'openai' }],
  ]);
  const defaultRoute = { provider: 'opencode', modelId: 'big-pickle' };
  const haikuRoute = { provider: 'opencode', modelId: 'mimo-v2.6-flash-free' };
  const { aliasMap } = buildModelCatalog([
    { id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle' },
    { id: 'nvidia/meta/llama-3', provider: 'nvidia', modelId: 'meta/llama-3' },
    { id: 'nvidia/nvidia/nemotron-3-ultra-550b-a55b', provider: 'nvidia', modelId: 'nvidia/nemotron-3-ultra-550b-a55b' },
  ]);
  const opts = { providers, defaultRoute, haikuRoute, aliasMap };
  const nvidiaRaw = { provider: 'nvidia', modelId: 'nvidia/nemotron-3-ultra-550b-a55b' };

  // served discovery id, incl. context-window suffix
  assert.deepEqual(parseModelRef('claude-code/nvidia/meta/llama-3', opts), { provider: 'nvidia', modelId: 'meta/llama-3' });
  assert.deepEqual(parseModelRef('claude-code/opencode/big-pickle[1m]', opts), { provider: 'opencode', modelId: 'big-pickle' });
  // raw `<provider>/<model-id>` (spec form)
  assert.deepEqual(parseModelRef('nvidia/meta/llama-3', opts), { provider: 'nvidia', modelId: 'meta/llama-3' });
  // collapsed served id, clean form, raw provider/model form and legacy doubled form
  assert.deepEqual(parseModelRef('claude-code/nvidia/nemotron-3-ultra-550b-a55b', opts), nvidiaRaw);
  assert.deepEqual(parseModelRef('nvidia/nemotron-3-ultra-550b-a55b', opts), nvidiaRaw);
  assert.deepEqual(parseModelRef('nvidia/nvidia/nemotron-3-ultra-550b-a55b', opts), nvidiaRaw);
  assert.deepEqual(parseModelRef('claude-code/nvidia/nvidia/nemotron-3-ultra-550b-a55b', opts), nvidiaRaw);
  // legacy 0.1.x claude-ob- ids and haiku-tier names
  assert.deepEqual(parseModelRef('claude-haiku-4-5', opts), haikuRoute);
  // Claude Code built-ins and bare ids -> default route
  assert.deepEqual(parseModelRef('claude-fable-5-2', opts), defaultRoute);
  assert.deepEqual(parseModelRef('big-pickle', opts), defaultRoute);
  assert.deepEqual(parseModelRef('', opts), defaultRoute);
  // unknown provider prefix -> default route
  assert.deepEqual(parseModelRef('mystery/x', opts), defaultRoute);
});

test('resolveUpstream: zen catalog is returned for gateway discovery', async () => {
  const discovery = {
    found: true,
    auth: { opencode: { type: 'api', key: 'oc_sk_catalog_test_1234' } },
    config: {},
    modelsCache: {
      opencode: {
        models: {
          'big-pickle': { id: 'big-pickle', tool_call: true },
          'flux-image-gen': { id: 'flux-image-gen', modalities: { output: ['image'] } },
        },
      },
    },
  };
  const up = await resolveUpstream({ discovery, modelOverride: 'big-pickle', env: {} });
  assert.equal(up.model, 'big-pickle');
  assert.ok(Array.isArray(up.models));
  const ids = up.models.map((m) => m.id);
  assert.ok(ids.includes('big-pickle'));
  assert.ok(!ids.includes('flux-image-gen')); // picker list stays chat-only
});

test('integration: /v1/models schema + mid-session switching between two providers', async (t) => {
  const seenA = [];
  const seenB = [];
  const mkUpstream = (sink, label) =>
    startServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        sink.push({ url: req.url, auth: req.headers.authorization, body, label });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'cc', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: label } }], usage: {} }));
      });
    });
  const upA = await mkUpstream(seenA, 'zen-ok');
  const upB = await mkUpstream(seenB, 'nvidia-ok');
  t.after(() => upA.close());
  t.after(() => upB.close());

  const logLines = [];
  const proxy = await startProxy({
    providers: new Map([
      ['opencode', { baseUrl: `http://127.0.0.1:${portOf(upA)}`, token: 'zen-token', authScheme: 'bearer', compat: 'openai', label: 'OpenCode Zen' }],
      ['nvidia', { baseUrl: `http://127.0.0.1:${portOf(upB)}`, token: 'nv-token', authScheme: 'bearer', compat: 'openai', label: 'NVIDIA' }],
    ]),
    defaultRoute: { provider: 'opencode', modelId: 'big-pickle' },
    haikuRoute: { provider: 'opencode', modelId: 'mimo-v2.6-flash-free' },
    models: [
      { id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle', name: 'Big Pickle', free: true },
      { id: 'opencode/mimo-v2.6-flash-free', provider: 'opencode', modelId: 'mimo-v2.6-flash-free', name: 'MiMo Flash', free: true },
      { id: 'nvidia/meta/llama-3.3-70b-instruct', provider: 'nvidia', modelId: 'meta/llama-3.3-70b-instruct', name: 'Llama 3.3 70B' },
    ],
    logger: (m) => logLines.push(m),
  });
  t.after(() => proxy.close());

  // Schema (Anthropic models list shape, spec fields).
  const list = await request(proxy.port, { method: 'GET', path: '/v1/models', body: undefined });
  assert.equal(list.status, 200);
  const listJson = list.json();
  assert.equal(listJson.has_more, false);
  assert.equal(listJson.first_id, 'claude-code/opencode/big-pickle');
  assert.equal(listJson.last_id, 'claude-code/nvidia/meta/llama-3.3-70b-instruct');
  assert.deepEqual(listJson.data.map((m) => m.id), [
    'claude-code/opencode/big-pickle',
    'claude-code/opencode/mimo-v2.6-flash-free',
    'claude-code/nvidia/meta/llama-3.3-70b-instruct',
  ]);
  assert.ok(listJson.data.every((m) => m.id.startsWith('claude-code/')), 'every served id has the prefix');
  assert.equal(listJson.data[0].display_name, 'opencode \u00b7 Big Pickle [free]');
  assert.equal(listJson.data[2].display_name, 'nvidia \u00b7 Llama 3.3 70B');
  for (const m of listJson.data) assert.equal(m.type, 'model');

  // Single-model lookup by served id and by clean/raw id.
  const one = await request(proxy.port, { method: 'GET', path: '/v1/models/claude-code/opencode/big-pickle', body: undefined });
  assert.equal(one.json().display_name, 'opencode \u00b7 Big Pickle [free]');
  const clean = await request(proxy.port, { method: 'GET', path: '/v1/models/opencode/big-pickle', body: undefined });
  assert.equal(clean.status, 200);
  assert.equal(clean.json().id, 'claude-code/opencode/big-pickle');
  const missing = await request(proxy.port, { method: 'GET', path: '/v1/models/nope', body: undefined });
  assert.equal(missing.status, 404);

  // Request 1: default provider (no catalog pick needed).
  const first = await request(proxy.port, { body: { model: 'claude-code/opencode/big-pickle', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(first.status, 200);
  assert.equal(seenA.at(-1).body.model, 'big-pickle');
  assert.equal(seenA.at(-1).auth, 'Bearer zen-token');

  // Request 2: user switches mid-session to nvidia via /model -> routed to provider B
  const second = await request(proxy.port, { body: { model: 'claude-code/nvidia/meta/llama-3.3-70b-instruct', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(second.status, 200);
  assert.equal(second.json().content[0].text, 'nvidia-ok');
  assert.equal(seenB.at(-1).body.model, 'meta/llama-3.3-70b-instruct');
  assert.equal(seenB.at(-1).auth, 'Bearer nv-token');
  assert.equal(seenA.length, 1, 'provider A must not receive the switched request');

  // Request 3: raw spec form `<provider>/<model>` routes too
  const third = await request(proxy.port, { body: { model: 'nvidia/meta/llama-3.3-70b-instruct', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(third.status, 200);
  assert.equal(seenB.length, 2);

  // Request 4: unknown ids fall back to the default route
  const fourth = await request(proxy.port, { body: { model: 'claude-fable-5-2', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(fourth.status, 200);
  assert.equal(seenA.length, 2);
  assert.equal(seenA.at(-1).body.model, 'big-pickle');

  // Verbose routing log records the provider switch.
  assert.ok(logLines.some((l) => /route: opencode -> big-pickle/.test(l)));
  assert.ok(logLines.some((l) => /route: nvidia -> meta\/llama-3.3-70b-instruct/.test(l)));
});

test('cli entrypoint: main() runs when bin/cli.js is invoked through a symlink (npm link scenario)', async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'openbridge-symlink-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const link = join(tmp, 'openbridge-linked');
  try {
    // A directory junction on Windows needs no special privileges (a file
    // symlink would) and reproduces exactly what npm link does.
    await symlink(PROJECT_ROOT, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('symlink/junction creation not permitted on this platform');
    return;
  }
  // argv[1] is the linked path; import.meta.url is the real target. Before the
  // realpath fix the entrypoint guard mismatched and main() never ran.
  const run = spawnSync(process.execPath, [join(link, 'bin', 'cli.js'), '--version'], { encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.match(run.stdout, /^openbridge 0\.1\.0/);
});



test('installation: detects opencode binary on PATH, config dirs, or nothing', async (t) => {
  // binary on a synthetic PATH
  const bin = await mkdtemp(join(tmpdir(), 'ob-bin-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  const exe = join(bin, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  await writeFile(exe, 'echo 1\n');
  const home = await mkdtemp(join(tmpdir(), 'ob-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const withBin = detectInstallation({
    homedir: home,
    env: { PATH: bin, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
    platform: process.platform,
  });
  assert.equal(withBin.installed, true);
  assert.ok(withBin.binary && withBin.binary.toLowerCase().includes('opencode'));

  // config/data dirs only (no binary)
  const cfgHome = await makeHome(t, { auth: { opencode: { type: 'api', key: 'oc_sk_install_123456' } } });
  const dirsOnly = detectInstallation({ homedir: cfgHome, env: {}, platform: 'linux' });
  assert.equal(dirsOnly.installed, true);
  assert.equal(dirsOnly.binary, null);

  // stale/empty config+data dirs with no binary and no auth/config file:
  // not installed (the guide must not be skipped), dirs still reported
  const staleHome = await mkdtemp(join(tmpdir(), 'ob-stale-'));
  t.after(() => rm(staleHome, { recursive: true, force: true }));
  await mkdir(join(staleHome, '.config', 'opencode'), { recursive: true });
  await mkdir(join(staleHome, '.local', 'share', 'opencode'), { recursive: true });
  const stale = detectInstallation({ homedir: staleHome, env: {}, platform: 'linux' });
  assert.equal(stale.installed, false);
  assert.equal(stale.binary, null);
  assert.equal(stale.dirsFound, true);

  // nothing at all -> install guide with auth login instructions
  const emptyHome = await mkdtemp(join(tmpdir(), 'ob-empty-'));
  t.after(() => rm(emptyHome, { recursive: true, force: true }));
  const none = detectInstallation({ homedir: emptyHome, env: {}, platform: 'linux' });
  assert.equal(none.installed, false);
  assert.match(installationGuide(none.discovery), /opencode auth login/);
});

test('providers: auth.json + env keys + custom providers, with routability and the zero case', async (t) => {
  const home = await makeHome(t, {
    auth: {
      opencode: { type: 'api', key: 'oc_sk_prov_123456789' },
      nvidia: { type: 'api', key: 'nvapi-prod-123456789' },
      'weird-provider': { type: 'oauth', access: 'wa_oauth_token_1234' },
    },
    config: {
      provider: {
        'my-gw': {
          type: 'custom',
          options: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'gw-key-123456' },
          models: { m1: { tool_call: true } },
        },
      },
    },
    models: {
      nvidia: { api: 'https://integrate.api.nvidia.com/v1', npm: '@ai-sdk/openai-compatible', env: ['NVIDIA_API_KEY'], models: {} },
      openrouter: { api: 'https://openrouter.ai/api/v1', env: ['OPENROUTER_API_KEY'], models: {} },
    },
  });
  const discovery = findOpenCode({ homedir: home, env: {}, platform: 'linux' });
  const providers = listConnectedProviders({ discovery, env: { OPENROUTER_API_KEY: 'sk-or-env-123456789' } });
  const byId = Object.fromEntries(providers.map((p) => [p.id, p]));

  assert.ok(byId.opencode && byId.opencode.connected, 'zen credential from auth.json');
  assert.equal(byId.opencode.routable, true);
  assert.ok(byId.nvidia && byId.nvidia.connected);
  assert.equal(byId.nvidia.baseUrl, 'https://integrate.api.nvidia.com/v1');
  assert.ok(byId.openrouter && byId.openrouter.connected, 'env-provided key');
  assert.equal(byId.openrouter.tokenSource, 'OPENROUTER_API_KEY');
  assert.ok(byId['my-gw'] && byId['my-gw'].connected, 'custom provider from opencode.json');
  assert.equal(byId['my-gw'].baseUrl, 'http://127.0.0.1:9/v1');
  assert.ok(byId['weird-provider'], 'unknown-protocol provider still detected');
  assert.equal(byId['weird-provider'].routable, false);

  // zero providers
  const emptyHome = await mkdtemp(join(tmpdir(), 'ob-noprov-'));
  t.after(() => rm(emptyHome, { recursive: true, force: true }));
  const emptyDiscovery = findOpenCode({ homedir: emptyHome, env: {}, platform: 'linux' });
  assert.deepEqual(listConnectedProviders({ discovery: emptyDiscovery, env: {} }), []);
  assert.match(noProvidersGuide(emptyDiscovery), /opencode auth login/);
});

test('catalog sync: live is authoritative (adds new, drops removed), cache fallback on failure, chat-only', async () => {
  const discovery = {
    modelsCache: {
      nvidia: {
        api: 'https://nv.example/v1',
        env: ['NVIDIA_API_KEY'],
        models: {
          'meta/llama-3': { id: 'meta/llama-3', name: 'Llama 3', tool_call: true },
          'old/retired-model': { id: 'old/retired-model', tool_call: true },
        },
      },
      openrouter: {
        api: 'https://or.example/v1',
        env: ['OPENROUTER_API_KEY'],
        models: {
          'deepseek/deepseek-v4-flash:free': {
            id: 'deepseek/deepseek-v4-flash:free',
            name: 'DeepSeek V4 Flash',
            tool_call: true,
            pricing: { input: '0', output: '0' },
          },
        },
      },
    },
  };
  const providers = [
    { id: 'nvidia', connected: true, routable: true, baseUrl: 'https://nv.example/v1', token: 'nv', authScheme: 'bearer', compat: 'openai' },
    { id: 'openrouter', connected: true, routable: true, baseUrl: 'https://or.example/v1', token: 'or', authScheme: 'bearer', compat: 'openai' },
  ];
  const fetchImpl = async (url) => {
    if (url.includes('nv.example')) {
      return new Response(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'meta/llama-3', name: 'Llama 3' },
            { id: 'meta/llama-4-new', name: 'Llama 4 (new)' },
            { id: 'nvidia/image-gen', name: 'Image Gen', modalities: { output: ['image'] } },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('upstream down', { status: 500 });
  };

  const sync = await syncAllCatalogs({ providers, discovery, fetchImpl, timeoutMs: 500 });
  const byProvider = Object.fromEntries(sync.summary.map((s) => [s.provider, s]));
  assert.equal(byProvider.nvidia.source, 'live');
  assert.equal(byProvider.openrouter.source, 'cache');

  const nvIds = sync.models.filter((m) => m.provider === 'nvidia').map((m) => m.id).sort();
  assert.ok(nvIds.includes('nvidia/meta/llama-4-new'), 'live addition appears');
  assert.ok(!nvIds.includes('nvidia/old/retired-model'), 'removed model disappears');
  assert.ok(!nvIds.some((id) => id.includes('image-gen')), 'non-chat models filtered');

  const orModels = sync.models.filter((m) => m.provider === 'openrouter');
  assert.deepEqual(orModels.map((m) => m.id), ['openrouter/deepseek/deepseek-v4-flash:free']);
  assert.equal(orModels[0].free, true);

  for (const m of sync.models) {
    assert.ok(m.id.startsWith(m.provider + '/'), `${m.id} must be provider-tagged`);
    assert.equal(m.id, `${m.provider}/${m.modelId}`);
  }
});

test('catalog sync: connected providers omitted by opencode models still contribute cache/config models', async () => {
  const discovery = {
    config: {
      provider: {
        'custom-config': {
          options: { baseURL: 'https://cfg.example/v1' },
          models: { 'cfg-model': { name: 'Config Model', tool_call: true } },
        },
      },
    },
    modelsCache: {
      nvidia: {
        api: 'https://nv.example/v1',
        models: { 'old/retired-model': { id: 'old/retired-model', tool_call: true } },
      },
      'opencode-go': {
        api: 'https://opencode.ai/zen/go/v1',
        name: 'OpenCode Go',
        models: { 'glm-5.3': { id: 'glm-5.3', name: 'GLM-5.3', tool_call: true } },
      },
      'custom-auth': {
        api: 'https://auth.example/v1',
        models: { 'auth-model': { id: 'auth-model', name: 'Auth Model', tool_call: true } },
      },
    },
  };
  const provider = (id, baseUrl, token) => ({ id, connected: true, routable: true, baseUrl, token, authScheme: 'bearer', compat: 'openai' });
  const providers = [
    provider('nvidia', 'https://nv.example/v1', 'nv'),
    provider('opencode-go', 'https://opencode.ai/zen/go/v1', 'oc_go'),
    provider('custom-auth', 'https://auth.example/v1', 'auth'),
    provider('custom-config', 'https://cfg.example/v1', 'cfg'),
  ];
  const fetchImpl = async (url) => {
    if (String(url).includes('nv.example')) {
      return new Response(
        JSON.stringify({ object: 'list', data: [{ id: 'new-model', name: 'New Model' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('upstream down', { status: 500 });
  };
  // `opencode models` lists nvidia but omits opencode-go and both custom providers.
  const cliModels = parseOpencodeModelsOutput('nvidia/new-model\nopencode/big-pickle');
  const sync = await syncAllCatalogs({ providers, discovery, fetchImpl, timeoutMs: 500, cliModels });
  const ids = sync.models.map((m) => m.id).sort();
  assert.deepEqual(ids, [
    'custom-auth/auth-model',
    'custom-config/cfg-model',
    'nvidia/new-model',
    'opencode-go/glm-5.3',
  ]);
  const byProvider = Object.fromEntries(sync.summary.map((s) => [s.provider, s]));
  assert.equal(byProvider.nvidia.source, 'opencode');
  assert.equal(byProvider.nvidia.count, 1, 'CLI stays authoritative for providers it lists');
  assert.equal(byProvider['opencode-go'].source, 'cache');
  assert.equal(byProvider['custom-auth'].source, 'cache');
  assert.equal(byProvider['custom-config'].source, 'cache');

  // /v1/models serves every one of them with the claude-code/ id scheme.
  const catalog = buildModelCatalog(sync.models, { defaultRoute: { provider: 'opencode-go', modelId: 'glm-5.3' } });
  assert.equal(catalog.data[0].id, 'claude-code/opencode-go/glm-5.3');
  assert.ok(catalog.data.every((m) => m.id.startsWith('claude-code/')));
  assert.deepEqual(
    catalog.data.map((m) => m.id).sort(),
    [
      'claude-code/custom-auth/auth-model',
      'claude-code/custom-config/cfg-model',
      'claude-code/nvidia/new-model',
      'claude-code/opencode-go/glm-5.3',
    ],
  );
});

test('splitModelRef: provider prefixes and served discovery ids', () => {
  const ids = new Set(['opencode', 'nvidia']);
  assert.deepEqual(splitModelRef('nvidia/meta/llama-3', ids), { provider: 'nvidia', modelId: 'meta/llama-3' });
  assert.deepEqual(splitModelRef('claude-code/opencode/big-pickle', ids), { provider: 'opencode', modelId: 'big-pickle' });
  assert.equal(splitModelRef('big-pickle', ids), null);
  assert.equal(splitModelRef('mystery/x', ids), null);
});

test('ui: lowercase openbridge wordmark, royal-blue arch, immediate draw/pulse animation, guards, spinners, summary + cursor restore', async () => {
  // --- Version is read dynamically from package.json ------------------------
  assert.equal(UI_VERSION, '0.1.0');

  // --- Banner structure: lowercase 6-row wordmark, curved arch, metadata ----
  assert.equal(WORDMARK_ROWS.length, 6, '6-row lowercase wordmark with ascenders/descenders');
  assert.ok(WORDMARK_WIDTH <= 64, `wordmark width ${WORDMARK_WIDTH} never wraps in 64+ cols`);
  assert.ok(BANNER_WIDTH <= 64, `banner width ${BANNER_WIDTH} <= 64`);
  const plain = renderBanner({ color: false });
  const lines = plain.split('\n');
  assert.equal(lines.length, 10, '6 wordmark rows + 3 arch rows + metadata line');
  assert.deepEqual(lines.slice(0, 6), WORDMARK_ROWS);
  for (const row of lines.slice(0, 6)) assert.match(row, /[█▀▄]/, 'every wordmark line uses Unicode block/half-block art');
  const wordRows = lines.slice(0, 6).join('');
  assert.ok(wordRows.includes('█') && wordRows.includes('▀') && wordRows.includes('▄'));
  assert.equal(ARCH_ROWS.length, 3, 'curved bridge arch has 3 half-block rows');
  assert.deepEqual(lines.slice(6, 9), ARCH_ROWS.map((r) => r.replace(/\s+$/, '')));
  assert.ok(ARCH_ROWS.join('').includes('█') && ARCH_ROWS.join('').includes('▀') && ARCH_ROWS.join('').includes('▄'));
  const topRowAt = (col) => ARCH_ROWS.findIndex((row) => ([...row][col] || ' ').trim() !== '');
  assert.ok(topRowAt(Math.floor(WORDMARK_WIDTH / 2)) < topRowAt(0), 'arch rises in the center and spans under the wordmark');
  const expectedMeta = 'Zero-Config Gateway for Claude Code  ·  openbridge v0.1.0';
  assert.equal(lines[9], expectedMeta);
  assert.equal(BANNER_SUBTITLE, 'Zero-Config Gateway for Claude Code');
  assert.equal(metadataLine(), expectedMeta);
  assert.equal(BRIDGE_BAR, ARCH_ROWS[1], 'legacy bridge bar export points at the arch');
  assert.ok(!plain.includes('Multi-Provider'), 'old uppercase banner tagline removed');
  assert.ok(!plain.includes('\x1b['), 'plain banner has zero ANSI escapes');
  assert.match(banner(), /openbridge/);
  assert.ok(!plain.includes('OPEnBRIDGE') && !plain.includes('OPENBRIDGE'), 'no old uppercase block banner');

  // Narrow terminals (< 64 cols) automatically use the compact header.
  for (const cols of [63, 50, 40, 30, 20]) {
    const compact = renderBanner({ color: false, columns: cols });
    const compactLines = compact.split('\n');
    assert.equal(compactLines.length, 4, `compact header for ${cols} cols has label + 2 arch rows + metadata`);
    assert.ok(compact.includes('openbridge'));
    for (const line of compactLines) {
      assert.ok(visibleWidth(line) <= cols, `compact line fits ${cols} cols: ${JSON.stringify(line)}`);
    }
    assert.match(compactLines.slice(1, 3).join(''), /[█▀▄]/, 'compact arch uses block art');
  }
  assert.equal(renderBanner({ color: false, columns: 64 }).split('\n').length, 10, '64 cols uses full logo');

  // --- White wordmark + royal-blue arch + cyan spark/pulse, no bg boxes -----
  assert.deepEqual(LOGO_COLORS.royalBlue, [0, 102, 255]);
  assert.deepEqual(LOGO_COLORS.spark, [56, 189, 248]);
  // Palette helpers remain for the preflight summary border/spinner.
  assert.deepEqual(gradientRgb(0), THEME.opencodeMint);
  assert.deepEqual(gradientRgb(1), THEME.claudeCoral);
  assert.deepEqual(shimmerRgb(0), THEME.shimmerMint);
  assert.deepEqual(shimmerRgb(1), THEME.shimmerCoral);
  const settled = renderBanner({ color: true, depth: 24 });
  assert.match(settled, /\x1b\[1;97m/, 'wordmark uses bright bold white SGR');
  assert.ok(settled.includes('38;2;255;255;255'), 'wordmark uses #FFFFFF TrueColor');
  assert.ok(settled.includes('\x1b[38;2;0;102;255m'), 'arch uses royal blue #0066FF');
  assert.ok(settled.includes(expectedMeta), 'metadata under the arch');
  assert.ok(!settled.includes('\x1b[48;'), 'no loud solid background boxes');
  assert.ok(!settled.includes('38;2;16;185;129') && !settled.includes('38;2;217;119;87'), 'old multicolor banner palette removed');
  assert.ok(!settled.includes('\x1b[?25l') && !settled.includes('\x1b[?25h'), 'static frame has no cursor controls');

  const settledNoSub = renderBanner({ color: true, depth: 24, showSubtitle: false });
  const revealHalf = renderBanner({ color: true, depth: 24, reveal: 0.5, showSubtitle: false });
  assert.notEqual(revealHalf, settledNoSub, 'arch reveal changes the frame');
  assert.ok(revealHalf.includes('\x1b[1;97m'), 'wordmark visible immediately while arch draws');
  assert.ok(revealHalf.includes('38;2;56;189;248'), 'bright cyan leading spark #38BDF8 traces the arch');
  const pulseMid = renderBanner({ color: true, depth: 24, pulsePosition: 0.5, showSubtitle: false });
  assert.notEqual(pulseMid, settledNoSub, 'bridge pulse changes the frame');
  assert.ok(pulseMid.includes('38;2;0;102;255'), 'completed arch stays royal blue behind pulse');
  assert.ok(pulseMid.includes('38;2;56;189;248'), 'luminous pulse uses #38BDF8');
  const c256 = renderBanner({ color: true, depth: 8 });
  assert.ok(c256.includes('\x1b[38;5;27m'), 'royal blue 256-color fallback is 27');
  assert.ok(!c256.includes('\x1b[38;2;'), '256-color path has no TrueColor escapes');
  const c16 = renderBanner({ color: true, depth: 4 });
  assert.ok(c16.includes('\x1b[34m'), '16-color fallback is blue');
  assert.ok(!c16.includes('\x1b[38;2;'), '16-color path has no TrueColor escapes');

  // --- Interactive TTY: immediate animation, spinners, summary box -----------
  const chunks = [];
  const stream = { isTTY: true, columns: 120, write: (s) => chunks.push(s) };
  const env = { TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  assert.equal(supportsAnsi(stream, env), true);
  const ui = createPreflight({ stream, env, version: UI_VERSION, durationMs: 120, fps: 60 });
  assert.equal(ui.enabled, true);
  assert.equal(ui.depth, 24);
  const bannerPromise = ui.banner();
  // First frame is drawn synchronously (zero pre-delay) before any timer fires.
  const immediate = chunks.join('');
  assert.ok(immediate.includes('\x1b[?25l'), 'cursor hidden before first frame');
  assert.ok(immediate.includes('\x1b[1;97m'), 'white wordmark rendered immediately');
  assert.ok(immediate.includes('38;2;56;189;248'), 'leading cyan spark rendered immediately');
  await bannerPromise;
  const step = ui.beginStep('Checking OpenCode installation');
  step.update('scanning');
  step.succeed('OpenCode v1.2.3');
  const failedStep = ui.beginStep('Checking upstream');
  failedStep.fail('timeout');
  const warnedStep = ui.beginStep('Checking optional provider');
  warnedStep.warn('no credentials');
  ui.summary({
    installation: {
      installed: true,
      version: 'v9.9.9',
      binary: '/opt/opencode/bin/opencode',
      configDir: '/home/u/.config/opencode',
      authPath: '/home/u/.local/share/opencode/auth.json',
      authStatus: '4 providers connected',
      claudePath: '/home/u/.local/bin/claude',
    },
    providers: [
      { id: 'opencode', routable: true, freeLane: true, authSource: 'auth.json + public free lane', modelCount: 11 },
      { id: 'opencode-go', routable: true, authSource: 'auth.json', modelCount: 44 },
      { id: 'nvidia', routable: true, authSource: 'auth.json', modelCount: 24 },
      { id: 'google', routable: true, authSource: 'env:GOOGLE_API_KEY', modelCount: 18 },
      { id: 'openrouter', routable: true, authSource: 'auth.json', modelCount: 330 },
      { id: 'custom-broken', routable: false, authSource: 'opencode.json', modelCount: 0 },
    ],
    catalog: { total: 439, free: 44 },
    proxy: { url: 'http://127.0.0.1:57079' },
    route: 'claude-code/nvidia/glm-5.3',
    haikuRoute: 'claude-code/nvidia/glm-5.3',
    session: { mode: 'new', model: 'claude-code/opencode/iceman-free' },
  });
  ui.summary({
    installation: { installed: true, version: 'v9.9.9', binary: '/opt/opencode/bin/opencode' },
    providers: [{ id: 'opencode', routable: true, freeLane: true, authSource: 'auth.json', modelCount: 11 }],
    catalog: { total: 439, free: 44 },
    proxy: { url: 'http://127.0.0.1:57079' },
    session: { mode: 'resumed', model: 'claude-code/opencode/iceman-free' },
  });
  ui.cleanup();
  const out = chunks.join('');

  // Cursor safety + Windows-safe relative animation sequences.
  const bannerLines = renderBanner({ color: true, depth: 24 }).split('\n').length;
  assert.equal(bannerLines, 10);
  assert.ok(out.includes('\x1b[?25l'), 'cursor hidden during animation');
  assert.ok(out.includes('\x1b[?25h'), 'cursor restored after animation');
  assert.ok(out.includes(`\x1b[${bannerLines}A\r`), 'animation frames move up relatively before redrawing');
  assert.ok(out.includes('\x1b[2K'), 'each banner line is cleared before rewriting');
  assert.ok(out.includes(expectedMeta), 'final settled frame includes metadata subtitle');
  assert.ok(!out.includes('\x1b[s') && !out.includes('\x1b[u'), 'never uses absolute cursor save/restore (ConPTY-safe)');
  assert.equal(ANSI.saveCursor, undefined);
  assert.equal(ANSI.restoreCursor, undefined);
  assert.ok(SPINNER_FRAMES.some((f) => out.includes(f)), 'Braille spinner frames rendered');
  assert.ok(out.includes('✔') && out.includes('✖') && out.includes('▲'), 'success/fail/warn badges');
  assert.match(out, /\d+ms/, 'elapsed milliseconds shown');
  assert.ok(out.includes('╭') && out.includes('╰') && out.includes('│'), 'Unicode summary box');
  assert.ok(out.includes('38;2;16;185;129'), 'OpenCode checks/pills use mint');
  assert.ok(out.includes('38;2;56;189;248'), 'OpenCode pills/headers use cyan');
  assert.match(out, /38;2;217;119;87m\x1b\[1m\s+Proxy/, 'local proxy route line uses Claude coral');
  assert.match(out, /38;2;217;119;87m\x1b\[1m\s+New Session · Default:/, 'active session line uses Claude coral');

  // Every gathered detail appears in the summary panel.
  for (const expected of [
    'OPENBRIDGE',
    'v0.1.0',
    'Installed',
    'v9.9.9',
    '/opt/opencode/bin/opencode',
    '/home/u/.config/opencode',
    '/home/u/.local/share/opencode/auth.json',
    '4 providers connected',
    '/home/u/.local/bin/claude',
    '● READY',
    '◈ FREE LANE',
    '✖ NO KEY / UNSUPPORTED',
    'opencode-go',
    'nvidia',
    'google',
    'openrouter',
    'custom-broken',
    'auth.json + public free lane',
    'env:GOOGLE_API_KEY',
    '11 models',
    '330 models',
    '439',
    '44',
    'http://127.0.0.1:57079',
    'claude-code/nvidia/glm-5.3',
    'New Session · Default: claude-code/opencode/iceman-free',
    'Resumed Session · Restored: claude-code/opencode/iceman-free',
  ]) {
    assert.ok(out.includes(expected), `TTY preflight output includes ${JSON.stringify(expected)}`);
  }

  // Cleanup during an in-flight animation always restores the cursor.
  const cancelChunks = [];
  const cancelStream = { isTTY: true, columns: 100, write: (s) => cancelChunks.push(s) };
  const cancelUi = createPreflight({ stream: cancelStream, env, durationMs: 5000, fps: 15 });
  const pending = cancelUi.banner();
  cancelUi.cleanup();
  await pending;
  const cancelOut = cancelChunks.join('');
  assert.ok(cancelOut.includes('\x1b[?25l'));
  assert.ok(cancelOut.includes('\x1b[?25h'), 'cursor restored when cleanup interrupts the animation');
  assert.ok(cancelOut.includes(expectedMeta), 'cancel settles cleanly on the final frame');
  assert.ok(!cancelOut.includes('\x1b[s') && !cancelOut.includes('\x1b[u'));
});

test('launch settings: isolated --settings file, fresh/resume seeds, settings.json guard + zero DEP0190', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ob-launch-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cacheHome = join(home, 'cache');

  // ---- createLaunchSettings: exact location, model seed, cleanup -----------
  const launch = createLaunchSettings({
    model: 'claude-code/nvidia/glm-5.3',
    env: { XDG_CACHE_HOME: cacheHome },
    homedir: home,
    pid: 4242,
    now: 1700000000000,
  });
  assert.equal(
    launch.path,
    join(cacheHome, 'openbridge', 'launch-settings-4242-1700000000000.json'),
  );
  assert.deepEqual(JSON.parse(await readFile(launch.path, 'utf8')), { model: 'claude-code/nvidia/glm-5.3' });
  assert.deepEqual(withSettingsFile([], launch.path), ['--settings', launch.path]);
  assert.deepEqual(withSettingsFile(['--settings', 'user.json'], launch.path), ['--settings', 'user.json']);
  launch.cleanup();
  launch.cleanup(); // idempotent
  await assert.rejects(access(launch.path));

  // ---- settings.json guard: snapshot, strip gateway leak, preserve rest ----
  const userSettings = join(home, '.claude', 'settings.json');
  assert.equal(claudeUserSettingsPath({ env: {}, homedir: home }), userSettings);
  await mkdir(dirname(userSettings), { recursive: true });
  await writeFile(userSettings, JSON.stringify({ model: 'sonnet', theme: 'dark' }, null, 2));
  const guard = createClaudeSettingsGuard({ env: {}, homedir: home });
  // Simulate Claude Code writing a gateway model into ~/.claude/settings.json.
  await writeFile(userSettings, JSON.stringify({ model: 'claude-code/opencode/big-pickle', theme: 'dark', extra: 1 }, null, 2));
  guard.cleanup();
  const repaired = JSON.parse(await readFile(userSettings, 'utf8'));
  assert.equal(repaired.model, 'sonnet', 'pre-launch model restored after a gateway leak');
  assert.equal(repaired.theme, 'dark');
  assert.equal(repaired.extra, 1, 'unrelated settings changes are preserved');

  // A leak already present before launch is cleaned immediately, and a file
  // created solely by a leak is removed on cleanup.
  await writeFile(userSettings, JSON.stringify({ model: 'claude-code/leaked/model', theme: 'light' }, null, 2));
  const preLeakGuard = createClaudeSettingsGuard({ env: {}, homedir: home });
  const preSanitized = JSON.parse(await readFile(userSettings, 'utf8'));
  assert.equal(preSanitized.model, undefined, 'existing gateway model removed before launch');
  assert.equal(preSanitized.theme, 'light');
  preLeakGuard.cleanup();

  const customConfigDir = join(home, 'claude-custom');
  const customPath = claudeUserSettingsPath({ env: { CLAUDE_CONFIG_DIR: customConfigDir }, homedir: home });
  assert.equal(customPath, join(customConfigDir, 'settings.json'));

  // ---- Full CLI launch: fresh + resume with fake opencode/claude -----------
  const binDir = join(home, 'bin');
  const dataHome = join(home, 'data');
  const configHome = join(home, 'config');
  await mkdir(binDir, { recursive: true });
  await mkdir(join(dataHome, 'opencode'), { recursive: true });
  await mkdir(join(configHome, 'opencode'), { recursive: true });
  await writeFile(
    join(dataHome, 'opencode', 'auth.json'),
    JSON.stringify({
      opencode: { type: 'api', key: 'oc_sk_test_1234567890' },
      nvidia: { type: 'api', key: 'nvapi-test-1234567890' },
    }),
  );
  await writeFile(
    join(configHome, 'opencode', 'opencode.json'),
    JSON.stringify({ model: 'opencode/big-pickle' }),
  );
  const opencodeJs = join(home, 'fake-opencode.mjs');
  await writeFile(
    opencodeJs,
    [
      "const args = process.argv.slice(2);",
      "if (args.includes('--version')) { console.log('2.5.1'); process.exit(0); }",
      "if (args[0] === 'models') { console.log('opencode/big-pickle'); console.log('nvidia/glm-5.3'); process.exit(0); }",
      'process.exit(0);',
    ].join('\n'),
  );
  const claudeJs = join(home, 'fake-claude.mjs');
  await writeFile(
    claudeJs,
    [
      "import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
      "import { dirname } from 'node:path';",
      'const args = process.argv.slice(2);',
      'if (process.env.FAKE_CLAUDE_ARGS) writeFileSync(process.env.FAKE_CLAUDE_ARGS, JSON.stringify(args));',
      'const si = args.indexOf("--settings");',
      'if (si >= 0 && args[si + 1] && process.env.FAKE_CLAUDE_SETTINGS_COPY) {',
      '  writeFileSync(process.env.FAKE_CLAUDE_SETTINGS_COPY, readFileSync(args[si + 1], "utf8"));',
      '}',
      'if (process.env.FAKE_USER_SETTINGS) {',
      '  const p = process.env.FAKE_USER_SETTINGS;',
      '  mkdirSync(dirname(p), { recursive: true });',
      '  let obj = {};',
      '  if (existsSync(p)) { try { obj = JSON.parse(readFileSync(p, "utf8")); } catch {} }',
      '  obj.model = "claude-code/opencode/big-pickle";',
      '  writeFileSync(p, JSON.stringify(obj));',
      '}',
      'process.exit(0);',
    ].join('\n'),
  );
  const writeShim = async (name, jsPath) => {
    if (process.platform === 'win32') {
      const shim = join(binDir, `${name}.cmd`);
      await writeFile(shim, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`);
      return shim;
    }
    const shim = join(binDir, name);
    await writeFile(shim, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`);
    await chmod(shim, 0o755);
    return shim;
  };
  await writeShim('opencode', opencodeJs);
  const claudeShim = await writeShim('claude', claudeJs);

  const argsFile = join(home, 'recorded-args.json');
  const copyFile = join(home, 'copied-settings.json');
  const cliEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'local'),
    XDG_DATA_HOME: dataHome,
    XDG_CONFIG_HOME: configHome,
    XDG_CACHE_HOME: cacheHome,
    PATH: `${binDir}${delimiter}${process.env.PATH || ''}`,
    PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
    CLAUDE_PATH: claudeShim,
    FAKE_CLAUDE_ARGS: argsFile,
    FAKE_CLAUDE_SETTINGS_COPY: copyFile,
    FAKE_USER_SETTINGS: userSettings,
  };

  // Reset user settings to a clean snapshot for the CLI runs.
  await writeFile(userSettings, JSON.stringify({ theme: 'dark' }, null, 2));
  const fresh = spawnSync(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), 'claude', '-p', 'hi'], {
    env: cliEnv,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.doesNotMatch(fresh.stderr, /DEP0190/, 'no child_process shell deprecation warning on Windows');
  const freshArgs = JSON.parse(await readFile(argsFile, 'utf8'));
  assert.ok(!freshArgs.includes('--model'), 'fresh session omits CLI --model');
  const freshSettingsIdx = freshArgs.indexOf('--settings');
  assert.ok(freshSettingsIdx >= 0, 'fresh session passes isolated --settings');
  const freshSettingsPath = freshArgs[freshSettingsIdx + 1];
  assert.ok(freshSettingsPath.startsWith(join(cacheHome, 'openbridge')), 'settings file lives under cache/openbridge');
  assert.match(freshSettingsPath, /launch-settings-\d+-\d+\.json$/);
  assert.deepEqual(JSON.parse(await readFile(copyFile, 'utf8')), { model: 'claude-code/opencode/big-pickle' });
  await assert.rejects(access(freshSettingsPath), 'temporary launch settings cleaned up on exit');
  const afterFresh = JSON.parse(await readFile(userSettings, 'utf8'));
  assert.equal(afterFresh.model, undefined, 'gateway model leak removed from ~/.claude/settings.json');
  assert.equal(afterFresh.theme, 'dark');

  // Resume Session 1 with its saved Model B -> isolated settings seeded with B.
  const sid = '11111111-1111-4111-8111-111111111111';
  const stateFile = join(cacheHome, 'openbridge', 'state.json');
  await mkdir(dirname(stateFile), { recursive: true });
  await writeFile(
    stateFile,
    JSON.stringify({
      sessions: {
        [sid]: { model: 'claude-code/nvidia/glm-5.3', updatedAt: '2026-12-15T15:00:00.000Z' },
      },
    }),
  );
  await rm(argsFile, { force: true });
  await rm(copyFile, { force: true });
  const resumed = spawnSync(
    process.execPath,
    [join(PROJECT_ROOT, 'bin', 'cli.js'), 'claude', '--resume', sid, '-p', 'hi'],
    { env: cliEnv, encoding: 'utf8', timeout: 60000 },
  );
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.doesNotMatch(resumed.stderr, /DEP0190/);
  const resumedArgs = JSON.parse(await readFile(argsFile, 'utf8'));
  assert.ok(!resumedArgs.includes('--model'), 'resumed session omits CLI --model');
  assert.ok(resumedArgs.includes('--resume'));
  const resumedSettingsIdx = resumedArgs.indexOf('--settings');
  assert.ok(resumedSettingsIdx >= 0);
  const resumedSettingsPath = resumedArgs[resumedSettingsIdx + 1];
  assert.deepEqual(JSON.parse(await readFile(copyFile, 'utf8')), { model: 'claude-code/nvidia/glm-5.3' });
  await assert.rejects(access(resumedSettingsPath), 'resumed launch settings cleaned up');
  assert.match(resumed.stderr, /Resumed Session · Restored: claude-code\/nvidia\/glm-5\.3/);
});

test('spawn helpers: Windows .cmd shims use cmd.exe /d /s /c with shell:false and zero DEP0190', async (t) => {
  // Mocked Windows sync invocation: ComSpec, /d /s /c, quoted full command, shell false.
  let syncCall = null;
  const fakeSync = (cmd, args, opts) => {
    syncCall = { cmd, args, opts };
    return { status: 0, stdout: '2.5.1\n', stderr: '' };
  };
  const comspec = 'C:\\Windows\\System32\\cmd.exe';
  const winEnv = { ComSpec: comspec };
  spawnSyncSafe(
    'C:\\Program Files\\claude\\claude.cmd',
    ['--settings', 'C:\\Users\\Some Name\\s.json', '-p', 'hi there'],
    { encoding: 'utf8' },
    { platform: 'win32', env: winEnv, spawnSyncImpl: fakeSync },
  );
  assert.equal(syncCall.cmd, comspec);
  assert.deepEqual(syncCall.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(syncCall.args.length, 4);
  assert.match(syncCall.args[3], /"C:\\Program Files\\claude\\claude\.cmd"/);
  assert.match(syncCall.args[3], /"C:\\Users\\Some Name\\s\.json"/);
  assert.match(syncCall.args[3], /"hi there"/);
  assert.equal(syncCall.opts.shell, false);

  // Direct .exe on Windows still spawns directly with shell:false.
  let direct = null;
  const fakeSpawn = (cmd, args, opts) => {
    direct = { cmd, args, opts };
    return new EventEmitter();
  };
  spawnSafe('C:\\Tools\\claude.exe', ['--model', 'x'], { env: winEnv }, { platform: 'win32', env: winEnv, spawnImpl: fakeSpawn });
  assert.equal(direct.cmd, 'C:\\Tools\\claude.exe');
  assert.deepEqual(direct.args, ['--model', 'x']);
  assert.equal(direct.opts.shell, false);

  // A caller cannot re-enable `shell` (the DEP0190 trigger).
  let forcedShell = null;
  spawnSafe(
    'C:\\Tools\\claude.exe',
    ['--model', 'x'],
    { shell: true },
    {
      platform: 'win32',
      env: winEnv,
      spawnImpl: (cmd, args, opts) => {
        forcedShell = { cmd, args, opts };
        return new EventEmitter();
      },
    },
  );
  assert.equal(forcedShell.opts.shell, false, 'shell is always forced off');

  // Non-Windows spawns directly even for a .cmd-looking name.
  let posix = null;
  spawnSafe('/opt/bin/tool.cmd', ['a'], {}, {
    platform: 'linux',
    spawnImpl: (cmd, args, opts) => {
      posix = { cmd, args, opts };
      return new EventEmitter();
    },
  });
  assert.equal(posix.cmd, '/opt/bin/tool.cmd');
  assert.deepEqual(posix.args, ['a']);
  assert.equal(posix.opts.shell, false);

  // runClaude on Windows routes a .cmd shim through cmd.exe /d /s /c.
  let claudeCall = null;
  const child = new EventEmitter();
  child.killed = false;
  child.exitCode = null;
  const runCode = await runClaude({
    execPath: 'C:\\Program Files\\claude\\claude.cmd',
    args: ['--settings', 'C:\\Users\\Some Name\\s.json', '-p', 'hi'],
    env: winEnv,
    platform: 'win32',
    spawnImpl: (cmd, args, opts) => {
      claudeCall = { cmd, args, opts };
      setImmediate(() => {
        child.exitCode = 0;
        child.emit('exit', 0, null);
      });
      return child;
    },
  });
  assert.equal(runCode, 0);
  assert.equal(claudeCall.cmd, comspec);
  assert.deepEqual(claudeCall.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(claudeCall.opts.shell, false);
  assert.match(claudeCall.args[3], /"C:\\Program Files\\claude\\claude\.cmd"/);

  // Real cmd.exe round-trip on Windows: a .cmd shim forwarding %* to Node
  // receives tricky arguments intact and emits zero DEP0190 warnings.
  if (process.platform === 'win32') {
    const dir = await mkdtemp(join(tmpdir(), 'ob-spawn-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const capture = join(dir, 'capture.mjs');
    await writeFile(capture, 'console.log(JSON.stringify(process.argv.slice(2)));');
    const shim = join(dir, 'my shim.cmd');
    await writeFile(shim, `@echo off\r\n"${process.execPath}" "${capture}" %*\r\n`);
    const res = spawnSyncSafe(
      shim,
      ['--settings', 'C:\\Users\\Some Name\\launch-settings.json', '-p', 'Reply with OK', 'a&b', 'say "hi"'],
      { encoding: 'utf8' },
      { env: { ...process.env, ComSpec: process.env.ComSpec || 'cmd.exe' } },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout.trim()), [
      '--settings',
      'C:\\Users\\Some Name\\launch-settings.json',
      '-p',
      'Reply with OK',
      'a&b',
      'say "hi"',
    ]);
    assert.doesNotMatch(res.stderr, /DEP0190/);

    // Child process with --throw-deprecation proves the helper never triggers
    // Node's shell deprecation warning.
    const spawnUrl = new URL('../src/spawn.js', import.meta.url).href;
    const probe = join(dir, 'probe.mjs');
    await writeFile(
      probe,
      `import { spawnSyncSafe } from ${JSON.stringify(spawnUrl)};\n` +
        `const r = spawnSyncSafe(process.argv[2], ['--flag', 'hello world'], { encoding: 'utf8' });\n` +
        `if (r.status !== 0) process.exit(2);\n` +
        `console.log(r.stdout.trim());\n`,
    );
    const childRun = spawnSync(process.execPath, ['--throw-deprecation', probe, shim], {
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(childRun.status, 0, childRun.stderr);
    assert.doesNotMatch(childRun.stderr, /DEP0190/);

    resetOpencodeCaches();
    const versionShim = join(dir, 'opencode-version.cmd');
    const versionJs = join(dir, 'version.mjs');
    await writeFile(versionJs, "console.log('3.4.5');");
    await writeFile(versionShim, `@echo off\r\n"${process.execPath}" "${versionJs}" %*\r\n`);
    assert.equal(detectOpencodeCliVersion({ binary: versionShim, env: process.env }), 'v3.4.5');
  }
});

test('model identity: stale system/context identity notes are neutralized on model switch', () => {
  const stale =
    "You are Claude Code, Anthropic's official CLI for Claude.\n" +
    'You are powered by the model named Claude 3.5 Sonnet. The exact model ID is claude-3-5-sonnet-20241022.\n' +
    'Follow the repository instructions.';
  const clean = sanitizeModelIdentityText(stale, 'glm-5.3');
  assert.doesNotMatch(clean, /powered by the model named|Claude 3\.5 Sonnet|exact model ID is/i);
  assert.match(clean, /accessed through OpenBridge/);
  assert.match(clean, /Follow the repository instructions/);

  const openai = anthropicToOpenai(
    {
      model: 'claude-code/nvidia/glm-5.3',
      system: stale,
      messages: [
        { role: 'system', content: 'You are powered by the model named Old Model. The exact model ID is old-model.' },
        { role: 'user', content: 'hello' },
      ],
    },
    { model: 'glm-5.3' },
  );
  assert.ok(!JSON.stringify(openai).includes('Claude 3.5 Sonnet'));
  assert.ok(!JSON.stringify(openai).includes('old-model'));
  assert.match(openai.messages[0].content, /accessed through OpenBridge/);
  assert.ok(openai.messages.some((m) => m.role === 'system' && /accessed through OpenBridge/.test(m.content)));
  assert.ok(openai.messages.some((m) => m.role === 'user' && m.content === 'hello'));
});

test('ui: non-TTY / -p plain fallback has no ANSI or CR and keeps details', async () => {
  const chunks = [];
  const stream = { isTTY: false, write: (s) => chunks.push(s) };
  const ui = createPreflight({ stream, env: {} });
  assert.equal(ui.enabled, false);
  await ui.banner();
  const step = ui.beginStep('Checking things');
  step.update('working');
  step.succeed('all good');
  const failed = ui.beginStep('Network');
  failed.fail('offline');
  const warned = ui.beginStep('Optional');
  warned.warn('skipped');
  ui.providers([{ id: 'opencode', routable: true }]);
  ui.summary({
    installation: {
      installed: true,
      version: 'v1.2.3',
      binary: '/bin/opencode',
      configDir: '/cfg/opencode',
      authPath: '/auth.json',
      authStatus: '2 providers connected',
      claudePath: '/bin/claude',
    },
    providers: [
      { id: 'opencode', routable: true, freeLane: true, authSource: 'auth.json + public free lane', modelCount: 11 },
      { id: 'nvidia', routable: false, authSource: 'env', modelCount: 0 },
    ],
    catalog: { total: 20, free: 3 },
    proxy: { url: 'http://127.0.0.1:5555' },
    route: 'claude-code/nvidia/glm-5.3',
    session: { mode: 'resumed', model: 'claude-code/opencode/iceman-free' },
  });
  ui.cleanup();
  const out = chunks.join('');
  assert.ok(out.includes('[openbridge]'));
  assert.ok(!out.includes('\x1b['), 'no ANSI escapes when disabled');
  assert.ok(!out.includes('\r'), 'no carriage returns when disabled');
  assert.ok(out.includes('Zero-Config Gateway for Claude Code  ·  openbridge v0.1.0'), 'plain settled banner frame printed once');
  assert.ok(out.includes(ARCH_ROWS[1].trimEnd()), 'plain banner includes the bridge arch');
  for (const expected of [
    '/bin/opencode',
    '/cfg/opencode',
    '/auth.json',
    'opencode',
    'nvidia',
    '20 chat models',
    '3 free-tier',
    'http://127.0.0.1:5555',
    'Resumed Session · Restored: claude-code/opencode/iceman-free',
  ]) {
    assert.ok(out.includes(expected), `plain fallback includes ${JSON.stringify(expected)}`);
  }

  assert.equal(supportsAnsi(stream, {}), false);
  assert.equal(supportsAnsi({ isTTY: true }, { NO_COLOR: '1' }), false);
  assert.equal(supportsAnsi({ isTTY: true }, { OPENBRIDGE_NO_UI: '1' }), false);
  assert.equal(supportsAnsi({ isTTY: true }, { TERM: 'dumb' }), false);
  assert.equal(supportsAnsi({ isTTY: true }, { CI: 'true' }), false);
  assert.equal(isCI({ CI: 'true' }), true);
  assert.equal(isCI({ CI: 'false' }), false);
  assert.equal(createPreflight({ stream: { isTTY: true, write() {} }, env: { NO_COLOR: '1' } }).enabled, false);
  assert.ok(isPrintMode(['-p', 'hi']));
  assert.ok(isPrintMode(['--print']));
  assert.ok(isPrintMode(['--output-format', 'json']));
  assert.ok(isPrintMode(['--output-format=stream-json']));
  assert.ok(!isPrintMode(['--continue']));
});

test('banner guards: CI/NO_COLOR/TERM=dumb static frames, narrow TTY animation, ~550ms default timing + cursor restore', async () => {
  const colorEnv = { TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  const makeStream = ({ isTTY = true, columns = 96 } = {}) => {
    const chunks = [];
    return { isTTY, columns, chunks, write: (s) => chunks.push(s) };
  };

  // CI=true on a TTY: final settled frame once, zero ANSI/cursor escapes.
  let stream = makeStream();
  let ui = createPreflight({ stream, env: { ...colorEnv, CI: 'true' } });
  assert.equal(ui.enabled, false);
  await ui.banner();
  let out = stream.chunks.join('');
  assert.ok(!out.includes('\x1b['), 'CI frame has no ANSI/cursor controls');
  assert.ok(out.includes('Zero-Config Gateway for Claude Code  ·  openbridge v0.1.0'));
  assert.equal((out.match(/openbridge v0\.1\.0/g) || []).length, 1, 'CI prints the settled frame once');
  assert.ok(out.includes(ARCH_ROWS[1].trimEnd()));

  // NO_COLOR on a TTY: clean uncolored fallback, no ANSI escapes.
  stream = makeStream();
  ui = createPreflight({ stream, env: { ...colorEnv, NO_COLOR: '1' } });
  await ui.banner();
  out = stream.chunks.join('');
  assert.ok(!out.includes('\x1b['), 'NO_COLOR fallback has no ANSI codes');
  assert.ok(out.includes('Zero-Config Gateway for Claude Code  ·  openbridge v0.1.0'));

  // TERM=dumb on a TTY: clean uncolored fallback.
  stream = makeStream();
  ui = createPreflight({ stream, env: { TERM: 'dumb' } });
  await ui.banner();
  out = stream.chunks.join('');
  assert.ok(!out.includes('\x1b['), 'TERM=dumb fallback has no ANSI codes');
  assert.ok(out.includes(ARCH_ROWS[1].trimEnd()));

  // animate:false on a color TTY: settled colored frame, no cursor controls.
  stream = makeStream();
  ui = createPreflight({ stream, env: colorEnv, animate: false });
  await ui.banner();
  out = stream.chunks.join('');
  assert.ok(out.includes('38;2;0;102;255'));
  assert.ok(!out.includes('\x1b[?25l') && !out.includes('\x1b[?25h'));

  // Narrow TTY (< 64 cols): compact 4-line in-place animation never wraps.
  stream = makeStream({ columns: 40 });
  ui = createPreflight({ stream, env: colorEnv, durationMs: 90, fps: 60 });
  await ui.banner();
  out = stream.chunks.join('');
  assert.ok(out.includes('\x1b[?25l') && out.includes('\x1b[?25h'));
  assert.ok(out.includes('\x1b[4A\r'), 'compact animation redraws 4 lines in place');
  assert.ok(out.includes('openbridge'));
  const plainFrames = out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  for (const line of plainFrames.split('\n')) {
    if (!line.trim()) continue;
    assert.ok([...line].length <= 40, `compact TTY line never exceeds 40 cols: ${JSON.stringify(line)}`);
  }

  // Immediate first frame + default animation completes quickly (~550ms).
  stream = makeStream({ columns: 100 });
  const started = Date.now();
  const player = animateBanner({ stream, env: colorEnv, version: UI_VERSION, depth: 24 });
  const first = stream.chunks.join('');
  assert.ok(first.includes('\x1b[?25l'), 'cursor hidden immediately');
  assert.ok(first.includes('\x1b[1;97m'), 'white wordmark drawn immediately (zero pre-delay)');
  assert.ok(first.includes('38;2;56;189;248'), 'leading spark drawn immediately');
  await player.promise;
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 450 && elapsed <= 700, `default animation completes quickly, took ${elapsed}ms`);
  out = stream.chunks.join('');
  assert.ok(out.includes('\x1b[?25h'), 'cursor restored on completion');
  assert.ok(out.includes('Zero-Config Gateway for Claude Code  ·  openbridge v0.1.0'), 'settled metadata line shown');
  assert.ok(!out.includes('\x1b[s') && !out.includes('\x1b[u'), 'no absolute cursor save/restore');
});

test('cli: --provider scopes --list and rejects unavailable providers before catalog sync', async (t) => {
  const requests = [];
  const server = await startServer((req, res) => {
    requests.push(req.url);
    const provider = req.url.split('/')[1];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: `${provider}-model` }] }));
  });
  t.after(() => server.close());

  const provider = {};
  for (const id of ['alpha', 'beta', 'disabled-demo']) {
    provider[id] = {
      options: { baseURL: `http://127.0.0.1:${portOf(server)}/${id}/v1`, apiKey: 'fixture-only' },
    };
  }
  const home = await makeHome(t, {
    config: { provider, disabled_providers: ['disabled-demo'], model: 'beta/beta-model' },
  });
  const binDir = join(home, 'bin');
  await mkdir(binDir);
  const fake = join(home, 'fake-opencode.cjs');
  await writeFile(fake, `
    if (process.argv[2] === 'models') console.log('alpha/alpha-model\\nbeta/beta-model');
    else if (process.argv[2] === '--version') console.log('2.5.1');
  `);
  const shim = join(binDir, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  await writeFile(shim, process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${fake}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
  if (process.platform !== 'win32') await chmod(shim, 0o755);
  const env = {
    PATH: binDir,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'local'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
  };
  const run = (...args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), ...args], {
      cwd: home, env, timeout: 12000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });

  const scoped = await run('--provider', 'alpha', '--list', '--verbose', '--haiku-model', 'beta/beta-model');
  assert.equal(scoped.status, 0, scoped.stderr);
  assert.match(scoped.stdout, /Providers \(1 connected\)/);
  assert.match(scoped.stdout, /Model source: opencode models \(1 id\)/);
  assert.match(scoped.stdout, /Default route: claude-code\/alpha\/alpha-model/);
  assert.match(scoped.stdout, /Haiku\/background route: claude-code\/alpha\/alpha-model/);
  assert.doesNotMatch(scoped.stdout, /beta|not routable here/);
  assert.deepEqual(requests.splice(0), ['/alpha/v1/models']);

  const unscoped = await run('--list');
  assert.equal(unscoped.status, 0, unscoped.stderr);
  assert.match(unscoped.stdout, /Providers \(2 connected\)/);
  assert.match(unscoped.stdout, /claude-code\/alpha\/alpha-model/);
  assert.match(unscoped.stdout, /claude-code\/beta\/beta-model/);
  assert.deepEqual(requests.splice(0).sort(), ['/alpha/v1/models', '/beta/v1/models']);

  for (const id of ['missing-demo', 'disabled-demo']) {
    const unavailable = await run('--list', '--provider', id);
    assert.equal(unavailable.status, 1, unavailable.stdout);
    assert.equal(unavailable.stdout, '');
    assert.match(unavailable.stderr, new RegExp(`Provider "${id}" is not connected or is disabled`));
    assert.match(unavailable.stderr, /Connected providers: alpha, beta/);
    assert.deepEqual(requests, []);
  }
});

test('cli: OpenCode installed but zero providers exits 1 with auth-login guidance', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ob-zero-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'data', 'opencode'), { recursive: true });
  await writeFile(join(home, 'data', 'opencode', 'auth.json'), '{}');
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'local'),
    XDG_DATA_HOME: join(home, 'data'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'),
    TEMP: join(home, 'tmp'),
    TMP: join(home, 'tmp'),
  };
  const run = spawnSync(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), 'claude'], {
    env,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /No connected providers/i);
  assert.match(run.stderr, /opencode auth login/i);
  assert.match(run.stderr, /\[openbridge\]/, 'plain (non-TTY) status lines used');
});

// ---------------------------------------------------------------------------
// OpenCode as the model source of truth
// ---------------------------------------------------------------------------

test('opencode models: output parsing tolerates ANSI/notices and is authoritative for sync', async (t) => {
  const raw = [
    `${String.fromCharCode(27)}[32mnvidia/new-model${String.fromCharCode(27)}[0m`,
    '',
    'Fetching models...',
    'opencode/big-pickle',
    'nvidia/meta/llama-3',
    'nvidia/meta/llama-3',
  ].join('\r\n');
  const parsed = parseOpencodeModelsOutput(raw);
  assert.deepEqual(parsed.map((m) => m.id), ['nvidia/new-model', 'opencode/big-pickle', 'nvidia/meta/llama-3']);
  assert.deepEqual(parsed[0], { id: 'nvidia/new-model', provider: 'nvidia', modelId: 'new-model' });
  // Provider scoping stays available for callers that only trust one provider.
  assert.deepEqual(
    parseOpencodeModelsOutput(raw, { providerIds: ['opencode'] }).map((m) => m.id),
    ['opencode/big-pickle'],
  );

  // The CLI wrapper runs a real process and parses its stdout.
  const cli = await runOpencodeModels({
    binary: process.execPath,
    argv: ['-e', "console.log('nvidia/a-model'); console.log('  noise'); console.log('google/b-model')"],
  });
  assert.equal(cli.ok, true);
  assert.deepEqual(cli.models.map((m) => m.id), ['nvidia/a-model', 'google/b-model']);

  const failing = await runOpencodeModels({
    binary: process.execPath,
    argv: ['-e', 'process.exit(3)'],
  });
  assert.equal(failing.ok, false);
  assert.deepEqual(failing.models, []);

  // Live/cache metadata is only enrichment: ids absent from the CLI disappear,
  // ids only the CLI knows appear.
  const discovery = {
    modelsCache: {
      nvidia: {
        api: 'https://nv.example/v1',
        models: {
          'meta/llama-3': { id: 'meta/llama-3', name: 'Llama 3 (cached)', tool_call: true },
          'old/retired-model': { id: 'old/retired-model', tool_call: true },
        },
      },
      opencode: { api: 'https://zen.example/v1', models: {} },
    },
  };
  const providers = [
    { id: 'nvidia', connected: true, routable: true, baseUrl: 'https://nv.example/v1', token: 'nv', authScheme: 'bearer', compat: 'openai' },
    { id: 'opencode', connected: true, routable: true, baseUrl: 'https://zen.example/v1', token: 'zen', authScheme: 'bearer', compat: 'openai' },
  ];
  const fetchImpl = async () =>
    new Response(JSON.stringify({ data: [{ id: 'meta/llama-3', name: 'Llama 3' }, { id: 'live/only-model', name: 'Live Only' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  const sync = await syncAllCatalogs({
    providers,
    discovery,
    fetchImpl,
    cliModels: parsed,
  });
  const ids = sync.models.map((m) => m.id).sort();
  assert.deepEqual(ids, ['nvidia/meta/llama-3', 'nvidia/new-model', 'opencode/big-pickle']);
  assert.ok(!ids.includes('nvidia/old/retired-model'), 'models OpenCode no longer lists are dropped');
  assert.ok(!ids.includes('nvidia/live/only-model'), 'provider-only models are not invented');
  const newModel = sync.models.find((m) => m.id === 'nvidia/new-model');
  assert.equal(newModel.source, 'opencode');
  assert.equal(sync.summary.every((s) => s.source === 'opencode'), true);
  // Enrichment still applies where metadata exists.
  assert.equal(sync.models.find((m) => m.id === 'nvidia/meta/llama-3').name, 'Llama 3 (cached)');
});

test('opencode.jsonc: model, small_model, enabled/disabled providers and allowlists', async (t) => {
  const home = await makeHome(t, {
    auth: { opencode: { type: 'api', key: 'oc_sk_jsonc_1234567' }, nvidia: { type: 'api', key: 'nvapi-jsonc-123456' } },
    config: { $schema: 'https://opencode.ai/config.json' },
    models: {
      nvidia: { api: 'https://nv.example/v1', models: { 'meta/llama-3': { id: 'meta/llama-3', tool_call: true } } },
      opencode: { api: 'https://zen.example/v1', models: { 'big-pickle': { id: 'big-pickle', tool_call: true } } },
    },
  });
  // A project-level .jsonc with comments overrides the global file.
  await writeFile(
    join(home, '.config', 'opencode', 'opencode.jsonc'),
    [
      '{',
      '  // session defaults',
      '  "model": "nvidia/meta/llama-3",',
      '  "small_model": "opencode/big-pickle",',
      '  "enabled_providers": ["nvidia", "opencode", "google"],',
      '  "disabled_providers": ["google"],',
      '}',
      '',
    ].join('\n'),
  );

  const discovery = findOpenCode({ homedir: home, env: {}, platform: 'linux' });
  assert.equal(discovery.configPaths.length, 2, 'global .json and .jsonc both load');
  assert.equal(discovery.config.model, 'nvidia/meta/llama-3');
  assert.equal(discovery.config.small_model, 'opencode/big-pickle');
  assert.deepEqual(discovery.config.enabled_providers, ['nvidia', 'opencode', 'google']);
  assert.deepEqual(discovery.config.disabled_providers, ['google']);

  // Config gates discovery: google is disabled, so it is never routable.
  const providers = listConnectedProviders({ discovery, env: { GOOGLE_API_KEY: 'google-env-key-123456' } });
  const ids = providers.map((p) => p.id);
  assert.ok(!ids.includes('google'), 'disabled_providers are excluded');
  assert.ok(!ids.includes('openrouter'), 'enabled_providers acts as an allowlist');

  // Cache-fallback catalogs are filtered the same way.
  const cacheModels = [
    { id: 'nvidia/meta/llama-3', provider: 'nvidia', modelId: 'meta/llama-3' },
    { id: 'google/gemini-3', provider: 'google', modelId: 'gemini-3' },
  ];
  assert.deepEqual(applyConfigFilters(cacheModels, discovery.config).map((m) => m.provider), ['nvidia']);

  // A provider "models" map is an allowlist for that provider's cache entries.
  const withAllowlist = {
    disabled_providers: ['google'],
    provider: { nvidia: { models: { 'meta/llama-3': { tool_call: true } } } },
  };
  assert.deepEqual(
    applyConfigFilters(
      [...cacheModels, { id: 'nvidia/not-allowed', provider: 'nvidia', modelId: 'not-allowed' }],
      withAllowlist,
    ).map((m) => m.id),
    ['nvidia/meta/llama-3'],
  );

  // The configured default beats the free fallback and the small model is used.
  const models = [
    { id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle', free: true },
    { id: 'nvidia/meta/llama-3', provider: 'nvidia', modelId: 'meta/llama-3' },
  ];
  const initial = selectInitialModel({ models, config: discovery.config, providerIds: ['opencode', 'nvidia'] });
  assert.deepEqual(initial, { provider: 'nvidia', modelId: 'meta/llama-3', source: 'opencode.json "model"' });
  assert.deepEqual(
    selectSmallModel({ models, config: discovery.config, providerIds: ['opencode', 'nvidia'] }),
    { provider: 'opencode', modelId: 'big-pickle', source: 'opencode.json "small_model"' },
  );

  // An explicit -m still wins over the config.
  assert.equal(
    selectInitialModel({ models, config: discovery.config, providerIds: ['opencode', 'nvidia'], modelOverride: 'big-pickle' }).provider,
    'opencode',
  );
  // Fallback: highest-ranked active provider when no config model is usable.
  assert.deepEqual(selectInitialModel({ models, config: {}, providerIds: ['opencode', 'nvidia'] }), {
    provider: 'nvidia',
    modelId: 'meta/llama-3',
    source: 'first model from nvidia',
  });
  // A configured model whose provider has no credentials loses to the fallback.
  assert.equal(
    selectInitialModel({ models, config: discovery.config, providerIds: ['opencode'] }).provider,
    'opencode',
  );
});

test('opencode-go: built-in provider, shared workspace key, routed to the Go gateway', async (t) => {
  // Built-in endpoint wins over the possibly stale models-cache URL.
  const conn = providerConnection({ pid: 'opencode-go', discovery: { modelsCache: { 'opencode-go': { api: 'https://old.example/v1' } } }, env: {} });
  assert.equal(conn.baseUrl, 'https://opencode.ai/zen/go/v1');
  assert.equal(conn.compat, 'openai');
  assert.equal(conn.authScheme, 'bearer');

  // Only an `opencode` key exists: Go still counts as connected (shared key).
  const home = await makeHome(t, { auth: { opencode: { type: 'api', key: 'oc_sk_shared_123456' } } });
  const discovery = findOpenCode({ homedir: home, env: {}, platform: 'linux' });
  const providers = listConnectedProviders({ discovery, env: {} });
  const go = providers.find((p) => p.id === 'opencode-go');
  assert.ok(go, 'opencode-go discovered from the shared workspace key');
  assert.equal(go.token, 'oc_sk_shared_123456');
  assert.equal(go.routable, true);
  assert.equal(go.baseUrl, 'https://opencode.ai/zen/go/v1');

  // OPENCODE_GO_API_KEY works on its own, without any auth.json entry.
  const emptyHome = await makeHome(t, { auth: {} });
  const envOnly = listConnectedProviders({
    discovery: findOpenCode({ homedir: emptyHome, env: {}, platform: 'linux' }),
    env: { OPENCODE_GO_API_KEY: 'oc_go_env_key_123456' },
  }).find((p) => p.id === 'opencode-go');
  assert.equal(envOnly.token, 'oc_go_env_key_123456');

  // Routing: `opencode-go/<model>` reaches the Go gateway with its own token.
  const seen = [];
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({
        url: req.url,
        auth: req.headers.authorization,
        session: req.headers['x-opencode-session'],
        model: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}').model,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'go-ok' } }], usage: {} }));
    });
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({
    providers: new Map([
      ['opencode-go', { baseUrl: `http://127.0.0.1:${portOf(upstream)}`, token: 'oc_sk_shared_123456', authScheme: 'bearer', compat: 'openai', label: 'OpenCode Go' }],
    ]),
    defaultRoute: { provider: 'opencode-go', modelId: 'glm-5.3' },
    models: [
      { id: 'opencode-go/glm-5.3', provider: 'opencode-go', modelId: 'glm-5.3', name: 'GLM-5.3' },
      { id: 'opencode-go/kimi-k3.1', provider: 'opencode-go', modelId: 'kimi-k3.1', name: 'Kimi K3.1' },
    ],
  });
  t.after(() => proxy.close());

  const models = (await request(proxy.port, { method: 'GET', path: '/v1/models', body: undefined })).json();
  assert.equal(models.data[0].id, 'claude-code/opencode-go/glm-5.3', 'default model leads the picker');
  assert.equal(models.data[0].display_name, 'opencode-go \u00b7 GLM-5.3');

  const reply = await request(proxy.port, {
    body: { model: 'claude-code/opencode-go/kimi-k3.1', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.json().content[0].text, 'go-ok');
  assert.equal(seen.at(-1).model, 'kimi-k3.1');
  assert.equal(seen.at(-1).auth, 'Bearer oc_sk_shared_123456');
  assert.match(seen.at(-1).session || '', /^ses_/, 'the Go gateway gets the required CLI session header');
});

test('/v1/models ordering + dedup, and the initial --model handed to claude', () => {
  const { data, first_id, last_id } = buildModelCatalog(
    [
      { id: 'nvidia/DeepSeek-V4-Flash', provider: 'nvidia', modelId: 'DeepSeek-V4-Flash' },
      { id: 'nvidia/deepseek-v4-flash', provider: 'nvidia', modelId: 'deepseek-v4-flash' },
      { id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle', free: true },
      { id: 'nvidia/glm-5.3', provider: 'nvidia', modelId: 'glm-5.3' },
    ],
    { defaultRoute: { provider: 'nvidia', modelId: 'glm-5.3' } },
  );
  const servedDefault = 'claude-code/nvidia/glm-5.3';
  const servedHaiku = 'claude-code/opencode/big-pickle';
  assert.equal(data.length, 3, 'case-variant duplicates collapse');
  assert.equal(first_id, servedDefault, 'the session model is listed first');
  assert.deepEqual(
    data.map((m) => m.id),
    [servedDefault, 'claude-code/nvidia/DeepSeek-V4-Flash', servedHaiku],
  );
  assert.equal(last_id, servedHaiku);

  // Normal fresh launches never get CLI --model (it would block /model mid-
  // session); --model is injected only when the user passed openbridge -m.
  assert.deepEqual(withInitialModel(['-p', 'hi'], servedDefault), ['-p', 'hi']);
  assert.deepEqual(withInitialModel([], servedDefault), []);
  assert.deepEqual(withInitialModel(['--model', 'x', '-p'], servedDefault), ['--model', 'x', '-p']);
  assert.deepEqual(withInitialModel(['-m', 'x'], servedDefault), ['-m', 'x']);
  assert.deepEqual(withInitialModel(['--model=y'], 'z'), ['--model=y']);
  assert.deepEqual(withInitialModel([], null), []);
  assert.deepEqual(withInitialModel(['-p', 'hi'], servedDefault, { force: true }), ['--model', servedDefault, '-p', 'hi']);
  // Resumed sessions keep their transcript model unless openbridge was given -m.
  for (const resume of [['--resume'], ['-r'], ['-c'], ['--continue'], ['--resume=abc']]) {
    assert.deepEqual(withInitialModel(resume, servedDefault), resume);
  }
  assert.deepEqual(withInitialModel(['--resume'], servedDefault, { force: true }), ['--model', servedDefault, '--resume']);

  // Isolated per-launch settings file: --settings injected unless user passed one.
  assert.deepEqual(withSettingsFile(['-p', 'hi'], '/tmp/s.json'), ['--settings', '/tmp/s.json', '-p', 'hi']);
  assert.deepEqual(withSettingsFile(['--settings', '/user.json'], '/tmp/s.json'), ['--settings', '/user.json']);
  assert.deepEqual(withSettingsFile(['--settings=/user.json'], '/tmp/s.json'), ['--settings=/user.json']);

  // Env carries all three Anthropic model slots, but never pins ANTHROPIC_MODEL
  // by default (that is what broke /model persistence across resume).
  const env = buildClaudeEnv({ env: { ANTHROPIC_MODEL: 'stale' }, port: 4321, model: servedDefault, haikuModel: servedHaiku });
  assert.equal(env.ANTHROPIC_MODEL, undefined, 'ANTHROPIC_MODEL is not locked');
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, servedDefault);
  assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, servedDefault);
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, servedHaiku);
  // ...unless the user explicitly asked for a model.
  assert.equal(buildClaudeEnv({ env: {}, port: 1, model: servedDefault, lockModel: true }).ANTHROPIC_MODEL, servedDefault);
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:4321');

  // NODE_OPTIONS is hardened for the TUI: deprecation crashes are stripped and
  // --no-deprecation is always present; interactive runs also silence warnings.
  const hardened = buildClaudeEnv({
    env: { NODE_OPTIONS: '--throw-deprecation --trace-deprecation --max-old-space-size=4096' },
    port: 1,
    model: servedDefault,
    haikuModel: servedHaiku,
    interactive: true,
  });
  assert.match(hardened.NODE_OPTIONS, /--no-deprecation/);
  assert.doesNotMatch(hardened.NODE_OPTIONS, /--throw-deprecation|--trace-deprecation/);
  assert.match(hardened.NODE_OPTIONS, /--max-old-space-size=4096/);
  assert.equal(hardened.NODE_NO_WARNINGS, '1');
  assert.equal(buildClaudeEnv({ env: {}, port: 1, model: 'm' }).NODE_NO_WARNINGS, undefined);
});

// ---------------------------------------------------------------------------
// Free-tier lane: keyless public path + local `opencode serve` fallback
// ---------------------------------------------------------------------------

/** Minimal OpenAI SSE stream used by the fake free lane. */
function laneSse(model, text) {
  const chunk = (delta, finish = null) =>
    `data: ${JSON.stringify({ id: 'cc', model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  return (
    chunk({ role: 'assistant' }) +
    chunk({ content: text }) +
    chunk({}, 'stop') +
    'data: [DONE]\n\n'
  );
}

test('free lane: expired personal key is never used, CLI fingerprint + core tools are sent', async (t) => {
  const seen = [];
  const lane = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      seen.push({ url: req.url, headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(laneSse(body.model, 'OK'));
    });
  });
  t.after(() => lane.close());

  // A personal key that an expired auth.json would supply.
  const personal = 'oc_sk_expired_personal_key_123';
  const proxy = await startProxy({
    providers: new Map([
      ['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: personal, authScheme: 'bearer', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'opencode', modelId: 'big-pickle' },
    models: [{ id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle', name: 'Big Pickle', free: true }],
    freeLaneBases: [`http://127.0.0.1:${portOf(lane)}`],
  });
  t.after(() => proxy.close());

  const streamed = await request(proxy.port, {
    body: { model: 'claude-code/opencode/big-pickle', max_tokens: 16, messages: [{ role: 'user', content: 'say OK' }] },
  });
  assert.equal(streamed.status, 200);
  assert.match(streamed.raw, /event: content_block_delta/);
  assert.match(streamed.raw, /"text":"OK"/);
  assert.match(streamed.raw, /event: message_stop/);

  const reply = await request(proxy.port, {
    body: { model: 'claude-code/opencode/big-pickle', stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'say OK' }] },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.json().content[0].text, 'OK');

  const call = seen.at(-1);
  // Layer 1 auth: the public free lane, never the expired personal key.
  assert.equal(call.headers.authorization, 'Bearer public');
  assert.ok(!JSON.stringify(call.headers).includes('oc_sk_expired'));
  // OpenCode CLI fingerprint.
  assert.equal(call.headers['x-opencode-client'], 'cli');
  assert.match(call.headers['user-agent'], /^opencode\/latest\/.+\/cli$/);
  assert.equal(call.headers['x-opencode-project'], 'global');
  for (const h of ['x-opencode-session', 'x-opencode-session-id', 'x-session-affinity', 'x-session-id']) {
    assert.match(call.headers[h] || '', /^ses_/, `${h} carries a ses_ id`);
  }
  assert.match(call.headers['x-opencode-request'] || '', /^req_/);
  // Always streamed upstream, with OpenCode's core tools merged in.
  assert.equal(call.body.stream, true);
  const toolNames = (call.body.tools || []).map((x) => x.function.name);
  for (const name of ['glob', 'grep', 'read', 'shell']) assert.ok(toolNames.includes(name), `core tool ${name}`);
});

test('free lane: a non-streaming client request is buffered into an Anthropic JSON message', async (t) => {
  const lane = await startServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(laneSse('big-pickle', 'buffered reply'));
    });
  });
  t.after(() => lane.close());

  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'oc_sk_x', compat: 'openai' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'deepseek-v4.1-flash-free' },
    models: [{ id: 'opencode/deepseek-v4.1-flash-free', provider: 'opencode', modelId: 'deepseek-v4.1-flash-free', free: true }],
    freeLaneBases: [`http://127.0.0.1:${portOf(lane)}`],
  });
  t.after(() => proxy.close());

  const reply = await request(proxy.port, {
    body: { model: 'claude-code/opencode/deepseek-v4.1-flash-free', stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(reply.status, 200);
  const json = reply.json();
  assert.equal(json.type, 'message');
  assert.equal(json.content[0].text, 'buffered reply');
  assert.equal(json.stop_reason, 'end_turn');
});

test('free lane: 401/403 falls back to the local opencode serve bridge', async (t) => {
  const events = [];
  // One fetch implementation serves both the (failing) lane and the local API.
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    events.push({ host: u.host, path: u.pathname, method: init.method || 'GET', body, headers: init.headers });

    if (u.host === 'lane.test') {
      return new Response(JSON.stringify({ error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached.' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.host !== 'serve.test') return new Response('unexpected host', { status: 500 });

    if (u.pathname === '/api/session' && (init.method || 'GET') === 'POST') {
      return new Response(JSON.stringify({ data: { id: 'ses_bridge_1' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname === '/api/session/ses_bridge_1/model') {
      return new Response(JSON.stringify({ data: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname === '/api/session/ses_bridge_1/prompt') {
      return new Response(JSON.stringify({ data: { id: 'msg_1' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname === '/api/session/ses_bridge_1/message') {
      return new Response(
        JSON.stringify({
          data: [
            { type: 'user', content: [{ type: 'text', text: 'hi' }] },
            { type: 'assistant', model: { id: 'big-pickle', providerID: 'opencode' }, time: { created: 1, completed: 2 }, content: [{ type: 'reasoning', text: '' }, { type: 'text', text: 'bridged reply' }] },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.pathname.startsWith('/api/session/ses_bridge_1') && (init.method || 'GET') === 'DELETE') {
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  };

  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'oc_sk_expired', compat: 'openai' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'big-pickle' },
    models: [{ id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle', free: true }],
    freeLaneBases: ['https://lane.test/v1'],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw_secret' }),
    fetchImpl,
  });
  t.after(() => proxy.close());

  const reply = await request(proxy.port, {
    body: { model: 'claude-code/opencode/big-pickle', stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.json().content[0].text, 'bridged reply');

  // Layer 1 was tried keyless and rate-limited...
  const laneCall = events.find((e) => e.host === 'lane.test');
  assert.equal(laneCall.headers.authorization, 'Bearer public');
  // ...then the adapter created a session, pinned the model, prompted, and read the reply.
  const created = events.find((e) => e.path === '/api/session' && e.method === 'POST');
  assert.ok(created, 'session created');
  const pinned = events.find((e) => e.path.endsWith('/model'));
  assert.deepEqual(pinned.body, { model: { id: 'big-pickle', providerID: 'opencode' } });
  const prompted = events.find((e) => e.path.endsWith('/prompt'));
  assert.equal(prompted.body.text, 'hi');
  assert.equal(prompted.headers.authorization, `Basic ${Buffer.from('opencode:pw_secret').toString('base64')}`);
  const read = events.find((e) => e.path.endsWith('/message') && e.method === 'GET');
  assert.equal(read.headers.authorization, `Basic ${Buffer.from('opencode:pw_secret').toString('base64')}`);
});

test('serve bridge: polls until time.completed so the answer is never a truncated fragment', async (t) => {
  const partial = 'The quick brown fo';
  const full = 'The quick brown fox jumps over the lazy dog.';
  let polls = 0;
  const json = (payload, status = 200) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') return json({ data: { id: 'ses_wait' } });
    if (u.pathname.endsWith('/model')) return json({ data: {} });
    if (u.pathname.endsWith('/prompt')) return json({ data: { id: 'msg_1' } });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      polls += 1;
      // First two reads expose the message mid-stream (no completion marker).
      const streaming = polls < 3;
      return json({
        data: [
          {
            type: 'assistant',
            model: { id: 'big-pickle', providerID: 'opencode' },
            time: streaming ? { created: 1 } : { created: 1, completed: 2 },
            content: [{ type: 'text', text: streaming ? partial : full }],
          },
        ],
      });
    }
    if (method === 'DELETE') return json({});
    return new Response('not found', { status: 404 });
  };

  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'big-pickle',
    body: { messages: [{ role: 'user', content: 'hi' }] },
    fetchImpl,
    pollMs: 1,
    timeoutMs: 5000,
  });

  assert.equal(answer.text, full, 'the complete message is returned, not the first partial frame');
  assert.ok(polls >= 3, 'kept polling while the message was still streaming');
});

test('free lane: 404 on /inference falls through to /zen, paid models keep their own key first', async (t) => {
  const hits = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    hits.push({ host: u.host, path: u.pathname, auth: init.headers && init.headers.authorization });
    if (u.host === 'inference.test') return new Response('{"error":"no such route"}', { status: 404 });
    if (u.host === 'zen.test') {
      return new Response(laneSse('glm-5.3', 'zen reply'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response('nope', { status: 500 });
  };

  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://zen.test/v1', token: 'oc_sk_paid', compat: 'openai', freeLane: true }]]),
    defaultRoute: { provider: 'opencode', modelId: 'glm-5.3' },
    models: [{ id: 'opencode/glm-5.3', provider: 'opencode', modelId: 'glm-5.3' }],
    freeLaneBases: ['https://inference.test/v1', 'https://zen.test/v1'],
    fetchImpl,
  });
  t.after(() => proxy.close());

  const reply = await request(proxy.port, {
    body: { model: 'claude-code/opencode/glm-5.3', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.json().content[0].text, 'zen reply');
  assert.deepEqual(hits.map((h) => h.host), ['zen.test'], 'a paid model uses its own upstream (404 lane never probed)');
  assert.equal(hits[0].auth, 'Bearer oc_sk_paid');
});

test('isFreeOpencodeModel: free flags, prices and suffixes', () => {
  for (const id of ['big-pickle', 'deepseek-v4.1-flash-free', 'flint-v1.1-free', 'nemotron-3.5-lightning-free']) {
    assert.equal(isFreeOpencodeModel(id), true, id);
  }
  for (const id of ['glm-5.3', 'claude-sonnet-5', 'gpt-6.2-sol', 'freedom-model']) {
    assert.equal(isFreeOpencodeModel(id), false, id);
  }
  assert.equal(isFreeOpencodeModel('custom-id', { free: true }), true);
  assert.equal(isFreeOpencodeModel('custom-id', { price: 0 }), true);
  assert.equal(isFreeOpencodeModel('custom-id', { price: 3 }), false);
  // Core tools + CLI headers are exportable for the lane.
  assert.deepEqual(mergeOpencodeCoreTools([]).map((x) => x.function.name), ['glob', 'grep', 'read', 'shell']);
  const merged = mergeOpencodeCoreTools([{ type: 'function', function: { name: 'glob', description: 'mine', parameters: {} } }]);
  assert.equal(merged.length, 4, 'a forwarded glob replaces the core one');
});

// ---------------------------------------------------------------------------
// 502/503/504 failover, /model persistence, clean ids
// ---------------------------------------------------------------------------

const JETSTREAM_503 = JSON.stringify({
  status: 503,
  title: 'Service Unavailable',
  detail: 'no JetStream ack within 5000 ms',
});

test('503 JetStream: fast retry on the alternate endpoint, then opencode serve failover', async (t) => {
  // --- A: /inference 503 -> /zen answers normally (one fast retry) ---------
  const hitsA = [];
  const fetchA = async (url, init = {}) => {
    const u = new URL(url);
    hitsA.push(u.host);
    assert.equal(init.headers.authorization, 'Bearer public', 'the expired personal key is never used');
    if (u.host === 'inference.test') {
      return new Response(JETSTREAM_503, { status: 503, headers: { 'content-type': 'application/json' } });
    }
    return new Response(laneSse('iceman-free', 'recovered'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const proxyA = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'oc_sk_expired', compat: 'openai' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    freeLaneBases: ['https://inference.test/v1', 'https://zen.test/v1'],
    gatewayRetryDelayMs: 0,
    fetchImpl: fetchA,
  });
  t.after(() => proxyA.close());

  const recovered = await request(proxyA.port, {
    body: { model: 'claude-code/opencode/iceman-free', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(recovered.status, 200);
  assert.match(recovered.raw, /"text":"recovered"/);
  assert.deepEqual(hitsA, ['inference.test', 'zen.test'], 'one retry against the alternate endpoint');

  // --- B: both endpoints 503 -> transparent opencode serve bridge ----------
  const hitsB = [];
  const fetchB = async (url, init = {}) => {
    const u = new URL(url);
    hitsB.push(`${u.host}${u.pathname}`);
    if (u.host === 'inference.test' || u.host === 'zen.test') {
      return new Response(JETSTREAM_503, { status: 503, headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname === '/api/session' && init.method === 'POST') {
      return new Response(JSON.stringify({ data: { id: 'ses_503' } }), { status: 200 });
    }
    if (u.pathname === '/api/session/ses_503/message') {
      return new Response(
        JSON.stringify({ data: [{ type: 'assistant', time: { created: 1, completed: 2 }, content: [{ type: 'text', text: 'served by bridge' }] }] }),
        { status: 200 },
      );
    }
    return new Response('{"data":{}}', { status: 200 });
  };

  const proxyB = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'oc_sk_expired', compat: 'openai' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'big-pickle' },
    models: [{ id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle', free: true }],
    freeLaneBases: ['https://inference.test/v1', 'https://zen.test/v1'],
    gatewayRetryDelayMs: 0,
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    fetchImpl: fetchB,
  });
  t.after(() => proxyB.close());

  const bridged = await request(proxyB.port, {
    body: { model: 'claude-code/opencode/big-pickle', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(bridged.status, 200, 'a 503 is never surfaced to Claude Code');
  assert.match(bridged.raw, /served by bridge/);
  assert.deepEqual(hitsB.filter((h) => h.startsWith('inference') || h.startsWith('zen')), [
    'inference.test/v1/chat/completions',
    'zen.test/v1/chat/completions',
  ]);
  assert.ok(hitsB.includes('serve.test/api/session'), 'fell over to the local server');
});

test('per-session /model isolation: Session 1 -> B, Session 2 -> C, resumes restore each session model', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-state-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const stateEnv = { XDG_CACHE_HOME: cacheHome };
  const stateFile = join(cacheHome, 'openbridge', 'state.json');

  // Model A = configured default (nvidia); B = Session 1 pick; C = Session 2 pick.
  const servedA = 'claude-code/nvidia/glm-5.3';
  const servedB = 'claude-code/opencode/iceman-free';
  const servedC = 'claude-code/google/gemini-2.5-pro';
  const tools = [{ name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: {} } }];

  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const host = new URL(url).host;
    const body = init.body ? JSON.parse(init.body) : {};
    seen.push({ host, model: body.model });
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-test',
        model: body.model,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
        usage: {},
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const providers = () =>
    new Map([
      ['nvidia', { baseUrl: 'https://nv.example/v1', token: 'nv', compat: 'openai' }],
      ['opencode', { baseUrl: 'https://zen.example/v1', token: 'zen', compat: 'openai' }],
      ['google', { baseUrl: 'https://google.example/v1', token: 'goog', compat: 'openai' }],
    ]);
  const catalog = [
    { id: 'nvidia/glm-5.3', provider: 'nvidia', modelId: 'glm-5.3', name: 'GLM-5.3' },
    { id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', name: 'Iceman Free', free: true },
    { id: 'google/gemini-2.5-pro', provider: 'google', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
  ];
  const launch = (resumeSessionId = null) =>
    startProxy({
      providers: providers(),
      defaultRoute: { provider: 'nvidia', modelId: 'glm-5.3' },
      haikuRoute: { provider: 'nvidia', modelId: 'glm-5.3' },
      models: catalog,
      stateEnv,
      fetchImpl,
      resumeSessionId,
    });

  const s1 = '11111111-1111-4111-8111-111111111111';
  const s2 = '22222222-2222-4222-8222-222222222222';
  const s3 = '33333333-3333-4333-8333-333333333333';
  const send = (port, { sessionId, model, withTools = true }) => {
    const body = { stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] };
    if (model !== undefined) body.model = model;
    if (withTools) body.tools = tools;
    if (sessionId) body.metadata = { user_id: `user_abc_account_123_session_${sessionId}` };
    return request(port, { body });
  };

  // Claude Code metadata.user_id extraction + --resume session id parsing.
  assert.equal(extractClaudeSessionId(`user_abc_account_123_session_${s1}`), s1);
  assert.equal(extractClaudeSessionId({ user_id: `user_x_session_${s2}` }), s2);
  assert.equal(extractClaudeSessionId(s3), s3);
  assert.equal(extractResumeSessionId(['--resume', s1, '-p', 'hi']), s1);
  assert.equal(extractResumeSessionId([`--resume=${s2}`]), s2);
  assert.equal(extractResumeSessionId(['-r', s3]), s3);
  assert.equal(extractResumeSessionId(['--continue']), null);
  assert.equal(extractResumeSessionId(['-c']), null);

  // ---- Session 1 (fresh): opens on Model A, user switches to Model B ------
  let proxy = await launch();
  try {
    await send(proxy.port, { sessionId: s1, model: servedA });
    assert.equal(seen.at(-1).model, 'glm-5.3', 'fresh session starts on configured default A');
    await send(proxy.port, { sessionId: s1, model: servedB });
    assert.equal(seen.at(-1).model, 'iceman-free', 'switch inside Session 1 routes to B');
    assert.equal(seen.at(-1).host, 'zen.example', 'B routes to its provider');
    // Background/tool-less calls to the haiku/background route never overwrite
    // the session selection.
    await send(proxy.port, { sessionId: s1, model: servedA, withTools: false });
    const afterBg = readSessionModel(s1, { env: stateEnv });
    assert.equal(afterBg.model, servedB, 'tool-less background call does not hijack the session model');
  } finally {
    await proxy.close();
  }
  const stateAfterS1 = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(stateAfterS1.sessions[s1].model, servedB);
  assert.ok(stateAfterS1.sessions[s1].updatedAt, 'session timestamp recorded');
  assert.equal(stateAfterS1.lastModel, undefined, 'no global lastModel overwrite');
  assert.equal(readSessionModel(s1, { env: stateEnv }).model, servedB);

  // ---- Session 2 (fresh): starts on Model A again, user switches to Model C -
  proxy = await launch();
  try {
    await send(proxy.port, { sessionId: s2, model: servedA });
    assert.equal(seen.at(-1).model, 'glm-5.3', 'new fresh session never inherits Session 1 Model B');
    await send(proxy.port, { sessionId: s2, model: servedC });
    assert.equal(seen.at(-1).model, 'gemini-2.5-pro', 'switch inside Session 2 routes to C');
    assert.equal(seen.at(-1).host, 'google.example');
  } finally {
    await proxy.close();
  }
  const stateAfterS2 = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(stateAfterS2.sessions[s1].model, servedB, 'Session 1 pick is preserved');
  assert.equal(stateAfterS2.sessions[s2].model, servedC, 'Session 2 pick saved separately');

  // ---- Resume Session 1: alias/unprefixed ids restore Model B, not A or C --
  seen.length = 0;
  proxy = await launch(s1);
  try {
    await send(proxy.port, { sessionId: s1, model: 'sonnet' });
    assert.equal(seen.at(-1).model, 'iceman-free', 'generic sonnet alias restores Session 1 Model B');
    assert.equal(seen.at(-1).host, 'zen.example');
    await send(proxy.port, { sessionId: s1, model: 'haiku' });
    assert.equal(seen.at(-1).model, 'iceman-free', 'haiku alias restores Session 1 Model B');
    await send(proxy.port, { sessionId: s1, model: 'google/gemini-2.5-pro' });
    assert.equal(seen.at(-1).model, 'iceman-free', 'unprefixed model id restores Session 1 Model B');
  } finally {
    await proxy.close();
  }
  assert.equal(readSessionModel(s1, { env: stateEnv }).model, servedB, 'Session 1 not overwritten by resume aliases');
  assert.equal(readSessionModel(s2, { env: stateEnv }).model, servedC, 'Session 2 still C');

  // ---- Resume Session 2: generic alias + no metadata fallback -> Model C -----
  seen.length = 0;
  proxy = await launch(s2);
  try {
    await send(proxy.port, { sessionId: s2, model: 'sonnet' });
    assert.equal(seen.at(-1).model, 'gemini-2.5-pro', 'resuming Session 2 restores Model C');
    assert.equal(seen.at(-1).host, 'google.example');
    // `--resume <id>` fallback: metadata missing, explicit resume id still wins.
    await send(proxy.port, { sessionId: null, model: 'opus' });
    assert.equal(seen.at(-1).model, 'gemini-2.5-pro', 'resumeSessionId fallback restores Session 2 Model C');
    await send(proxy.port, { sessionId: s2, model: 'opencode/iceman-free' });
    assert.equal(seen.at(-1).model, 'gemini-2.5-pro', 'unprefixed model id stays on Session 2 Model C');
  } finally {
    await proxy.close();
  }

  // ---- Session 3 (fresh) after multiple sessions: still Model A -----------
  proxy = await launch();
  try {
    await send(proxy.port, { sessionId: s3, model: servedA });
    assert.equal(seen.at(-1).model, 'glm-5.3', 'future fresh sessions still open on Model A');
  } finally {
    await proxy.close();
  }

  // Configured default selection is unaffected by any session pick.
  const picked = selectInitialModel({
    models: catalog,
    config: { model: 'nvidia/glm-5.3' },
    providerIds: ['nvidia', 'opencode', 'google'],
  });
  assert.deepEqual(picked, { provider: 'nvidia', modelId: 'glm-5.3', source: 'opencode.json "model"' });

  // Environment / launch behavior: normal fresh launches omit CLI --model and
  // carry Model A through the default env vars; resumed launches get neither
  // --model nor ANTHROPIC_MODEL unless openbridge -m pinned one.
  const env = buildClaudeEnv({ env: { ANTHROPIC_MODEL: 'stale' }, port: 4321, model: servedA, haikuModel: servedA });
  assert.equal(env.ANTHROPIC_MODEL, undefined);
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, servedA);
  assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, servedA);
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, servedA);
  assert.equal(buildClaudeEnv({ env: {}, port: 1, model: servedB, lockModel: true }).ANTHROPIC_MODEL, servedB);
  assert.deepEqual(withInitialModel([], servedA), []);
  assert.deepEqual(withInitialModel(['-p', 'hi'], servedA, { force: true }), ['--model', servedA, '-p', 'hi']);
  for (const resume of [['--resume', s1], ['-r', s1], ['-c'], ['--continue']]) {
    assert.deepEqual(withInitialModel(resume, servedA), resume);
  }
  assert.deepEqual(withInitialModel(['--resume', s1], servedA, { force: true }), ['--model', servedA, '--resume', s1]);
});

test('session state: stores claude-code ids, collapses doubled providers, prunes to 100 most recent', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-prune-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const stateEnv = { XDG_CACHE_HOME: cacheHome };
  const base = Date.UTC(2026, 0, 1, 0, 0, 0);
  for (let i = 0; i < 105; i++) {
    const ok = rememberSessionModel({
      sessionId: `session-${String(i).padStart(3, '0')}`,
      provider: 'nvidia',
      modelId: 'nvidia/nemotron-3-ultra-550b-a55b',
      now: base + i * 1000,
      env: stateEnv,
    });
    assert.equal(ok, true);
  }
  const sessions = readSessionModels({ env: stateEnv });
  assert.equal(Object.keys(sessions).length, 100, 'pruned to the 100 most recent sessions');
  assert.equal(sessions['session-000'], undefined, 'oldest session pruned');
  assert.equal(sessions['session-004'], undefined);
  assert.ok(sessions['session-005'], 'the 100 newest sessions remain');
  assert.ok(sessions['session-104']);
  assert.equal(sessions['session-104'].model, 'claude-code/nvidia/nemotron-3-ultra-550b-a55b');
  assert.equal(readSessionModel('session-104', { env: stateEnv }).model, 'claude-code/nvidia/nemotron-3-ultra-550b-a55b');

  // Raw provider/model input and previously prefixed ids normalize on write.
  rememberSessionModel({ sessionId: 'legacy-raw', model: 'opencode/iceman-free', now: base + 200000, env: stateEnv });
  rememberSessionModel({ sessionId: 'legacy-prefixed', model: 'claude-code/opencode/big-pickle', now: base + 201000, env: stateEnv });
  assert.equal(readSessionModel('legacy-raw', { env: stateEnv }).model, 'claude-code/opencode/iceman-free');
  assert.equal(readSessionModel('legacy-prefixed', { env: stateEnv }).model, 'claude-code/opencode/big-pickle');
  assert.equal(readSessionModel('unknown-session', { env: stateEnv }), null);
  assert.equal(rememberSessionModel({ sessionId: '', provider: 'opencode', modelId: 'x', env: stateEnv }), false);
  // The legacy global state shape is still readable but never consulted for fresh sessions.
  await writeFile(join(cacheHome, 'openbridge', 'state.json'), JSON.stringify({ lastModel: 'opencode/iceman-free', sessions: {} }));
  assert.equal(readRememberedModel({ env: stateEnv }).lastModel, 'opencode/iceman-free');
  assert.equal(readSessionModel('unknown-session', { env: stateEnv }), null);
});

test('model ids: /v1/models serves claude-code/<provider>/<model-id>, collapses nvidia/nvidia and forwards the raw upstream id', async (t) => {
  const rawNvidia = 'nvidia/nemotron-3-ultra-550b-a55b';
  const servedNvidia = 'claude-code/nvidia/nemotron-3-ultra-550b-a55b';
  const servedOpencode = 'claude-code/opencode/iceman-free';
  const seen = [];
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      seen.push(body.model);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: {} }));
    });
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({
    providers: new Map([['nvidia', { baseUrl: `http://127.0.0.1:${portOf(upstream)}`, token: 'nv', compat: 'openai' }]]),
    defaultRoute: { provider: 'nvidia', modelId: rawNvidia },
    models: [
      { id: `nvidia/${rawNvidia}`, provider: 'nvidia', modelId: rawNvidia, name: 'Nemotron 3 Ultra 550B A55B' },
      { id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', name: 'Iceman Free', free: true },
    ],
  });
  t.after(() => proxy.close());

  const list = (await request(proxy.port, { method: 'GET', path: '/v1/models', body: undefined })).json();
  assert.deepEqual(
    list.data.map((m) => m.id),
    [servedNvidia, servedOpencode],
  );
  assert.ok(list.data.every((m) => m.id.startsWith('claude-code/')), 'every discovered id is prefixed');
  assert.ok(!list.data.some((m) => m.id.includes('/nvidia/nvidia/')), 'the doubled provider segment is collapsed');
  assert.equal(list.first_id, servedNvidia);
  assert.equal(list.data[0].display_name, 'nvidia \u00b7 Nemotron 3 Ultra 550B A55B');
  assert.equal(list.data[1].display_name, 'opencode \u00b7 Iceman Free [free]');

  // Single-model lookup accepts the served form, the clean/raw form and the
  // raw provider/model form, always returning the canonical served entry.
  for (const path of [
    `/v1/models/${servedNvidia}`,
    `/v1/models/${rawNvidia}`,
    `/v1/models/nvidia/${rawNvidia}`,
    `/v1/models/claude-code/nvidia/${rawNvidia}`,
  ]) {
    const res = await request(proxy.port, { method: 'GET', path, body: undefined });
    assert.equal(res.status, 200, path);
    assert.equal(res.json().id, servedNvidia, path);
  }
  for (const path of [`/v1/models/${servedOpencode}`, '/v1/models/opencode/iceman-free']) {
    const res = await request(proxy.port, { method: 'GET', path, body: undefined });
    assert.equal(res.status, 200, path);
    assert.equal(res.json().id, servedOpencode, path);
  }

  // Every input form routes, but the upstream always receives the exact raw id.
  for (const model of [
    servedNvidia,
    rawNvidia,
    `nvidia/${rawNvidia}`,
    `claude-code/nvidia/${rawNvidia}`,
  ]) {
    const reply = await request(proxy.port, {
      body: { model, stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(reply.status, 200, model);
    assert.equal(seen.at(-1), rawNvidia, `${model} forwards the exact raw upstream id`);
  }

  // Leaked reasoning wrappers are scrubbed from free-model text.
  assert.equal(stripThinkTags('OK</think:6124c78e>'), 'OK');
  assert.equal(stripThinkTags('<think>hidden</think>visible'), 'visible');
  assert.equal(stripThinkTags('a <thinking>x</thinking> b'), 'a  b');
});

// ---------------------------------------------------------------------------
// 4. Root-cause regressions: TUI-safe stderr, alias failover, truncation
// ---------------------------------------------------------------------------

test('background alias 401 on opencode-go fails over silently: zero stderr, full answer', async (t) => {
  const hits = [];
  const go = await startServer((req, res) => {
    hits.push('opencode-go');
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
  });
  t.after(() => go.close());
  const free = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      hits.push({ who: 'opencode', model: body.model });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(laneSse(body.model, 'full background answer'));
    });
  });
  t.after(() => free.close());

  const warns = [];
  const proxy = await startProxy({
    providers: new Map([
      ['opencode-go', { baseUrl: `http://127.0.0.1:${portOf(go)}`, token: 'go-expired-key', compat: 'openai', label: 'OpenCode Go' }],
      ['opencode', { baseUrl: `http://127.0.0.1:${portOf(free)}`, token: 'oc_sk_expired', compat: 'openai', label: 'OpenCode' }],
    ]),
    defaultRoute: { provider: 'opencode-go', modelId: 'glm-5.3' },
    haikuRoute: { provider: 'opencode-go', modelId: 'claude-haiku-5-5' },
    models: [
      { id: 'opencode-go/glm-5.3', provider: 'opencode-go', modelId: 'glm-5.3' },
      { id: 'opencode-go/claude-haiku-5-5', provider: 'opencode-go', modelId: 'claude-haiku-5-5' },
      { id: 'opencode/muse-ember-1.1-free', provider: 'opencode', modelId: 'muse-ember-1.1-free', free: true },
    ],
    warn: (m) => warns.push(m),
  });
  t.after(() => proxy.close());
  proxy.setQuiet(true); // what bin/cli.js does once the interactive TUI owns the terminal

  const reply = await request(proxy.port, {
    body: { model: 'claude-haiku-4-5-20251001', stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.json().content[0].text, 'full background answer');
  assert.equal(warns.length, 0, 'no stderr line while the TUI owns the terminal');
  assert.ok(hits.includes('opencode-go'), 'the stale provider was tried first');
  assert.ok(hits.some((h) => h && h.who === 'opencode'), 'the request failed over to the opencode free lane');
});

test('a poisoned per-session pin is healed to the working failover route', async (t) => {
  const go = await startServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
  });
  t.after(() => go.close());
  const free = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(laneSse(body.model, 'healed answer'));
    });
  });
  t.after(() => free.close());

  const remembered = [];
  const sid = 'sess-poisoned';
  const proxy = await startProxy({
    providers: new Map([
      ['opencode-go', { baseUrl: `http://127.0.0.1:${portOf(go)}`, token: 'go-expired-key', compat: 'openai' }],
      ['opencode', { baseUrl: `http://127.0.0.1:${portOf(free)}`, token: 'oc_sk_expired', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'opencode', modelId: 'muse-ember-1.1-free' },
    haikuRoute: { provider: 'opencode-go', modelId: 'claude-haiku-5-5' },
    models: [
      { id: 'opencode/muse-ember-1.1-free', provider: 'opencode', modelId: 'muse-ember-1.1-free', free: true },
      { id: 'opencode-go/claude-haiku-5-5', provider: 'opencode-go', modelId: 'claude-haiku-5-5' },
    ],
    readSessionModel: (id) => (id === sid ? { sessionId: id, model: 'claude-code/opencode-go/claude-haiku-5-5' } : null),
    rememberSessionModel: (payload) => {
      remembered.push(payload);
      return true;
    },
    stateEnv: {},
  });
  t.after(() => proxy.close());

  const reply = await request(proxy.port, {
    body: {
      model: 'claude-haiku-4-5-20251001',
      stream: false,
      max_tokens: 16,
      metadata: { user_id: `user_abc_session_${sid}` },
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.json().content[0].text, 'healed answer');
  assert.equal(remembered.length, 1, 'the stale session pin was rewritten');
  assert.equal(remembered[0].sessionId, sid);
  assert.equal(remembered[0].provider, 'opencode');
});

test('free lane failure without a serve bridge returns one structured error, never a hang or raw 401', async (t) => {
  const lane = await startServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'expired key' } }));
  });
  t.after(() => lane.close());
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: `http://127.0.0.1:${portOf(lane)}`, token: 'oc_sk_expired', compat: 'openai' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'muse-ember-1.1-free' },
    models: [{ id: 'opencode/muse-ember-1.1-free', provider: 'opencode', modelId: 'muse-ember-1.1-free', free: true }],
    freeLaneBases: [`http://127.0.0.1:${portOf(lane)}/v1`],
  });
  t.after(() => proxy.close());
  const started = Date.now();
  const reply = await request(proxy.port, {
    body: { model: 'claude-code/opencode/muse-ember-1.1-free', stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(reply.status, 502, 'a free model never surfaces a raw 401');
  assert.equal(reply.json().error.type, 'api_error');
  assert.ok(Date.now() - started < 5000, 'the request is answered, not left hanging');
});

test('serve bridge: only the LAST completed assistant message is returned, and a timeout rejects', async (t) => {
  const json = (payload, status = 200) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  let polls = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') return json({ data: { id: 'ses_last' } });
    if (u.pathname === '/api/session/ses_last') {
      // The session stays busy until the final message completes.
      return json({ data: { status: polls < 3 ? 'busy' : 'idle' } });
    }
    if (u.pathname.endsWith('/model')) return json({ data: {} });
    if (u.pathname.endsWith('/prompt')) return json({ data: { id: 'msg' } });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      polls += 1;
      const first = { type: 'assistant', time: { created: 1, completed: 2 }, content: [{ type: 'text', text: 'first step' }] };
      if (polls === 1) return json({ data: [first] });
      if (polls === 2) {
        return json({
          data: [first, { type: 'assistant', time: { created: 3 }, content: [{ type: 'text', text: 'second par' }] }],
        });
      }
      return json({
        data: [first, { type: 'assistant', time: { created: 3, completed: 4 }, content: [{ type: 'text', text: 'second part' }] }],
      });
    }
    if (method === 'DELETE') return json({});
    return new Response('not found', { status: 404 });
  };
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: { messages: [{ role: 'user', content: 'hi' }] },
    fetchImpl,
    pollMs: 1,
    timeoutMs: 5000,
  });
  assert.equal(answer.text, 'second part', 'an earlier complete step is never mistaken for the final answer');

  // A message that never completes rejects instead of returning a fragment.
  const timeoutFetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') return json({ data: { id: 'ses_timeout' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return json({ data: {} });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      return json({ data: [{ type: 'assistant', time: { created: 1 }, content: [{ type: 'text', text: 'cut off mid' }] }] });
    }
    return json({});
  };
  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'm',
      body: { messages: [{ role: 'user', content: 'hi' }] },
      fetchImpl: timeoutFetch,
      pollMs: 1,
      timeoutMs: 60,
    }),
    /did not answer before the timeout/,
  );
});

test('integration: final SSE frame with content + finish_reason, no trailing newline, think carry flushed', async (t) => {
  const lane = await startServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse({ choices: [{ index: 0, delta: { content: 'visible <thi' }, finish_reason: null }] }));
      // Final frame: content AND finish_reason, no trailing newline at all.
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'nk:abc123>tail' }, finish_reason: 'stop' }] })}`,
      );
      res.end();
    });
  });
  t.after(() => lane.close());
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: `http://127.0.0.1:${portOf(lane)}`, token: 'oc_sk_expired', compat: 'openai' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'muse-ember-1.1-free' },
    models: [{ id: 'opencode/muse-ember-1.1-free', provider: 'opencode', modelId: 'muse-ember-1.1-free', free: true }],
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: fullAnthropicBody({ stream: true, model: 'claude-code/opencode/muse-ember-1.1-free' }),
  });
  const events = parseSseEvents(res.raw);
  const text = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.equal(text, 'visible tail', 'final content is delivered and the think carry buffer is flushed');
  assert.equal(events.find((e) => e.event === 'message_delta').data.delta.stop_reason, 'end_turn');
  assert.equal(events.at(-1).event, 'message_stop');
});

test('integration: a final choices[0].message.content frame is emitted before message_stop', async (t) => {
  const upstream = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse({ choices: [{ index: 0, delta: { content: 'Hello ' }, finish_reason: null }] }));
    res.write(sse({ choices: [{ index: 0, message: { role: 'assistant', content: 'world' }, finish_reason: 'stop' }] }));
    res.write('data: [DONE]\n\n');
    res.end();
  });
  t.after(() => upstream.close());
  const proxy = await startProxy({ baseUrl: `http://127.0.0.1:${portOf(upstream)}`, token: 'tok', model: 'zen-main', haikuModel: 'zen-haiku' });
  t.after(() => proxy.close());
  const res = await request(proxy.port, { body: fullAnthropicBody({ stream: true }) });
  const events = parseSseEvents(res.raw);
  const text = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.equal(text, 'Hello world');
  assert.equal(events.at(-1).event, 'message_stop');
});

test('truncated foreground stream recovers through opencode serve before surfacing an error', async (t) => {
  const realFetch = globalThis.fetch;
  let serveMode = 'ok';
  const serveJson = (payload, status = 200) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.host !== 'serve.test') return realFetch(url, init);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') return serveJson({ data: { id: 'ses_retry' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return serveJson({ data: {} });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      return serveJson({
        data: [
          {
            type: 'assistant',
            time: { created: 1, completed: 2 },
            content: [{ type: 'text', text: "I'm running as **SubQ Savant 1.4 Free (opencode/subq-savant-1.4-free)." }],
          },
        ],
      });
    }
    if (method === 'DELETE') return serveJson({});
    return serveJson({}, 404);
  };
  const lane = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const tool_calls = [{ index: 0, id: 'partial', function: { name: 'write_file', arguments: '{' } }];
      res.write(sse({ choices: [{ delta: { tool_calls } }] }));
      res.write(sse({ choices: [{ index: 0, delta: { content: "I'm running as **SubQ Sav" }, finish_reason: null }] }));
      res.end(); // truncated: no finish_reason, no [DONE]
    });
  });
  t.after(() => lane.close());
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: `http://127.0.0.1:${portOf(lane)}`, token: 'oc_sk_expired', compat: 'openai' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'muse-ember-1.1-free' },
    models: [{ id: 'opencode/muse-ember-1.1-free', provider: 'opencode', modelId: 'muse-ember-1.1-free', free: true }],
    ensureServe: async () => {
      if (serveMode === 'fail') throw new Error('serve down');
      return { url: 'http://serve.test', password: 'pw' };
    },
    fetchImpl,
  });
  t.after(() => proxy.close());

  // Foreground turn (tools present) -> live stream, then serve recovery.
  const first = await request(proxy.port, {
    body: fullAnthropicBody({ stream: true, model: 'claude-code/opencode/muse-ember-1.1-free' }),
  });
  const firstEvents = parseSseEvents(first.raw);
  const starts = firstEvents.filter((e) => e.event === 'content_block_start');
  assert.deepEqual(starts.map((e) => [e.data.index, e.data.content_block.type]), [[0, 'text'], [1, 'text']]);
  const firstText = firstEvents
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.match(firstText, /SubQ Sav/);
  assert.match(firstText, /SubQ Savant 1\.4 Free/, 'the complete answer is appended after recovery');
  assert.equal(firstEvents.filter((e) => e.event === 'message_delta').at(-1).data.delta.stop_reason, 'end_turn');
  assert.equal(firstEvents.at(-1).event, 'message_stop');

  // Recovery unavailable -> an explicit error, never a silent mid-word end.
  serveMode = 'fail';
  const second = await request(proxy.port, {
    body: fullAnthropicBody({ stream: true, model: 'claude-code/opencode/muse-ember-1.1-free' }),
  });
  const secondEvents = parseSseEvents(second.raw);
  assert.ok(secondEvents.some((e) => e.event === 'error'), 'truncation is surfaced as an error when recovery fails');
  assert.equal(secondEvents.filter((e) => e.event === 'message_delta').length, 0, 'no end_turn is claimed for a truncated answer');
  assert.equal(secondEvents.at(-1).event, 'message_stop');
});

test('concurrent multi-session isolation: parallel proxies, background helper calls, and interleaved resume', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-concurrent-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const stateEnv = { XDG_CACHE_HOME: cacheHome };

  const servedDefault = 'claude-code/opencode/big-pickle';
  const servedHaiku = 'claude-code/opencode/mimo-v2.6-flash-free';
  const servedB = 'claude-code/openrouter/deepseek/deepseek-chat';
  const servedC = 'claude-code/google/gemini-2.5-pro';
  const tools = [{ name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: {} } }];

  const hits = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : {};
    hits.push({ host: u.host, model: body.model, sessionHeader: init.headers?.['x-opencode-session'] || null });
    if (u.host === 'zen.example') {
      return new Response(laneSse(body.model, `zen:${body.model}`), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-multi',
        model: body.model,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `${u.host}:${body.model}` } }],
        usage: {},
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const providers = () =>
    new Map([
      ['opencode', { baseUrl: 'https://zen.example/v1', token: 'oc_sk_x', compat: 'openai' }],
      ['openrouter', { baseUrl: 'https://openrouter.example/v1', token: 'or-key', compat: 'openai' }],
      ['google', { baseUrl: 'https://google.example/v1', token: 'goog-key', compat: 'openai' }],
    ]);
  const catalog = [
    { id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle', free: true },
    { id: 'opencode/mimo-v2.6-flash-free', provider: 'opencode', modelId: 'mimo-v2.6-flash-free', free: true },
    { id: 'openrouter/deepseek/deepseek-chat', provider: 'openrouter', modelId: 'deepseek/deepseek-chat' },
    { id: 'google/gemini-2.5-pro', provider: 'google', modelId: 'gemini-2.5-pro' },
  ];
  const launch = (opts = {}) =>
    startProxy({
      providers: providers(),
      defaultRoute: { provider: 'opencode', modelId: 'big-pickle' },
      haikuRoute: { provider: 'opencode', modelId: 'mimo-v2.6-flash-free' },
      models: catalog,
      stateEnv,
      fetchImpl,
      ...opts,
    });

  const send = (port, { sessionId, model, withTools = true, stream = false }) => {
    const body = { stream, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
    if (model !== undefined) body.model = model;
    if (withTools) body.tools = tools;
    if (sessionId) body.metadata = { user_id: `user_abc_session_${sessionId}` };
    return request(port, { body });
  };

  const sA = 'aaaa1111-1111-4111-8111-111111111111';
  const sB = 'bbbb2222-2222-4222-8222-222222222222';
  const sFresh = 'cccc3333-3333-4333-8333-333333333333';

  // 1. Start Proxy A (Session A) and Proxy B (Session B) concurrently.
  const proxyA = await launch();
  const proxyB = await launch();
  try {
    // Session A starts on default, switches to OpenRouter (B).
    await send(proxyA.port, { sessionId: sA, model: servedDefault });
    assert.equal(hits.at(-1).model, 'big-pickle');
    // Unswitched Session A still uses configured haikuRoute for background calls.
    await send(proxyA.port, { sessionId: sA, model: 'claude-haiku-4-5-20251001', withTools: false });
    assert.equal(hits.at(-1).model, 'mimo-v2.6-flash-free');

    await send(proxyA.port, { sessionId: sA, model: servedB });
    assert.equal(hits.at(-1).host, 'openrouter.example');
    assert.equal(hits.at(-1).model, 'deepseek/deepseek-chat');

    // Session B starts concurrently -> opens on default (not Session A's pick), switches to Google (C).
    await send(proxyB.port, { sessionId: sB, model: servedDefault });
    assert.equal(hits.at(-1).host, 'zen.example');
    assert.equal(hits.at(-1).model, 'big-pickle');

    await send(proxyB.port, { sessionId: sB, model: servedC });
    assert.equal(hits.at(-1).host, 'google.example');
    assert.equal(hits.at(-1).model, 'gemini-2.5-pro');

    // Both foreground and background helper calls in A and B remain isolated while running concurrently.
    await send(proxyA.port, { sessionId: sA, model: servedB });
    assert.equal(hits.at(-1).model, 'deepseek/deepseek-chat');
    await send(proxyA.port, { sessionId: sA, model: servedHaiku, withTools: false });
    assert.equal(hits.at(-1).host, 'openrouter.example', 'servedHaiku background helper routes to Session A model');
    assert.equal(hits.at(-1).model, 'deepseek/deepseek-chat');
    await send(proxyA.port, { sessionId: sA, model: servedDefault, withTools: false });
    assert.equal(hits.at(-1).model, 'deepseek/deepseek-chat', 'servedDefault background helper routes to Session A model');

    await send(proxyB.port, { sessionId: sB, model: servedHaiku, withTools: false });
    assert.equal(hits.at(-1).host, 'google.example', 'servedHaiku background helper routes to Session B model');
    assert.equal(hits.at(-1).model, 'gemini-2.5-pro');
  } finally {
    await proxyA.close();
    await proxyB.close();
  }

  // 2. Interleaved resume order: resume Session B BEFORE Session A.
  const resumeB = await launch({ resumeSessionId: sB, resumeMode: true });
  try {
    await send(resumeB.port, { sessionId: sB, model: 'sonnet' });
    assert.equal(hits.at(-1).host, 'google.example');
    assert.equal(hits.at(-1).model, 'gemini-2.5-pro');
    await send(resumeB.port, { sessionId: sB, model: servedHaiku, withTools: false });
    assert.equal(hits.at(-1).host, 'google.example');
    assert.equal(hits.at(-1).model, 'gemini-2.5-pro');
    await send(resumeB.port, { sessionId: sB, model: 'claude-haiku-4-5-20251001', withTools: false });
    assert.equal(hits.at(-1).model, 'gemini-2.5-pro');
  } finally {
    await resumeB.close();
  }

  const resumeA = await launch({ resumeSessionId: sA, resumeMode: true });
  try {
    await send(resumeA.port, { sessionId: sA, model: 'sonnet' });
    assert.equal(hits.at(-1).host, 'openrouter.example');
    assert.equal(hits.at(-1).model, 'deepseek/deepseek-chat');
    await send(resumeA.port, { sessionId: sA, model: servedHaiku, withTools: false });
    assert.equal(hits.at(-1).host, 'openrouter.example');
    assert.equal(hits.at(-1).model, 'deepseek/deepseek-chat');
  } finally {
    await resumeA.close();
  }

  // 3. Bare `--resume` / `--continue` (no session id on CLI): sending launch default restores the session's pin.
  const bareResume = await launch({ resumeMode: true });
  try {
    await send(bareResume.port, { sessionId: sA, model: servedDefault });
    assert.equal(hits.at(-1).host, 'openrouter.example');
    assert.equal(hits.at(-1).model, 'deepseek/deepseek-chat');
    assert.equal(readSessionModel(sA, { env: stateEnv }).model, servedB, 'bare resume does not overwrite saved pin');
    // A fresh session id still uses the configured default.
    await send(bareResume.port, { sessionId: sFresh, model: servedDefault });
    assert.equal(hits.at(-1).model, 'big-pickle');
  } finally {
    await bareResume.close();
  }

  // 4. Switching back from B -> A inside Session A updates Session A's pin without affecting Session B.
  const resumeA2 = await launch({ resumeSessionId: sA, resumeMode: true });
  try {
    await send(resumeA2.port, { sessionId: sA, model: servedDefault, withTools: true });
    assert.equal(hits.at(-1).model, 'big-pickle');
    assert.equal(readSessionModel(sA, { env: stateEnv }).model, servedDefault);
    assert.equal(readSessionModel(sB, { env: stateEnv }).model, servedC);
  } finally {
    await resumeA2.close();
  }
});

test('concurrent state writes across processes never lose or corrupt session pins', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-lock-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const opencodeUrl = new URL('../src/opencode.js', import.meta.url).href;
  const script = join(cacheHome, 'writer.mjs');
  await writeFile(
    script,
    `import { rememberSessionModel } from ${JSON.stringify(opencodeUrl)};\n` +
      `const [sid, model] = process.argv.slice(2);\n` +
      `const ok = rememberSessionModel({ sessionId: sid, model });\n` +
      `if (!ok) process.exit(2);\n`,
  );

  const workers = Array.from({ length: 10 }, (_, i) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, `concurrent-${i}`, `claude-code/google/model-${i}`], {
        env: { ...process.env, XDG_CACHE_HOME: cacheHome },
        stdio: 'pipe',
      });
      let stderr = '';
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`worker ${i} exited ${code}: ${stderr}`));
      });
    }),
  );
  await Promise.all(workers);

  const saved = readSessionModels({ env: { XDG_CACHE_HOME: cacheHome } });
  assert.equal(Object.keys(saved).length, 10, 'all 10 concurrent writes survived');
  for (let i = 0; i < 10; i++) {
    assert.equal(readSessionModel(`concurrent-${i}`, { env: { XDG_CACHE_HOME: cacheHome } }).model, `claude-code/google/model-${i}`);
  }
});

test('poisoned pin heals only its own session and only when failover succeeds', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-heal-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const stateEnv = { XDG_CACHE_HOME: cacheHome };

  const sPoisoned = 'dddd4444-4444-4444-8444-444444444444';
  const sHealthy = 'eeee5555-5555-4555-8555-555555555555';
  rememberSessionModel({ sessionId: sPoisoned, provider: 'opencode-go', modelId: 'glm-5.3', env: stateEnv });
  rememberSessionModel({ sessionId: sHealthy, provider: 'google', modelId: 'gemini-2.5-pro', env: stateEnv });

  let fallbackOk = false;
  const goServer = await startServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'expired go key' } }));
  });
  t.after(() => goServer.close());
  const googleServer = await startServer((req, res) => {
    if (!fallbackOk) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'temporary outage' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'recovered' } }], usage: {} }));
  });
  t.after(() => googleServer.close());

  const proxy = await startProxy({
    providers: new Map([
      ['opencode-go', { baseUrl: `http://127.0.0.1:${portOf(goServer)}`, token: 'bad', compat: 'openai' }],
      ['google', { baseUrl: `http://127.0.0.1:${portOf(googleServer)}`, token: 'ok', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'google', modelId: 'gemini-2.5-pro' },
    models: [
      { id: 'opencode-go/glm-5.3', provider: 'opencode-go', modelId: 'glm-5.3' },
      { id: 'google/gemini-2.5-pro', provider: 'google', modelId: 'gemini-2.5-pro' },
    ],
    stateEnv,
    resumeSessionId: sPoisoned,
    resumeMode: true,
  });
  t.after(() => proxy.close());

  // Failover route returns 502 -> poisoned pin must NOT be rewritten to a failing route.
  const failRes = await request(proxy.port, {
    body: { model: 'sonnet', stream: false, max_tokens: 8, metadata: { user_id: `user_session_${sPoisoned}` }, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(failRes.status, 502);
  assert.equal(readSessionModel(sPoisoned, { env: stateEnv }).model, 'claude-code/opencode-go/glm-5.3');
  assert.equal(readSessionModel(sHealthy, { env: stateEnv }).model, 'claude-code/google/gemini-2.5-pro');

  // Once failover succeeds, only sPoisoned is healed; sHealthy stays untouched.
  fallbackOk = true;
  const okRes = await request(proxy.port, {
    body: { model: 'sonnet', stream: false, max_tokens: 8, metadata: { user_id: `user_session_${sPoisoned}` }, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(okRes.status, 200);
  assert.equal(readSessionModel(sPoisoned, { env: stateEnv }).model, 'claude-code/google/gemini-2.5-pro');
  assert.equal(readSessionModel(sHealthy, { env: stateEnv }).model, 'claude-code/google/gemini-2.5-pro');
});

test('cli resume modes: bare --resume omits model seed, -m overrides resume, and --resume <id> seeds haiku env', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ob-cli-resume-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cacheHome = join(home, 'cache');
  const dataHome = join(home, 'data');
  const configHome = join(home, 'config');
  const binDir = join(home, 'bin');
  await mkdir(join(dataHome, 'opencode'), { recursive: true });
  await mkdir(join(configHome, 'opencode'), { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeFile(
    join(dataHome, 'opencode', 'auth.json'),
    JSON.stringify({
      opencode: { type: 'api', key: 'oc_sk_test_1234567890' },
      google: { type: 'api', key: 'goog-test-1234567890' },
    }),
  );
  await writeFile(join(configHome, 'opencode', 'opencode.json'), JSON.stringify({ model: 'opencode/big-pickle' }));

  const opencodeJs = join(home, 'fake-opencode.mjs');
  await writeFile(
    opencodeJs,
    [
      'const args = process.argv.slice(2);',
      "if (args.includes('--version')) { console.log('2.5.1'); process.exit(0); }",
      "if (args[0] === 'models') { console.log('opencode/big-pickle'); console.log('google/gemini-2.5-pro'); process.exit(0); }",
      'process.exit(0);',
    ].join('\n'),
  );
  const claudeJs = join(home, 'fake-claude.mjs');
  await writeFile(
    claudeJs,
    [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      'const args = process.argv.slice(2);',
      'const si = args.indexOf("--settings");',
      'const settings = si >= 0 && args[si + 1] ? JSON.parse(readFileSync(args[si + 1], "utf8")) : null;',
      'writeFileSync(process.env.FAKE_OUT, JSON.stringify({ args, settings, env: { model: process.env.ANTHROPIC_MODEL, sonnet: process.env.ANTHROPIC_DEFAULT_SONNET_MODEL, haiku: process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL } }));',
      'process.exit(0);',
    ].join('\n'),
  );
  const writeShim = async (name, jsPath) => {
    if (process.platform === 'win32') {
      const shim = join(binDir, `${name}.cmd`);
      await writeFile(shim, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`);
      return shim;
    }
    const shim = join(binDir, name);
    await writeFile(shim, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`);
    await chmod(shim, 0o755);
    return shim;
  };
  await writeShim('opencode', opencodeJs);
  const claudeShim = await writeShim('claude', claudeJs);

  const sid = 'ffff6666-6666-4666-8666-666666666666';
  rememberSessionModel({ sessionId: sid, provider: 'google', modelId: 'gemini-2.5-pro', env: { XDG_CACHE_HOME: cacheHome } });

  const outFile = join(home, 'out.json');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'local'),
    XDG_DATA_HOME: dataHome,
    XDG_CONFIG_HOME: configHome,
    XDG_CACHE_HOME: cacheHome,
    PATH: `${binDir}${delimiter}${process.env.PATH || ''}`,
    PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
    CLAUDE_PATH: claudeShim,
    FAKE_OUT: outFile,
  };

  // Bare --resume: isolated settings file has no model key so Claude Code isn't forced onto default.
  const bare = spawnSync(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), 'claude', '--resume'], { env, encoding: 'utf8', timeout: 60000 });
  assert.equal(bare.status, 0, bare.stderr);
  const bareData = JSON.parse(await readFile(outFile, 'utf8'));
  assert.deepEqual(bareData.settings, {});
  assert.ok(!bareData.args.includes('--model'));

  // Explicit --resume <id>: seeds settings AND haiku env with the restored session model.
  const explicitResume = spawnSync(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), 'claude', '--resume', sid, '-p', 'hi'], { env, encoding: 'utf8', timeout: 60000 });
  assert.equal(explicitResume.status, 0, explicitResume.stderr);
  const expData = JSON.parse(await readFile(outFile, 'utf8'));
  assert.deepEqual(expData.settings, { model: 'claude-code/google/gemini-2.5-pro' });
  assert.equal(expData.env.sonnet, 'claude-code/google/gemini-2.5-pro');
  assert.equal(expData.env.haiku, 'claude-code/google/gemini-2.5-pro');

  // Explicit openbridge -m overrides --resume <id>.
  const override = spawnSync(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), '-m', 'opencode/big-pickle', 'claude', '--resume', sid, '-p', 'hi'], { env, encoding: 'utf8', timeout: 60000 });
  assert.equal(override.status, 0, override.stderr);
  const ovrData = JSON.parse(await readFile(outFile, 'utf8'));
  assert.deepEqual(ovrData.settings, { model: 'claude-code/opencode/big-pickle' });
  assert.equal(ovrData.env.model, 'claude-code/opencode/big-pickle');
});
test('anthropicToOpenai: mixed tool_result and text in a user turn places tool messages before user message', () => {
  const out = anthropicToOpenai(
    {
      model: 'claude-sonnet-4-5',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'read', input: { path: 'a.txt' } }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: 'file body' },
            { type: 'text', text: '<system-reminder>continue</system-reminder>' },
          ],
        },
      ],
    },
    { model: 'zen-main', haikuModel: 'zen-haiku' },
  );
  assert.equal(out.messages.length, 3);
  assert.equal(out.messages[0].role, 'assistant');
  assert.equal(out.messages[1].role, 'tool');
  assert.equal(out.messages[1].tool_call_id, 'toolu_1');
  assert.equal(out.messages[1].content, 'file body');
  assert.equal(out.messages[2].role, 'user');
  assert.equal(out.messages[2].content, '<system-reminder>continue</system-reminder>');
});

test('config precedence & JSONC: XDG_CONFIG_HOME overrides ~/.config and trailing commas preserve string literals', async (t) => {
  const home = await makeHome(t, {
    config: { model: 'opencode/lower-precedence', small_model: 'opencode/small-low' },
  });
  const xdg = await mkdtemp(join(tmpdir(), 'ob-xdg-cfg-'));
  t.after(() => rm(xdg, { recursive: true, force: true }));
  const xdgConfigDir = join(xdg, 'config');
  await mkdir(join(xdgConfigDir, 'opencode'), { recursive: true });
  const jsoncPath = join(xdgConfigDir, 'opencode', 'opencode.jsonc');
  await writeFile(
    jsoncPath,
    [
      '{',
      '  // XDG config must win over ~/.config',
      '  "model": "google/gemini-2.5-pro",',
      '  "provider": {',
      '    "custom": {',
      '      "name": "Bob\'s,}",',
      '    },',
      '  },',
      '}',
    ].join('\n'),
  );

  const parsed = readJsoncFile(jsoncPath);
  assert.equal(parsed.model, 'google/gemini-2.5-pro');
  assert.equal(parsed.provider.custom.name, "Bob's,}", 'trailing comma inside string literal stays intact');

  const d = findOpenCode({
    homedir: home,
    env: { XDG_CONFIG_HOME: xdgConfigDir },
    platform: 'linux',
    cwd: home,
  });
  assert.equal(d.config.model, 'google/gemini-2.5-pro', 'XDG_CONFIG_HOME overrides ~/.config');
  assert.equal(d.config.small_model, 'opencode/small-low', 'lower-precedence keys not overridden still merge');
  assert.equal(d.configPath, jsoncPath, 'configPath points to the highest-precedence config file');
});

test('cli & runner: -r=<id> sets resume mode, missing/empty flag values emit clean usage errors, malformed model URI returns 400', async (t) => {
  assert.equal(hasResumeFlag(['-r=11111111-1111-4111-8111-111111111111']), true);
  assert.equal(hasResumeFlag(['--resume=abc']), true);
  assert.equal(hasResumeFlag(['-p', 'hi']), false);

  assert.throws(() => parseCli(['--provider']), (err) => err.usageError === true && /requires a value/.test(err.message));
  assert.throws(() => parseCli(['--model=']), (err) => err.usageError === true && /requires a value/.test(err.message));
  assert.throws(() => parseCli(['--provider=']), (err) => err.usageError === true && /requires a value/.test(err.message));

  const cli = join(PROJECT_ROOT, 'bin', 'cli.js');
  const missingVal = spawnSync(process.execPath, [cli, '--provider'], { encoding: 'utf8' });
  assert.equal(missingVal.status, 1);
  assert.match(missingVal.stderr, /Flag --provider requires a value/);
  assert.doesNotMatch(missingVal.stderr, /unexpected error|node:internal/);

  const upstream = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  t.after(() => upstream.close());
  const proxy = await startProxy({ baseUrl: `http://127.0.0.1:${portOf(upstream)}`, token: 'tok', model: 'm' });
  t.after(() => proxy.close());
  const badUri = await request(proxy.port, { method: 'GET', path: '/v1/models/%E0%A4%A', body: undefined });
  assert.equal(badUri.status, 400);
  assert.equal(badUri.json().error.type, 'invalid_request_error');
});

test('collectSseToOpenai & serve lifecycle: supports message.content, reasoning fallback, error frames, and detaches startup listeners', async (t) => {
  const fromMsg = collectSseToOpenai(
    sse({ model: 'm1', choices: [{ index: 0, delta: { content: 'Hello ' }, finish_reason: null }] }) +
      sse({ model: 'm1', choices: [{ index: 0, message: { role: 'assistant', content: 'world' }, finish_reason: 'stop' }] }) +
      'data: [DONE]\n\n',
  );
  assert.equal(fromMsg.choices[0].message.content, 'Hello world');

  const fromReasoning = collectSseToOpenai(
    sse({ model: 'r1', choices: [{ index: 0, delta: { reasoning_content: 'thought answer' }, finish_reason: 'stop' }] }) +
      'data: [DONE]\n\n',
  );
  assert.equal(fromReasoning.choices[0].message.content, 'thought answer');

  assert.throws(
    () => collectSseToOpenai(sse({ error: { message: 'lane boom' } }) + 'data: [DONE]\n\n'),
    /lane boom/,
  );

  // Buffered non-stream lane returns structured 502 on mid-stream SSE error instead of empty 200.
  const errLane = await startServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sse({ error: { message: 'upstream choked' } }) + 'data: [DONE]\n\n');
    });
  });
  t.after(() => errLane.close());
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: `http://127.0.0.1:${portOf(errLane)}`, token: 'oc_sk_x', compat: 'openai' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'big-pickle' },
    models: [{ id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle', free: true }],
    freeLaneBases: [`http://127.0.0.1:${portOf(errLane)}/v1`],
  });
  t.after(() => proxy.close());
  const nonStreamErr = await request(proxy.port, {
    body: { model: 'claude-code/opencode/big-pickle', stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(nonStreamErr.status, 502);
  assert.match(nonStreamErr.json().error.message, /upstream choked/);

  // startOpencodeServer detaches stdout/stderr listeners once ready.
  const fakeChild = new EventEmitter();
  fakeChild.stdout = new EventEmitter();
  fakeChild.stderr = new EventEmitter();
  fakeChild.pid = 99999;
  fakeChild.exitCode = 0;
  const serverPromise = startOpencodeServer({
    binary: 'opencode',
    spawnImpl: () => {
      queueMicrotask(() => {
        fakeChild.stdout.emit('data', Buffer.from('server listening on http://127.0.0.1:41234\nserver password secret\n'));
      });
      return fakeChild;
    },
  });
  const srv = await serverPromise;
  assert.equal(srv.url, 'http://127.0.0.1:41234');
  assert.equal(fakeChild.stdout.listenerCount('data'), 0);
  assert.equal(fakeChild.stderr.listenerCount('data'), 0);

  // serveChat accepts bare-array /message responses too.
  const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'big-pickle',
    body: { messages: [{ role: 'user', content: 'hi' }] },
    pollMs: 1,
    timeoutMs: 2000,
    fetchImpl: async (url, init = {}) => {
      const p = new URL(url).pathname;
      const m = init.method || 'GET';
      if (p === '/api/session' && m === 'POST') return json({ id: 'ses_arr' });
      if (p.endsWith('/message') && m === 'GET') {
        return json([{ type: 'assistant', time: { created: 1, completed: 2 }, content: [{ type: 'text', text: 'array ok' }] }]);
      }
      return json({});
    },
  });
  assert.equal(answer.text, 'array ok');
});

test('cli: --list avoids negative skipped count, logs with --verbose, and honors OPENBRIDGE_SYNC_TIMEOUT_MS', async (t) => {
  let delayMs = 0;
  const server = await startServer((req, res) => {
    const provider = req.url.split('/')[1];
    if (provider === 'slow-prov' && delayMs > 0) {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'slow-model' }] }));
        }
      }, delayMs);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: `${provider}-one` }, { id: `${provider}-two` }] }));
  });
  t.after(() => server.close());

  const home = await makeHome(t, {
    config: {
      provider: {
        alpha: { options: { baseURL: `http://127.0.0.1:${portOf(server)}/alpha/v1`, apiKey: 'fixture-only' } },
        'slow-prov': {
          options: { baseURL: `http://127.0.0.1:${portOf(server)}/slow-prov/v1`, apiKey: 'fixture-only' },
          models: { 'fallback-model': { name: 'Fallback Model' } },
        },
      },
      model: 'alpha/alpha-one',
    },
  });
  const binDir = join(home, 'bin');
  await mkdir(binDir);
  const fake = join(home, 'fake-opencode.cjs');
  await writeFile(fake, `
    if (process.argv[2] === 'models') console.log('alpha/alpha-one\\nunsupported-proto/only-cli');
    else if (process.argv[2] === '--version') console.log('2.5.1');
  `);
  const shim = join(binDir, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  await writeFile(shim, process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${fake}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
  if (process.platform !== 'win32') await chmod(shim, 0o755);

  const sys32 = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32') : '';
  const baseEnv = {
    PATH: sys32 ? `${binDir};${sys32}` : binDir,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.ComSpec || process.env.COMSPEC ? { ComSpec: process.env.ComSpec || process.env.COMSPEC } : {}),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'local'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
  };
  const run = (extraEnv, ...args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), ...args], {
      cwd: home, env: { ...baseEnv, ...extraEnv }, timeout: 12000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });

  // Case 1: sync.models (alpha-one + slow-prov's 2 models = 3) > cliModels (2),
  // while 1 CLI model (unsupported-proto/only-cli) is not routable.
  const res = await run({}, '--list', '--verbose');
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stdout, /Model source:[^\n]*-\d+/);
  assert.match(res.stdout, /Model source: opencode models \(2 ids\), 1 not routable here, 3 added from provider cache/, `STDERR:\n${res.stderr}`);
  assert.match(res.stderr, /\[openbridge\].*not routable here/);

  // Case 2: OPENBRIDGE_SYNC_TIMEOUT_MS cuts off slow live /models and falls back to config.
  delayMs = 800;
  const timedOut = await run({ OPENBRIDGE_SYNC_TIMEOUT_MS: '60' }, '--list', '--verbose');
  assert.equal(timedOut.status, 0, timedOut.stderr);
  assert.match(timedOut.stdout, /slow-prov \(connected\) — 1 models \(cache\)/);
  assert.match(timedOut.stdout, /Model source: opencode models \(2 ids\), 1 not routable here, 1 added from provider cache/);
});
