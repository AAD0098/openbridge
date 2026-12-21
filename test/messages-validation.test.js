// test/messages-validation.test.js — issue #140 regressions.
// Malformed /v1/messages bodies are rejected before any upstream call instead
// of surfacing as a 502 or being forwarded to the provider.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { startProxy } from '../src/proxy.js';

const MODEL = 'test-model';

const openaiJson = () =>
  JSON.stringify({
    id: 'chatcmpl-test',
    model: MODEL,
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });

const validBody = () =>
  JSON.stringify({
    model: `claude-code/p1/${MODEL}`,
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
  });

async function startTestProxy(t) {
  const upstream = { calls: 0 };
  const proxy = await startProxy({
    providers: new Map([['p1', { baseUrl: 'http://upstream.test', token: 'tok', compat: 'openai' }]]),
    defaultRoute: { provider: 'p1', modelId: MODEL },
    models: [{ id: `p1/${MODEL}`, provider: 'p1', modelId: MODEL }],
    fetchImpl: async () => {
      upstream.calls += 1;
      return new Response(openaiJson(), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  t.after(() => proxy.close());
  return { proxy, upstream };
}

function request(port, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
      },
      (res) => {
        const parts = [];
        res.on('data', (c) => parts.push(c));
        res.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          resolve({ status: res.statusCode, text, json: () => JSON.parse(text) });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

test('messages rejects malformed bodies with 400 before any upstream call', async (t) => {
  const { proxy, upstream } = await startTestProxy(t);
  const invalidBodies = [
    ['JSON null', 'null'],
    ['top-level array', '[]'],
    ['top-level string', '"x"'],
    ['top-level number', '42'],
    ['top-level boolean', 'true'],
    ['missing messages', '{"model":"requested-model","max_tokens":16}'],
    ['non-array messages', '{"model":"requested-model","max_tokens":16,"messages":"oops"}'],
    ['null message entry', '{"model":"requested-model","max_tokens":16,"messages":[null]}'],
    ['array message entry', '{"model":"requested-model","max_tokens":16,"messages":[[]]}'],
    ['primitive message entry', '{"model":"requested-model","max_tokens":16,"messages":["oops"]}'],
  ];

  for (const [name, body] of invalidBodies) {
    await t.test(name, async () => {
      const res = await request(proxy.port, body);
      assert.equal(res.status, 400);
      const parsed = res.json();
      assert.equal(parsed.type, 'error');
      assert.equal(parsed.error.type, 'invalid_request_error');
      assert.ok(typeof parsed.error.message === 'string' && parsed.error.message.length > 0);
      assert.equal(upstream.calls, 0, 'invalid request must not reach the upstream');
    });
  }

  const valid = await request(proxy.port, validBody());
  assert.equal(valid.status, 200);
  assert.equal(upstream.calls, 1, 'valid request still reaches the upstream');
});