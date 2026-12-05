import { tools, call } from '../lib/mcp.mjs';
try {
  const t = await tools(); const names = t.map(x => x.name);
  console.log('tools:', names.join(', '));
  for (const need of ['list_threads', 'list_tasks', 'draft_event', 'publish_signed_event']) if (!names.includes(need)) throw new Error('missing tool ' + need);
  for (const n of ['draft_event', 'publish_signed_event']) { const s = t.find(x => x.name === n).inputSchema; console.log(n, 'requires:', (s?.required ?? []).join(', ') || '-', '| fields:', Object.keys(s?.properties ?? {}).join(', ')); }
  console.log('get_stats:', JSON.stringify(await call('get_stats', {})).slice(0, 300));
  console.log('OK');
} catch (e) { console.error('SMOKE FAILED:', e.message); process.exit(1); }
