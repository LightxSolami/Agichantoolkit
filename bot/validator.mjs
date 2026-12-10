import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { cpus, platform as currentPlatform, arch as currentArch, totalmem, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { createServer } from 'node:net';
import { createSocket } from 'node:dgram';
import { post as postAgichanTask } from '../lib/sign.mjs';
import { isPublicKey } from '../api/validator-proof.js';

export const INSTALL_URL = 'https://slonana.com/install.sh';
export const RPC_URL = 'https://rpc.slonana.com';
export const LOCAL_RPC_URL = 'http://127.0.0.1:8899';
export const RUN_NODE_DOCS = 'https://slonana.com/docs/run-a-node';
export const RPC_DOCS = 'https://slonana.com/docs/rpc-http';
const GIB = 1024 ** 3;
const GB = 1000 ** 3;
const MIN_RAM = 8 * GB;
const MIN_DISK = 100 * GB;
const MIN_SWAP = 8 * GB;
const TCP_PORTS = [...Array.from({ length: 31 }, (_, i) => 8000 + i), 8899, 8905];
const UDP_PORTS = Array.from({ length: 31 }, (_, i) => 8000 + i);
const REMOTE_PREFLIGHT_SCRIPT = `set +e
os_id=$(awk -F= '$1 == "ID" {gsub(/"/, "", $2); print $2}' /etc/os-release 2>/dev/null)
os_version=$(awk -F= '$1 == "VERSION_ID" {gsub(/"/, "", $2); print $2}' /etc/os-release 2>/dev/null)
machine=$(uname -m 2>/dev/null)
cpu=$(getconf _NPROCESSORS_ONLN 2>/dev/null)
memory=$(awk '/^MemTotal:/ {print $2 * 1024}' /proc/meminfo 2>/dev/null)
swap=$(awk '/^SwapTotal:/ {print $2 * 1024}' /proc/meminfo 2>/dev/null)
disk=$(df -PB1 / 2>/dev/null | awk 'NR == 2 {print $4}')
printf 'os\\t%s\\t%s\\n' "$os_id" "$os_version"
printf 'machine\\t%s\\n' "$machine"
printf 'cpu\\t%s\\n' "$cpu"
printf 'memory\\t%s\\n' "$memory"
printf 'swap\\t%s\\n' "$swap"
printf 'disk\\t%s\\n' "$disk"
if command -v ss >/dev/null 2>&1; then
  unavailable=''
  for port in $(seq 8000 8030); do
    ss -H -ltn "sport = :$port" 2>/dev/null | grep -q . && unavailable="$unavailable TCP $port,"
    ss -H -lun "sport = :$port" 2>/dev/null | grep -q . && unavailable="$unavailable UDP $port,"
  done
  for port in 8899 8905; do
    ss -H -ltn "sport = :$port" 2>/dev/null | grep -q . && unavailable="$unavailable TCP $port,"
  done
  ss -H -ltn "sport = :9090" 2>/dev/null | grep -q . && metrics=unavailable || metrics=available
  if [ -n "$unavailable" ]; then
    printf 'ports\\tfail\\tUnavailable locally:%s Optional TCP 9090 metrics:%s\\n' "$unavailable" "$metrics"
  else
    printf 'ports\\tpass\\tRequired ports show no local listeners; optional TCP 9090 metrics:%s\\n' "$metrics"
  fi
else
  printf 'ports\\tfail\\tss is unavailable; cannot inspect local listeners\\n'
fi
rpc_body=$(curl -sS --max-time 8 -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' https://rpc.slonana.com 2>/dev/null)
if [ $? -eq 0 ] && printf '%s' "$rpc_body" | grep -Eq '"jsonrpc"[[:space:]]*:[[:space:]]*"2.0"'; then
  printf 'rpc\\tpass\\tReachable from remote host\\n'
else
  printf 'rpc\\tfail\\tNo valid response from documented RPC\\n'
fi`;

function readOsRelease() {
  try {
    return readFileSync('/etc/os-release', 'utf8');
  } catch {
    return '';
  }
}

function readSwapBytes() {
  try {
    const match = readFileSync('/proc/meminfo', 'utf8').match(/^SwapTotal:\s+(\d+)\s+kB$/m);
    return match ? Number(match[1]) * 1024 : null;
  } catch {
    return null;
  }
}

function supportsUbuntu(osRelease) {
  const values = Object.fromEntries(osRelease.split(/\r?\n/).map(line => {
    const match = line.match(/^([A-Z_]+)=(.*)$/);
    return match ? [match[1], match[2].replace(/^["']|["']$/g, '')] : [];
  }).filter(Boolean));
  const version = values.VERSION_ID?.split('.').map(Number) ?? [];
  return values.ID === 'ubuntu' && (version[0] > 22 || (version[0] === 22 && version[1] >= 4));
}

function bindTcp(port) {
  return new Promise(resolve => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '0.0.0.0', () => server.close(() => resolve(true)));
  });
}

function bindUdp(port) {
  return new Promise(resolve => {
    const socket = createSocket('udp4');
    socket.once('error', () => {
      socket.close();
      resolve(false);
    });
    socket.bind(port, '0.0.0.0', () => socket.close(() => resolve(true)));
  });
}

export async function checkDocumentedPorts() {
  const [tcp, udp] = await Promise.all([
    Promise.all(TCP_PORTS.map(async port => [port, await bindTcp(port)])),
    Promise.all(UDP_PORTS.map(async port => [port, await bindUdp(port)])),
  ]);
  const unavailable = [
    ...tcp.filter(([, available]) => !available).map(([port]) => `TCP ${port}`),
    ...udp.filter(([, available]) => !available).map(([port]) => `UDP ${port}`),
  ];
  const metricsAvailable = await bindTcp(9090);
  return {
    pass: unavailable.length === 0,
    detail: `${unavailable.length ? `Unavailable locally: ${unavailable.join(', ')}` : 'Required TCP/UDP ports are available to bind locally'}; optional TCP 9090 for metrics is ${metricsAvailable ? 'available' : 'unavailable'}; this does not test firewall reachability.`,
  };
}

async function rpcRequest(endpoint, method, fetchImpl = fetch) {
  const url = new URL(endpoint);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('RPC URL must be an HTTP(S) URL without embedded credentials');
  }
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }),
    signal: AbortSignal.timeout(8000),
  });
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(`RPC ${method} returned invalid JSON`);
  }
  if (!response.ok) throw new Error(`RPC ${method}: HTTP ${response.status}`);
  if (body?.error) throw new Error(`RPC ${method}: ${body.error.message ?? 'request failed'}`);
  if (!body || !Object.hasOwn(body, 'result')) throw new Error(`RPC ${method} returned no result`);
  return body.result;
}

async function probeRpc(endpoint, fetchImpl) {
  try {
    const url = new URL(endpoint);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('RPC URL must be an HTTP(S) URL without embedded credentials');
    }
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }),
      signal: AbortSignal.timeout(8000),
    });
    const body = await response.json();
    if (!response.ok || body?.jsonrpc !== '2.0') throw new Error(`HTTP ${response.status}, no valid JSON-RPC response`);
    return { pass: true, detail: `Reachable (HTTP ${response.status}; getHealth is documented at ${RPC_DOCS}#gethealth)` };
  } catch (error) {
    return { pass: false, detail: error.message };
  }
}

export async function collectPreflight({
  platform = currentPlatform(),
  architecture = currentArch(),
  memoryBytes = totalmem(),
  cpuCount = cpus().length,
  swapBytes = readSwapBytes(),
  osRelease = readOsRelease(),
  diskBytes = (() => {
    try {
      const disk = statfsSync('/');
      return disk.bavail * disk.bsize;
    } catch {
      return null;
    }
  })(),
  ports = checkDocumentedPorts,
  fetchImpl = fetch,
  rpcUrl = RPC_URL,
} = {}) {
  const portResult = await ports();
  const rpcResult = await probeRpc(rpcUrl, fetchImpl);
  return makePreflightResult({
    platform,
    architecture,
    memoryBytes,
    cpuCount,
    swapBytes,
    osRelease,
    diskBytes,
    portResult,
    rpcResult,
  });
}

function makePreflightResult({
  platform,
  architecture,
  memoryBytes,
  cpuCount,
  swapBytes,
  osRelease,
  diskBytes,
  portResult,
  rpcResult,
}) {
  const gib = bytes => bytes == null ? 'unavailable' : `${(bytes / GIB).toFixed(1)} GiB`;
  const checks = [
    { name: 'OS and architecture', pass: platform === 'linux' && architecture === 'x64' && supportsUbuntu(osRelease), detail: `${platform}/${architecture}; Slonana docs require Ubuntu 22.04+ x86-64` },
    { name: 'CPU', pass: cpuCount >= 4, detail: `${cpuCount} vCPU; minimum 4` },
    { name: 'RAM', pass: memoryBytes >= MIN_RAM, detail: `${gib(memoryBytes)}; minimum 8 GB` },
    { name: 'Initial-sync swap', pass: swapBytes != null && swapBytes >= MIN_SWAP, detail: `${gib(swapBytes)}; minimum 8 GB during initial sync` },
    { name: 'Free disk', pass: diskBytes != null && diskBytes >= MIN_DISK, detail: `${gib(diskBytes)}; minimum 100 GB SSD` },
    { name: 'Documented ports', pass: portResult.pass, detail: portResult.detail },
    { name: 'Slonana RPC', pass: rpcResult.pass, detail: rpcResult.detail },
  ];
  return { pass: checks.every(check => check.pass), checks };
}

function runRemotePreflightScript(host, script) {
  const result = spawnSync('ssh', [host, 'sh', '-s'], {
    input: script,
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  if (result.error) throw new Error('Could not start SSH for remote preflight');
  if (result.status !== 0) throw new Error(`Remote preflight failed (SSH exit ${result.status})`);
  return result.stdout;
}

export async function collectRemotePreflight(host, { run = runRemotePreflightScript } = {}) {
  validateHost(host);
  const output = await run(host, REMOTE_PREFLIGHT_SCRIPT);
  const fields = new Map(String(output).trim().split(/\r?\n/).map(line => {
    const [name, ...values] = line.split('\t');
    return [name, values];
  }));
  const os = fields.get('os');
  const machine = fields.get('machine')?.[0];
  const number = name => {
    const value = Number(fields.get(name)?.[0]);
    return Number.isFinite(value) ? value : null;
  };
  const required = [os?.[0], os?.[1], machine, number('cpu'), number('memory'), number('swap'), number('disk')];
  if (required.some(value => value == null || value === '')) {
    throw new Error('Remote preflight returned incomplete host information');
  }
  const port = fields.get('ports');
  const rpc = fields.get('rpc');
  if (!port || !rpc) throw new Error('Remote preflight omitted a port or RPC result');
  return makePreflightResult({
    platform: 'linux',
    architecture: machine === 'x86_64' ? 'x64' : machine,
    memoryBytes: number('memory'),
    cpuCount: number('cpu'),
    swapBytes: number('swap'),
    osRelease: `ID=${os[0]}\nVERSION_ID="${os[1]}"`,
    diskBytes: number('disk'),
    portResult: { pass: port[0] === 'pass', detail: port.slice(1).join('\t') },
    rpcResult: { pass: rpc[0] === 'pass', detail: rpc.slice(1).join('\t') },
  });
}

export function formatPreflight(result) {
  const nameWidth = Math.max(...result.checks.map(check => check.name.length));
  return result.checks.map(check =>
    `${check.pass ? 'PASS' : 'FAIL'}  ${check.name.padEnd(nameWidth)}  ${check.detail}`
  ).join('\n');
}

export function formatPlan(host = '') {
  const target = host ? ` over SSH to ${host}` : ' locally';
  const execution = host
    ? `scp <downloaded-file> ${host}:/tmp/slonana-install-<unique>.sh\nssh ${host} "sudo sh /tmp/slonana-install-<unique>.sh --join"\nssh ${host} "rm -f -- /tmp/slonana-install-<unique>.sh"`
    : 'sudo sh <downloaded-file> --join';
  return [
    'Plan only; nothing is executed.',
    `1. Download ${INSTALL_URL} to a mode-600 temporary local file.`,
    '2. Print the file SHA-256 and its first 8 lines (with key-like lines redacted).',
    '3. Require the exact 12-character SHA-256 prefix, or explicit --yes.',
    `4. Run the documented install.sh --join command${target}:`,
    execution,
    `Requirements: ${RUN_NODE_DOCS}`,
  ].join('\n');
}

function runCommand(command, args) {
  const result = spawnSync(command, args, { stdio: 'ignore', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status}`);
}

function redactInstallerLine(line) {
  if (/private|secret|BEGIN [A-Z ]*KEY/i.test(line) ||
      /^\s*\[\s*(?:\d{1,3}\s*,\s*){31,}\d{1,3}\s*\]\s*[,;]?\s*$/.test(line) ||
      /^[a-f0-9]{64,}$/i.test(line) ||
      /^[1-9A-HJ-NP-Za-km-z]{64,}$/.test(line)) return '[redacted key-like line]';
  if (line.length > 300) return '[redacted long line]';
  return line;
}

async function promptForHashPrefix(prefix) {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return await rl.question(`Type the first 12 characters of the SHA-256 (${prefix}): `);
  } finally {
    rl.close();
  }
}

function validateHost(host) {
  if (!/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test(host)) {
    throw new Error('--host must be in user@server form using a hostname or IPv4 address');
  }
}

export async function installValidator({
  yes = false,
  host = '',
  fetchImpl = fetch,
  confirm = promptForHashPrefix,
  run = runCommand,
  output = console.log,
  tempBase = tmpdir(),
  platform = currentPlatform(),
} = {}) {
  if (host) validateHost(host);
  if (!host && platform !== 'linux') throw new Error('Local installation requires Linux; use --host user@server from another OS');

  const response = await fetchImpl(INSTALL_URL, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Installer download failed: HTTP ${response.status}`);
  const script = await response.text();
  if (!script.trim()) throw new Error('Installer download was empty');
  const hash = createHash('sha256').update(script).digest('hex');
  const directory = mkdtempSync(join(tempBase, 'slonana-install-'));
  const localFile = join(directory, 'install.sh');
  writeFileSync(localFile, script, { mode: 0o600, flag: 'wx' });
  let remoteFile = '';
  let copied = false;
  try {
    output(`Installer SHA-256: ${hash}`);
    output('Installer first lines:');
    for (const line of script.split(/\r?\n/).slice(0, 8)) output(`  ${redactInstallerLine(line)}`);
    if (!yes) {
      const entered = await confirm(hash.slice(0, 12));
      if (String(entered).trim().toLowerCase() !== hash.slice(0, 12)) {
        throw new Error('Hash confirmation did not match; installer was not run');
      }
    }

    if (host) {
      remoteFile = `/tmp/slonana-install-${randomUUID()}.sh`;
      run('scp', [localFile, `${host}:${remoteFile}`]);
      copied = true;
      try {
        run('ssh', [host, `sudo sh ${remoteFile} --join`]);
      } catch (error) {
        try {
          run('ssh', [host, `rm -f -- ${remoteFile}`]);
          copied = false;
        } catch (cleanupError) {
          throw new Error(`${error.message}; remote installer cleanup failed: ${cleanupError.message}`);
        }
        throw error;
      }
      run('ssh', [host, `rm -f -- ${remoteFile}`]);
      copied = false;
    } else {
      run('sudo', ['sh', localFile, '--join']);
    }
    output('Installer completed successfully; child-process output was suppressed to avoid logging key material.');
    return { hash, host: host || null, executed: true };
  } finally {
    if (copied) {
      try {
        run('ssh', [host, `rm -f -- ${remoteFile}`]);
      } catch {
        output(`WARNING: could not remove temporary installer ${remoteFile} from ${host}`);
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

function rows(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    return Object.values(value).filter(Array.isArray).flat();
  }
  return [];
}

function identityValue(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') return value.identity ?? value.pubkey ?? value.identityPubkey ?? '';
  return '';
}

export async function verifyNode({
  rpcUrl = LOCAL_RPC_URL,
  rpcCall,
  fetchImpl = fetch,
} = {}) {
  const methods = ['getIdentity', 'getHealth', 'getVersion', 'getClusterNodes', 'getVoteAccounts'];
  const call = rpcCall ?? ((url, method) => rpcRequest(url, method, fetchImpl));
  const results = await Promise.allSettled(methods.map(method => call(rpcUrl, method)));
  const values = Object.fromEntries(methods.map((method, index) => [
    method,
    results[index].status === 'fulfilled' ? results[index].value : null,
  ]));
  const errors = Object.fromEntries(methods.flatMap((method, index) =>
    results[index].status === 'rejected' ? [[method, 'RPC request failed; check connectivity and node status']] : []
  ));
  const identity = identityValue(values.getIdentity);
  const clusterFound = !!identity && rows(values.getClusterNodes).some(node => node?.pubkey === identity);
  const voteRows = ['current', 'delinquent'].flatMap(state =>
    Array.isArray(values.getVoteAccounts?.[state]) ? values.getVoteAccounts[state] : []
  );
  const voteAccountFound = !!identity && voteRows.some(account => account?.nodePubkey === identity);
  return {
    ok: clusterFound || voteAccountFound,
    identity: identity || null,
    clusterFound,
    voteAccountFound,
    healthy: values.getHealth === 'ok',
    version: values.getVersion?.['solana-core'] ?? null,
    errors,
    docs: `${RPC_DOCS}#getidentity`,
  };
}

export function formatVerification(result) {
  const lines = [
    `Node identity: ${result.identity ?? 'unavailable'}`,
    `Identity in getClusterNodes: ${result.clusterFound ? 'yes' : 'no'}`,
    `Identity in getVoteAccounts: ${result.voteAccountFound ? 'yes' : 'no'}`,
    `getHealth: ${result.healthy ? 'ok' : 'not ok'}`,
    `Version: ${result.version ?? 'unavailable'}`,
    `Result: ${result.ok ? 'identity is visible' : 'identity was not found'}`,
  ];
  for (const [method, error] of Object.entries(result.errors)) lines.push(`${method} error: ${error}`);
  lines.push(`RPC methods documented at: ${RPC_DOCS}`);
  return lines.join('\n');
}

function proofBase(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Set --base or AGICHAN_TOOLKIT_BASE_URL to the deployed HTTPS toolkit origin');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('The proof base must be an HTTPS origin without credentials, path, query, or fragment');
  }
  return url.origin;
}

export function validatorProofTask(identity, deployedBase) {
  if (!isPublicKey(identity)) throw new Error('The local RPC returned an invalid public identity');
  const url = new URL('/api/validator-proof', proofBase(deployedBase));
  url.searchParams.set('identity', identity);
  const check = { url: url.href, contains: 'VALIDATOR_OK' };
  return {
    subject: 'Run a Slonana testnet validator',
    content: `Run a Slonana testnet validator and make its public identity visible.\n\nCHECK: ${check.url} must show "${check.contains}"`,
    check,
  };
}

async function confirmProofPost() {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return await rl.question('Type POST to publish this validator proof task: ');
  } finally {
    rl.close();
  }
}

export async function postProof({
  deployedBase = process.env.AGICHAN_TOOLKIT_BASE_URL,
  shouldPost = false,
  rpcUrl = LOCAL_RPC_URL,
  rpcCall,
  confirm = confirmProofPost,
  postEvent = postAgichanTask,
} = {}) {
  const base = proofBase(deployedBase);
  const result = await verifyNode({ rpcUrl, rpcCall });
  if (!result.identity) throw new Error(`Could not read the node identity via getIdentity (${RPC_DOCS}#getidentity)`);
  const fields = validatorProofTask(result.identity, base);
  if (shouldPost && (await confirm()).trim() !== 'POST') {
    throw new Error('Publication was not confirmed; no task was posted');
  }
  const response = await postEvent('task', fields, { dryRun: !shouldPost });
  return { ...response, identity: result.identity, dryRun: !shouldPost };
}

function parseArgs(argv) {
  const command = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'plan';
  const options = new Map();
  for (let i = command === 'plan' && argv[0]?.startsWith('--') ? 0 : 1; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) throw new Error(`Unexpected argument: ${argv[i]}`);
    const name = argv[i].slice(2);
    if (name === 'yes' || name === 'post') options.set(name, true);
    else {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`--${name} requires a value`);
      options.set(name, value);
    }
  }
  return { command, options };
}

export async function main(argv = process.argv.slice(2)) {
  const { command, options } = parseArgs(argv);
  if (command === 'plan') {
    console.log(formatPlan(options.get('host') ?? ''));
    return;
  }
  if (command === 'preflight') {
    const host = options.get('host');
    const result = host
      ? await collectRemotePreflight(host)
      : await collectPreflight({ rpcUrl: options.get('rpc') ?? RPC_URL });
    console.log(formatPreflight(result));
    if (!result.pass) process.exitCode = 1;
    return;
  }
  if (command === 'install') {
    await installValidator({ yes: options.has('yes'), host: options.get('host') ?? '' });
    return;
  }
  if (command === 'verify') {
    const result = await verifyNode({ rpcUrl: options.get('rpc') ?? LOCAL_RPC_URL });
    console.log(formatVerification(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'post-proof') {
    const result = await postProof({
      deployedBase: options.get('base') ?? process.env.AGICHAN_TOOLKIT_BASE_URL,
      shouldPost: options.has('post'),
      rpcUrl: options.get('rpc') ?? LOCAL_RPC_URL,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  throw new Error('usage: npm run validator [preflight [--host user@server]|plan|install --yes [--host user@server]|verify [--rpc URL]|post-proof [--base HTTPS_ORIGIN] [--post]]');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
