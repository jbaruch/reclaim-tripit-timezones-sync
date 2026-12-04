import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { buildTripBlocks, extractFlights, extractTrips } from './tripit.mjs';
import { tripitFeed } from './tripit-feed.fixture.mjs';

/** @param {import('./tripit-feed.fixture.mjs').FixtureTrip[]} rows */
function blocks(rows, homeTz = 'America/Chicago') {
  const events = tripitFeed(rows);
  return buildTripBlocks(extractTrips(events), extractFlights(events), homeTz);
}

/**
 * One-way trip whose single flight lands at `arrival` local time.
 * @param {string} arrival
 * @param {Partial<import('./tripit-feed.fixture.mjs').FixtureFlight>} [flight]
 */
function landing(arrival, flight = {}, start = '2026-06-10', end = '2026-06-12') {
  return blocks([
    {
      summary: 'London',
      start,
      end,
      tripId: '100',
      flights: [
        {
          summary: 'AA1 ORD to LHR',
          departs: '2026-06-10T23:00:00Z',
          departure: '6:00 PM CDT',
          arrival,
          arrive: 'London (LHR)',
          ...flight
        }
      ]
    }
  ])[0];
}

/** @param {string} date YYYY-MM-DD */
function nextDay(date) {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

describe('dedicated trip blocks', () => {
  /** @param {import('node:test').TestContext} t */
  function quiet(t) {
    t.mock.method(console, 'log', () => {});
  }
  beforeEach(quiet);

  it('runs from 3h before the first departure to 90m after the last landing, in airport zones', () => {
    const [block] = blocks([
      {
        summary: 'London',
        start: '2026-06-10',
        end: '2026-06-16',
        tripId: '100',
        flights: [
          {
            summary: 'BA2 LHR to ORD',
            departs: '2026-06-15T15:00:00Z',
            departure: '4:00 PM BST',
            arrival: '6:30 PM CDT',
            arrive: 'Chicago (ORD)'
          },
          {
            summary: 'AA1 ORD to LHR',
            departs: '2026-06-10T23:00:00Z',
            departure: '6:00 PM CDT',
            arrival: '8:05 AM BST',
            arrive: 'London (LHR)'
          }
        ]
      }
    ]);
    assert.deepEqual(block, {
      summary: 'London',
      startAt: '2026-06-10T20:00:00.000Z',
      endAt: '2026-06-16T01:00:00.000Z',
      startTimeZone: 'America/Chicago',
      endTimeZone: 'America/Chicago',
      basis:
        'start 3h before AA1 ORD to LHR departs 6:00 PM CDT 2026-06-10; ' +
        'end 90m after BA2 LHR to ORD lands 6:30 PM CDT 2026-06-15'
    });
  });

  for (const [arrival, endAt, rule] of [
    ['12:30 AM BST', '2026-06-11T11:00:00.000Z', 'at local noon'],
    ['8:05 AM BST', '2026-06-11T11:00:00.000Z', 'at local noon'],
    ['11:59 AM BST', '2026-06-11T11:00:00.000Z', 'at local noon'],
    ['12:00 PM BST', '2026-06-11T12:30:00.000Z', '90m'],
    ['9:40 PM BST', '2026-06-11T22:10:00.000Z', '90m']
  ]) {
    it(`ends ${rule} after a ${arrival} landing`, () => {
      const block = landing(arrival);
      assert.equal(block.endAt, endAt);
      assert.equal(block.endTimeZone, 'Europe/London');
      assert.match(block.basis, new RegExp(`end ${rule} after AA1 ORD to LHR lands ${arrival} 2026-06-11$`));
    });
  }

  it('uses the local departure day for a numeric departure and pads a +07 landing', () => {
    const block = landing(
      '8:00 PM +07',
      {
        summary: 'XX1 ORD to BKK',
        departs: '2025-01-11T01:00:00Z',
        departure: '7:00 PM -0600',
        arrive: 'Bangkok (BKK)'
      },
      '2025-01-10',
      '2025-01-12'
    );
    assert.equal(block.startAt, '2025-01-10T22:00:00.000Z');
    assert.equal(block.startTimeZone, 'America/Chicago');
    assert.equal(block.endAt, '2025-01-11T14:30:00.000Z');
    assert.equal(block.endTimeZone, 'Asia/Bangkok');
  });

  for (const departure of ['8:00 PM -06:00', '8:00 PM -05:00']) {
    it(`keeps the whole-day start for an unverified numeric departure of ${departure}`, () => {
      const block = landing(
        '8:00 PM +07',
        {
          summary: 'XX1 ORD to BKK',
          departs: '2025-01-11T01:00:00Z',
          departure,
          arrive: 'Bangkok (BKK)'
        },
        '2025-01-10',
        '2025-01-12'
      );
      assert.equal(block.startAt, '2025-01-10T06:00:00.000Z');
      assert.match(block.basis, /unverified departure date/);
      assert.equal(block.endAt, '2025-01-11T14:30:00.000Z');
    });
  }

  it('keeps timed bounds with an intermediate numeric landing and a final TLV IST landing', () => {
    const [block] = blocks([
      {
        summary: 'Tel Aviv via Delhi',
        start: '2025-01-10',
        end: '2025-01-12',
        tripId: '101',
        flights: [
          {
            summary: 'XX1 BKK to DEL',
            departs: '2025-01-10T03:00:00Z',
            departure: '10:00 AM +07',
            arrival: '1:30 PM +05:30',
            arrive: 'Delhi (DEL)'
          },
          {
            summary: 'XX2 DEL to TLV',
            departs: '2025-01-11T09:00:00Z',
            departure: '2:30 PM IST',
            arrival: '5:00 PM IST',
            arrive: 'Airport (TLV)'
          }
        ]
      }
    ]);
    assert.equal(block.startAt, '2025-01-10T00:00:00.000Z');
    assert.equal(block.startTimeZone, 'Asia/Bangkok');
    assert.equal(block.endAt, '2025-01-11T16:30:00.000Z');
    assert.equal(block.endTimeZone, 'Asia/Jerusalem');
    assert.match(block.basis, /end 90m after XX2 DEL to TLV lands/);
  });

  for (const [label, start, departs, departure, arrival, startAt, endAt, endZone, basis] of [
    [
      'pads a final-day late-night landing into the next local day',
      '2025-12-31',
      '2026-01-01T02:10:00Z',
      '8:10 PM CST',
      '11:25 PM EST',
      '2025-12-31T23:10:00.000Z',
      '2026-01-01T05:55:00.000Z',
      'America/New_York',
      'end 90m after UA1 ORD to BOS lands 11:25 PM EST 2025-12-31'
    ],
    [
      'ends at arrival-zone noon after a final-day morning landing',
      '2025-12-31',
      '2025-12-31T12:10:00Z',
      '6:10 AM CST',
      '9:25 AM EST',
      '2025-12-31T09:10:00.000Z',
      '2025-12-31T17:00:00.000Z',
      'America/New_York',
      'end at local noon after UA1 ORD to BOS lands 9:25 AM EST 2025-12-31'
    ],
    [
      'ends at exclusive home midnight when the only landing is before the final day',
      '2025-12-30',
      '2025-12-30T12:10:00Z',
      '6:10 AM CST',
      '9:25 AM EST',
      '2025-12-30T09:10:00.000Z',
      '2026-01-01T06:00:00.000Z',
      'America/Chicago',
      'end at home midnight after the last trip day (no landing on or after it)'
    ]
  ]) {
    it(label, () => {
      const [block] = blocks([
        {
          summary: 'Boston visit',
          start,
          end: '2026-01-01',
          tripId: '103',
          flights: [{ summary: 'UA1 ORD to BOS', departs, departure, arrival, arrive: 'Boston (BOS)' }]
        }
      ]);
      assert.equal(block.startAt, startAt);
      assert.equal(block.startTimeZone, 'America/Chicago');
      assert.equal(block.endAt, endAt);
      assert.equal(block.endTimeZone, endZone);
      assert.equal(block.basis.split('; ')[1], basis);
    });
  }

  it('resolves noon on a US fall-back day in the arrival zone, not at the summer offset', () => {
    const block = landing(
      '11:00 AM CST',
      { summary: 'AA1 LHR to ORD', departs: '2026-11-01T06:00:00Z', departure: '6:00 AM GMT', arrive: 'Chicago (ORD)' },
      '2026-11-01',
      '2026-11-02'
    );
    assert.equal(block.endAt, '2026-11-01T18:00:00.000Z');
    assert.equal(block.startAt, '2026-11-01T03:00:00.000Z');
    assert.equal(block.startTimeZone, 'Europe/London');
  });

  it('keeps a 1:30 AM CST landing after 06:45Z on the same Chicago fall-back day', () => {
    const block = landing(
      '1:30 AM CST',
      { summary: 'AA1 CMH to ORD', departs: '2026-11-01T06:45:00Z', departure: '1:45 AM EST', arrive: 'Chicago (ORD)' },
      '2026-11-01',
      '2026-11-02'
    );
    assert.equal(block.endAt, '2026-11-01T18:00:00.000Z');
    assert.equal(block.endTimeZone, 'America/Chicago');
    assert.match(block.basis, /lands 1:30 AM CST 2026-11-01$/);
  });

  for (const [abbr, lastFlight] of [
    ['CST', 'AA1'],
    ['CDT', 'AA2']
  ]) {
    it(`uses ${abbr} to order two Chicago landings during the repeated hour`, () => {
      const [block] = blocks([
        {
          summary: 'Chicago',
          start: '2026-10-31',
          end: '2026-11-02',
          tripId: '100',
          flights: [
            {
              summary: 'AA1 CMH to ORD',
              departs: '2026-11-01T05:30:00Z',
              departure: '1:30 AM EDT',
              arrival: `1:30 AM ${abbr}`,
              arrive: 'Chicago (ORD)'
            },
            {
              summary: 'AA2 CMH to ORD',
              departs: '2026-11-01T06:00:00Z',
              departure: '1:00 AM EST',
              arrival: '1:45 AM CDT',
              arrive: 'Chicago (ORD)'
            }
          ]
        }
      ]);
      assert.match(block.basis, new RegExp(`end at local noon after ${lastFlight} `));
      assert.equal(block.endAt, '2026-11-01T18:00:00.000Z');
    });
  }

  it('resolves an afternoon landing on the European spring-forward day', () => {
    const block = landing(
      '1:30 PM BST',
      { departs: '2026-03-28T22:00:00Z', departure: '6:00 PM EDT' },
      '2026-03-28',
      '2026-03-30'
    );
    assert.equal(block.endAt, '2026-03-29T14:00:00.000Z');
  });

  for (const [arrive, departs, arrival, date, endAt] of [
    ['Havana (HAV)', '2026-11-01T04:45:00Z', '12:30 AM CST', '2026-11-01', '2026-11-01T17:00:00.000Z'],
    ['Havana (HAV)', '2026-11-01T04:15:00Z', '12:30 AM CDT', '2026-11-01', '2026-11-01T17:00:00.000Z'],
    ['London (LHR)', '2026-10-25T00:45:00Z', '1:30 AM GMT', '2026-10-25', '2026-10-25T12:00:00.000Z'],
    ['Paris (CDG)', '2026-10-25T00:45:00Z', '2:30 AM CET', '2026-10-25', '2026-10-25T11:00:00.000Z'],
    ['Sydney (SYD)', '2026-04-04T15:45:00Z', '2:30 AM AEST', '2026-04-05', '2026-04-05T02:00:00.000Z']
  ]) {
    it(`honors ${arrival} at ${arrive} during a repeated hour and uses the actual noon offset`, () => {
      const block = landing(arrival, { departs, arrive }, date, nextDay(date));
      assert.equal(block.endAt, endAt);
      assert.match(block.basis, /end at local noon after/);
    });
  }

  it('places a westbound date-line landing on the arrival-zone date', () => {
    const block = landing(
      '8:00 AM HST',
      {
        summary: 'HA458 HND to HNL',
        departs: '2026-06-20T11:00:00Z',
        departure: '8:00 PM JST',
        arrive: 'Honolulu (HNL)'
      },
      '2026-06-20',
      '2026-06-21'
    );
    assert.equal(block.startAt, '2026-06-20T08:00:00.000Z');
    assert.equal(block.startTimeZone, 'Asia/Tokyo');
    assert.equal(block.endAt, '2026-06-20T22:00:00.000Z');
    assert.equal(block.endTimeZone, 'Pacific/Honolulu');
  });

  it('checks the departure day in the airport zone, not UTC or home time', () => {
    const block = landing(
      '11:55 PM PDT',
      {
        summary: 'AS1 SEA to YVR',
        departs: '2026-06-11T05:15:00Z',
        departure: '10:15 PM PDT',
        arrive: 'Vancouver (YVR)'
      },
      '2026-06-10',
      '2026-06-11'
    );
    assert.equal(block.startAt, '2026-06-11T02:15:00.000Z');
    assert.equal(block.startTimeZone, 'America/Los_Angeles');
    assert.equal(block.endAt, '2026-06-11T08:25:00.000Z');
    assert.equal(block.endTimeZone, 'America/Vancouver');
  });

  for (const [route, departs, departure, startAt, zone] of [
    ['AUS to ORD', '2026-11-10T20:00:00Z', '2:00 PM CST', '2026-11-10T17:00:00.000Z', 'America/Chicago'],
    ['CLT to BOS', '2026-11-10T20:00:00Z', '3:00 PM EST', '2026-11-10T17:00:00.000Z', 'America/New_York'],
    ['BNA to DTW', '2026-11-10T20:25:00Z', '2:25 PM CST', '2026-11-10T17:25:00.000Z', 'America/Chicago'],
    ['ORD to LHR', '2026-11-11T00:00:00Z', '6:00 PM CST', '2026-11-10T21:00:00.000Z', 'America/Chicago'],
    ['JFK to LHR', '2026-11-10T23:00:00Z', '6:00 PM EST', '2026-11-10T20:00:00.000Z', 'America/New_York'],
    ['PEK to HND', '2026-11-10T10:00:00Z', '6:00 PM CST', '2026-11-10T07:00:00.000Z', 'Asia/Shanghai'],
    ['SHA to HND', '2026-11-10T10:00:00Z', '6:00 PM CST', '2026-11-10T07:00:00.000Z', 'Asia/Shanghai'],
    ['TPE to HND', '2026-11-10T10:00:00Z', '6:00 PM CST', '2026-11-10T07:00:00.000Z', 'Asia/Taipei'],
    ['DEL to BOM', '2026-11-10T12:30:00Z', '6:00 PM IST', '2026-11-10T09:30:00.000Z', 'Asia/Kolkata'],
    ['MEX to HND', '2026-11-11T00:00:00Z', '6:00 PM CST', '2026-11-10T21:00:00.000Z', 'America/Mexico_City']
  ]) {
    it(`uses the named zone and verified ${departure} wall clock for ${route}`, () => {
      const destination = route.split(' to ')[1];
      const arrival = {
        BOM: ['8:15 PM IST', 'Mumbai (BOM)'],
        BOS: ['5:30 PM EST', 'Boston (BOS)'],
        DTW: ['5:02 PM EST', 'Detroit (DTW)'],
        LHR: ['8:05 AM GMT', 'London (LHR)'],
        ORD: ['4:30 PM CST', 'Chicago (ORD)'],
        HND: ['11:05 PM JST', 'Tokyo (HND)']
      }[destination];
      const block = landing(
        arrival[0],
        { summary: `XY1 ${route}`, departs, departure, arrive: arrival[1] },
        '2026-11-10',
        '2026-11-11'
      );
      assert.equal(block.startAt, startAt);
      assert.equal(block.startTimeZone, zone);
      if (destination === 'DTW') {
        assert.equal(block.endAt, '2026-11-10T23:32:00.000Z');
        assert.equal(block.endTimeZone, 'America/Detroit');
      }
    });
  }

  it('uses the winter CLT connection and the latest PHL landing without dropping either trip edge', () => {
    const [block] = blocks([
      {
        summary: 'Winter connection',
        start: '2026-11-10',
        end: '2026-11-14',
        tripId: '101',
        flights: [
          {
            summary: 'AA1 AUS to CLT',
            departs: '2026-11-10T20:00:00Z',
            departure: '2:00 PM CST',
            arrival: '5:45 PM EST',
            arrive: 'Charlotte (CLT)'
          },
          {
            summary: 'AA2 CLT to LHR',
            departs: '2026-11-11T01:00:00Z',
            departure: '8:00 PM EST',
            arrival: '9:00 AM GMT',
            arrive: 'London (LHR)'
          },
          {
            summary: 'AA3 LHR to PHL',
            departs: '2026-11-13T16:00:00Z',
            departure: '4:00 PM GMT',
            arrival: '6:30 PM EST',
            arrive: 'Philadelphia (PHL)'
          }
        ]
      }
    ]);
    assert.equal(block.startAt, '2026-11-10T17:00:00.000Z');
    assert.equal(block.endAt, '2026-11-14T01:00:00.000Z');
    assert.equal(block.startTimeZone, 'America/Chicago');
    assert.equal(block.endTimeZone, 'America/New_York');
    assert.match(block.basis, /^start 3h before AA1 .*; end 90m after AA3 /);
  });

  for (const [start, summary, departs, departure, arrival, arrive, endAt, zone] of [
    [
      '2026-06-10',
      'AA1 ORD to PHX',
      '2026-06-10T19:00:00Z',
      '2:00 PM CDT',
      '6:00 PM MST',
      'Phoenix (PHX)',
      '2026-06-11T02:30:00.000Z',
      'America/Phoenix'
    ],
    [
      '2026-01-15',
      'QF1 SYD to BNE',
      '2026-01-15T05:00:00Z',
      '4:00 PM AEDT',
      '6:00 PM AEST',
      'Brisbane (BNE)',
      '2026-01-15T09:30:00.000Z',
      'Australia/Brisbane'
    ],
    [
      '2026-01-15',
      'QF2 SYD to BNE',
      '2026-01-14T21:00:00Z',
      '8:00 AM AEDT',
      '9:00 AM AEST',
      'Brisbane (BNE)',
      '2026-01-15T02:00:00.000Z',
      'Australia/Brisbane'
    ],
    [
      '2026-06-10',
      'BA1 LHR to KEF',
      '2026-06-10T13:00:00Z',
      '2:00 PM BST',
      '6:00 PM GMT',
      'Keflavik (KEF)',
      '2026-06-10T19:30:00.000Z',
      'Atlantic/Reykjavik'
    ],
    [
      '2026-06-10',
      'SV1 DXB to RUH',
      '2026-06-10T13:00:00Z',
      '5:00 PM GST',
      '6:00 PM AST',
      'Riyadh (RUH)',
      '2026-06-10T16:30:00.000Z',
      'Asia/Riyadh'
    ]
  ]) {
    it(`honors ${arrival} on ${start} at ${arrive}`, () => {
      const block = landing(arrival, { summary, departs, departure, arrive }, start, nextDay(start));
      assert.equal(block.startAt, new Date(Date.parse(departs) - 3 * 3600000).toISOString());
      assert.equal(block.endAt, endAt);
      assert.equal(block.endTimeZone, zone);
    });
  }

  it('verifies a summer Phoenix departure without inferring Denver', () => {
    const block = landing(
      '11:30 PM CDT',
      {
        summary: 'AA1 PHX to ORD',
        departs: '2026-06-11T01:00:00Z',
        departure: '6:00 PM MST',
        arrive: 'Chicago (ORD)'
      },
      '2026-06-10',
      '2026-06-11'
    );
    assert.equal(block.startAt, '2026-06-10T22:00:00.000Z');
    assert.equal(block.startTimeZone, 'America/Phoenix');
  });

  it('uses Irish rather than Indian standard time for a summer Dublin departure', () => {
    const block = landing(
      '7:30 PM BST',
      {
        summary: 'EI1 DUB to LHR',
        departs: '2026-06-10T17:00:00Z',
        departure: '6:00 PM IST'
      },
      '2026-06-10',
      '2026-06-11'
    );
    assert.equal(block.startAt, '2026-06-10T14:00:00.000Z');
    assert.equal(block.startTimeZone, 'Europe/Dublin');
  });

  for (const [origin, departure] of [
    ['ORD', ''],
    ['ORD', '00:00 PM CST'],
    ['ORD', '5:00 PM CST'],
    ['ORD', '6:00 PM XYZ'],
    ['PVG', '6:00 PM CST'] // Matches Chicago, but contradicts the named origin.
  ]) {
    it(`keeps home-day coverage when the ${origin} departure clock is ${departure || 'missing'}`, () => {
      const block = landing(
        '8:05 AM GMT',
        {
          summary: `AA1 ${origin} to LHR`,
          departs: '2026-11-11T00:00:00Z',
          departure
        },
        '2026-11-10',
        '2026-11-12'
      );
      assert.equal(block.startAt, '2026-11-10T06:00:00.000Z');
      assert.match(block.basis, /^start at home midnight \(unverified departure date\)/);
      assert.equal(block.endAt, '2026-11-11T12:00:00.000Z');
    });
  }

  it('uses Shanghai for a June 11 00:30 CST departure when deciding first-day coverage', () => {
    const flight = {
      summary: 'NH1 PVG to HND',
      departs: '2026-06-10T16:30:00Z',
      departure: '12:30 AM CST',
      arrive: 'Tokyo (HND)'
    };
    const partial = landing('4:30 AM JST', flight);
    assert.equal(partial.startAt, '2026-06-10T05:00:00.000Z');
    assert.equal(partial.startTimeZone, 'America/Chicago');
    assert.equal(partial.endAt, '2026-06-11T03:00:00.000Z');
    assert.match(partial.basis, /^start at home midnight \(no departure by the first trip day\)/);

    const covered = landing('4:30 AM JST', flight, '2026-06-11');
    assert.equal(covered.startAt, '2026-06-10T13:30:00.000Z');
    assert.equal(covered.startTimeZone, 'Asia/Shanghai');
  });

  it('does not guess Chicago for a CST departure with an unrecognized origin', () => {
    const flight = {
      summary: 'NH1 QXZ to HND',
      departs: '2026-06-10T16:30:00Z',
      departure: '12:30 AM CST',
      arrive: 'Tokyo (HND)'
    };
    const block = landing('4:30 AM JST', flight);
    assert.equal(block.startAt, '2026-06-10T05:00:00.000Z');
    assert.equal(block.endAt, '2026-06-11T03:00:00.000Z');
    assert.match(block.basis, /^start at home midnight \(no departure by the first trip day\)/);

    const earlier = landing('4:30 AM JST', flight, '2026-06-11');
    assert.equal(earlier.startAt, '2026-06-10T13:30:00.000Z');
    assert.equal(earlier.startTimeZone, null);
  });

  it('uses the proven local departure day at an unknown airport even when padding is after midnight', () => {
    const block = landing(
      '8:05 AM GMT',
      {
        summary: 'AA1 QXZ to LHR',
        departs: '2026-11-11T00:00:00Z',
        departure: '6:00 PM CST'
      },
      '2026-11-10',
      '2026-11-12'
    );
    assert.equal(block.startAt, '2026-11-10T21:00:00.000Z');
    assert.equal(block.startTimeZone, null);
  });

  for (const [arrive, arrival, endAt, zone] of [
    ['Chengdu', '1:30 PM CST', '2026-06-11T07:00:00.000Z', 'Asia/Shanghai'],
    ['Airport (CTU)', '1:30 PM CST', '2026-06-11T07:00:00.000Z', 'Asia/Shanghai'],
    ['Taipei (TPE)', '1:30 PM CST', '2026-06-11T07:00:00.000Z', 'Asia/Taipei'],
    ['Bengaluru (BLR)', '4:30 PM IST', '2026-06-11T12:30:00.000Z', 'Asia/Kolkata']
  ]) {
    it(`uses the destination name or airport code for an ambiguous landing in ${arrive}`, () => {
      const block = landing(arrival, {
        summary: 'NH1 HND to destination',
        departs: '2026-06-11T01:00:00Z',
        departure: '10:00 AM JST',
        arrive
      });
      assert.equal(block.endAt, endAt);
      assert.equal(block.endTimeZone, zone);
    });
  }

  it('keeps whole-day coverage instead of guessing the zone of an ambiguous landing', () => {
    const block = landing('4:00 PM CST', { arrive: 'Unknown (QXZ)' });
    assert.equal(block.startAt, '2026-06-10T05:00:00.000Z');
    assert.equal(block.endAt, '2026-06-12T05:00:00.000Z');
    assert.match(block.basis, /^whole days: flight .* has an ambiguous arrival offset/);
  });

  for (const [arrival, endAt] of [
    ['6:30 PM EST', '2026-11-11T01:00:00.000Z'],
    ['9:00 AM EST', '2026-11-10T17:00:00.000Z']
  ]) {
    it(`uses ${arrival} at an unknown airport without claiming an IANA zone`, () => {
      const block = landing(
        arrival,
        {
          summary: 'AA1 ORD to QXZ',
          departs: '2026-11-10T12:00:00Z',
          departure: '6:00 AM CST',
          arrive: 'Unknown (QXZ)'
        },
        '2026-11-10',
        '2026-11-11'
      );
      assert.equal(block.endAt, endAt);
      assert.equal(block.endTimeZone, null);
    });
  }

  for (const [arrival, arrive, departs, start] of [
    ['6:30 PM +08', 'Bangkok (BKK)', '2025-01-10T03:00:00Z', '2025-01-10'],
    ['6:30 PM MST', 'Denver (DEN)', '2026-06-10T19:00:00Z', '2026-06-10'],
    ['6:30 PM CST', 'Chicago (ORD)', '2026-06-10T19:00:00Z', '2026-06-10'],
    ['6:30 PM GMT', 'London (LHR)', '2026-10-24T12:00:00Z', '2026-10-24'],
    ['2:30 AM CET', 'Paris (CDG)', '2026-03-29T00:00:00Z', '2026-03-28']
  ]) {
    it(`keeps whole days for contradictory ${arrival} at ${arrive} after ${departs}`, () => {
      const block = landing(arrival, { departs, arrive }, start, nextDay(start));
      assert.match(block.basis, /whole days: flight .* has an arrival offset that conflicts with the airport zone/);
      assert.equal(block.startTimeZone, 'America/Chicago');
      assert.equal(block.endTimeZone, 'America/Chicago');
    });
  }

  it('does not trust a recognized non-CST departure offset that contradicts the airport', () => {
    const block = landing(
      '11:00 PM CDT',
      {
        summary: 'AA1 DEN to ORD',
        departs: '2026-06-11T01:00:00Z',
        departure: '6:00 PM MST',
        arrive: 'Chicago (ORD)'
      },
      '2026-06-10',
      '2026-06-11'
    );
    assert.equal(block.startAt, '2026-06-10T05:00:00.000Z');
    assert.match(block.basis, /unverified departure date/);
    assert.equal(block.endAt, '2026-06-11T05:30:00.000Z');
  });

  for (const { connection, finalArrival, timed } of [
    { connection: '2:15 PM CST', finalArrival: '7:30 AM GMT', timed: true }, // Latest possible arrival is 06:15Z.
    { connection: '2:15 PM CST', finalArrival: '3:30 AM GMT', timed: false },
    { connection: '2:15 PM XYZ', finalArrival: '7:30 AM GMT', timed: false }
  ]) {
    it(`only ignores the ${connection} connection when proven earlier than the ${finalArrival} landing`, () => {
      const [block] = blocks([
        {
          summary: 'Connection',
          start: '2026-11-10',
          end: '2026-11-12',
          tripId: '102',
          flights: [
            {
              summary: 'AA1 AUS to QXZ',
              departs: '2026-11-10T13:00:00Z',
              departure: '7:00 AM CST',
              arrival: connection,
              arrive: 'Unknown (QXZ)'
            },
            {
              summary: 'AA2 QXZ to LHR',
              departs: '2026-11-10T21:00:00Z',
              departure: '3:00 PM CST',
              arrival: finalArrival,
              arrive: 'London (LHR)'
            }
          ]
        }
      ]);
      assert.equal(block.startAt, timed ? '2026-11-10T10:00:00.000Z' : '2026-11-10T06:00:00.000Z');
      assert.equal(block.endAt, timed ? '2026-11-11T12:00:00.000Z' : '2026-11-12T06:00:00.000Z');
      assert.match(block.basis, timed ? /end at local noon after AA2 / : /^whole days: flight AA1 /);
    });
  }

  it('keeps the first home day when the earliest flight departs later in the trip', () => {
    const block = landing('8:05 AM BST', {}, '2026-06-08');
    assert.equal(block.startAt, '2026-06-08T05:00:00.000Z');
    assert.equal(block.startTimeZone, 'America/Chicago');
    assert.equal(block.endAt, '2026-06-11T11:00:00.000Z');
    assert.equal(block.endTimeZone, 'Europe/London');
    assert.match(block.basis, /^start at home midnight .*; end at local noon after AA1/);
  });

  it('names the flights that set each boundary, including a companion flight', () => {
    const [block] = blocks([
      {
        summary: 'Family',
        start: '2026-07-01',
        end: '2026-07-06',
        tripId: '400',
        flights: [
          {
            summary: 'UA10 ORD to EWR',
            departs: '2026-07-01T14:00:00Z',
            departure: '9:00 AM CDT',
            arrival: '12:15 PM EDT',
            arrive: 'Newark (EWR)'
          },
          {
            summary: 'UA20 EWR to SFO (companion)',
            departs: '2026-07-05T22:00:00Z',
            departure: '6:00 PM EDT',
            arrival: '9:20 PM PDT',
            arrive: 'San Francisco (SFO)'
          },
          {
            summary: 'UA11 EWR to ORD',
            departs: '2026-07-05T21:00:00Z',
            departure: '5:00 PM EDT',
            arrival: '6:30 PM CDT',
            arrive: 'Chicago (ORD)'
          }
        ]
      }
    ]);
    assert.equal(block.endAt, '2026-07-06T05:50:00.000Z');
    assert.match(
      block.basis,
      /^start 3h before UA10 ORD to EWR departs .*; end 90m after UA20 EWR to SFO \(companion\)/
    );
  });

  it('keeps a driving trip on whole home days through its last day across a DST change', () => {
    const [block] = blocks([{ summary: 'Drive', start: '2026-03-07', end: '2026-03-09', tripId: '300' }]);
    assert.deepEqual(block, {
      summary: 'Drive',
      startAt: '2026-03-07T06:00:00.000Z',
      endAt: '2026-03-09T05:00:00.000Z',
      startTimeZone: 'America/Chicago',
      endTimeZone: 'America/Chicago',
      basis: 'whole days: no flights'
    });
  });

  it('anchors home midnight on a DST start day east of UTC', () => {
    const [block] = blocks([{ summary: 'Drive', start: '2026-10-04', end: '2026-10-05' }], 'Australia/Sydney');
    assert.equal(block.startAt, '2026-10-03T14:00:00.000Z');
    assert.equal(block.endAt, '2026-10-04T13:00:00.000Z');
  });

  it('uses UTC midnights when the home zone is invalid', () => {
    const [block] = blocks([{ summary: 'Drive', start: '2026-03-07', end: '2026-03-09' }], 'Not/AZone');
    assert.equal(block.startAt, '2026-03-07T00:00:00.000Z');
    assert.equal(block.endAt, '2026-03-09T00:00:00.000Z');
    assert.equal(block.startTimeZone, null);
  });

  it('never attributes flights without a matching trip ID', () => {
    const flight = {
      summary: 'AA1 ORD to LHR',
      departs: '2026-06-10T23:00:00Z',
      departure: '6:00 PM CDT',
      arrival: '8:05 AM BST',
      arrive: 'London (LHR)'
    };
    const [unidentified, foreign] = blocks([
      { summary: 'No ID', start: '2026-06-10', end: '2026-06-12', flights: [flight] },
      {
        summary: 'Other',
        start: '2026-06-10',
        end: '2026-06-12',
        tripId: '500',
        flights: [
          { ...flight, tripId: '501' },
          { ...flight, tripId: null }
        ]
      }
    ]);
    assert.equal(unidentified.basis, 'whole days: no TripIt trip ID to match flights');
    assert.equal(unidentified.endAt, '2026-06-12T05:00:00.000Z');
    assert.equal(foreign.basis, 'whole days: no flights');
  });

  for (const arrival of ['3:00 PM XYZ', '13:15 PM BST']) {
    it(`falls back to whole days when a landing is unreadable (${arrival})`, () => {
      const block = landing(arrival);
      assert.equal(block.basis, `whole days: flight AA1 ORD to LHR has an unreadable arrival "${arrival}"`);
      assert.equal(block.startAt, '2026-06-10T05:00:00.000Z');
      assert.equal(block.endAt, '2026-06-12T05:00:00.000Z');
    });
  }

  it('does not accept a clock suffix from a malformed arrival line', () => {
    const block = landing('103:00 PM BST');
    assert.equal(block.basis, 'whole days: flight AA1 ORD to LHR has an unreadable arrival');
    assert.equal(block.endAt, '2026-06-12T05:00:00.000Z');
  });
});
