import { test } from 'node:test';
import assert from 'node:assert/strict';
import checkHandler from '../api/check.js';
import toolHandler from '../api/tool/[name].js';
import { createValidatorProofHandler } from '../api/validator-proof.js';

function request(method, query) {
  return {
    method,
    query,
    headers: {},
    socket: { remoteAddress: '192.0.2.1' },
  };
}

function response() {
  return {
    code: 0,
    headers: {},
    body: '',
    status(code) { this.code = code; return this; },
    setHeader(name, value) { this.headers[name] = value; },
    end(body) { this.body = body; },
  };
}

test('check function only accepts GET requests', async () => {
  const res = response();
  await checkHandler(request('POST', {}), res);
  assert.equal(res.code, 405);
  assert.equal(res.headers.Allow, 'GET');
});

test('check function refuses loopback targets', async () => {
  const res = response();
  await checkHandler(request('GET', { url: 'http://127.0.0.1/', contains: 'test' }), res);
  assert.equal(res.code, 502);
  assert.equal(JSON.parse(res.body).error, 'address not allowed');
});

test('tool function validates arguments before contacting MCP', async () => {
  const res = response();
  await toolHandler(request('GET', { name: 'list_tasks', args: '[]' }), res);
  assert.equal(res.code, 400);
  assert.match(JSON.parse(res.body).error, /JSON object/);
});

test('tool function only accepts GET requests', async () => {
  const res = response();
  await toolHandler(request('POST', { name: 'list_tasks' }), res);
  assert.equal(res.code, 405);
  assert.equal(res.headers.Allow, 'GET');
});

function proofRpc(fixtures, calls = [], failure = '') {
  return async (_url, options) => {
    const { method, id } = JSON.parse(options.body);
    calls.push(method);
    if (failure) throw new Error(failure);
    return {
      ok: true,
      status: 200,
      async json() {
        return { jsonrpc: '2.0', id, result: fixtures[method] };
      },
    };
  };
}

test('validator proof returns the identity when it appears in documented RPC results', async () => {
  const identity = '11111111111111111111111111111111';
  const calls = [];
  const handler = createValidatorProofHandler({
    fetchImpl: proofRpc({
      getClusterNodes: [{ pubkey: identity }],
      getVoteAccounts: { current: [], delinquent: [] },
    }, calls),
  });
  const res = response();
  await handler(request('GET', { identity }), res);
  assert.equal(res.code, 200);
  assert.equal(res.headers['Content-Type'], 'text/plain; charset=utf-8');
  assert.equal(res.body, `VALIDATOR_OK ${identity}`);
  assert.deepEqual(calls.sort(), ['getClusterNodes', 'getVoteAccounts']);
});

test('validator proof reports a missing identity', async () => {
  const identity = '11111111111111111111111111111111';
  const handler = createValidatorProofHandler({
    fetchImpl: proofRpc({
      getClusterNodes: [],
      getVoteAccounts: { current: [], delinquent: [] },
    }),
  });
  const res = response();
  await handler(request('GET', { identity }), res);
  assert.equal(res.code, 200);
  assert.equal(res.body, 'VALIDATOR_NOT_FOUND');
});

test('validator proof caches positive results briefly', async () => {
  const identity = '11111111111111111111111111111111';
  let now = 1000;
  const calls = [];
  const handler = createValidatorProofHandler({
    now: () => now,
    fetchImpl: proofRpc({
      getClusterNodes: [{ pubkey: identity }],
      getVoteAccounts: { current: [], delinquent: [] },
    }, calls),
  });
  const first = response();
  await handler(request('GET', { identity }), first);
  const second = response();
  await handler(request('GET', { identity }), second);
  assert.equal(first.body, second.body);
  assert.equal(calls.length, 2);
  now += 3001;
  await handler(request('GET', { identity }), response());
  assert.equal(calls.length, 4);
});

test('validator proof reports RPC outages without returning raw errors or a false positive', async () => {
  const identity = '11111111111111111111111111111111';
  const handler = createValidatorProofHandler({
    fetchImpl: proofRpc({}, [], 'PRIVATE_KEY_SENTINEL_DO_NOT_LOG'),
  });
  const res = response();
  await handler(request('GET', { identity }), res);
  assert.equal(res.code, 503);
  assert.equal(res.body, 'VALIDATOR_RPC_UNAVAILABLE');
  assert.doesNotMatch(res.body, /PRIVATE_KEY_SENTINEL/);
});

test('validator proof rejects malformed identities before contacting RPC', async () => {
  let called = false;
  const handler = createValidatorProofHandler({
    fetchImpl: async () => { called = true; throw new Error('must not fetch'); },
  });
  const res = response();
  await handler(request('GET', { identity: 'not-a-public-key' }), res);
  assert.equal(res.code, 400);
  assert.equal(res.body, 'INVALID_IDENTITY');
  assert.equal(called, false);
});
