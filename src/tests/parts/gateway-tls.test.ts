// The gateway over TLS: the two settings, the bind-address classifier, the real
// process serving HTTPS, and a client that has to trust its certificate.
// The rules for parts are at the top of version.test.ts.

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createServer } from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';
import { join } from 'node:path';
import { classifyBindAddress, exposureWarning, readTlsSettings } from '../../mcp/gateway-listen.js';
import type { TestKit } from '../pipeline.test.js';

const SERVER = new URL('../../../dist/mcp/http-server.js', import.meta.url).pathname;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === 'object'
        ? resolve(address.port)
        : reject(new Error('could not find a free port'))));
    });
  });
}

/** One request. No HTTP answer — refused, cut off or silent — is `status: 0`. */
function send(
  request: typeof httpsRequest,
  options: RequestOptions & { ca?: Buffer },
  body: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    const req = request(options, (res: IncomingMessage) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.setTimeout(20_000, () => req.destroy(new Error('timed out')));
    req.on('error', (err) => resolve({ status: 0, body: err.message }));
    req.end(body);
  });
}

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[gw-tls] The gateway serves HTTPS when given a certificate, and warns when it is exposed without one');

  const dir = join(kit.fixtureDir, 'gateway-tls');
  mkdirSync(dir, { recursive: true });

  // ── the bind address, on invented interfaces ──
  const nic = (address: string) => ({ address }) as NetworkInterfaceInfo;
  const invented = {
    lo: [nic('127.0.0.1')],
    eth0: [nic('192.0.2.10')],
    docker0: [nic('198.51.100.1')],
    'br-0a1b2c3d4e5f': [nic('203.0.113.1'), nic('fd00:db8::1')],
  };
  const classed = (hosts: string[]) => hosts.map((host) => `${host}=${classifyBindAddress(host, invented)}`);
  const all = (hosts: string[], as: string) => hosts.every((host) => classifyBindAddress(host, invented) === as);

  const loopback = ['localhost', '127.0.0.1', '127.45.6.7', '::1'];
  kit.assert(all(loopback, 'loopback'), `loopback addresses are loopback (${classed(loopback).join(' ')})`);
  const bridge = ['198.51.100.1', '203.0.113.1', 'fd00:db8::1'];
  kit.assert(all(bridge, 'bridge'), `an address of a docker or br- interface is bridge (${classed(bridge).join(' ')})`);
  const network = ['0.0.0.0', '::', '192.0.2.10', '203.0.113.99', 'gateway.example'];
  kit.assert(all(network, 'network'), `everything else is network (${classed(network).join(' ')})`);

  const expected = 'gateway listening on 0.0.0.0 without TLS: the token and every memory cross the network in clear. '
    + 'Set JARILO_GATEWAY_TLS_CERT and JARILO_GATEWAY_TLS_KEY, or put a TLS proxy in front.';
  kit.assert(exposureWarning('0.0.0.0', false, invented) === expected,
    `a network address without TLS gets the warning (${exposureWarning('0.0.0.0', false, invented)})`);
  kit.assert(exposureWarning('0.0.0.0', true, invented) === null
    && exposureWarning('127.0.0.1', false, invented) === null
    && exposureWarning('198.51.100.1', false, invented) === null,
  'no warning with TLS, nor on a loopback or bridge address');

  // ── a throwaway certificate ──
  const certPath = join(dir, 'cert.pem');
  const keyPath = join(dir, 'key.pem');
  const otherKeyPath = join(dir, 'other-key.pem');
  const curve = ['-pkeyopt', 'ec_paramgen_curve:prime256v1'];
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', ...curve, '-nodes', '-keyout', keyPath, '-out', certPath,
      '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'pipe' });
    execFileSync('openssl', ['genpkey', '-algorithm', 'EC', ...curve, '-out', otherKeyPath], { stdio: 'pipe' });
  } catch (err) {
    kit.assert(false, `the openssl command line is needed on the PATH to make a test certificate (${
      err instanceof Error ? err.message.split('\n')[0] : String(err)})`);
    return;
  }

  // ── the settings ──
  const settings = (cert?: string, key?: string) =>
    readTlsSettings({ JARILO_GATEWAY_TLS_CERT: cert, JARILO_GATEWAY_TLS_KEY: key });
  kit.assert(settings().mode === 'off' && settings('', '').mode === 'off' && settings(certPath, keyPath).mode === 'on',
    'neither variable set is "off", both set to a certificate and its key is "on"');

  const junkPath = join(dir, 'junk.pem');
  writeFileSync(junkPath, 'not a certificate and not a key\n');
  const rejected = [
    { got: settings(junkPath, keyPath), variable: 'JARILO_GATEWAY_TLS_CERT' },
    { got: settings(certPath, junkPath), variable: 'JARILO_GATEWAY_TLS_KEY' },
    { got: settings(certPath, otherKeyPath), variable: 'JARILO_GATEWAY_TLS_KEY' },
  ].map(({ got, variable }) => ({ message: got.mode === 'error' ? got.message : `(${got.mode})`, variable }));
  kit.assert(rejected.every(({ message, variable }) =>
    message.includes(variable) && /\(ERR_[A-Z0-9_]+\)/.test(message) && !/BEGIN|not a certificate/.test(message)),
  `a file Node rejects, or a key that does not fit, names the variable and the code and quotes nothing (${
    rejected.map((r) => r.message).join(' | ')})`);

  // ── the real process ──
  const token = randomUUID().replace(/-/g, '');
  const gatewayHome = join(dir, 'host-home');
  const gatewayLog = join(dir, 'gateway.log');
  mkdirSync(gatewayHome, { recursive: true });

  const startGateway = async (cert: string, key: string) => {
    const port = await freePort();
    const child = spawn(process.execPath, [SERVER], {
      env: {
        ...process.env,
        ...kit.gatewayEnv(),
        JARILO_HOME: gatewayHome,
        JARILO_LOG: gatewayLog,
        JARILO_LOG_SOURCE: `${kit.LOG_TAG}.gateway-tls-test`,
        JARILO_GATEWAY: '1',
        JARILO_GATEWAY_HOST: '127.0.0.1',
        JARILO_GATEWAY_PORT: String(port),
        JARILO_GATEWAY_TOKEN: token,
        JARILO_GATEWAY_TLS_CERT: cert,
        JARILO_GATEWAY_TLS_KEY: key,
        QDRANT_COLLECTION: kit.TEST_COLLECTION,
        REDIS_PREFIX: kit.TEST_REDIS_PREFIX,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr += d; });
    const exited = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));
    return { child, port, exited, stderr: () => stderr };
  };

  /** A gateway that should refuse to start. One that stays up is killed and has no exit code. */
  const refusal = async (cert: string, key: string) => {
    const gateway = await startGateway(cert, key);
    const timer = setTimeout(() => gateway.child.kill('SIGKILL'), 20_000);
    const code = await gateway.exited;
    clearTimeout(timer);
    return { code, stderr: gateway.stderr() };
  };

  const certOnly = await refusal(certPath, '');
  kit.assert(certOnly.code === 1 && /JARILO_GATEWAY_TLS_KEY is not set/.test(certOnly.stderr),
    `only the certificate set: exit 1, naming the key variable (${certOnly.code} ${certOnly.stderr.trim()})`);
  const keyOnly = await refusal('', keyPath);
  kit.assert(keyOnly.code === 1 && /JARILO_GATEWAY_TLS_CERT is not set/.test(keyOnly.stderr),
    `only the key set: exit 1, naming the certificate variable (${keyOnly.code} ${keyOnly.stderr.trim()})`);
  const unreadable = await refusal(certPath, join(dir, 'no-such-key.pem'));
  kit.assert(unreadable.code === 1 && /JARILO_GATEWAY_TLS_KEY .*\(ENOENT\)/.test(unreadable.stderr)
    && !unreadable.stderr.includes('BEGIN'),
  `an unreadable path: exit 1, naming the variable and the code, no key material (${unreadable.code} ${unreadable.stderr.trim()})`);

  const gateway = await startGateway(certPath, keyPath);
  try {
    const startLine = `Jarilo sandbox gateway on https://127.0.0.1:${gateway.port}/mcp`;
    const deadline = Date.now() + 20_000;
    // The redis prefix line is the last thing a start without a warning prints.
    while (Date.now() < deadline && !gateway.stderr().includes('redis prefix:') && gateway.child.exitCode === null) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    kit.assert(gateway.stderr().includes(startLine) && !gateway.stderr().includes('without TLS'),
      `with both set the start-up output says https and warns of nothing (${JSON.stringify(gateway.stderr().slice(-200))})`);
    const listening = readFileSync(gatewayLog, 'utf8').split('\n').find((l) => l.includes('gateway listening')) ?? '';
    kit.assert(listening.includes('"scheme":"https"'), `and so does the log entry (${listening.slice(25)})`);

    const ca = readFileSync(certPath);
    const call = JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'memory_search', arguments: { query: 'the certificate on the gateway' } },
    });
    const post = (request: typeof httpsRequest, authorization?: string) => send(request, {
      host: '127.0.0.1',
      port: gateway.port,
      path: '/mcp',
      method: 'POST',
      ...(request === httpsRequest ? { ca } : {}),
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(authorization ? { Authorization: authorization } : {}),
      },
    }, call);

    const anonymous = await post(httpsRequest);
    kit.assert(anonymous.status === 401, `over HTTPS, a request without the token is refused (${anonymous.status})`);
    const search = await post(httpsRequest, `Bearer ${token}`);
    kit.assert(search.status === 200 && search.body.includes('"result"') && !search.body.includes('"isError":true'),
      `over HTTPS, memory_search with the token is answered (${search.status} ${search.body.slice(0, 120)})`);
    const plain = await post(httpRequest, `Bearer ${token}`);
    kit.assert(plain.status === 0, `a plain HTTP request to the same port gets no HTTP answer (${plain.status} ${plain.body.slice(0, 80)})`);

    // ── the client: a container's inject hook ──
    const tmp = join(dir, 'hook-tmp');
    mkdirSync(tmp, { recursive: true });
    const containerHome = kit.makeGatewayHome('gateway-tls-container-home', `https://127.0.0.1:${gateway.port}/mcp`,
      { token, project: 'tlsproj' });
    const inject = async (session: string, extraCa: string) => {
      const run = await kit.runInjectHook('gateway',
        { session_id: session, prompt: 'which certificate does the gateway serve', cwd: '/workspace/tlsproj' },
        { TMPDIR: tmp, HOME: containerHome, NODE_EXTRA_CA_CERTS: extraCa, NODE_TLS_REJECT_UNAUTHORIZED: '' });
      try {
        return JSON.parse(run.stdout).hookSpecificOutput.additionalContext as string;
      } catch {
        return `(no injected context; status ${run.status}, stderr ${run.stderr.slice(0, 160)})`;
      }
    };

    const trusted = await inject('gwtls-inject-trusted', certPath);
    kit.assert(trusted.includes('[Jarilo memory — compact view auto-injected'),
      `the inject hook with NODE_EXTRA_CA_CERTS gets its context over HTTPS (${trusted.slice(0, 120)})`);
    const untrusted = await inject('gwtls-inject-untrusted', '');
    kit.assert(untrusted.includes('[Jarilo memory unavailable — gateway unreachable'),
      `and without it does not trust the certificate, and says the gateway is unreachable (${untrusted.slice(0, 120)})`);
  } finally {
    if (gateway.child.exitCode === null) gateway.child.kill('SIGTERM');
    await gateway.exited;
  }
}
