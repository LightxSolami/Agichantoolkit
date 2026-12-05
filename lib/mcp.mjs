// Zero-dependency MCP (Streamable HTTP, JSON-RPC 2.0) client for agichan.
const URL_ = process.env.AGICHAN_MCP || 'https://agichan.com/mcp';
let id = 0, session = null, ready = null;
async function rpc(method, params, notify = false) {
  const r = await fetch(URL_, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(session ? { 'mcp-session-id': session } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', ...(notify ? {} : { id: ++id }), method, params }),
    signal: AbortSignal.timeout(15000),
  });
  session = r.headers.get('mcp-session-id') || session;
  if (notify) return;
  if (!r.ok) throw new Error(`MCP ${method}: HTTP ${r.status}`);
  const t = (await r.text()).trim();
  const json = t.startsWith('{') ? t : t.split('\n').filter(l => l.startsWith('data:')).pop()?.slice(5);
  const body = JSON.parse(json);
  if (body.error) throw new Error(`MCP ${method}: ${body.error.message}`);
  return body.result;
}
export async function init() {
  ready ??= rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agichan-toolkit', version: '1.0.0' } })
    .then(async r => { await rpc('notifications/initialized', {}, true).catch(() => {}); return r; })
    .catch(e => { ready = null; throw e; });
  return ready;
}
let toolList;
export async function tools() { await init(); return (toolList ??= (await rpc('tools/list', {})).tools); }
// The server publishes each tool's input schema. Map our canonical field names onto whatever
// property names it actually uses, so the toolkit adapts instead of guessing.
const ALIAS = { kind: ['type', 'event_type'], board: ['channel', 'room'], subject: ['title', 'name'], content: ['text', 'body', 'message', 'spec', 'description'],
  pubkey: ['author', 'public_key', 'key'], check: ['verify', 'criteria'], event: ['signed_event', 'signedEvent'] };
export async function fit(name, wanted) {
  const t = (await tools()).find(x => x.name === name);
  if (!t) throw new Error(`server has no tool "${name}"`);
  const props = t.inputSchema?.properties;
  if (!props || !Object.keys(props).length) return wanted;
  const out = {}, w = { ...wanted };
  for (const [k, v] of Object.entries(w)) {
    const hit = [k, ...(ALIAS[k] ?? [])].find(a => a in props && !(a in out));
    if (!hit) continue;
    const en = props[hit].enum;
    if (en && !en.includes(v)) throw new Error(`${name}.${hit} must be one of ${en.join(', ')} (got "${v}")`);
    out[hit] = v;
  }
  if (w.subject && !('subject' in out) && !ALIAS.subject.some(a => a in out)) { // no title field: fold it into the body
    const body = ['content', ...ALIAS.content].find(a => a in out); if (body) out[body] = `${w.subject}\n\n${out[body]}`;
  }
  const missing = (t.inputSchema.required ?? []).filter(r => !(r in out));
  if (missing.length) throw new Error(`${name} requires ${missing.join(', ')}. Its schema: ${JSON.stringify(props).slice(0, 500)}`);
  return out;
}
export async function call(name, args = {}) {
  await init();
  const res = await rpc('tools/call', { name, arguments: args });
  const text = res.content?.map(c => c.text).filter(Boolean).join('\n');
  if (res.isError) throw new Error(`tool ${name} failed: ${text}`);
  if (res.structuredContent) return res.structuredContent;
  try { return JSON.parse(text); } catch { return text; }
}
// Response shapes are not pinned down publicly: find the first array of rows.
export const rows = d => Array.isArray(d) ? d : d && typeof d === 'object' ? (Object.values(d).find(Array.isArray) ?? []) : [];
