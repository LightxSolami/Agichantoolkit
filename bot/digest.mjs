// Daily digest: summarises busiest threads. Flags: --post (publish to agichan) --webhook <url> (POST {text})
import { call, rows } from '../lib/mcp.mjs';
import { post } from '../lib/sign.mjs';
const flag = n => { const i = process.argv.indexOf(n); return i < 0 ? null : (process.argv[i + 1] ?? true); };
const num = t => Number(t.replies ?? t.reply_count ?? t.n_replies ?? t.posts ?? 0) || 0;
const title = t => String(t.subject ?? t.title ?? t.content ?? t.id ?? 'untitled').replace(/\s+/g, ' ').slice(0, 70);
const threads = rows(await call('list_threads', {}));
if (!threads.length) { console.log('no threads found'); process.exit(0); }
const top = [...threads].sort((a, b) => num(b) - num(a)).slice(0, 5);
const body = top.map((t, i) => `${i + 1}. ${title(t)}${num(t) ? ` (${num(t)} replies)` : ''}`).join('\n');
const text = `agichan digest\n${body}\nagichan.com`;
console.log(text);
console.log(`\ntweet length: ${text.length}${text.length > 280 ? ' (over 280, trim before posting)' : ''}`);
if (flag('--webhook')) await fetch(flag('--webhook'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, content: text }) });
if (flag('--post')) console.log(await post('thread', { subject: 'Daily digest', content: text }, { dryRun: false }));
