import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  isOneCliMode,
  installProxyDispatcher,
  resetProxyDispatcher,
  getGlobalDispatcher,
  ProxyAgent
} from './proxy.mjs';
import { createClient, listEntries } from './reclaim.mjs';
import { fetchIcalEvents } from './tripit.mjs';

// ── Env helpers ──

/** @param {import('node:net').Server} server */
function tcpPort(server) {
  const address = server.address();
  assert.ok(address && typeof address !== 'string', 'fixture requires a listening TCP server');
  return address.port;
}

const ENV_KEYS = ['ONECLI_URL', 'HTTPS_PROXY', 'https_proxy', 'NODE_EXTRA_CA_CERTS'];

function snapshotEnv() {
  const snap = {};
  for (const k of ENV_KEYS) snap[k] = process.env[k];
  return snap;
}

function restoreEnv(snap) {
  for (const k of ENV_KEYS) {
    if (snap[k] === undefined) delete process.env[k];
    else process.env[k] = snap[k];
  }
}

function clearOneCliEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}

// ── isOneCliMode ──

describe('isOneCliMode', () => {
  let snap;
  beforeEach(() => {
    snap = snapshotEnv();
    clearOneCliEnv();
  });
  afterEach(() => {
    restoreEnv(snap);
  });

  it('is false when ONECLI_URL is unset', () => {
    assert.equal(isOneCliMode(), false);
  });

  it('is true when ONECLI_URL is set', () => {
    process.env.ONECLI_URL = 'http://127.0.0.1:9999';
    assert.equal(isOneCliMode(), true);
  });
});

// ── installProxyDispatcher ──

describe('installProxyDispatcher', () => {
  let snap;
  let previousDispatcher;

  beforeEach(() => {
    snap = snapshotEnv();
    clearOneCliEnv();
    previousDispatcher = getGlobalDispatcher();
  });

  afterEach(() => {
    resetProxyDispatcher(previousDispatcher);
    restoreEnv(snap);
  });

  it('is a no-op when ONECLI_URL is unset (no ProxyAgent installed)', () => {
    const before = getGlobalDispatcher();
    const result = installProxyDispatcher();
    assert.equal(result, null);
    assert.equal(getGlobalDispatcher(), before);
  });

  it('throws an actionable error when ONECLI_URL is set but HTTPS_PROXY is not', () => {
    process.env.ONECLI_URL = 'http://127.0.0.1:9999';
    assert.throws(() => installProxyDispatcher(), /ONECLI_URL is set but HTTPS_PROXY is not.*onecli run/);
  });

  it('installs a ProxyAgent when ONECLI_URL and HTTPS_PROXY are both set', () => {
    process.env.ONECLI_URL = 'http://127.0.0.1:9999';
    process.env.HTTPS_PROXY = 'http://127.0.0.1:8888';
    const agent = installProxyDispatcher();
    assert.ok(agent instanceof ProxyAgent);
    assert.equal(getGlobalDispatcher(), agent);
  });

  it('reads NODE_EXTRA_CA_CERTS into requestTls when the file exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'onecli-ca-'));
    try {
      const caPath = join(dir, 'ca.pem');
      // Minimal PEM-looking blob — ProxyAgent only needs to read the bytes
      writeFileSync(caPath, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n');
      process.env.ONECLI_URL = 'http://127.0.0.1:9999';
      process.env.HTTPS_PROXY = 'http://127.0.0.1:8888';
      process.env.NODE_EXTRA_CA_CERTS = caPath;
      const agent = installProxyDispatcher();
      assert.ok(agent instanceof ProxyAgent);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws when NODE_EXTRA_CA_CERTS points at a missing file', () => {
    process.env.ONECLI_URL = 'http://127.0.0.1:9999';
    process.env.HTTPS_PROXY = 'http://127.0.0.1:8888';
    process.env.NODE_EXTRA_CA_CERTS = '/tmp/definitely-does-not-exist-onecli-ca.pem';
    assert.throws(
      () => installProxyDispatcher(),
      /** @param {Error & { cause?: NodeJS.ErrnoException }} err */
      (err) => {
        assert.match(err.message, /^Failed to read NODE_EXTRA_CA_CERTS \(/);
        assert.match(err.message, /Check that NODE_EXTRA_CA_CERTS points to a readable file\.$/);
        assert.equal(err.cause?.code, 'ENOENT');
        // sync.mjs prints err.message and err.stack; the cause must not add output there.
        assert.doesNotMatch(err.stack, /\[cause\]|\n\s*Caused by/);
        return true;
      }
    );
  });
});

// ── Proxy routing (Reclaim + TripIt via global fetch) ──
//
// Two mock-proxy shapes:
//   1. HTTP forward proxy (absolute-form request-target) — exercises the
//      undici ProxyAgent non-CONNECT path with http:// origins. Useful for
//      asserting placeholder credentials land on the wire without TLS.
//   2. HTTP CONNECT tunnel + https:// origin — production-relevant path
//      for Reclaim/TripIt (both HTTPS); asserts the proxy sees CONNECT
//      and the origin still receives the placeholder Bearer/path token.

describe('proxy routing under OneCLI mode (HTTP forward)', () => {
  let snap;
  let previousDispatcher;
  let installedAgent;
  let originServer;
  let proxyServer;
  let originPort;
  let proxyPort;
  let proxyHits;
  let originHits;

  beforeEach(async () => {
    snap = snapshotEnv();
    clearOneCliEnv();
    previousDispatcher = getGlobalDispatcher();
    proxyHits = [];
    originHits = [];

    originServer = http.createServer((req, res) => {
      originHits.push({
        method: req.method,
        url: req.url,
        host: req.headers.host,
        authorization: req.headers.authorization || null
      });
      if (req.url === '/feed/ical/private/PLACEHOLDER-TOKEN/tripit.ics') {
        res.writeHead(200, { 'Content-Type': 'text/calendar' });
        res.end(
          'BEGIN:VCALENDAR\r\nVERSION:2.0\r\n' +
            'BEGIN:VEVENT\r\nUID:test-1\r\n' +
            'DTSTART;VALUE=DATE:20260307\r\nDTEND;VALUE=DATE:20260310\r\n' +
            'SUMMARY:Proxy Trip\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'
        );
        return;
      }
      if (req.url === '/api/time-window-overrides') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ entries: [], defaultTimezone: 'America/Chicago' }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise((resolve) => originServer.listen(0, '127.0.0.1', resolve));
    originPort = tcpPort(originServer);

    // HTTP forward proxy only (no CONNECT). undici ProxyAgent uses this
    // absolute-form path for plain http:// destinations.
    proxyServer = http.createServer((req, res) => {
      proxyHits.push({ method: req.method, url: req.url, host: req.headers.host });
      const target = new URL(req.url);
      const headers = { ...req.headers, host: target.host };
      const upstream = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: target.pathname + target.search,
          method: req.method,
          headers
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
          upstreamRes.pipe(res);
        }
      );
      upstream.on('error', (err) => {
        res.writeHead(502);
        res.end(err.message);
      });
      req.pipe(upstream);
    });
    await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    proxyPort = tcpPort(proxyServer);

    process.env.ONECLI_URL = 'http://127.0.0.1:9999';
    process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
    installedAgent = installProxyDispatcher();
  });

  afterEach(async () => {
    resetProxyDispatcher(previousDispatcher);
    if (installedAgent?.close) await installedAgent.close();
    restoreEnv(snap);
    await new Promise((resolve) => originServer.close(resolve));
    await new Promise((resolve) => proxyServer.close(resolve));
  });

  it('routes Reclaim-style global fetch through the proxy with a placeholder Bearer', async () => {
    // listEntries hardcodes api.app.reclaim.ai, so we cannot point it at the
    // mock origin without a base-URL seam. createClient + global fetch still
    // exercise the real client headers and undici ProxyAgent path that
    // listEntries uses (same global fetch + Authorization header).
    const client = createClient('PLACEHOLDER-RECLAIM-TOKEN');
    assert.equal(client.headers.Authorization, 'Bearer PLACEHOLDER-RECLAIM-TOKEN');

    const res = await fetch(`http://127.0.0.1:${originPort}/api/time-window-overrides`, { headers: client.headers });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.entries, []);

    assert.ok(proxyHits.length >= 1, 'proxy must have seen the request');
    assert.ok(
      proxyHits.some((h) => h.url.includes('/api/time-window-overrides')),
      `proxy hits: ${JSON.stringify(proxyHits)}`
    );
    assert.equal(originHits.length, 1);
    assert.equal(originHits[0].authorization, 'Bearer PLACEHOLDER-RECLAIM-TOKEN');
  });

  it('routes TripIt iCal fetch through the proxy with a placeholder path token', async () => {
    const icalUrl = `http://127.0.0.1:${originPort}/feed/ical/private/PLACEHOLDER-TOKEN/tripit.ics`;
    const events = await fetchIcalEvents(icalUrl);
    assert.equal(events.length, 1);
    assert.equal(events[0].summary, 'Proxy Trip');

    assert.ok(proxyHits.length >= 1, 'proxy must have seen the iCal request');
    assert.ok(
      proxyHits.some((h) => h.url.includes('/private/PLACEHOLDER-TOKEN/tripit.ics')),
      `proxy hits: ${JSON.stringify(proxyHits)}`
    );
    assert.ok(
      originHits.some((h) => h.url.includes('/private/PLACEHOLDER-TOKEN/tripit.ics')),
      'origin must receive the placeholder path (gateway would rewrite in real use)'
    );
  });

  it('accepts a placeholder RECLAIM_API_TOKEN with no client-side rejection', () => {
    // createClient must not validate token shape — gateway swaps it.
    const client = createClient('onecli-placeholder');
    assert.equal(client.headers.Authorization, 'Bearer onecli-placeholder');
    // listEntries itself only needs a client object; no token regex.
    assert.equal(typeof listEntries, 'function');
  });
});

// Production path: HTTPS destinations tunnel via HTTP CONNECT.
// Generates an ephemeral self-signed cert (SAN=IP:127.0.0.1) and feeds it
// to installProxyDispatcher via NODE_EXTRA_CA_CERTS so requestTls trusts it.
// Skip entirely when openssl is not on PATH (minimal containers).
function opensslAvailable() {
  try {
    execFileSync('openssl', ['version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

const describeHttpsConnect = opensslAvailable() ? describe : describe.skip;

describeHttpsConnect('proxy routing under OneCLI mode (HTTPS CONNECT)', () => {
  let snap;
  let previousDispatcher;
  let installedAgent;
  let originServer;
  let proxyServer;
  let originPort;
  let proxyPort;
  let connectHits;
  let originHits;
  let certDir;

  beforeEach(async () => {
    snap = snapshotEnv();
    clearOneCliEnv();
    previousDispatcher = getGlobalDispatcher();
    connectHits = [];
    originHits = [];

    certDir = mkdtempSync(join(tmpdir(), 'onecli-https-'));
    const keyPath = join(certDir, 'key.pem');
    const certPath = join(certDir, 'cert.pem');
    try {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-keyout',
          keyPath,
          '-out',
          certPath,
          '-days',
          '1',
          '-nodes',
          '-subj',
          '/CN=127.0.0.1',
          '-addext',
          'subjectAltName=IP:127.0.0.1,DNS:localhost'
        ],
        { stdio: 'pipe' }
      );
    } catch (err) {
      const detail = err.stderr?.toString?.() || err.message || String(err);
      throw new Error(`openssl failed to generate test cert: ${detail}`, { cause: err });
    }
    const key = readFileSync(keyPath);
    const cert = readFileSync(certPath);

    originServer = https.createServer({ key, cert }, (req, res) => {
      originHits.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization || null
      });
      if (req.url === '/api/time-window-overrides') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ entries: [], defaultTimezone: 'America/Chicago' }));
        return;
      }
      if (req.url === '/feed/ical/private/PLACEHOLDER-TOKEN/tripit.ics') {
        res.writeHead(200, { 'Content-Type': 'text/calendar' });
        res.end(
          'BEGIN:VCALENDAR\r\nVERSION:2.0\r\n' +
            'BEGIN:VEVENT\r\nUID:https-1\r\n' +
            'DTSTART;VALUE=DATE:20260307\r\nDTEND;VALUE=DATE:20260310\r\n' +
            'SUMMARY:HTTPS Proxy Trip\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise((resolve) => originServer.listen(0, '127.0.0.1', resolve));
    originPort = tcpPort(originServer);

    // CONNECT tunnel: open a raw TCP pipe to the requested host:port.
    proxyServer = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end('CONNECT only in this mock');
    });
    proxyServer.on('connect', (req, clientSocket, head) => {
      connectHits.push({ method: 'CONNECT', url: req.url });
      const [host, portStr] = req.url.split(':');
      const serverSocket = net.connect(Number(portStr), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) serverSocket.write(head);
        serverSocket.pipe(clientSocket);
        clientSocket.pipe(serverSocket);
      });
      serverSocket.on('error', () => clientSocket.end());
      clientSocket.on('error', () => serverSocket.end());
    });
    await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    proxyPort = tcpPort(proxyServer);

    process.env.ONECLI_URL = 'http://127.0.0.1:9999';
    process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
    process.env.NODE_EXTRA_CA_CERTS = certPath;
    installedAgent = installProxyDispatcher();
  });

  afterEach(async () => {
    resetProxyDispatcher(previousDispatcher);
    if (installedAgent?.close) await installedAgent.close();
    restoreEnv(snap);
    await new Promise((resolve) => originServer.close(resolve));
    await new Promise((resolve) => proxyServer.close(resolve));
    rmSync(certDir, { recursive: true, force: true });
  });

  it('tunnels HTTPS Reclaim requests via CONNECT with a placeholder Bearer', async () => {
    const client = createClient('PLACEHOLDER-RECLAIM-TOKEN');
    const res = await fetch(`https://127.0.0.1:${originPort}/api/time-window-overrides`, { headers: client.headers });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { entries: [], defaultTimezone: 'America/Chicago' });

    assert.ok(connectHits.length >= 1, 'proxy must have seen CONNECT');
    assert.ok(
      connectHits.some((h) => h.url === `127.0.0.1:${originPort}`),
      `connect hits: ${JSON.stringify(connectHits)}`
    );
    assert.equal(originHits.length, 1);
    assert.equal(originHits[0].authorization, 'Bearer PLACEHOLDER-RECLAIM-TOKEN');
  });

  it('tunnels HTTPS TripIt iCal fetch via CONNECT with a placeholder path token', async () => {
    const icalUrl = `https://127.0.0.1:${originPort}/feed/ical/private/PLACEHOLDER-TOKEN/tripit.ics`;
    const events = await fetchIcalEvents(icalUrl);
    assert.equal(events.length, 1);
    assert.equal(events[0].summary, 'HTTPS Proxy Trip');

    assert.ok(connectHits.some((h) => h.method === 'CONNECT'));
    assert.ok(originHits.some((h) => h.url.includes('/private/PLACEHOLDER-TOKEN/tripit.ics')));
  });
});

// ── Regression: non-OneCLI path unchanged ──

describe('fetchIcalEvents without ONECLI_URL', () => {
  let snap;

  beforeEach(() => {
    snap = snapshotEnv();
    clearOneCliEnv();
  });

  afterEach(() => {
    restoreEnv(snap);
  });

  it('fetches and parses the feed directly when only HTTPS_PROXY is set', async (t) => {
    const originHits = [];
    let proxyConnections = 0;
    const origin = http.createServer((req, res) => {
      originHits.push({ method: req.method, url: req.url });
      res.writeHead(200, { 'Content-Type': 'text/calendar' });
      res.end(
        'BEGIN:VCALENDAR\r\nVERSION:2.0\r\n' +
          'BEGIN:VEVENT\r\nUID:direct-trip\r\n' +
          'DTSTART;VALUE=DATE:20260307\r\nDTEND;VALUE=DATE:20260310\r\n' +
          'SUMMARY:Direct Trip\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'
      );
    });
    const proxy = http.createServer((_req, res) => {
      res.writeHead(502);
      res.end('Unexpected proxy request');
    });
    proxy.on('connection', () => proxyConnections++);
    proxy.on('connect', (_req, socket) => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));

    for (const server of [origin, proxy]) {
      t.after(() => new Promise((resolve) => server.close(() => resolve(undefined))));
      await once(server.listen(0, '127.0.0.1'), 'listening');
    }

    const previousDispatcher = getGlobalDispatcher();
    t.after(() => resetProxyDispatcher(previousDispatcher));
    process.env.HTTPS_PROXY = `http://127.0.0.1:${tcpPort(proxy)}`;
    const agent = installProxyDispatcher();
    if (agent) t.after(() => agent.close());
    assert.equal(agent, null);

    const path = '/feed/ical/private/direct-token/tripit.ics';
    const events = await fetchIcalEvents(`http://127.0.0.1:${tcpPort(origin)}${path}`);

    assert.deepEqual(originHits, [{ method: 'GET', url: path }]);
    assert.equal(proxyConnections, 0, 'non-OneCLI request must not reach the gateway proxy');
    assert.deepEqual(
      events.map(({ type, uid, summary }) => ({ type, uid, summary })),
      [{ type: 'VEVENT', uid: 'direct-trip', summary: 'Direct Trip' }]
    );
  });
});
