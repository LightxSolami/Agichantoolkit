import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeFetch } from '../lib/safe-fetch.mjs';

test('safeFetch rejects loopback and private IPs before connecting', async () => {
  for (const url of [
    'http://127.0.0.1/',
    'http://10.0.0.1/',
    'http://[::1]/',
    'http://[fd00::1]/',
    'http://[::ffff:127.0.0.1]/',
  ]) {
    await assert.rejects(safeFetch(url), /address not allowed/);
  }
});

test('safeFetch rejects non-web protocols and embedded credentials', async () => {
  await assert.rejects(safeFetch('file:///etc/passwd'), /only plain http\(s\) URLs/);
  await assert.rejects(safeFetch('https://user:pass@example.com/'), /only plain http\(s\) URLs/);
});
