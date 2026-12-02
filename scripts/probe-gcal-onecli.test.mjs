import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { Common } from 'googleapis';
import { probe, diagnosis } from './probe-gcal-onecli.mjs';

const CREATED_ID = 'probe-event-id';
const PAYLOAD = 'provider payload detail';
const config = {
  url: new URL('https://www.googleapis.com/calendar/v3/calendars/test-cal/events'),
  headers: new Headers()
};

/** Calendar API failure as googleapis raises it. @param {number} status */
function apiError(status) {
  const response = Object.assign(new Response(PAYLOAD, { status }), { config, data: PAYLOAD });
  return new Common.GaxiosError(PAYLOAD, config, response);
}

/** Transport failure (TLS, connect) as googleapis raises it; no code when a proxy drops CONNECT. @param {string} [code] */
function transportError(code) {
  return new Common.GaxiosError(PAYLOAD, config, undefined, Object.assign(new Error(PAYLOAD), { code }));
}

/**
 * Mocked Calendar client: the nth list call (1-based) in `failLists` rejects with `listError()`.
 * @param {{failLists?: number[], listError?: () => Error, deleteError?: Error}} [options]
 */
function mockGcal({ failLists = [], listError = () => apiError(401), deleteError = undefined } = {}) {
  const calls = { list: 0, delete: [] };
  const created = [];
  return {
    calls,
    events: {
      list: async () => {
        calls.list += 1;
        if (failLists.includes(calls.list)) throw listError();
        return { data: { items: created } };
      },
      insert: async ({ requestBody }) => {
        created.push({ id: CREATED_ID, ...requestBody });
        return { data: { id: CREATED_ID } };
      },
      delete: async ({ eventId }) => {
        calls.delete.push(eventId);
        if (deleteError) throw deleteError;
      }
    }
  };
}

describe('probe-gcal-onecli probe', () => {
  it('deletes the exact created event after a successful probe', async () => {
    const gcal = mockGcal();
    assert.deepEqual(await probe(gcal, 'test-cal'), { ok: true, cleanedUp: true });
    assert.deepEqual(gcal.calls.delete, [CREATED_ID]);
  });

  it('still deletes the exact created event when the verifying list fails', async () => {
    const gcal = mockGcal({ failLists: [2] });
    const result = await probe(gcal, 'test-cal');
    assert.deepEqual(result, { ok: false, failedStep: 'verify', status: 401, cleanedUp: true });
    assert.deepEqual(gcal.calls.delete, [CREATED_ID]);
    assert.ok(!JSON.stringify(result).includes(CREATED_ID));
  });

  it('creates nothing and deletes nothing when the first list fails (negative control)', async () => {
    const gcal = mockGcal({ failLists: [1] });
    assert.deepEqual(await probe(gcal, 'test-cal'), { ok: false, failedStep: 'list', status: 401 });
    assert.deepEqual(gcal.calls.delete, []);
  });

  it('reports a cleanup failure without exposing the event ID', async () => {
    const gcal = mockGcal({ deleteError: apiError(500) });
    const result = await probe(gcal, 'test-cal');
    assert.deepEqual(result, { ok: false, failedStep: 'delete', status: 500, cleanedUp: false });
    assert.deepEqual(gcal.calls.delete, [CREATED_ID]);
  });

  it('reports a transport failure by its error code', async () => {
    const gcal = mockGcal({ failLists: [1], listError: () => transportError('SELF_SIGNED_CERT_IN_CHAIN') });
    assert.deepEqual(await probe(gcal, 'test-cal'), {
      ok: false,
      failedStep: 'list',
      status: 'SELF_SIGNED_CERT_IN_CHAIN'
    });
  });

  it('reports a transport failure with neither status nor code as TRANSPORT', async () => {
    const gcal = mockGcal({ failLists: [1], listError: () => transportError() });
    assert.deepEqual(await probe(gcal, 'test-cal'), { ok: false, failedStep: 'list', status: 'TRANSPORT' });
  });

  it('reports a cleanup transport failure with neither status nor code as TRANSPORT', async () => {
    const gcal = mockGcal({ deleteError: transportError() });
    const result = await probe(gcal, 'test-cal');
    assert.deepEqual(result, { ok: false, failedStep: 'delete', status: 'TRANSPORT', cleanedUp: false });
    assert.deepEqual(gcal.calls.delete, [CREATED_ID]);
  });

  it('rethrows an unexpected error after deleting the exact created event', async () => {
    const bug = new TypeError('unexpected');
    const gcal = mockGcal({ failLists: [2], listError: () => bug });
    await assert.rejects(probe(gcal, 'test-cal'), (error) => error === bug);
    assert.deepEqual(gcal.calls.delete, [CREATED_ID]);
  });

  it('rethrows an unexpected cleanup error', async () => {
    const bug = new TypeError('unexpected');
    const gcal = mockGcal({ deleteError: bug });
    await assert.rejects(probe(gcal, 'test-cal'), (error) => error === bug);
  });

  it('rethrows an unexpected cleanup error after a recognized verify failure', async () => {
    const bug = new TypeError('unexpected');
    const gcal = mockGcal({ failLists: [2], listError: () => apiError(503), deleteError: bug });
    await assert.rejects(probe(gcal, 'test-cal'), (error) => error === bug);
    assert.deepEqual(gcal.calls.delete, [CREATED_ID]);
  });
});

describe('probe-gcal-onecli diagnosis', () => {
  /** @type {{result: {failedStep: string, status?: number|string}, hint: string}[]} */
  const cases = [
    { result: { failedStep: 'list', status: 401 }, hint: 'OneCLI Google Calendar connection' },
    { result: { failedStep: 'create', status: 403 }, hint: 'calendar the connected Google account can edit' },
    { result: { failedStep: 'list', status: 'SELF_SIGNED_CERT_IN_CHAIN' }, hint: 'NODE_EXTRA_CA_CERTS' },
    { result: { failedStep: 'verify' }, hint: 'not listed back' }
  ];
  for (const { result, hint } of cases) {
    it(`gives an actionable line for ${JSON.stringify(result)}`, () => {
      const line = diagnosis(result);
      assert.ok(line.includes(hint), line);
      assert.ok(line.includes('rerun'), line);
      if (result.status !== undefined) assert.ok(line.includes(String(result.status)), line);
      assert.ok(!line.includes(CREATED_ID) && !line.includes(PAYLOAD) && !line.includes('\n'), line);
    });
  }

  /**
   * Run main end to end with no live account: OneCLI mode through a local proxy that answers
   * every CONNECT with `onConnect`, so the first list fails before any request reaches Google.
   * @param {import('node:test').TestContext} context
   * @param {(socket: import('node:net').Socket) => void} onConnect
   */
  async function runMain(context, onConnect) {
    const proxy = net.createServer((socket) => socket.once('data', () => onConnect(socket)));
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', () => resolve(undefined)));
    context.after(() => proxy.close());
    const address = /** @type {import('node:net').AddressInfo} */ (proxy.address());
    const proxyUrl = `http://127.0.0.1:${address.port}`;
    const child = spawn(process.execPath, [fileURLToPath(new URL('./probe-gcal-onecli.mjs', import.meta.url))], {
      env: {
        PATH: process.env.PATH,
        ONECLI_URL: '1',
        ENABLE_OOO: '1',
        CAL: 'secret-test-calendar',
        HTTPS_PROXY: proxyUrl,
        https_proxy: proxyUrl
      }
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const code = await new Promise((resolve) => child.on('close', resolve));
    return { code, stdout, stderr };
  }

  it('main writes the JSON result and a stderr diagnostic for a failed probe', async (context) => {
    const { code, stdout, stderr } = await runMain(context, (socket) =>
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
    );
    assert.equal(code, 1, stderr);
    assert.deepEqual(JSON.parse(stdout), { ok: false, failedStep: 'list', status: 502 });
    assert.equal(stderr, `${diagnosis({ failedStep: 'list', status: 502 })}\n`);
    assert.ok(!stderr.includes('secret-test-calendar'));
  });

  it('main reports a proxy that drops CONNECT as TRANSPORT without dumping the request', async (context) => {
    const { code, stdout, stderr } = await runMain(context, (socket) => socket.destroy());
    assert.equal(code, 1, stderr);
    assert.deepEqual(JSON.parse(stdout), { ok: false, failedStep: 'list', status: 'TRANSPORT' });
    assert.equal(stderr, `${diagnosis({ failedStep: 'list', status: 'TRANSPORT' })}\n`);
  });
});
