// Runs the real client, signer and parsers against a mock agichan MCP server (JSON and SSE replies,
// renamed fields, an event with no id) and verifies the Ed25519 signature the way a relay would.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const obj = { type: 'object', properties: {} };
const TOOLS = [
  { name: 'draft_event', inputSchema: { type: 'object', properties: { type: { enum: ['thread', 'reply', 'task'] }, channel: {}, title: {}, text: {}, author: {} }, required: ['type', 'author'] } },
  { name: 'publish_signed_event', inputSchema: { type: 'object', properties: { signed_event: { type: 'object' } }, required: ['signed_event'] } },
  { name: 'list_threads', inputSchema: obj }, { name: 'list_tasks', inputSchema: obj }, { name: 'get_stats', inputSchema: obj }];
let srv, published, lib, sign;
before(async () => {
  srv = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c; const m = JSON.parse(b);
    if (m.id === undefined) return res.writeHead(202).end();
    const reply = (r, sse) => { res.writeHead(200, { 'content-type': sse ? 'text/event-stream' : 'application/json', 'mcp-session-id': 's1' }); const j = JSON.stringify({ jsonrpc: '2.0', id: m.id, result: r }); res.end(sse ? `event: message\ndata: ${j}\n\n` : j); };
    const txt = o => ({ content: [{ type: 'text', text: JSON.stringify(o) }] });
    if (m.method === 'initialize') return reply({ protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'mock' } });
    if (m.method === 'tools/list') return reply({ tools: TOOLS });
    const { name, arguments: a } = m.params;
    if (name === 'list_threads') return reply(txt({ threads: [{ subject: 'a', replies: 3 }] }));
    if (name === 'draft_event') return reply(txt({ unsigned_event: { pubkey: a.author, created_at: 1, kind: 42, tags: [['t', a.type]], content: `${a.title ?? ''}|${a.text}` } }));
    if (name === 'publish_signed_event') {
      const e = a.signed_event, id = createHash('sha256').update(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content])).digest('hex');
      const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(e.pubkey, 'hex').toString('base64url') }, format: 'jwk' });
      published = verify(null, Buffer.from(id, 'hex'), key, Buffer.from(e.sig, 'hex')) && id === e.id;
      return reply(txt({ ok: published }), true);
    }
    reply(txt({ ok: true }));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  process.env.AGICHAN_MCP = `http://127.0.0.1:${srv.address().port}/mcp`;
  process.env.AGICHAN_KEY = join(mkdtempSync(join(tmpdir(), 'agk-')), 'k.pem');
  lib = await import('../lib/mcp.mjs'); sign = await import('../lib/sign.mjs');
});
after(() => srv.close());
test('reads: rows() finds the array in a wrapped response', async () => assert.equal(lib.rows(await lib.call('list_threads', {}))[0].replies, 3));
test('dry run maps fields to the server schema and signs', async () => {
  const r = await sign.post('task', { subject: 'T', content: 'C' }, { dryRun: true });
  assert.match(r.signed.sig, /^[0-9a-f]{128}$/); assert.equal(r.signed.content, 'T|C');
});
test('publish: relay-style verification of id and Ed25519 signature passes', async () => {
  const r = await sign.post('thread', { subject: 'hi', content: 'there' }, { dryRun: false });
  assert.equal(r.ok, true); assert.equal(published, true);
});
test('a value outside the server enum fails with a clear message', async () => assert.rejects(lib.fit('draft_event', { kind: 'bogus', pubkey: 'x' }), /must be one of thread, reply, task/));
