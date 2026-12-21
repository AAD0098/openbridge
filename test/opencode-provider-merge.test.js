import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyConfigFilters,
  configProviderRules,
  listConnectedProviders,
  loadOpenCodeConfigs,
  mergeOpenCodeConfig,
  modelsFromProviderConfig,
  resolveUpstream,
} from '../src/opencode.js';

test('mergeOpenCodeConfig normalizes provider and providers with deterministic precedence', () => {
  const merged = mergeOpenCodeConfig({}, {
    provider: {
      a: { name: 'a-canon', options: { timeout: 10 }, models: { m1: { name: 'from-provider' } } },
    },
    providers: {
      a: { name: 'a-legacy', baseURL: 'http://legacy.test/v1', options: { timeout: 5, retry: 1 }, models: { m1: { name: 'from-providers' }, m2: {} } },
      b: { baseURL: 'http://b.test/v1', models: { mb: {} } },
    },
  });

  assert.equal('providers' in merged, false);
  assert.deepEqual(Object.keys(merged.provider).sort(), ['a', 'b']);
  assert.equal(merged.provider.a.name, 'a-canon');
  assert.equal(merged.provider.a.baseURL, 'http://legacy.test/v1');
  assert.deepEqual(merged.provider.a.options, { timeout: 10, retry: 1 });
  assert.deepEqual(merged.provider.a.models, { m1: { name: 'from-provider' }, m2: {} });
  assert.equal(merged.provider.b.baseURL, 'http://b.test/v1');

  const overlaid = mergeOpenCodeConfig(merged, {
    providers: {
      a: { name: 'a-project-legacy', options: { retry: 2 }, models: { m3: {} } },
    },
  });
  assert.equal('providers' in overlaid, false);
  assert.equal(overlaid.provider.a.name, 'a-project-legacy');
  assert.deepEqual(overlaid.provider.a.options, { timeout: 10, retry: 2 });
  assert.deepEqual(Object.keys(overlaid.provider.a.models).sort(), ['m1', 'm2', 'm3']);

  // Invalid map shapes are ignored rather than throwing or leaking aliases.
  assert.deepEqual(mergeOpenCodeConfig({}, { provider: [], providers: 'nope' }), {});
  const scalarProvider = mergeOpenCodeConfig({}, {
    provider: 'not-a-map',
    providers: { b: { baseURL: 'http://b.test/v1', models: { mb: {} } } },
  });
  assert.equal('providers' in scalarProvider, false);
  assert.deepEqual(Object.keys(scalarProvider.provider), ['b']);
});

test('config readers share the merged provider/providers view for unmerged configs', async () => {
  const rawConfig = {
    provider: {
      a: {
        name: 'Alpha Canon',
        baseURL: 'http://alpha-canon.test/v1',
        models: { shared: { name: 'Canon Shared' }, 'only-a': {} },
      },
    },
    providers: {
      a: {
        name: 'Alpha Legacy',
        baseURL: 'http://alpha-legacy.test/v1',
        models: { shared: { name: 'Legacy Shared' }, 'legacy-a': {} },
      },
      b: {
        name: 'Beta',
        baseURL: 'http://beta.test/v1',
        apiKey: 'beta-key',
        models: { 'only-b': { name: 'Beta Model' } },
      },
    },
  };

  const rules = configProviderRules(rawConfig);
  assert.deepEqual([...rules.allowlist.get('a')].sort(), ['legacy-a', 'only-a', 'shared']);
  assert.deepEqual([...rules.allowlist.get('b')], ['only-b']);

  const filtered = applyConfigFilters([
    { id: 'a/only-a', provider: 'a', modelId: 'only-a' },
    { id: 'a/blocked', provider: 'a', modelId: 'blocked' },
    { id: 'b/only-b', provider: 'b', modelId: 'only-b' },
    { id: 'b/blocked', provider: 'b', modelId: 'blocked' },
  ], rawConfig);
  assert.deepEqual(filtered.map((m) => m.id), ['a/only-a', 'b/only-b']);

  const modelsA = modelsFromProviderConfig(rawConfig, 'a');
  assert.equal(modelsA.find((m) => m.id === 'shared')?.name, 'Canon Shared');
  assert.deepEqual(modelsA.map((m) => m.id).sort(), ['legacy-a', 'only-a', 'shared']);
  assert.deepEqual(modelsFromProviderConfig(rawConfig, 'b').map((m) => m.id), ['only-b']);

  const connected = listConnectedProviders({ discovery: { config: rawConfig }, env: {} });
  const entryA = connected.find((p) => p.id === 'a');
  const entryB = connected.find((p) => p.id === 'b');
  assert.equal(entryA?.label, 'Alpha Canon');
  assert.equal(entryA?.baseUrl, 'http://alpha-canon.test/v1');
  assert.equal(entryB?.baseUrl, 'http://beta.test/v1');

  const upstream = await resolveUpstream({
    discovery: { config: rawConfig, auth: {}, modelsCache: {} },
    providerOverride: 'b',
    env: {},
  });
  assert.equal(upstream.providerId, 'b');
  assert.equal(upstream.baseUrl, 'http://beta.test/v1');
  assert.equal(upstream.model, 'only-b');
});

test('mixed provider/providers configs resolve the model-prefixed custom provider and providers-only configs work', async () => {
  const mixedConfig = {
    model: 'b/mb',
    providers: {
      a: { baseURL: 'http://a.test/v1', apiKey: '«FREEPI_SECRET:SECRET_383»', models: { ma: {} } },
    },
    provider: {
      b: { baseURL: 'http://b.test/v1', apiKey: '«FREEPI_SECRET:SECRET_384»', models: { mb: {} } },
    },
  };
  const mixed = await resolveUpstream({
    discovery: { config: mixedConfig, auth: {}, modelsCache: {} },
    env: {},
  });
  assert.equal(mixed.kind, 'custom');
  assert.equal(mixed.providerId, 'b');
  assert.equal(mixed.baseUrl, 'http://b.test/v1');
  assert.equal(mixed.model, 'mb');

  const providersOnly = {
    model: 'a/ma',
    providers: {
      a: { baseURL: 'http://a.test/v1', apiKey: '«FREEPI_SECRET:SECRET_385»', models: { ma: {} } },
    },
  };
  const legacy = await resolveUpstream({
    discovery: { config: providersOnly, auth: {}, modelsCache: {} },
    env: {},
  });
  assert.equal(legacy.kind, 'custom');
  assert.equal(legacy.providerId, 'a');
  assert.equal(legacy.baseUrl, 'http://a.test/v1');
  assert.equal(legacy.model, 'ma');
  assert.deepEqual(listConnectedProviders({ discovery: { config: providersOnly }, env: {} }).map((p) => p.id), ['a']);
});

test('loadOpenCodeConfigs merges global provider and project providers in file order', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'openbridge-provider-merge-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const globalDir = join(home, '.config', 'opencode');
  const projectDir = join(home, 'project');
  await mkdir(globalDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });

  await writeFile(join(globalDir, 'opencode.json'), JSON.stringify({
    provider: {
      shared: { name: 'global', baseURL: 'http://global.test/v1', models: { g: {} } },
    },
  }));
  await writeFile(join(projectDir, 'opencode.json'), JSON.stringify({
    providers: {
      shared: { name: 'project', models: { p: {} } },
      extra: { baseURL: 'http://extra.test/v1', models: { e: {} } },
    },
  }));

  const { config, errors } = loadOpenCodeConfigs({ homedir: home, env: {}, platform: 'linux', cwd: projectDir });
  assert.deepEqual(errors, []);
  assert.equal('providers' in config, false);
  assert.equal(config.provider.shared.name, 'project');
  assert.equal(config.provider.shared.baseURL, 'http://global.test/v1');
  assert.deepEqual(Object.keys(config.provider.shared.models).sort(), ['g', 'p']);
  assert.equal(config.provider.extra.baseURL, 'http://extra.test/v1');
});
