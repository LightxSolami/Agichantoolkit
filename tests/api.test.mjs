import { test } from 'node:test';
import assert from 'node:assert/strict';
import checkHandler from '../api/check.js';
import toolHandler from '../api/tool/[name].js';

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
