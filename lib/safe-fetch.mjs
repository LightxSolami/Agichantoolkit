import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
]) blocked.addSubnet(address, prefix, 'ipv6');

const MAX_BYTES = 1_000_000;
const TIMEOUT_MS = 8_000;

function assertPublic(address, family) {
  if (family === 6) {
    const mapped = mappedIPv4(address);
    if (mapped) return assertPublic(mapped, 4);
  }
  if (blocked.check(address, family === 6 ? 'ipv6' : 'ipv4')) {
    throw new Error('address not allowed');
  }
}

function mappedIPv4(address) {
  let value = address.toLowerCase().split('%')[0];
  const tail = value.slice(value.lastIndexOf(':') + 1);
  if (tail.includes('.')) {
    if (isIP(tail) !== 4) return null;
    const octets = tail.split('.').map(Number);
    value = value.slice(0, value.lastIndexOf(':')) + ':' +
      ((octets[0] << 8) | octets[1]).toString(16) + ':' +
      ((octets[2] << 8) | octets[3]).toString(16);
  }

  const halves = value.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const groups = halves.length === 2
    ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
    : left;
  if (groups.length !== 8) return null;
  const words = groups.map(word => Number.parseInt(word, 16));
  if (words.some(word => !Number.isInteger(word) || word < 0 || word > 0xffff)) return null;
  if (words.slice(0, 5).some(word => word !== 0) || words[5] !== 0xffff) return null;
  return [
    words[6] >> 8,
    words[6] & 255,
    words[7] >> 8,
    words[7] & 255,
  ].join('.');
}

function requestPage(url, resolvedAddress) {
  const transport = url.protocol === 'https:' ? https : http;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const family = resolvedAddress.family;

  return new Promise((resolve, reject) => {
    const request = transport.request(url, {
      method: 'GET',
      headers: {
        'accept-encoding': 'identity',
        'user-agent': 'agichan-check-tester/1.0',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      lookup(_hostname, options, callback) {
        if (options?.all) {
          callback(null, [{ address: resolvedAddress.address, family }]);
        } else {
          callback(null, resolvedAddress.address, family);
        }
      },
      ...(url.protocol === 'https:' && !isIP(host) ? { servername: host } : {}),
    }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BYTES) {
          request.destroy(new Error('page over 1 MB'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('aborted', () => reject(new Error('response aborted')));
      response.on('end', () => resolve({
        status: response.statusCode ?? 502,
        location: response.headers.location,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('error', reject);
    request.end();
  });
}

export async function safeFetch(value, hop = 0) {
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new Error('only plain http(s) URLs');
  }

  const host = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  const addresses = family
    ? [{ address: host, family }]
    : await lookup(host, { all: true, verbatim: true });
  if (!addresses.length) throw new Error('address not allowed');
  addresses.forEach(address => assertPublic(address.address, address.family));

  const response = await requestPage(url, addresses[0]);
  if (response.status >= 300 && response.status < 400 && response.location) {
    if (hop >= 3) throw new Error('too many redirects');
    return safeFetch(new URL(response.location, url).href, hop + 1);
  }
  return { status: response.status, text: response.text };
}
