import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { main } from './sync.mjs';
import { ReclaimApiError } from './lib/reclaim.mjs';
import ical from 'node-ical';
import { tripitFeed as tripFeed } from './lib/tripit-feed.fixture.mjs';
import { listOooEvents, createOooEvent, deleteOooEvent } from './lib/google-calendar.mjs';

describe('CLI Node version requirement', () => {
  const cli = fileURLToPath(new URL('sync.mjs', import.meta.url));

  /** @param {string} version */
  function mockNodeVersion(version) {
    return `data:text/javascript,Object.defineProperty(process,'version',{value:${JSON.stringify(version)}})`;
  }

  for (const version of ['v22.23.5', 'v24.23.0', 'v25.9.0', 'v26.0.0-rc.1']) {
    it(`rejects ${version} before loading runtime dependencies`, (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'tripit-node-floor-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const standalone = join(dir, 'sync.mjs');
      copyFileSync(cli, standalone);

      const run = spawnSync(process.execPath, ['--import', mockNodeVersion(version), standalone, '--output=json'], {
        encoding: 'utf8'
      });
      assert.equal(run.status, 1, run.stderr);
      assert.equal(run.stdout, '');
      assert.equal(run.stderr, `Node ${version} is unsupported — install Node >=26.0.0 and retry sync.mjs.\n`);
    });
  }

  it('accepts v26.0.0 and reaches CLI argument validation', () => {
    const run = spawnSync(process.execPath, ['--import', mockNodeVersion('v26.0.0'), cli, 'invalid-mode'], {
      encoding: 'utf8'
    });
    assert.equal(run.status, 1, run.stderr);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /^Unknown mode: invalid-mode\n/);
  });
});

/** @param {import('node:test').TestContext} t */
function fixture(t) {
  const output = [];
  const errors = [];
  t.mock.method(console, 'log', (...args) => output.push(args.join(' ')));
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected network request in orchestration test');
  });
  const failWrite = () =>
    t.mock.fn(async () => {
      throw new Error('Unexpected provider write');
    });
  const dependencies = {
    installProxyDispatcher: t.mock.fn(() => null),
    fetchIcalEvents: t.mock.fn(async () => []),
    listEntries: t.mock.fn(async () => ({ entries: [], defaultTimezone: 'America/Chicago' })),
    clearAllEntries: failWrite(),
    createEntry: failWrite(),
    getPrimaryCalendar: failWrite(),
    getReclaimCalendarId: failWrite(),
    listReclaimEvents: failWrite(),
    setEventPriority: failWrite(),
    listOooEvents: failWrite(),
    createOooEvent: failWrite(),
    deleteOooEvent: failWrite(),
    sendNotification: failWrite()
  };
  return { output, errors, dependencies, read: () => JSON.parse(output.join('\n')) };
}

describe('CLI orchestration outcomes', () => {
  /** @param {import('node:test').TestContext} t */
  function setup(t) {
    const keys = [
      'TRIPIT_ICAL_URL',
      'RECLAIM_API_TOKEN',
      'HOME_TZ',
      'TRIPIT_IGNORE_TRIPS',
      'TRIPIT_IGNORE_KEYWORDS',
      'ONECLI_URL',
      'ENABLE_OOO',
      'GOOGLE_CLIENT_ID',
      'GOOGLE_CLIENT_SECRET',
      'GOOGLE_REFRESH_TOKEN',
      'OOO_GOOGLE_CALENDAR_ID',
      'OOO_RETRY_DELAY_MS'
    ];
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    process.env.TRIPIT_ICAL_URL = 'https://tripit.example.invalid/fixture.ics';
    process.env.RECLAIM_API_TOKEN = 'fixture-only';
    t.after(() => {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    });
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2024-01-01T00:00:00Z') });
  }
  beforeEach(setup);

  /** @type {Array<[string, string, boolean]>} */
  const reclaimMidnightCases = [
    ['America/Chicago', '2024-06-10T04:59:00Z', true],
    ['America/Chicago', '2024-06-10T05:00:00Z', false],
    ['Europe/Brussels', '2024-06-09T21:59:00Z', true],
    ['Europe/Brussels', '2024-06-09T22:00:00Z', false],
    ['invalid-zone', '2024-06-10T00:00:00Z', false]
  ];
  for (const [zone, now, active] of reclaimMidnightCases) {
    it(`notifies only active segments at the home-date boundary ${now} (${zone})`, async (t) => {
      const f = fixture(t);
      t.mock.timers.setTime(new Date(now).getTime());
      let notified = false;
      const expected = active ? ['Europe/Paris', 'Asia/Tokyo'] : ['Asia/Tokyo'];
      const written = [];
      assert.equal(
        await main(['sync', '--output=json'], {
          ...f.dependencies,
          fetchIcalEvents: async () =>
            tripFeed([
              { summary: 'Paris', start: '2024-06-08', end: '2024-06-10', geo: '48.8566;2.3522' },
              { summary: 'Tokyo', start: '2024-06-12', end: '2024-06-14', geo: '35.6762;139.6503' }
            ]),
          listEntries: async () => ({ entries: [], defaultTimezone: zone }),
          clearAllEntries: async () => {},
          createEntry: async (_client, entry) => {
            written.push(entry);
            return { id: 1 };
          },
          sendNotification: async (_previous, newSegments, rawSegments) => {
            notified = true;
            assert.deepEqual(
              rawSegments.map((segment) => segment.timezone),
              expected
            );
            assert.deepEqual(
              newSegments.map((segment) => segment.timezone),
              expected
            );
          }
        }),
        0,
        JSON.stringify(f.read().errors)
      );
      assert.equal(notified, true);
      assert.equal(written.length, expected.length);
      assert.equal(f.read().noChanges, false);
    });
    it(`reconciles Reclaim using home-local midnight at ${now} (${zone})`, async (t) => {
      const f = fixture(t);
      t.mock.timers.setTime(new Date(now).getTime());
      const events = tripFeed([{ summary: 'Paris', start: '2024-06-08', end: '2024-06-10', geo: '48.8566;2.3522' }]);
      assert.equal(
        await main(['sync', '--output=json'], {
          ...f.dependencies,
          fetchIcalEvents: async () => events,
          listEntries: async () => ({
            entries: active
              ? [{ id: 1, startDate: '2024-06-08', endDate: '2024-06-10', timezone: 'Europe/Paris' }]
              : [],
            defaultTimezone: zone
          })
        }),
        0
      );
      assert.equal(f.read().noChanges, true);
      assert.deepEqual(f.read().timezoneChanges, []);
      assert.equal(f.read().segments.length, 1);
      assert.equal(f.dependencies.clearAllEntries.mock.callCount(), 0);
      assert.equal(f.dependencies.createEntry.mock.callCount(), 0);
    });
  }

  it('keeps an ending segment in JSON without rewriting the matching active Reclaim entries', async (t) => {
    const f = fixture(t);
    t.mock.timers.setTime(new Date('2024-06-10T12:00:00Z').getTime());
    const events = tripFeed([
      { summary: 'Paris', start: '2024-06-09', end: '2024-06-10', geo: '48.8566;2.3522' },
      { summary: 'New York', start: '2024-06-10', end: '2024-06-12', geo: '40.7128;-74.0060' }
    ]);
    assert.equal(
      await main(['sync', '--output=json'], {
        ...f.dependencies,
        fetchIcalEvents: async () => events,
        listEntries: async () => ({
          entries: [{ id: 1, startDate: '2024-06-10', endDate: '2024-06-12', timezone: 'America/New_York' }],
          defaultTimezone: 'America/Chicago'
        })
      }),
      0
    );
    assert.equal(f.read().noChanges, true);
    assert.deepEqual(f.read().timezoneChanges, []);
    assert.deepEqual(
      f.read().segments.map(({ from, to, timezone }) => ({ from, to, timezone })),
      [
        { from: '2024-06-09', to: '2024-06-10', timezone: 'Europe/Paris' },
        { from: '2024-06-10', to: '2024-06-12', timezone: 'America/New_York' }
      ]
    );
    assert.equal(f.dependencies.clearAllEntries.mock.callCount(), 0);
    assert.equal(f.dependencies.createEntry.mock.callCount(), 0);
  });

  for (const failSecond of [false, true]) {
    it(`settles adjacent Reclaim creates in order and reports acknowledged writes (failure=${failSecond})`, async (t) => {
      const f = fixture(t);
      const events = tripFeed([
        { summary: 'Paris', start: '2024-06-10', end: '2024-06-12', geo: '48.8566;2.3522' },
        { summary: 'New York', start: '2024-06-12', end: '2024-06-14', geo: '40.7128;-74.0060' }
      ]);
      const completed = [];
      let inFlight = false;
      const status = await main(['sync', '--output=json'], {
        ...f.dependencies,
        fetchIcalEvents: async () => events,
        clearAllEntries: async () => {},
        createEntry: async (client, entry) => {
          assert.ok(client.headers);
          assert.equal(inFlight, false, 'provider rejects a create while its neighbor is unsettled');
          inFlight = true;
          await new Promise((resolve) => setImmediate(resolve));
          if (failSecond && completed.length === 1) throw new Error('Fixture second create refused');
          completed.push(entry);
          inFlight = false;
          return { id: completed.length };
        },
        sendNotification: async () => {}
      });
      assert.equal(status, failSecond ? 1 : 0);
      assert.deepEqual(completed, [
        { startDate: '2024-06-10', endDate: '2024-06-12', timezone: 'Europe/Paris' },
        ...(!failSecond ? [{ startDate: '2024-06-12', endDate: '2024-06-14', timezone: 'America/New_York' }] : [])
      ]);
      assert.equal(f.read().timezoneChanges.length, completed.length);
      assert.equal(f.read().noChanges, false);
      assert.deepEqual(f.read().errors, failSecond ? ['Fixture second create refused'] : []);
    });
  }

  /** @type {Array<[string, string, boolean]>} */
  const midnightCases = [
    ['America/Chicago', '2024-06-10T04:59:00Z', true],
    ['America/Chicago', '2024-06-10T05:00:00Z', false],
    ['Europe/Brussels', '2024-06-09T22:00:00Z', false]
  ];
  for (const [zone, now, stillActive] of midnightCases) {
    it(`does not recreate an expired OOO at ${now} (${zone})`, async (t) => {
      const f = fixture(t);
      t.mock.timers.setTime(new Date(now).getTime());
      process.env.GOOGLE_CLIENT_ID = 'fixture-client';
      process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret';
      process.env.GOOGLE_REFRESH_TOKEN = 'fixture-refresh';
      const events = tripFeed([{ summary: 'One night', start: '2024-06-09', end: '2024-06-10' }]);
      assert.equal(
        await main(['sync', '--output=json'], {
          ...f.dependencies,
          fetchIcalEvents: async () => events,
          listEntries: async () => ({ entries: [], defaultTimezone: zone }),
          getPrimaryCalendar: async () => ({ calendarId: 1, googleCalendarId: 'fixture@example.invalid' }),
          listOooEvents: async () =>
            stillActive
              ? [{ id: 'existing', summary: '[TripIt OOO] One night', startDate: '2024-06-09', endDate: '2024-06-10' }]
              : [],
          listReclaimEvents: async () => [{ eventId: 8, title: '[TripIt OOO] One night', priority: 'P2' }]
        }),
        0
      );
      assert.equal(f.read().noChanges, true);
      assert.deepEqual(f.read().ooo, {
        created: 0,
        deleted: 0,
        setToP2: 0,
        prioritySet: 0,
        createdNames: [],
        deletedNames: []
      });
      assert.equal(f.dependencies.createOooEvent.mock.callCount(), 0);
      assert.equal(f.dependencies.deleteOooEvent.mock.callCount(), 0);
    });
  }

  it('reports priority-only OOO changes as a real change with both counter names', async (t) => {
    const f = fixture(t);
    process.env.GOOGLE_CLIENT_ID = 'fixture-client';
    process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret';
    process.env.GOOGLE_REFRESH_TOKEN = 'fixture-refresh';
    const setPriority = t.mock.fn(async () => {});
    const notify = t.mock.fn(async () => {});
    assert.equal(
      await main(['sync', '--output=json'], {
        ...f.dependencies,
        fetchIcalEvents: async () => tripFeed([{ summary: 'Conference', start: '2024-06-10', end: '2024-06-12' }]),
        getPrimaryCalendar: async () => ({ calendarId: 1, googleCalendarId: 'fixture@example.invalid' }),
        listOooEvents: async () => [
          { id: 'existing', summary: '[TripIt OOO] Conference', startDate: '2024-06-10', endDate: '2024-06-12' }
        ],
        listReclaimEvents: async () => [{ eventId: 8, title: '[TripIt OOO] Conference', priority: 'P3' }],
        setEventPriority: setPriority,
        sendNotification: notify
      }),
      0
    );
    assert.equal(f.read().noChanges, false);
    assert.equal(f.read().shouldReport, true);
    assert.deepEqual(f.read().ooo, {
      created: 0,
      deleted: 0,
      setToP2: 1,
      prioritySet: 1,
      createdNames: [],
      deletedNames: []
    });
    assert.equal(setPriority.mock.callCount(), 1);
    assert.equal(notify.mock.callCount(), 1);
  });

  it('imports without parsing arguments, producing output or exiting', () => {
    const imported = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./sync.mjs')"], {
      cwd: fileURLToPath(new URL('.', import.meta.url)),
      env: { ...process.env, TRIPIT_ICAL_URL: '', RECLAIM_API_TOKEN: '' },
      encoding: 'utf8',
      timeout: 10000
    });
    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(imported.stdout, '');
    assert.equal(imported.stderr, '');
  });

  for (const args of [['unknown'], ['--output=xml']]) {
    it(`returns an actionable usage error for ${args.join(' ')}`, async (t) => {
      const f = fixture(t);
      assert.equal(await main(args, f.dependencies), 1);
      assert.equal(f.output.length, 0);
      assert.match(f.errors.join('\n'), /Usage:|Supported:/);
      assert.equal(f.dependencies.fetchIcalEvents.mock.callCount(), 0);
    });
  }

  for (const missing of ['TRIPIT_ICAL_URL', 'RECLAIM_API_TOKEN']) {
    it(`returns JSON errors for missing ${missing} and restores logging`, async (t) => {
      const f = fixture(t);
      const log = console.log;
      delete process.env[missing];
      assert.equal(await main(['sync', '--output=json'], f.dependencies), 1);
      assert.equal(f.read().shouldReport, true);
      assert.deepEqual(f.read().errors, [`Missing ${missing} environment variable`]);
      assert.match(f.errors.join('\n'), new RegExp(missing));
      assert.equal(console.log, log);
      assert.equal(f.dependencies.fetchIcalEvents.mock.callCount(), 0);
    });
  }

  it('reports overlapping trips even without calendar writes', async (t) => {
    const f = fixture(t);
    const events = tripFeed([
      { summary: 'Conference', start: '2024-06-08', end: '2024-06-11', geo: '48.8566;2.3522' },
      { summary: 'Client visit', start: '2024-06-09', end: '2024-06-10', geo: '40.7128;-74.0060' }
    ]);
    assert.equal(
      await main(['dry-run', '--output=json'], { ...f.dependencies, fetchIcalEvents: async () => events }),
      0
    );
    const result = f.read();
    assert.equal(result.noChanges, true);
    assert.equal(result.conflicts.length, 1);
    assert.equal(result.shouldReport, true);
  });

  it('reports a no-change sync without writes or notifications', async (t) => {
    const f = fixture(t);
    const args = ['sync', '--output=json'];
    assert.equal(await main(args, f.dependencies), 0);
    assert.deepEqual(args, ['sync', '--output=json']);
    assert.deepEqual(f.read(), {
      mode: 'sync',
      noChanges: true,
      shouldReport: false,
      homeTimezone: 'America/Chicago',
      timezoneChanges: [],
      segments: [],
      ooo: null,
      conflicts: [],
      errors: []
    });
    assert.equal(f.dependencies.clearAllEntries.mock.callCount(), 0);
    assert.equal(f.dependencies.sendNotification.mock.callCount(), 0);
    assert.deepEqual(f.errors, []);
  });

  it('flushes JSON and returns failure when executed with missing configuration', () => {
    const executed = spawnSync(process.execPath, ['sync.mjs', 'sync', '--output=json'], {
      cwd: fileURLToPath(new URL('.', import.meta.url)),
      env: { ...process.env, TRIPIT_ICAL_URL: '', RECLAIM_API_TOKEN: '' },
      encoding: 'utf8',
      timeout: 10000
    });
    assert.equal(executed.status, 1);
    assert.deepEqual(JSON.parse(executed.stdout).errors, ['Missing TRIPIT_ICAL_URL environment variable']);
    assert.match(executed.stderr, /Missing TRIPIT_ICAL_URL/);
  });

  it('executes through a symlink instead of silently exiting successfully', (t) => {
    const temporary = mkdtempSync(join(tmpdir(), 'sync-entrypoint-'));
    t.after(() => rmSync(temporary, { recursive: true, force: true }));
    const entry = join(temporary, 'sync.mjs');
    symlinkSync(fileURLToPath(new URL('./sync.mjs', import.meta.url)), entry);
    const executed = spawnSync(process.execPath, [entry, 'sync', '--output=json'], {
      env: { ...process.env, TRIPIT_ICAL_URL: '', RECLAIM_API_TOKEN: '' },
      encoding: 'utf8',
      timeout: 10000
    });
    assert.equal(executed.status, 1);
    assert.deepEqual(JSON.parse(executed.stdout).errors, ['Missing TRIPIT_ICAL_URL environment variable']);
    assert.match(executed.stderr, /Missing TRIPIT_ICAL_URL/);
  });

  it('writes the desired timezone segments and reports their actual dates', async (t) => {
    const f = fixture(t);
    const events = Object.values(
      ical.sync.parseICS(
        [
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'BEGIN:VEVENT',
          'UID:fixture-paris',
          'DTSTAMP:20240101T000000Z',
          'SUMMARY:Paris trip',
          'LOCATION:Paris',
          'GEO:48.8566;2.3522',
          'DTSTART;VALUE=DATE:20240110',
          'DTEND;VALUE=DATE:20240112',
          'END:VEVENT',
          'END:VCALENDAR'
        ].join('\r\n')
      )
    ).filter((event) => event.type === 'VEVENT');
    /** @type {typeof import('./lib/reclaim.mjs').createEntry} */
    const creationOutcome = async () => ({});
    const create = t.mock.fn(creationOutcome);
    const clear = t.mock.fn(async () => {});
    const notify = t.mock.fn(async () => {});
    assert.equal(
      await main(['sync', '--output=json'], {
        ...f.dependencies,
        fetchIcalEvents: async () => events,
        clearAllEntries: clear,
        createEntry: create,
        sendNotification: notify
      }),
      0
    );
    assert.equal(f.read().noChanges, false);
    assert.deepEqual(f.read().timezoneChanges, [
      { action: 'create', timezone: 'Europe/Paris', from: '2024-01-10', to: '2024-01-12' }
    ]);
    assert.deepEqual(create.mock.calls[0].arguments[1], {
      startDate: '2024-01-10',
      endDate: '2024-01-12',
      timezone: 'Europe/Paris'
    });
    assert.equal(clear.mock.callCount(), 1);
    assert.equal(create.mock.callCount(), 1);
    assert.equal(notify.mock.callCount(), 1);
  });

  it('clears stale overrides and notifies once with the actual changes', async (t) => {
    const f = fixture(t);
    const previous = [{ id: 7, startDate: '2024-01-10', endDate: '2024-01-12', timezone: 'Europe/Paris' }];
    /** @type {typeof import('./lib/reclaim.mjs').clearAllEntries} */
    const clearOutcome = async () => {};
    const clear = t.mock.fn(clearOutcome);
    /** @type {typeof import('./lib/notify.mjs').sendNotification} */
    const notificationOutcome = async () => {};
    const notify = t.mock.fn(notificationOutcome);
    assert.equal(
      await main(['sync', '--output=json'], {
        ...f.dependencies,
        listEntries: async () => ({ entries: previous, defaultTimezone: 'America/Chicago' }),
        clearAllEntries: clear,
        sendNotification: notify
      }),
      0
    );
    const result = f.read();
    assert.equal(result.noChanges, false);
    assert.deepEqual(result.timezoneChanges, [
      { action: 'delete', timezone: 'Europe/Paris', from: '2024-01-10', to: '2024-01-12' }
    ]);
    assert.equal(clear.mock.callCount(), 1);
    assert.deepEqual(clear.mock.calls[0].arguments[1], previous);
    assert.equal(notify.mock.callCount(), 1);
    assert.deepEqual(notify.mock.calls[0].arguments.slice(0, 2), [previous, []]);
    assert.equal(f.dependencies.createEntry.mock.callCount(), 0);
  });

  it('defaults to dry-run and never writes even when overrides differ', async (t) => {
    const f = fixture(t);
    assert.equal(
      await main(['--output=json'], {
        ...f.dependencies,
        listEntries: async () => ({
          entries: [{ startDate: '2024-01-10', endDate: '2024-01-12', timezone: 'Europe/Paris' }],
          defaultTimezone: 'America/Chicago'
        })
      }),
      0
    );
    assert.equal(f.read().mode, 'dry-run');
    assert.equal(f.dependencies.clearAllEntries.mock.callCount(), 0);
    assert.equal(f.dependencies.sendNotification.mock.callCount(), 0);
  });

  for (const failed of ['fetchIcalEvents', 'listEntries']) {
    it(`returns a JSON failure when ${failed} rejects and restores logging`, async (t) => {
      const f = fixture(t);
      const log = console.log;
      assert.equal(
        await main(['sync', '--output=json'], {
          ...f.dependencies,
          [failed]: async () => {
            throw new Error('Fixture provider unavailable');
          }
        }),
        1
      );
      assert.equal(f.read().shouldReport, true);
      assert.deepEqual(f.read().errors, ['Fixture provider unavailable']);
      assert.match(f.errors.join('\n'), /FATAL ERROR: Fixture provider unavailable/);
      assert.equal(console.log, log);
      assert.equal(f.dependencies.clearAllEntries.mock.callCount(), 0);
    });
  }

  for (const failed of ['listReclaimEvents', 'setEventPriority']) {
    for (const expected of [false, true]) {
      it(`propagates programming faults and warns only for known provider failures: ${failed}/${expected}`, async (t) => {
        const f = fixture(t);
        process.env.GOOGLE_CLIENT_ID = 'fixture-client';
        process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret';
        process.env.GOOGLE_REFRESH_TOKEN = 'fixture-refresh';
        const events = Object.values(
          ical.sync.parseICS(
            [
              'BEGIN:VCALENDAR',
              'VERSION:2.0',
              'BEGIN:VEVENT',
              'UID:fixture-conference',
              'DTSTAMP:20240101T000000Z',
              'SUMMARY:Conference',
              'DTSTART;VALUE=DATE:20240110',
              'DTEND;VALUE=DATE:20240112',
              'END:VEVENT',
              'END:VCALENDAR'
            ].join('\r\n')
          )
        ).filter((event) => event.type === 'VEVENT');
        const error = expected
          ? new ReclaimApiError('Fixture provider unavailable; retry.')
          : new TypeError('Fixture programming fault');
        const status = await main(['sync', '--output=json'], {
          ...f.dependencies,
          fetchIcalEvents: async () => events,
          getPrimaryCalendar: async () => ({ calendarId: 1, googleCalendarId: 'fixture@example.invalid' }),
          listOooEvents: async () => [
            { id: 'existing-event', summary: '[TripIt OOO] Conference', startDate: '2024-01-10', endDate: '2024-01-12' }
          ],
          listReclaimEvents: async () => [
            { eventId: 'existing-event', title: '[TripIt OOO] Conference', priority: 'P3' }
          ],
          setEventPriority: async () => {},
          [failed]: async () => {
            throw error;
          }
        });
        assert.equal(status, expected ? 0 : 1);
        const expectedProviderMessage =
          failed === 'listReclaimEvents'
            ? 'Could not list Reclaim events for priority update: Fixture provider unavailable; retry.'
            : 'Failed to set priority for "[TripIt OOO] Conference": Fixture provider unavailable; retry.';
        assert.deepEqual(f.read().errors, expected ? [expectedProviderMessage] : ['Fixture programming fault']);
        assert.equal(f.dependencies.createOooEvent.mock.callCount(), 0);
        assert.equal(f.dependencies.deleteOooEvent.mock.callCount(), 0);
      });
    }
  }

  it('retries classified Reclaim priority transport failures once', async (t) => {
    const f = fixture(t);
    process.env.GOOGLE_CLIENT_ID = 'fixture-client';
    process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret';
    process.env.GOOGLE_REFRESH_TOKEN = 'fixture-refresh';
    const events = tripFeed([{ summary: 'Conference', start: '2024-01-10', end: '2024-01-12' }]);
    const transportFailure = () =>
      Object.assign(new ReclaimApiError('Fixture priority connection failed; retry.'), { retryable: true });
    let listAttempts = 0;
    const list = t.mock.fn(async () => {
      listAttempts++;
      if (listAttempts === 1) throw transportFailure();
      return [{ eventId: 'existing-event', title: '[TripIt OOO] Conference', priority: 'P3' }];
    });
    let priorityAttempts = 0;
    const setPriority = t.mock.fn(async () => {
      priorityAttempts++;
      if (priorityAttempts === 1) throw transportFailure();
    });

    const status = await main(['sync', '--output=json'], {
      ...f.dependencies,
      fetchIcalEvents: async () => events,
      getPrimaryCalendar: async () => ({ calendarId: 1, googleCalendarId: 'fixture@example.invalid' }),
      listOooEvents: async () => [
        {
          id: 'existing-event',
          summary: '[TripIt OOO] Conference',
          startDate: '2024-01-10',
          endDate: '2024-01-12'
        }
      ],
      listReclaimEvents: list,
      setEventPriority: setPriority,
      sendNotification: async () => {}
    });
    assert.equal(status, 0, JSON.stringify({ result: f.read(), stderr: f.errors }));

    assert.equal(list.mock.callCount(), 2);
    assert.equal(setPriority.mock.callCount(), 2);
    assert.deepEqual(f.read().errors, []);
    assert.equal(f.read().ooo.prioritySet, 1);
  });

  it('syncs OOO changes, sets priority and sends the completed outcome', async (t) => {
    const f = fixture(t);
    process.env.GOOGLE_CLIENT_ID = 'fixture-client';
    process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret';
    process.env.GOOGLE_REFRESH_TOKEN = 'fixture-refresh';
    const events = Object.values(
      ical.sync.parseICS(
        [
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'BEGIN:VEVENT',
          'UID:fixture-conference',
          'DTSTAMP:20240101T000000Z',
          'SUMMARY:Conference',
          'DTSTART;VALUE=DATE:20240110',
          'DTEND;VALUE=DATE:20240112',
          'END:VEVENT',
          'END:VCALENDAR'
        ].join('\r\n')
      )
    ).filter((event) => event.type === 'VEVENT');
    /** @type {typeof import('./lib/google-calendar.mjs').createOooEvent} */
    const creationOutcome = async () => 'new-event';
    /** @type {typeof import('./lib/google-calendar.mjs').deleteOooEvent} */
    const deletionOutcome = async () => {};
    const create = t.mock.fn(creationOutcome);
    const remove = t.mock.fn(deletionOutcome);
    const priority = t.mock.fn(async () => {});
    /** @type {typeof import('./lib/notify.mjs').sendNotification} */
    const notificationOutcome = async () => {};
    const notify = t.mock.fn(notificationOutcome);
    assert.equal(
      await main(['sync', '--output=json'], {
        ...f.dependencies,
        fetchIcalEvents: async () => events,
        getPrimaryCalendar: async () => ({ calendarId: 1, googleCalendarId: 'fixture@example.invalid' }),
        listOooEvents: async () => [
          { id: 'old-event', summary: '[TripIt OOO] Old trip', startDate: '2024-01-02', endDate: '2024-01-03' }
        ],
        createOooEvent: create,
        deleteOooEvent: remove,
        listReclaimEvents: async () => [{ eventId: 8, title: '[TripIt OOO] Conference', priority: 'P3' }],
        setEventPriority: priority,
        sendNotification: notify
      }),
      0
    );
    const result = f.read();
    assert.deepEqual(result.ooo, {
      created: 1,
      deleted: 1,
      setToP2: 1,
      prioritySet: 1,
      createdNames: ['Conference'],
      deletedNames: ['Old trip']
    });
    assert.equal(result.noChanges, false);
    assert.deepEqual(create.mock.calls[0].arguments[2], {
      summary: 'Conference',
      startDate: '2024-01-10',
      endDate: '2024-01-12',
      timeZone: 'America/Chicago'
    });
    assert.equal(remove.mock.calls[0].arguments[2], 'old-event');
    assert.deepEqual(priority.mock.calls[0].arguments.slice(1), [1, 8, 'P2']);
    assert.deepEqual(notify.mock.calls[0].arguments[3], {
      created: 1,
      deleted: 1,
      prioritySet: 1,
      createdNames: ['Conference'],
      deletedNames: ['Old trip']
    });
  });

  it('reconciles a dedicated calendar create-before-delete and uses its Reclaim ID', async (t) => {
    const f = fixture(t);
    process.env.GOOGLE_CLIENT_ID = 'fixture-client';
    process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret';
    process.env.GOOGLE_REFRESH_TOKEN = 'fixture-refresh';
    process.env.OOO_GOOGLE_CALENDAR_ID = 'dedicated@example.invalid';
    const order = [];
    const listOoo = t.mock.fn(async (_gcal, calendarId) => {
      if (calendarId === 'dedicated@example.invalid') {
        return [
          {
            id: 'dedicated-old',
            summary: '[TripIt OOO] Old trip',
            startDate: '2024-01-02',
            endDate: '2024-01-03'
          }
        ];
      }
      return [
        {
          id: 'primary-copy',
          summary: '[TripIt OOO] Conference',
          startDate: '2024-01-10',
          endDate: '2024-01-12'
        }
      ];
    });
    const create = t.mock.fn(async (_gcal, calendarId, event) => {
      order.push(`create:${calendarId}:${event.summary}`);
      return 'dedicated-copy';
    });
    const remove = t.mock.fn(async (_gcal, calendarId, eventId) => {
      order.push(`delete:${calendarId}:${eventId}`);
    });
    let reclaimCalendarId;
    const listReclaim = t.mock.fn(async (...args) => {
      reclaimCalendarId = args[1];
      return [{ eventId: 'dedicated-copy', title: '[TripIt OOO] Conference', priority: 'P2' }];
    });

    assert.equal(
      await main(['sync', '--output=json'], {
        ...f.dependencies,
        fetchIcalEvents: async () => tripFeed([{ summary: 'Conference', start: '2024-01-10', end: '2024-01-12' }]),
        getPrimaryCalendar: async () => ({ calendarId: 1, googleCalendarId: 'primary@example.invalid' }),
        getReclaimCalendarId: async () => 2,
        listOooEvents: listOoo,
        createOooEvent: create,
        deleteOooEvent: remove,
        listReclaimEvents: listReclaim,
        sendNotification: async () => {}
      }),
      0
    );

    assert.deepEqual(order, [
      'create:dedicated@example.invalid:Conference',
      'delete:dedicated@example.invalid:dedicated-old',
      'delete:primary@example.invalid:primary-copy'
    ]);
    assert.deepEqual(
      listOoo.mock.calls.map((call) => call.arguments.slice(1)),
      [
        ['dedicated@example.invalid', 'America/Chicago', true, '2024-01-01T00:00:00.000Z'],
        ['primary@example.invalid', 'America/Chicago']
      ]
    );
    assert.equal(create.mock.calls[0].arguments[2].dedicated, true);
    assert.equal(reclaimCalendarId, 2);
    assert.deepEqual(f.read().ooo, {
      created: 1,
      deleted: 2,
      setToP2: 0,
      prioritySet: 0,
      createdNames: ['Conference'],
      deletedNames: ['Old trip', 'Conference']
    });
  });

  it('preserves same-title trip intervals and removes owned primary copies', async (t) => {
    const f = fixture(t);
    process.env.GOOGLE_CLIENT_ID = 'fixture-client';
    process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret';
    process.env.GOOGLE_REFRESH_TOKEN = 'fixture-refresh';
    process.env.OOO_GOOGLE_CALENDAR_ID = 'dedicated@example.invalid';
    const order = [];
    const remove = t.mock.fn(async (_gcal, calendarId, eventId) => {
      order.push(`delete:${calendarId}:${eventId}`);
    });

    assert.equal(
      await main(['sync', '--output=json'], {
        ...f.dependencies,
        fetchIcalEvents: async () =>
          tripFeed([
            { summary: 'Conference', start: '2024-01-10', end: '2024-01-12' },
            { summary: 'Conference', start: '2024-02-10', end: '2024-02-12' }
          ]),
        getPrimaryCalendar: async () => ({ calendarId: 1, googleCalendarId: 'primary@example.invalid' }),
        getReclaimCalendarId: async () => 2,
        listOooEvents: async (_gcal, calendarId) =>
          calendarId === 'dedicated@example.invalid'
            ? [
                {
                  id: 'dedicated-january',
                  summary: '[TripIt OOO] Conference',
                  startDate: '2024-01-10',
                  endDate: '2024-01-12',
                  startAt: '2024-01-10T06:00:00.000Z',
                  endAt: '2024-01-12T06:00:00.000Z'
                }
              ]
            : [
                {
                  id: 'primary-january',
                  summary: '[TripIt OOO] Conference',
                  startDate: '2024-01-10',
                  endDate: '2024-01-12'
                },
                {
                  id: 'primary-february',
                  summary: '[TripIt OOO] Conference',
                  startDate: '2024-02-10',
                  endDate: '2024-02-12'
                },
                {
                  id: 'primary-unmatched',
                  summary: '[TripIt OOO] Conference',
                  startDate: '2024-03-10',
                  endDate: '2024-03-12'
                }
              ],
        createOooEvent: async (_gcal, calendarId, event) => {
          order.push(`create:${calendarId}:${event.startAt}`);
          return 'dedicated-february';
        },
        deleteOooEvent: remove,
        listReclaimEvents: async () => [
          { eventId: 'dedicated-january', title: '[TripIt OOO] Conference', priority: 'P2' },
          { eventId: 'dedicated-february', title: '[TripIt OOO] Conference', priority: 'P2' }
        ],
        sendNotification: async () => {}
      }),
      0
    );

    assert.deepEqual(order, [
      'create:dedicated@example.invalid:2024-02-10T06:00:00.000Z',
      'delete:primary@example.invalid:primary-january',
      'delete:primary@example.invalid:primary-february',
      'delete:primary@example.invalid:primary-unmatched'
    ]);
    assert.deepEqual(
      remove.mock.calls.map((call) => call.arguments[2]),
      ['primary-january', 'primary-february', 'primary-unmatched']
    );
    assert.deepEqual(f.read().ooo.createdNames, ['Conference']);
  });

  it('retries priority when only one of two same-title events is initially visible', async (t) => {
    const f = fixture(t);
    process.env.GOOGLE_CLIENT_ID = 'fixture-client';
    process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret';
    process.env.GOOGLE_REFRESH_TOKEN = 'fixture-refresh';
    process.env.OOO_GOOGLE_CALENDAR_ID = 'dedicated@example.invalid';
    process.env.OOO_RETRY_DELAY_MS = '1';
    let reclaimLists = 0;
    const listReclaim = t.mock.fn(async () =>
      ++reclaimLists === 1
        ? [{ eventId: 'dedicated-january', title: '[TripIt OOO] Conference', priority: 'P2' }]
        : [
            { eventId: 'dedicated-january', title: '[TripIt OOO] Conference', priority: 'P2' },
            { eventId: 'dedicated-february', title: '[TripIt OOO] Conference', priority: 'P3' }
          ]
    );
    const priority = t.mock.fn(async () => {});

    assert.equal(
      await main(['sync', '--output=json'], {
        ...f.dependencies,
        fetchIcalEvents: async () =>
          tripFeed([
            { summary: 'Conference', start: '2024-01-10', end: '2024-01-12' },
            { summary: 'Conference', start: '2024-02-10', end: '2024-02-12' }
          ]),
        getPrimaryCalendar: async () => ({ calendarId: 1, googleCalendarId: 'primary@example.invalid' }),
        getReclaimCalendarId: async () => 2,
        listOooEvents: async (_gcal, calendarId) =>
          calendarId === 'dedicated@example.invalid'
            ? [
                {
                  id: 'dedicated-january',
                  summary: '[TripIt OOO] Conference',
                  startDate: '2024-01-10',
                  endDate: '2024-01-12',
                  startAt: '2024-01-10T06:00:00.000Z',
                  endAt: '2024-01-12T06:00:00.000Z'
                }
              ]
            : [],
        createOooEvent: async () => 'dedicated-february',
        listReclaimEvents: listReclaim,
        setEventPriority: priority,
        sendNotification: async () => {}
      }),
      0
    );

    assert.equal(listReclaim.mock.callCount(), 2);
    assert.deepEqual(priority.mock.calls[0].arguments.slice(1), [2, 'dedicated-february', 'P2']);
    assert.equal(f.read().ooo.prioritySet, 1);
  });

  it('removes an obsolete primary block after its date-corrected dedicated copy exists', async (t) => {
    const f = fixture(t);
    process.env.GOOGLE_CLIENT_ID = 'fixture-client';
    process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret';
    process.env.GOOGLE_REFRESH_TOKEN = 'fixture-refresh';
    process.env.OOO_GOOGLE_CALENDAR_ID = 'dedicated@example.invalid';
    const create = t.mock.fn(async () => 'unexpected');
    const remove = t.mock.fn(async () => {});

    assert.equal(
      await main(['sync', '--output=json'], {
        ...f.dependencies,
        fetchIcalEvents: async () => tripFeed([{ summary: 'Conference', start: '2024-01-10', end: '2024-01-12' }]),
        getPrimaryCalendar: async () => ({ calendarId: 1, googleCalendarId: 'primary@example.invalid' }),
        getReclaimCalendarId: async () => 2,
        listOooEvents: async (_gcal, calendarId) =>
          calendarId === 'dedicated@example.invalid'
            ? [
                {
                  id: 'dedicated-current',
                  summary: '[TripIt OOO] Conference',
                  startDate: '2024-01-10',
                  endDate: '2024-01-12',
                  startAt: '2024-01-10T06:00:00.000Z',
                  endAt: '2024-01-12T06:00:00.000Z'
                }
              ]
            : [
                {
                  id: 'primary-obsolete',
                  summary: '[TripIt OOO] Conference',
                  startDate: '2024-01-09',
                  endDate: '2024-01-11'
                }
              ],
        createOooEvent: create,
        deleteOooEvent: remove,
        listReclaimEvents: async () => [
          { eventId: 'dedicated-current', title: '[TripIt OOO] Conference', priority: 'P2' }
        ],
        sendNotification: async () => {}
      }),
      0
    );

    assert.equal(create.mock.callCount(), 0);
    assert.deepEqual(remove.mock.calls[0].arguments.slice(1), ['primary@example.invalid', 'primary-obsolete']);
  });

  it('does not delete dedicated or primary events when dedicated creation fails', async (t) => {
    const f = fixture(t);
    process.env.GOOGLE_CLIENT_ID = 'fixture-client';
    process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret';
    process.env.GOOGLE_REFRESH_TOKEN = 'fixture-refresh';
    process.env.OOO_GOOGLE_CALENDAR_ID = 'dedicated@example.invalid';
    const remove = t.mock.fn(async () => {});

    assert.equal(
      await main(['sync', '--output=json'], {
        ...f.dependencies,
        fetchIcalEvents: async () => tripFeed([{ summary: 'Conference', start: '2024-01-10', end: '2024-01-12' }]),
        getPrimaryCalendar: async () => ({ calendarId: 1, googleCalendarId: 'primary@example.invalid' }),
        getReclaimCalendarId: async () => 2,
        listOooEvents: async (_gcal, calendarId) =>
          calendarId === 'dedicated@example.invalid'
            ? [
                {
                  id: 'dedicated-old',
                  summary: '[TripIt OOO] Old trip',
                  startDate: '2024-01-02',
                  endDate: '2024-01-03'
                }
              ]
            : [
                {
                  id: 'primary-copy',
                  summary: '[TripIt OOO] Conference',
                  startDate: '2024-01-10',
                  endDate: '2024-01-12'
                }
              ],
        createOooEvent: async () => {
          throw new Error('Fixture dedicated create failed');
        },
        deleteOooEvent: remove
      }),
      1
    );

    assert.deepEqual(f.read().errors, ['Fixture dedicated create failed']);
    assert.equal(remove.mock.callCount(), 0);
  });

  it('keeps a connected dedicated calendar ID out of text-mode output', async (t) => {
    const f = fixture(t);
    process.env.GOOGLE_CLIENT_ID = 'fixture-client';
    process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret';
    process.env.GOOGLE_REFRESH_TOKEN = 'fixture-refresh';
    const privateCalendarId = 'PRIVATE_CALENDAR_ID_SENTINEL@example.invalid';
    process.env.OOO_GOOGLE_CALENDAR_ID = privateCalendarId;
    const listOoo = t.mock.fn(async (_gcal, calendarId) =>
      calendarId === privateCalendarId
        ? [
            {
              id: 'dedicated-current',
              summary: '[TripIt OOO] Conference',
              startDate: '2024-01-10',
              endDate: '2024-01-12',
              startAt: '2024-01-10T06:00:00.000Z',
              endAt: '2024-01-12T06:00:00.000Z'
            }
          ]
        : []
    );

    assert.equal(
      await main(['sync'], {
        ...f.dependencies,
        fetchIcalEvents: async () => tripFeed([{ summary: 'Conference', start: '2024-01-10', end: '2024-01-12' }]),
        getPrimaryCalendar: async () => ({ calendarId: 1, googleCalendarId: 'primary@example.invalid' }),
        getReclaimCalendarId: async () => 2,
        listOooEvents: listOoo,
        listReclaimEvents: async () => [
          { eventId: 'dedicated-current', title: '[TripIt OOO] Conference', priority: 'P2' }
        ],
        sendNotification: async () => {}
      }),
      0
    );

    assert.deepEqual(listOoo.mock.calls[0].arguments.slice(1), [
      privateCalendarId,
      'America/Chicago',
      true,
      '2024-01-01T00:00:00.000Z'
    ]);
    assert.equal(f.output.join('\n').includes(privateCalendarId), false);
    assert.equal(f.errors.join('\n').includes(privateCalendarId), false);
  });

  it('leaves primary copies intact when the dedicated calendar is unresolved in Reclaim', async (t) => {
    const f = fixture(t);
    process.env.GOOGLE_CLIENT_ID = 'fixture-client';
    process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret';
    process.env.GOOGLE_REFRESH_TOKEN = 'fixture-refresh';
    const privateCalendarId = 'PRIVATE_CALENDAR_ID_SENTINEL@example.invalid';
    process.env.OOO_GOOGLE_CALENDAR_ID = privateCalendarId;
    let resolvedGoogleCalendarId;
    const resolve = t.mock.fn(async (...args) => {
      resolvedGoogleCalendarId = args[1];
      return null;
    });

    assert.equal(
      await main(['sync', '--output=json'], {
        ...f.dependencies,
        fetchIcalEvents: async () => tripFeed([{ summary: 'Conference', start: '2024-01-10', end: '2024-01-12' }]),
        getPrimaryCalendar: async () => ({ calendarId: 1, googleCalendarId: 'primary@example.invalid' }),
        getReclaimCalendarId: resolve
      }),
      0
    );

    assert.equal(resolvedGoogleCalendarId, privateCalendarId);
    assert.equal(f.dependencies.listOooEvents.mock.callCount(), 0);
    assert.equal(f.dependencies.createOooEvent.mock.callCount(), 0);
    assert.equal(f.dependencies.deleteOooEvent.mock.callCount(), 0);
    const result = f.read();
    assert.equal(result.shouldReport, true);
    assert.deepEqual(result.errors, ['Dedicated Google Calendar is not connected in Reclaim; connect it and retry.']);
    assert.equal(f.output.join('\n').includes(privateCalendarId), false);
    assert.equal(f.errors.join('\n').includes(privateCalendarId), false);
    assert.equal(
      result.errors.some((error) => error.includes(privateCalendarId)),
      false
    );
    assert.deepEqual(result.ooo, {
      created: 0,
      deleted: 0,
      setToP2: 0,
      prioritySet: 0,
      createdNames: [],
      deletedNames: []
    });
  });

  /** @type {import('./lib/tripit-feed.fixture.mjs').FixtureTrip} */
  const londonTrip = {
    summary: 'London',
    start: '2026-06-10',
    end: '2026-06-16',
    tripId: '100',
    flights: [
      {
        summary: 'AA1 ORD to LHR',
        departs: '2026-06-10T23:00:00Z',
        departure: '6:00 PM CDT',
        arrival: '8:05 AM BST',
        arrive: 'London (LHR)'
      },
      {
        summary: 'BA2 LHR to ORD',
        departs: '2026-06-15T15:00:00Z',
        departure: '4:00 PM BST',
        arrival: '6:30 PM CDT',
        arrive: 'Chicago (ORD)'
      }
    ]
  };
  /** @type {import('./lib/tripit-feed.fixture.mjs').FixtureTrip} */
  const driveTrip = { summary: 'Drive', start: '2026-06-20', end: '2026-06-22', tripId: '300' };

  /**
   * In-memory Google Calendar behind the real calendar helpers. Like Google, it lists
   * events that end after `timeMin` and renders each time with its zone's offset.
   * @param {Array<{id: string, calendarId: string, summary: string, start: {dateTime: string, timeZone?: string}, end: {dateTime: string, timeZone?: string}}>} events
   */
  function googleCalendar(events) {
    const render = ({ dateTime, timeZone = 'America/Chicago' }) => {
      const ms = Date.parse(dateTime);
      const local = new Date(ms).toLocaleString('sv-SE', { timeZone }).replace(' ', 'T');
      const offset = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
        .formatToParts(ms)
        .find((part) => part.type === 'timeZoneName')
        .value.replace('GMT', '');
      return { dateTime: `${local}${offset || '+00:00'}`, timeZone };
    };
    let created = 0;
    const gcal = {
      events: {
        list: async ({ calendarId, timeMin }) => ({
          data: {
            items: events
              .filter((e) => e.calendarId === calendarId && Date.parse(e.end.dateTime) > Date.parse(timeMin))
              .map((e) => ({ id: e.id, summary: e.summary, start: render(e.start), end: render(e.end) }))
          }
        }),
        insert: async ({ calendarId, requestBody }) => {
          const id = `created-${++created}`;
          events.push({ id, calendarId, ...requestBody });
          return { data: { id } };
        },
        delete: async ({ eventId }) => {
          events.splice(
            events.findIndex((e) => e.id === eventId),
            1
          );
        }
      }
    };
    /** @type {any} */
    const client = gcal;
    return {
      listOooEvents: (_gcal, calendarId, timeZone, dedicated, timeMin) =>
        listOooEvents(client, calendarId, timeZone, dedicated, timeMin),
      createOooEvent: (_gcal, calendarId, opts) => createOooEvent(client, calendarId, opts),
      deleteOooEvent: (_gcal, calendarId, eventId) => deleteOooEvent(client, calendarId, eventId)
    };
  }

  function useDedicatedCalendar() {
    process.env.GOOGLE_CLIENT_ID = 'fixture-client';
    process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret';
    process.env.GOOGLE_REFRESH_TOKEN = 'fixture-refresh';
    process.env.OOO_GOOGLE_CALENDAR_ID = 'dedicated@example.invalid';
    process.env.OOO_RETRY_DELAY_MS = '1';
  }

  it('migrates to flight-bounded blocks once, then a rerun mutates nothing', async (t) => {
    t.mock.timers.setTime(Date.parse('2026-06-01T00:00:00Z'));
    useDedicatedCalendar();
    const events = [
      {
        id: 'legacy-midnight',
        calendarId: 'dedicated@example.invalid',
        summary: '[TripIt OOO] London',
        start: { dateTime: '2026-06-10T05:00:00Z', timeZone: 'America/Chicago' },
        end: { dateTime: '2026-06-15T05:00:00Z', timeZone: 'America/Chicago' }
      }
    ];
    const priorities = new Map();
    const reclaimWindows = [];
    // Reclaim still lists a deleted same-title copy; only intended blocks get P2.
    const listReclaim = async (_client, calendarId, start, end) => {
      reclaimWindows.push([calendarId, start, end]);
      return [
        { eventId: 'deleted-copy', title: '[TripIt OOO] London', priority: 'P3' },
        ...events.map((e) => ({ eventId: e.id, title: e.summary, priority: priorities.get(e.id) || 'P3' }))
      ];
    };
    // Reclaim keeps the timezone overrides the first run writes.
    const entries = [];
    const reclaimEntries = {
      listEntries: async () => ({ entries: [...entries], defaultTimezone: 'America/Chicago' }),
      clearAllEntries: async () => entries.splice(0).length,
      createEntry: async (_client, entry) => {
        entries.push(entry);
      }
    };
    const priorityCalls = [];
    const setPriority = async (_client, calendarId, eventId, priority) => {
      priorityCalls.push([calendarId, eventId, priority]);
      priorities.set(eventId, priority);
    };
    const run = async () => {
      const f = fixture(t);
      assert.equal(
        await main(['sync', '--output=json'], {
          ...f.dependencies,
          ...reclaimEntries,
          fetchIcalEvents: async () => tripFeed([londonTrip, driveTrip]),
          getPrimaryCalendar: async () => ({ calendarId: 1, googleCalendarId: 'primary@example.invalid' }),
          getReclaimCalendarId: async () => 2,
          ...googleCalendar(events),
          listReclaimEvents: listReclaim,
          setEventPriority: setPriority,
          sendNotification: async () => {}
        }),
        0
      );
      return f.read();
    };

    const first = await run();
    assert.deepEqual(first.errors, []);
    assert.deepEqual(first.ooo, {
      created: 2,
      deleted: 1,
      setToP2: 2,
      prioritySet: 2,
      createdNames: ['London', 'Drive'],
      deletedNames: ['London']
    });
    assert.deepEqual(
      events.map(({ id, start, end }) => [id, start, end]),
      [
        [
          'created-1',
          { dateTime: '2026-06-10T20:00:00.000Z', timeZone: 'America/Chicago' },
          { dateTime: '2026-06-16T01:00:00.000Z', timeZone: 'America/Chicago' }
        ],
        [
          'created-2',
          { dateTime: '2026-06-20T05:00:00.000Z', timeZone: 'America/Chicago' },
          { dateTime: '2026-06-22T05:00:00.000Z', timeZone: 'America/Chicago' }
        ]
      ]
    );
    assert.deepEqual(priorityCalls, [
      [2, 'created-1', 'P2'],
      [2, 'created-2', 'P2']
    ]);
    assert.deepEqual(reclaimWindows[0], [2, '2026-06-09', '2026-06-23']);

    const second = await run();
    assert.equal(second.noChanges, true);
    assert.deepEqual(second.ooo, {
      created: 0,
      deleted: 0,
      setToP2: 0,
      prioritySet: 0,
      createdNames: [],
      deletedNames: []
    });
    assert.deepEqual(
      events.map((e) => e.id),
      ['created-1', 'created-2']
    );
    assert.equal(priorityCalls.length, 2);
  });

  it('creates fixed-offset winter boundaries without IANA fields and retains them when they end mid-sync', async (t) => {
    t.mock.timers.setTime(Date.parse('2026-11-01T00:00:00Z'));
    useDedicatedCalendar();
    const events = [];
    const calendar = googleCalendar(events);
    const run = async (advanceTo = null) => {
      const f = fixture(t);
      assert.equal(
        await main(['sync', '--output=json'], {
          ...f.dependencies,
          fetchIcalEvents: async () =>
            tripFeed([
              {
                summary: 'Winter offset only',
                start: '2026-11-10',
                end: '2026-11-11',
                tripId: '104',
                flights: [
                  {
                    summary: 'AA1 QZX to QXZ',
                    departs: '2026-11-10T18:00:00Z',
                    departure: '12:00 PM CST',
                    arrival: '3:30 PM EST',
                    arrive: 'Unknown (QXZ)'
                  }
                ]
              }
            ]),
          clearAllEntries: async () => 0,
          createEntry: async () => {},
          getPrimaryCalendar: async () => {
            if (advanceTo) t.mock.timers.setTime(Date.parse(advanceTo));
            return { calendarId: 1, googleCalendarId: 'primary@example.invalid' };
          },
          getReclaimCalendarId: async () => 2,
          ...calendar,
          listReclaimEvents: async () => events.map((e) => ({ eventId: e.id, title: e.summary, priority: 'P2' })),
          sendNotification: async () => {}
        }),
        0
      );
      const { errors, ooo } = f.read();
      assert.deepEqual(errors, []);
      return ooo;
    };

    assert.equal((await run()).created, 1);
    const [kept] = events;
    assert.deepEqual(kept.start, { dateTime: '2026-11-10T15:00:00.000Z' });
    assert.deepEqual(kept.end, { dateTime: '2026-11-10T22:00:00.000Z' });
    t.mock.timers.setTime(Date.parse('2026-11-10T21:59:59Z'));
    const second = await run('2026-11-10T22:00:01Z');
    assert.equal(second.created, 0);
    assert.equal(second.deleted, 0);
    assert.deepEqual(events, [kept]);
  });

  for (const itinerary of ['outbound only', 'unreadable return', 'ambiguous arrival offset']) {
    const wholeDays = itinerary !== 'outbound only';
    it(`keeps active trip coverage with ${itinerary} and does not churn on repeat sync`, async (t) => {
      t.mock.timers.setTime(Date.parse('2026-06-15T18:00:00Z'));
      useDedicatedCalendar();
      const [outbound, inbound] = londonTrip.flights;
      const flights = [outbound];
      if (itinerary === 'unreadable return') flights.push({ ...inbound, arrive: undefined });
      if (itinerary === 'ambiguous arrival offset') {
        flights.push({ ...inbound, arrival: '6:30 PM CST', arrive: 'Unknown (QXZ)' });
      }
      const events = [
        {
          id: 'whole-days',
          calendarId: 'dedicated@example.invalid',
          summary: '[TripIt OOO] London',
          start: { dateTime: '2026-06-10T05:00:00.000Z', timeZone: 'America/Chicago' },
          end: { dateTime: '2026-06-16T05:00:00.000Z', timeZone: 'America/Chicago' }
        }
      ];
      const calendar = googleCalendar(events);
      const run = async () => {
        const f = fixture(t);
        assert.equal(
          await main(['sync', '--output=json'], {
            ...f.dependencies,
            fetchIcalEvents: async () => tripFeed([{ ...londonTrip, flights }]),
            listEntries: async () => ({
              entries:
                itinerary === 'ambiguous arrival offset'
                  ? []
                  : [{ id: 1, startDate: '2026-06-10', endDate: '2026-06-16', timezone: 'Europe/London' }],
              defaultTimezone: 'America/Chicago'
            }),
            getPrimaryCalendar: async () => ({ calendarId: 1, googleCalendarId: 'primary@example.invalid' }),
            getReclaimCalendarId: async () => 2,
            ...calendar,
            listReclaimEvents: async () => events.map((e) => ({ eventId: e.id, title: e.summary, priority: 'P2' })),
            sendNotification: async () => {}
          }),
          0,
          JSON.stringify(f.read().errors)
        );
        const result = f.read();
        assert.deepEqual(result.errors, []);
        return result.ooo;
      };

      const first = await run();
      assert.equal(events.length, 1);
      assert.equal(events[0].start.dateTime, wholeDays ? '2026-06-10T05:00:00.000Z' : '2026-06-10T20:00:00.000Z');
      assert.equal(events[0].end.dateTime, '2026-06-16T05:00:00.000Z');
      assert.equal(events[0].id, wholeDays ? 'whole-days' : 'created-1');
      assert.equal(first.created, wholeDays ? 0 : 1);
      assert.equal(first.deleted, wholeDays ? 0 : 1);

      const [kept] = events;
      const second = await run();
      assert.equal(second.created, 0);
      assert.equal(second.deleted, 0);
      assert.deepEqual(events, [kept]);
    });
  }

  it('keeps an in-progress driving block through its last day', async (t) => {
    t.mock.timers.setTime(Date.parse('2026-06-21T18:00:00Z'));
    useDedicatedCalendar();
    const f = fixture(t);
    const events = [
      {
        id: 'drive',
        calendarId: 'dedicated@example.invalid',
        summary: '[TripIt OOO] Drive',
        start: { dateTime: '2026-06-20T05:00:00.000Z', timeZone: 'America/Chicago' },
        end: { dateTime: '2026-06-22T05:00:00.000Z', timeZone: 'America/Chicago' }
      }
    ];

    assert.equal(
      await main(['sync', '--output=json'], {
        ...f.dependencies,
        fetchIcalEvents: async () => tripFeed([londonTrip, driveTrip]),
        getPrimaryCalendar: async () => ({ calendarId: 1, googleCalendarId: 'primary@example.invalid' }),
        getReclaimCalendarId: async () => 2,
        ...googleCalendar(events),
        listReclaimEvents: async () => [{ eventId: 'drive', title: '[TripIt OOO] Drive', priority: 'P2' }]
      }),
      0
    );

    assert.equal(f.read().noChanges, true);
    assert.deepEqual(
      events.map((e) => e.id),
      ['drive']
    );
  });

  it('dry-runs the dedicated blocks with the flights that set each boundary', async (t) => {
    t.mock.timers.setTime(Date.parse('2026-06-01T00:00:00Z'));
    useDedicatedCalendar();
    const f = fixture(t);
    const detroitTrip = {
      summary: 'Detroit',
      start: '2026-11-10',
      end: '2026-11-11',
      tripId: '400',
      flights: [
        {
          summary: 'DL1 BNA to DTW',
          departs: '2026-11-10T20:25:00Z',
          departure: '2:25 PM CST',
          arrival: '5:02 PM EST',
          arrive: 'Detroit (DTW)'
        }
      ]
    };

    assert.equal(
      await main(['dry-run'], {
        ...f.dependencies,
        fetchIcalEvents: async () => tripFeed([londonTrip, driveTrip, detroitTrip])
      }),
      0
    );

    const output = f.output.join('\n');
    assert.match(
      output,
      /\[TripIt OOO\] London {2}2026-06-10T20:00:00\.000Z → 2026-06-16T01:00:00\.000Z {2}\(start 3h before AA1 ORD to LHR departs 6:00 PM CDT 2026-06-10; end 90m after BA2 LHR to ORD lands 6:30 PM CDT 2026-06-15\)/
    );
    assert.match(
      output,
      /\[TripIt OOO\] Drive {2}2026-06-20T05:00:00\.000Z → 2026-06-22T05:00:00\.000Z {2}\(whole days: no flights\)/
    );
    assert.match(
      output,
      /\[TripIt OOO\] Detroit {2}2026-11-10T17:25:00\.000Z → 2026-11-10T23:32:00\.000Z {2}\(start 3h before DL1 BNA to DTW departs 2:25 PM CST 2026-11-10; end 90m after DL1 BNA to DTW lands 5:02 PM EST 2026-11-10\)/
    );
  });

  it('keeps primary-calendar OOO on whole home dates even when the trip has flights', async (t) => {
    t.mock.timers.setTime(Date.parse('2026-06-01T00:00:00Z'));
    const f = fixture(t);
    process.env.GOOGLE_CLIENT_ID = 'fixture-client';
    process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret';
    process.env.GOOGLE_REFRESH_TOKEN = 'fixture-refresh';
    const create = t.mock.fn(async () => 'created');
    const priority = t.mock.fn(async () => {});

    assert.equal(
      await main(['sync', '--output=json'], {
        ...f.dependencies,
        fetchIcalEvents: async () => tripFeed([londonTrip]),
        clearAllEntries: async () => 0,
        createEntry: async () => {},
        getPrimaryCalendar: async () => ({ calendarId: 1, googleCalendarId: 'primary@example.invalid' }),
        listOooEvents: async () => [],
        createOooEvent: create,
        listReclaimEvents: async () => [{ eventId: 'by-title', title: '[TripIt OOO] London', priority: 'P3' }],
        setEventPriority: priority,
        sendNotification: async () => {}
      }),
      0
    );

    assert.deepEqual(create.mock.calls[0].arguments.slice(1), [
      'primary@example.invalid',
      { summary: 'London', startDate: '2026-06-10', endDate: '2026-06-16', timeZone: 'America/Chicago' }
    ]);
    assert.deepEqual(priority.mock.calls[0].arguments.slice(1), [1, 'by-title', 'P2']);
  });
});

describe('Docker scheduled execution', () => {
  it('keeps the dedicated OOO calendar configured for cron runs', () => {
    const entrypoint = readFileSync(fileURLToPath(new URL('entrypoint.sh', import.meta.url)), 'utf8');
    const dockerfile = readFileSync(fileURLToPath(new URL('Dockerfile', import.meta.url)), 'utf8');

    assert.match(entrypoint, /OOO_GOOGLE_CALENDAR_ID="\$OOO_GOOGLE_CALENDAR_ID"/);
    assert.match(dockerfile, /^ENV OOO_GOOGLE_CALENDAR_ID=""$/m);
    assert.equal(spawnSync('sh', ['-n', fileURLToPath(new URL('entrypoint.sh', import.meta.url))]).status, 0);
  });
});
