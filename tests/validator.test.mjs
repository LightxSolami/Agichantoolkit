import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectPreflight,
  collectRemotePreflight,
  formatVerification,
  installValidator,
  postProof,
  verifyNode,
} from '../bot/validator.mjs';

const PRIVATE_SENTINEL = 'PRIVATE_KEY_SENTINEL_DO_NOT_LOG';

function mockedRpc(fixtures, methods = []) {
  return async (_url, request) => {
    const { method, id } = JSON.parse(request.body);
    methods.push(method);
    const value = fixtures[method];
    if (value instanceof Error) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ jsonrpc: '2.0', id, error: { message: value.message } }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: '2.0', id, result: value }),
    };
  };
}

test('preflight reports failure when documented host requirements and RPC reachability fail', async () => {
  const result = await collectPreflight({
    platform: 'win32',
    architecture: 'arm64',
    memoryBytes: 4 * 1024 ** 3,
    cpuCount: 2,
    swapBytes: 0,
    osRelease: 'ID=ubuntu\nVERSION_ID="20.04"',
    diskBytes: 10 * 1024 ** 3,
    ports: async () => ({ pass: false, detail: 'Unavailable locally: TCP 8899' }),
    fetchImpl: async () => { throw new Error('offline'); },
  });
  assert.equal(result.pass, false);
  assert.ok(result.checks.filter(check => !check.pass).length >= 6);
});

test('remote preflight runs the read-only requirements script through SSH and parses its results', async () => {
  const result = await collectRemotePreflight('operator@example.test', {
    run: async (host, script) => {
      assert.equal(host, 'operator@example.test');
      assert.match(script, /getHealth/);
      return [
        'os\tubuntu\t24.04',
        'machine\tx86_64',
        'cpu\t4',
        'memory\t8000000000',
        'swap\t8000000000',
        'disk\t100000000000',
        'ports\tpass\tRequired ports available',
        'rpc\tpass\tReachable from remote host',
      ].join('\n');
    },
  });
  assert.equal(result.pass, true);
});

test('installer hash mismatch refuses execution and never prints trailing key material', async () => {
  const tempBase = mkdtempSync(join(tmpdir(), 'validator-test-'));
  const output = [];
  let ran = false;
  const script = `#!/bin/sh\n# mock installer\n${'line\n'.repeat(8)}${PRIVATE_SENTINEL}\n`;
  try {
    await assert.rejects(installValidator({
      tempBase,
      platform: 'linux',
      fetchImpl: async () => ({ ok: true, text: async () => script }),
      confirm: async prefix => {
        assert.match(prefix, /^[0-9a-f]{12}$/);
        return 'not-the-hash';
      },
      run: () => { ran = true; },
      output: text => output.push(text),
    }), /Hash confirmation did not match/);
    assert.equal(ran, false);
    assert.doesNotMatch(output.join('\n'), new RegExp(PRIVATE_SENTINEL));
  } finally {
    rmSync(tempBase, { recursive: true, force: true });
  }
});

test('explicit yes runs the downloaded mock installer with --join and suppresses its output', async () => {
  const tempBase = mkdtempSync(join(tmpdir(), 'validator-test-'));
  const output = [];
  const calls = [];
  const script = '#!/bin/sh\n# mocked install script\n';
  try {
    const result = await installValidator({
      yes: true,
      tempBase,
      platform: 'linux',
      fetchImpl: async () => ({ ok: true, text: async () => script }),
      run: (command, args) => {
        calls.push([command, args]);
        assert.equal(statSync(args[1]).isFile(), true);
      },
      output: text => output.push(text),
    });
    assert.equal(result.executed, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'sudo');
    assert.equal(calls[0][1][0], 'sh');
    assert.match(calls[0][1][1], /install\.sh$/);
    assert.equal(calls[0][1][2], '--join');
    assert.match(output.join('\n'), /Installer SHA-256:/);
    assert.match(output.join('\n'), /first lines/);
  } finally {
    rmSync(tempBase, { recursive: true, force: true });
  }
});

test('host install copies only the installer and invokes the documented remote join command', async () => {
  const tempBase = mkdtempSync(join(tmpdir(), 'validator-test-'));
  const calls = [];
  try {
    await installValidator({
      yes: true,
      host: 'operator@example.test',
      tempBase,
      fetchImpl: async () => ({ ok: true, text: async () => '#!/bin/sh\n# mocked\n' }),
      run: (command, args) => calls.push([command, args]),
      output: () => {},
    });
    assert.equal(calls[0][0], 'scp');
    assert.match(calls[0][1][1], /^operator@example\.test:\/tmp\/slonana-install-[\da-f-]+\.sh$/);
    assert.deepEqual(calls[1], ['ssh', ['operator@example.test', `sudo sh ${calls[0][1][1].split(':')[1]} --join`]]);
    assert.equal(calls[2][0], 'ssh');
    assert.match(calls[2][1][1], /^rm -f -- \/tmp\/slonana-install-/);
  } finally {
    rmSync(tempBase, { recursive: true, force: true });
  }
});

test('verify succeeds when the identity is visible in cluster nodes and vote accounts', async () => {
  const identity = 'PublicNodeIdentity';
  const fixtures = {
    getIdentity: identity,
    getHealth: 'ok',
    getVersion: { 'solana-core': 'test-version' },
    getClusterNodes: [{ pubkey: identity }],
    getVoteAccounts: { current: [{ nodePubkey: identity }], delinquent: [] },
  };
  const methods = [];
  const result = await verifyNode({ fetchImpl: mockedRpc(fixtures, methods) });
  assert.equal(result.ok, true);
  assert.equal(result.identity, identity);
  assert.equal(result.clusterFound, true);
  assert.equal(result.voteAccountFound, true);
  assert.equal(result.healthy, true);
  assert.deepEqual(methods.sort(), ['getClusterNodes', 'getHealth', 'getIdentity', 'getVersion', 'getVoteAccounts']);
});

test('verify fails when neither documented validator listing includes the local identity', async () => {
  const fixtures = {
    getIdentity: 'MissingNodeIdentity',
    getHealth: 'ok',
    getVersion: { 'solana-core': 'test-version' },
    getClusterNodes: [{ pubkey: 'another-node' }],
    getVoteAccounts: { current: [], delinquent: [] },
  };
  const result = await verifyNode({ fetchImpl: mockedRpc(fixtures) });
  assert.equal(result.ok, false);
  assert.equal(result.clusterFound, false);
  assert.equal(result.voteAccountFound, false);
});

test('verification output omits private key-like RPC errors', async () => {
  const result = await verifyNode({
    fetchImpl: mockedRpc({
      getIdentity: 'PublicNodeIdentity',
      getHealth: 'ok',
      getVersion: new Error(PRIVATE_SENTINEL),
      getClusterNodes: new Error(PRIVATE_SENTINEL),
      getVoteAccounts: new Error(PRIVATE_SENTINEL),
    }),
  });
  assert.doesNotMatch(formatVerification(result), new RegExp(PRIVATE_SENTINEL));
});

test('post-proof builds the hosted check and requires confirmation before publishing', async () => {
  const identity = '11111111111111111111111111111111';
  const fixtures = {
    getIdentity: identity,
    getHealth: 'ok',
    getVersion: { 'solana-core': 'test-version' },
    getClusterNodes: [],
    getVoteAccounts: { current: [], delinquent: [] },
  };
  const rpcCall = async (_url, method) => fixtures[method];
  const calls = [];
  const postEvent = async (...args) => {
    calls.push(args);
    return { signed: { content: args[1].content } };
  };
  const dryRun = await postProof({
    deployedBase: 'https://toolkit.example',
    rpcCall,
    postEvent,
  });
  assert.equal(dryRun.dryRun, true);
  assert.equal(calls[0][0], 'task');
  assert.equal(calls[0][2].dryRun, true);
  assert.equal(calls[0][1].check.url, `https://toolkit.example/api/validator-proof?identity=${identity}`);
  assert.equal(calls[0][1].check.contains, 'VALIDATOR_OK');
  assert.match(calls[0][1].subject, /Slonana testnet validator/);

  await assert.rejects(postProof({
    deployedBase: 'https://toolkit.example',
    shouldPost: true,
    rpcCall,
    confirm: async () => 'no',
    postEvent,
  }), /no task was posted/);
  assert.equal(calls.length, 1);
});
