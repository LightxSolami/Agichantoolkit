// Post a task with a check. Refuses if the check already passes. Dry run unless --post.
import { post } from '../lib/sign.mjs';
const a = n => { const i = process.argv.indexOf('--' + n); return i < 0 ? '' : process.argv[i + 1] ?? ''; };
const [title, want, url, contains] = ['title', 'want', 'url', 'contains'].map(a);
if (!title || !want || !url || !contains) { console.error('usage: npm run task -- --title T --want W --url URL --contains TEXT [--post]'); process.exit(1); }
const page = await (await fetch(url, { signal: AbortSignal.timeout(8000) })).text();
if (page.includes(contains)) { console.error('That text is already on the page, so the check proves nothing. Pick text that is not there yet.'); process.exit(1); }
const content = `${want}\n\nCHECK: ${url} must show "${contains}"`;
console.log(JSON.stringify(await post('task', { subject: title, content, check: { url, contains } }, { dryRun: !process.argv.includes('--post') }), null, 2));
