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
function landing(arrival, flight = {}, start = '2026-06-10', end = '2026-06-11') {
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
        end: '2026-06-15',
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
        'start 3h before AA1 ORD to LHR departs 2026-06-10T23:00:00.000Z; ' +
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

  it('resolves noon on a US fall-back day in the arrival zone, not at the summer offset', () => {
    const block = landing(
      '11:00 AM CST',
      { departs: '2026-11-01T06:00:00Z', departure: '6:00 AM GMT', arrive: 'Chicago (ORD)' },
      '2026-11-01',
      '2026-11-01'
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
      '2026-11-01'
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
          end: '2026-11-01',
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
      '2026-03-29'
    );
    assert.equal(block.endAt, '2026-03-29T14:00:00.000Z');
  });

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
      '2026-06-20'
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
      '2026-06-10'
    );
    assert.equal(block.startAt, '2026-06-11T02:15:00.000Z');
    assert.equal(block.startTimeZone, 'America/Los_Angeles');
    assert.equal(block.endAt, '2026-06-11T08:25:00.000Z');
    assert.equal(block.endTimeZone, 'America/Los_Angeles');
  });

  for (const [route, departs, departure, startAt, zone] of [
    ['BNA to DTW', '2026-12-10T20:25:00Z', '2:25 PM CST', '2026-12-10T17:25:00.000Z', 'America/Chicago'],
    ['ORD to LHR', '2026-12-11T00:00:00Z', '6:00 PM CST', '2026-12-10T21:00:00.000Z', 'America/Chicago'],
    ['JFK to LHR', '2026-12-10T23:00:00Z', '6:00 PM EST', '2026-12-10T20:00:00.000Z', 'America/New_York'],
    ['PEK to HND', '2026-12-10T10:00:00Z', '6:00 PM CST', '2026-12-10T07:00:00.000Z', 'Asia/Shanghai'],
    ['TPE to HND', '2026-12-10T10:00:00Z', '6:00 PM CST', '2026-12-10T07:00:00.000Z', 'Asia/Taipei'],
    ['DEL to BOM', '2026-12-10T12:30:00Z', '6:00 PM IST', '2026-12-10T09:30:00.000Z', 'Asia/Kolkata'],
    ['MEX to HND', '2026-12-11T00:00:00Z', '6:00 PM CST', '2026-12-10T21:00:00.000Z', 'America/Mexico_City']
  ]) {
    it(`uses the named zone and verified ${departure} wall clock for ${route}`, () => {
      const destination = route.split(' to ')[1];
      const arrival = {
        BOM: ['8:15 PM IST', 'Mumbai (BOM)'],
        DTW: ['5:02 PM EST', 'Detroit (DTW)'],
        LHR: ['8:05 AM GMT', 'London (LHR)'],
        HND: ['11:05 PM JST', 'Tokyo (HND)']
      }[destination];
      const block = landing(
        arrival[0],
        { summary: `XY1 ${route}`, departs, departure, arrive: arrival[1] },
        '2026-12-10',
        '2026-12-10'
      );
      assert.equal(block.startAt, startAt);
      assert.equal(block.startTimeZone, zone);
      if (destination === 'DTW') {
        assert.equal(block.endAt, '2026-12-10T23:32:00.000Z');
        assert.equal(block.endTimeZone, 'America/Detroit');
      }
    });
  }

  it('uses Irish rather than Indian standard time for a summer Dublin departure', () => {
    const block = landing(
      '7:30 PM BST',
      {
        summary: 'EI1 DUB to LHR',
        departs: '2026-06-10T17:00:00Z',
        departure: '6:00 PM IST'
      },
      '2026-06-10',
      '2026-06-10'
    );
    assert.equal(block.startAt, '2026-06-10T14:00:00.000Z');
    assert.equal(block.startTimeZone, 'Europe/Dublin');
  });

  for (const [origin, departure] of [
    ['ORD', ''],
    ['ORD', '00:00 PM CST'],
    ['ORD', '5:00 PM CST'],
    ['PVG', '6:00 PM CST'] // Matches Chicago, but contradicts the named origin.
  ]) {
    it(`keeps home-day coverage when the ${origin} departure clock is ${departure || 'missing'}`, () => {
      const block = landing(
        '8:05 AM GMT',
        {
          summary: `AA1 ${origin} to LHR`,
          departs: '2026-12-11T00:00:00Z',
          departure
        },
        '2026-12-10',
        '2026-12-11'
      );
      assert.equal(block.startAt, '2026-12-10T06:00:00.000Z');
      assert.match(block.basis, /^start at home midnight \(unknown departure zone\)/);
      assert.equal(block.endAt, '2026-12-11T12:00:00.000Z');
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
    assert.match(block.basis, /^start at home midnight \(unknown departure zone\)/);

    const earlier = landing('4:30 AM JST', flight, '2026-06-11');
    assert.equal(earlier.startAt, '2026-06-10T13:30:00.000Z');
    assert.equal(earlier.startTimeZone, null);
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
    assert.match(block.basis, /^whole days: flight .* has an unknown arrival zone/);
  });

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
        end: '2026-07-05',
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
    const [block] = blocks([{ summary: 'Drive', start: '2026-03-07', end: '2026-03-08', tripId: '300' }]);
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
    const [block] = blocks([{ summary: 'Drive', start: '2026-10-04', end: '2026-10-04' }], 'Australia/Sydney');
    assert.equal(block.startAt, '2026-10-03T14:00:00.000Z');
    assert.equal(block.endAt, '2026-10-04T13:00:00.000Z');
  });

  it('uses UTC midnights when the home zone is invalid', () => {
    const [block] = blocks([{ summary: 'Drive', start: '2026-03-07', end: '2026-03-08' }], 'Not/AZone');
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
      { summary: 'No ID', start: '2026-06-10', end: '2026-06-11', flights: [flight] },
      {
        summary: 'Other',
        start: '2026-06-10',
        end: '2026-06-11',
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
});
