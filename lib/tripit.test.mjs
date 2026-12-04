import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractTrips,
  extractFlights,
  extractLodging,
  buildTimezoneSegments,
  filterFutureSegments,
  filterFutureTrips,
  filterIgnoredTrips,
  deduplicateSegments,
  resolveHomeTimezone,
  filterHomeTimezoneSegments
} from './tripit.mjs';

// ── Helpers to build fake iCal events ──

/** @param {{location?: string, geo?: unknown}} [options] */
function makeAllDayEvent(summary, startStr, endStr, options = {}) {
  const { location, geo } = options;
  const localMidnight = (value) => {
    const [year, month, day] = value.split('-').map(Number);
    return Object.assign(new Date(year, month - 1, day), { dateOnly: true });
  };
  const start = localMidnight(startStr);
  return {
    type: 'VEVENT',
    summary,
    start,
    end: localMidnight(endStr),
    location: location || '',
    geo: geo || null,
    uid: `trip-${summary}`
  };
}

function makeFlightEvent(summary, startStr, arrivalTime, tzAbbr, arrivalCity, cityCode) {
  return {
    type: 'VEVENT',
    summary,
    start: new Date(startStr),
    end: new Date(new Date(startStr).getTime() + 3600000),
    description: `8:00 AM EST\n[Flight] SFO to LAX\n\n${arrivalTime} ${tzAbbr}\nArrive ${arrivalCity} (${cityCode})\nTerminal 1`,
    uid: `flight-${summary}`
  };
}

/** @param {{tzAbbr?: string, geo?: unknown, location?: string, uid?: string}} [options] */
function makeLodgingCheckin(hotelName, startStr, options = {}) {
  const { tzAbbr, geo, location, uid } = options;
  const time = tzAbbr ? `3:00 PM ${tzAbbr}` : '3:00 PM';
  return {
    type: 'VEVENT',
    summary: `Check-in: ${hotelName}`,
    start: new Date(startStr),
    end: new Date(new Date(startStr).getTime() + 3600000),
    description: `${time}\n[Lodging] Arrive ${hotelName}\nCheck-In: 3:00pm`,
    location: location || '',
    geo: geo || undefined,
    uid: uid || `checkin-${hotelName}`
  };
}

/** @param {{tzAbbr?: string, geo?: unknown, location?: string, uid?: string}} [options] */
function makeLodgingCheckout(hotelName, startStr, options = {}) {
  const { tzAbbr, geo, location, uid } = options;
  const time = tzAbbr ? `12:00 PM ${tzAbbr}` : '12:00 PM';
  return {
    type: 'VEVENT',
    summary: `Check-out: ${hotelName}`,
    start: new Date(startStr),
    end: new Date(new Date(startStr).getTime() + 3600000),
    description: `${time}\n[Lodging] Depart ${hotelName}\nCheck-Out: 12:00pm`,
    location: location || '',
    geo: geo || undefined,
    uid: uid || `checkout-${hotelName}`
  };
}

// ── tripId parsing across extractors ──

describe('tripId parsing from event descriptions', () => {
  it('extractTrips parses tripId from query-string URL', () => {
    const trip = makeAllDayEvent('Stockholm Trip', '2026-01-31', '2026-02-08', { location: 'Stockholm' });
    trip.description =
      'jbaruch is in Stockholm, Sweden\nView and/or edit details in TripIt : https://www.tripit.com/trip/show?id=371476770\nTripIt - organize your travel';
    const trips = extractTrips([trip]);
    assert.equal(trips.length, 1);
    assert.equal(trips[0].tripId, '371476770');
  });

  it('extractFlights parses tripId from path-segment URL', () => {
    const flight = makeFlightEvent('DL1557', '2026-01-31T20:25:00Z', '5:02 PM', 'EST', 'Detroit', 'DTW');
    flight.description =
      'View and/or edit details in TripIt : https://www.tripit.com/trip/show/id/371476770\n\n2:25 PM CST\n[Flight] BNA to DTW\n\n5:02 PM EST\nArrive Detroit (DTW)';
    const flights = extractFlights([flight]);
    assert.equal(flights.length, 1);
    assert.equal(flights[0].tripId, '371476770');
  });

  it('extractLodging parses tripId from path-segment URL', () => {
    const events = [
      makeLodgingCheckin('Radisson Blu Waterfront', '2026-01-31T15:00:00Z', { tzAbbr: 'CET' }),
      makeLodgingCheckout('Radisson Blu Waterfront', '2026-02-03T11:00:00Z', { tzAbbr: 'CET' })
    ];
    for (const ev of events) {
      ev.description = `View and/or edit details in TripIt : https://www.tripit.com/trip/show/id/371476770\n${ev.description}`;
    }
    const stays = extractLodging(events);
    assert.equal(stays.length, 1);
    assert.equal(stays[0].tripId, '371476770');
  });

  it('extractors return null tripId when description has no TripIt URL', () => {
    const trip = makeAllDayEvent('Mystery', '2026-06-01', '2026-06-05');
    trip.description = 'no URL here';
    const trips = extractTrips([trip]);
    assert.equal(trips[0].tripId, null);
  });
});

// ── extractTrips ──

describe('extractTrips', () => {
  it('extracts all-day trip events', () => {
    const events = [
      makeAllDayEvent('Trip to Paris', '2026-06-01', '2026-06-10', {
        location: 'Paris, France',
        geo: { lat: 48.8566, lon: 2.3522 }
      })
    ];
    const trips = extractTrips(events);
    assert.equal(trips.length, 1);
    assert.equal(trips[0].summary, 'Trip to Paris');
    assert.equal(trips[0].location, 'Paris, France');
  });

  it('skips non-all-day events', () => {
    const events = [makeFlightEvent('UA123', '2026-06-01T10:00:00Z', '1:00 PM', 'CET', 'Paris', 'CDG')];
    const trips = extractTrips(events);
    assert.equal(trips.length, 0);
  });

  it('skips events with missing start/end', () => {
    const trips = extractTrips([{ type: 'VEVENT', summary: 'Bad' }]);
    assert.equal(trips.length, 0);
  });
});

// ── extractFlights ──

describe('extractFlights', () => {
  it('extracts flights with arrival info', () => {
    const events = [makeFlightEvent('DL585', '2026-03-07T22:59:00Z', '8:30 PM', 'CST', 'Mexico City', 'MEX')];
    const flights = extractFlights(events);
    assert.equal(flights.length, 1);
    assert.equal(flights[0].tzAbbr, 'CST');
    assert.equal(flights[0].arrivalCity, 'Mexico City');
    assert.equal(flights[0].arrivalCityCode, 'MEX');
  });

  it('skips events without Arrive pattern', () => {
    const events = [
      {
        type: 'VEVENT',
        summary: 'Hotel checkout',
        start: new Date('2026-03-07T12:00:00Z'),
        end: new Date('2026-03-07T13:00:00Z'),
        description: '12:00 PM CST\n[Lodging] Depart Hotel'
      }
    ];
    const flights = extractFlights(events);
    assert.equal(flights.length, 0);
  });

  it('returns flights sorted by arrival date', () => {
    const events = [
      makeFlightEvent('Later', '2026-03-10T10:00:00Z', '2:00 PM', 'EST', 'NYC', 'JFK'),
      makeFlightEvent('Earlier', '2026-03-08T10:00:00Z', '1:00 PM', 'CST', 'Chicago', 'ORD')
    ];
    const flights = extractFlights(events);
    assert.equal(flights.length, 2);
    assert.equal(flights[0].arrivalCity, 'Chicago');
    assert.equal(flights[1].arrivalCity, 'NYC');
  });
});

// ── extractLodging ──

describe('extractLodging', () => {
  it('pairs check-in and check-out by hotel name', () => {
    const events = [
      makeLodgingCheckin('Hilton', '2026-03-07T21:00:00Z', { tzAbbr: 'CST' }),
      makeLodgingCheckout('Hilton', '2026-03-09T18:00:00Z', { tzAbbr: 'CST' })
    ];
    const stays = extractLodging(events);
    assert.equal(stays.length, 1);
    assert.equal(stays[0].hotelName, 'Hilton');
    assert.equal(stays[0].timezone, 'America/Chicago');
    assert.ok(stays[0].checkinDate);
    assert.ok(stays[0].checkoutDate);
  });

  it('handles check-out only (no matching check-in)', () => {
    const events = [makeLodgingCheckout('Orphan Hotel', '2026-03-09T18:00:00Z', { tzAbbr: 'EST' })];
    const stays = extractLodging(events);
    assert.equal(stays.length, 1);
    assert.equal(stays[0].hotelName, 'Orphan Hotel');
    assert.equal(stays[0].checkinDate, null);
    assert.equal(stays[0].timezone, 'America/New_York');
  });

  it('resolves timezone from GEO when no TZ abbreviation', () => {
    const events = [
      makeLodgingCheckin('Boulder Marriott', '2026-03-18T21:00:00Z', {
        geo: { lat: 40.0163, lon: -105.2601 }
      }),
      makeLodgingCheckout('Boulder Marriott', '2026-03-21T17:00:00Z', {
        geo: { lat: 40.0163, lon: -105.2601 }
      })
    ];
    const stays = extractLodging(events);
    assert.equal(stays.length, 1);
    assert.equal(stays[0].timezone, 'America/Denver');
  });

  it('deduplicates multiple-room bookings (same hotel, same time)', () => {
    const events = [
      makeLodgingCheckin('Hyatt Regency', '2026-03-07T21:00:00Z', { tzAbbr: 'CST', uid: 'ci-room1' }),
      makeLodgingCheckin('Hyatt Regency', '2026-03-07T21:00:00Z', { tzAbbr: 'CST', uid: 'ci-room2' }),
      makeLodgingCheckout('Hyatt Regency', '2026-03-10T18:00:00Z', { tzAbbr: 'CST', uid: 'co-room1' }),
      makeLodgingCheckout('Hyatt Regency', '2026-03-10T18:00:00Z', { tzAbbr: 'CST', uid: 'co-room2' })
    ];
    const stays = extractLodging(events);
    assert.equal(stays.length, 1);
    assert.equal(stays[0].hotelName, 'Hyatt Regency');
  });

  it('pairs same hotel different dates by proximity (two stays at same hotel)', () => {
    const events = [
      makeLodgingCheckin('Courtyard Marriott', '2024-12-20T21:00:00Z', { tzAbbr: 'CST' }),
      makeLodgingCheckout('Courtyard Marriott', '2024-12-21T18:00:00Z', { tzAbbr: 'CST' }),
      makeLodgingCheckin('Courtyard Marriott', '2024-12-28T21:00:00Z', { tzAbbr: 'CST' }),
      makeLodgingCheckout('Courtyard Marriott', '2024-12-29T18:00:00Z', { tzAbbr: 'CST' })
    ];
    const stays = extractLodging(events);
    assert.equal(stays.length, 2);
    // First stay: Dec 20 check-in paired with Dec 21 checkout
    assert.equal(stays[0].checkinDate.toISOString(), '2024-12-20T21:00:00.000Z');
    assert.equal(stays[0].checkoutDate.toISOString(), '2024-12-21T18:00:00.000Z');
    // Second stay: Dec 28 check-in paired with Dec 29 checkout
    assert.equal(stays[1].checkinDate.toISOString(), '2024-12-28T21:00:00.000Z');
    assert.equal(stays[1].checkoutDate.toISOString(), '2024-12-29T18:00:00.000Z');
  });

  it('disambiguates CST to Costa Rica timezone using location', () => {
    const events = [
      makeLodgingCheckin('Courtyard by Marriott', '2024-12-20T21:00:00Z', {
        tzAbbr: 'CST',
        location: 'Radial Francisco J. Orlich, Plaza Los Mangos Alajuela 20109 Costa Rica'
      }),
      makeLodgingCheckout('Courtyard by Marriott', '2024-12-21T18:00:00Z', {
        tzAbbr: 'CST',
        location: 'Radial Francisco J. Orlich, Plaza Los Mangos Alajuela 20109 Costa Rica'
      })
    ];
    const stays = extractLodging(events);
    assert.equal(stays.length, 1);
    assert.equal(stays[0].timezone, 'America/Costa_Rica');
  });

  it('disambiguates CST to Mexico timezone using location', () => {
    const events = [
      makeLodgingCheckin('Hilton Mexico City Airport', '2026-03-07T21:00:00Z', {
        tzAbbr: 'CST',
        location: 'Mexico City 15620 MX'
      }),
      makeLodgingCheckout('Hilton Mexico City Airport', '2026-03-08T17:00:00Z', {
        tzAbbr: 'CST',
        location: 'Mexico City 15620 MX'
      })
    ];
    const stays = extractLodging(events);
    assert.equal(stays.length, 1);
    assert.equal(stays[0].timezone, 'America/Mexico_City');
  });

  it('falls back to default CST mapping when location has no country hint', () => {
    const events = [
      makeLodgingCheckin('Some Hotel', '2026-03-07T21:00:00Z', {
        tzAbbr: 'CST',
        location: 'Primary guest:'
      }),
      makeLodgingCheckout('Some Hotel', '2026-03-09T17:00:00Z', {
        tzAbbr: 'CST',
        location: 'Primary guest:'
      })
    ];
    const stays = extractLodging(events);
    assert.equal(stays.length, 1);
    assert.equal(stays[0].timezone, 'America/Chicago');
  });

  it('disambiguates EST to Panama timezone using location', () => {
    const events = [
      makeLodgingCheckin('Bristol Panama', '2026-01-01T20:00:00Z', {
        tzAbbr: 'EST',
        location: 'Avenida Aquilino de La Guardia Panama City PA'
      }),
      makeLodgingCheckout('Bristol Panama', '2026-01-03T17:00:00Z', {
        tzAbbr: 'EST',
        location: 'Avenida Aquilino de La Guardia Panama City PA'
      })
    ];
    const stays = extractLodging(events);
    assert.equal(stays.length, 1);
    assert.equal(stays[0].timezone, 'America/Panama');
  });

  it('returns stays sorted by date', () => {
    const events = [
      makeLodgingCheckin('Hotel B', '2026-03-10T21:00:00Z', { tzAbbr: 'EST' }),
      makeLodgingCheckout('Hotel B', '2026-03-12T18:00:00Z', { tzAbbr: 'EST' }),
      makeLodgingCheckin('Hotel A', '2026-03-05T21:00:00Z', { tzAbbr: 'CST' }),
      makeLodgingCheckout('Hotel A', '2026-03-07T18:00:00Z', { tzAbbr: 'CST' })
    ];
    const stays = extractLodging(events);
    assert.equal(stays.length, 2);
    assert.equal(stays[0].hotelName, 'Hotel A');
    assert.equal(stays[1].hotelName, 'Hotel B');
  });
});

// ── buildTimezoneSegments ──

describe('buildTimezoneSegments', () => {
  it('builds segments from flights only', () => {
    const trips = [
      { summary: 'Trip', startDate: new Date('2026-03-07'), endDate: new Date('2026-03-15'), location: '', geo: null }
    ];
    const flights = [
      { arrivalDate: new Date('2026-03-07T22:00:00Z'), tzAbbr: 'CST', arrivalCity: 'Mexico City' },
      { arrivalDate: new Date('2026-03-14T20:00:00Z'), tzAbbr: 'EST', arrivalCity: 'Atlanta' }
    ];
    const segments = buildTimezoneSegments(trips, flights);
    assert.equal(segments.length, 2);
    assert.equal(segments[0].timezone, 'America/Mexico_City');
    assert.equal(segments[1].timezone, 'America/New_York');
  });

  for (const [token, city, code, zone] of [
    ['+07', 'Bangkok', 'BKK', 'Asia/Bangkok'],
    ['+0530', 'Airport', 'BLR', 'Asia/Kolkata'],
    ['+07', 'Unknown', 'QXZ', 'Etc/GMT-7'],
    ['-06', 'Unknown', 'QXZ', 'Etc/GMT+6'],
    ['+05:30', 'Unknown', 'QXZ', undefined],
    ['+08', 'Bangkok', 'BKK', undefined],
    ['+07:60', 'Bangkok', 'BKK', undefined],
    ['IST', 'Airport', 'TLV', 'Asia/Jerusalem'],
    ['IST', 'Airport', 'BLR', 'Asia/Kolkata'],
    ['IST', 'Dublin', 'DUB', 'Europe/Dublin']
  ]) {
    it(`resolves a ${token} flight segment for ${city} (${code})`, () => {
      const trips = extractTrips([makeAllDayEvent('Trip', '2025-06-10', '2025-06-15')]);
      const flights = extractFlights([makeFlightEvent('XX1', '2025-06-10T03:00:00Z', '1:30 PM', token, city, code)]);
      const segments = buildTimezoneSegments(trips, flights);
      assert.deepEqual(
        segments.map((segment) => segment.timezone),
        zone ? [zone] : []
      );
    });
  }

  it('resolves IST from each flight destination in lodging gaps', () => {
    const trips = extractTrips([makeAllDayEvent('Trip', '2025-06-01', '2025-06-15')]);
    const flights = extractFlights([
      makeFlightEvent('XX1', '2025-06-02T03:00:00Z', '1:30 PM', 'IST', 'Airport', 'TLV'),
      makeFlightEvent('XX2', '2025-06-07T03:00:00Z', '1:30 PM', 'IST', 'Airport', 'DEL'),
      makeFlightEvent('XX3', '2025-06-12T03:00:00Z', '1:30 PM', 'IST', 'Airport', 'DUB')
    ]);
    const stays = [
      ['2025-06-04', '2025-06-06'],
      ['2025-06-09', '2025-06-11']
    ].map(([checkin, checkout]) => ({
      checkinDate: new Date(checkin),
      checkoutDate: new Date(checkout),
      timezone: 'Europe/Paris',
      hotelName: 'Hotel'
    }));
    assert.deepEqual(
      buildTimezoneSegments(trips, flights, stays)
        .filter((segment) => segment.label === 'Trip - Airport')
        .map((segment) => segment.timezone),
      ['Asia/Jerusalem', 'Asia/Kolkata', 'Europe/Dublin']
    );
  });

  it('builds segments from lodging when no flights', () => {
    const trips = [
      {
        summary: 'Road Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-10'),
        location: '',
        geo: null
      }
    ];
    const stays = [
      {
        hotelName: 'Denver Hotel',
        checkinDate: new Date('2026-06-01T21:00:00Z'),
        checkoutDate: new Date('2026-06-04T17:00:00Z'),
        timezone: 'America/Denver'
      },
      {
        hotelName: 'Chicago Hotel',
        checkinDate: new Date('2026-06-04T21:00:00Z'),
        checkoutDate: new Date('2026-06-09T17:00:00Z'),
        timezone: 'America/Chicago'
      }
    ];
    const segments = buildTimezoneSegments(trips, [], stays);
    assert.equal(segments.length, 2);
    assert.equal(segments[0].timezone, 'America/Denver');
    assert.equal(segments[0].label, 'Road Trip - Denver Hotel');
    assert.equal(segments[1].timezone, 'America/Chicago');
  });

  it('lodging fills gap after last flight', () => {
    const trips = [
      { summary: 'Trip', startDate: new Date('2026-03-07'), endDate: new Date('2026-03-22'), location: '', geo: null }
    ];
    const flights = [
      { arrivalDate: new Date('2026-03-07T22:00:00Z'), tzAbbr: 'CST', arrivalCity: 'Mexico City' },
      { arrivalDate: new Date('2026-03-15T20:00:00Z'), tzAbbr: 'EDT', arrivalCity: 'Atlanta' }
    ];
    const stays = [
      {
        hotelName: 'Boulder Marriott',
        checkinDate: new Date('2026-03-18T21:00:00Z'),
        checkoutDate: new Date('2026-03-21T17:00:00Z'),
        timezone: 'America/Denver'
      }
    ];
    const segments = buildTimezoneSegments(trips, flights, stays);
    assert.equal(segments.length, 3);
    assert.equal(segments[0].timezone, 'America/Mexico_City');
    assert.equal(segments[1].timezone, 'America/New_York');
    assert.equal(segments[1].endDate, '2026-03-18'); // ends at Boulder check-in
    assert.equal(segments[2].timezone, 'America/Denver');
    assert.equal(segments[2].startDate, '2026-03-18');
    assert.equal(segments[2].endDate, '2026-03-21');
  });

  it('handles hotel check-in on same day as last flight (date-based comparison)', () => {
    const trips = [
      { summary: 'Trip', startDate: new Date('2026-03-07'), endDate: new Date('2026-03-22'), location: '', geo: null }
    ];
    const flights = [
      { arrivalDate: new Date('2026-03-07T22:00:00Z'), tzAbbr: 'CST', arrivalCity: 'Mexico City' },
      { arrivalDate: new Date('2026-03-15T20:00:00Z'), tzAbbr: 'EDT', arrivalCity: 'Atlanta' }
    ];
    // Hotel check-in timestamp is before flight arrival but same calendar day
    const stays = [
      {
        hotelName: 'Nashville Stay',
        checkinDate: new Date('2026-03-15T05:00:00Z'),
        checkoutDate: new Date('2026-03-17T15:00:00Z'),
        timezone: 'America/Chicago'
      }
    ];
    const segments = buildTimezoneSegments(trips, flights, stays);
    // Nashville check-in is same day as ATL flight, so it should be picked up
    const nashville = segments.find((s) => s.label.includes('Nashville'));
    assert.ok(nashville, 'Nashville stay should produce a segment');
    assert.equal(nashville.timezone, 'America/Chicago');
  });

  it('falls back to trip GEO when no flights or lodging', () => {
    const trips = [
      {
        summary: 'Beach Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-05'),
        location: 'Cancun',
        geo: { lat: 21.1619, lon: -86.8515 }
      }
    ];
    const segments = buildTimezoneSegments(trips, []);
    assert.equal(segments.length, 1);
    assert.equal(segments[0].timezone, 'America/Cancun');
  });

  it('lodging overrides a stale/companion flight to a different city', () => {
    // Real-world case: TripIt also tracks family flights. User flew LIS→LHR;
    // family flew LIS→BNA. Lodging in London is the source of truth.
    const trips = [
      {
        summary: 'Conference',
        startDate: new Date('2026-05-31'),
        endDate: new Date('2026-06-04'),
        location: 'London',
        geo: null
      }
    ];
    const flights = [
      { arrivalDate: new Date('2026-05-31T11:45:00Z'), tzAbbr: 'BST', arrivalCity: 'London' },
      { arrivalDate: new Date('2026-06-01T01:46:00Z'), tzAbbr: 'CDT', arrivalCity: 'Nashville' }
    ];
    const stays = [
      {
        hotelName: 'Montcalm',
        checkinDate: new Date('2026-05-31T15:00:00Z'),
        checkoutDate: new Date('2026-06-03T11:00:00Z'),
        timezone: 'Europe/London'
      }
    ];
    const segments = buildTimezoneSegments(trips, flights, stays);
    // The Montcalm lodging segment should cover June 1-2
    const lodgingSeg = segments.find((s) => s.label.includes('Montcalm'));
    assert.ok(lodgingSeg);
    assert.equal(lodgingSeg.timezone, 'Europe/London');
    assert.equal(lodgingSeg.startDate, '2026-05-31');
    // No segment should claim June 1-2 in Chicago time
    const chicagoCovers = segments.find(
      (s) => s.timezone === 'America/Chicago' && s.startDate <= '2026-06-01' && s.endDate >= '2026-06-02'
    );
    assert.equal(chicagoCovers, undefined);
  });

  it('between-stay flight gap-fill: missing hotel in middle of trip', () => {
    // Trip starts with a brief Copenhagen day-room (Europe/Berlin TZ — Copenhagen
    // shares Central European Time), no hotel for the Edinburgh leg, then a London
    // hotel near the end. The Edinburgh flight in the gap should produce a London
    // segment so the Berlin TZ doesn't bleed forward across the missing-hotel days.
    const trips = [
      {
        summary: 'Tour',
        startDate: new Date('2026-06-26'),
        endDate: new Date('2026-07-13'),
        location: 'Edinburgh',
        geo: null
      }
    ];
    const flights = [{ arrivalDate: new Date('2026-06-27T22:20:00Z'), tzAbbr: 'BST', arrivalCity: 'Edinburgh' }];
    const stays = [
      {
        hotelName: 'Clarion',
        checkinDate: new Date('2026-06-27T01:00:00Z'),
        checkoutDate: new Date('2026-06-27T10:00:00Z'),
        timezone: 'Europe/Berlin'
      },
      {
        hotelName: 'Hampton',
        checkinDate: new Date('2026-07-11T15:00:00Z'),
        checkoutDate: new Date('2026-07-12T11:00:00Z'),
        timezone: 'Europe/London'
      }
    ];
    const segments = buildTimezoneSegments(trips, flights, stays);
    // Should have a London segment covering the Edinburgh gap (6/27 → 7/11)
    const ediSeg = segments.find((s) => s.label.includes('Edinburgh'));
    assert.ok(ediSeg);
    assert.equal(ediSeg.timezone, 'Europe/London');
    assert.equal(ediSeg.startDate, '2026-06-27');
    assert.equal(ediSeg.endDate, '2026-07-11');
  });

  it('unmatched-checkout first stay: pre-lodging anchored on next check-in', () => {
    // If the earliest stay has only a checkoutDate (TripIt emitted a checkout
    // with no matching check-in), using its checkoutDate as the pre-lodging
    // cutoff would mis-classify flights that occurred during the lodging.
    // The pre-lodging cutoff must come from the earliest known check-in.
    const trips = [
      { summary: 'Trip', startDate: new Date('2026-06-01'), endDate: new Date('2026-06-10'), location: '', geo: null }
    ];
    const flights = [
      // Flight that the bug would mis-cap: with orphan-checkout as cutoff,
      // segEnd would be 06-04 (orphan's checkout). Correct behavior caps
      // at the next REAL check-in (06-05).
      { arrivalDate: new Date('2026-06-03T10:00:00Z'), tzAbbr: 'EDT', arrivalCity: 'New York' }
    ];
    const stays = [
      {
        hotelName: 'Orphan Hotel',
        checkinDate: null,
        checkoutDate: new Date('2026-06-04T11:00:00Z'),
        timezone: 'America/Chicago'
      },
      {
        hotelName: 'Real Hotel',
        checkinDate: new Date('2026-06-05T15:00:00Z'),
        checkoutDate: new Date('2026-06-09T11:00:00Z'),
        timezone: 'America/Denver'
      }
    ];
    const segments = buildTimezoneSegments(trips, flights, stays);
    // The pre-lodging NY segment must end at the next real check-in (06-05),
    // never at the orphan's checkout (06-04). Anchoring on the orphan would
    // misclassify the lodging-coverage window between checkout and real
    // check-in.
    const nySeg = segments.find((s) => s.timezone === 'America/New_York');
    assert.ok(nySeg, 'expected a pre-lodging NY segment for the 06-03 flight');
    assert.ok(
      nySeg.endDate >= '2026-06-05',
      'NY segment must extend at least to the real check-in, not be capped by the orphan checkout'
    );
  });

  it('west-of-UTC last-day late-night flight produces its own segment', () => {
    // First flight arrives in NY (the trip's destination) on day 1.
    // Return flight arrives in Chicago at 06-08 03:00 UTC (22:00 CDT
    // 06-07) — past tripEnd UTC but on the user's last local day.
    // The Chicago segment must exist as a distinct entry, not be
    // collapsed into the NY segment. Using distinct TZs (NY vs
    // Chicago) is what proves the late-night arrival was honored.
    const trips = [
      {
        summary: 'Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-08'),
        location: 'NY',
        geo: null,
        tripId: '100'
      }
    ];
    const flights = [
      { arrivalDate: new Date('2026-06-01T14:00:00Z'), tzAbbr: 'EDT', arrivalCity: 'New York', tripId: '100' },
      { arrivalDate: new Date('2026-06-08T03:00:00Z'), tzAbbr: 'CDT', arrivalCity: 'Chicago', tripId: '100' }
    ];
    const segments = buildTimezoneSegments(trips, flights);
    const ny = segments.find((s) => s.timezone === 'America/New_York');
    const chicago = segments.find((s) => s.timezone === 'America/Chicago');
    assert.ok(ny, 'first-flight NY segment must exist');
    assert.ok(chicago, 'late-night Chicago return segment must exist (distinct TZ proves it was honored)');
    assert.ok(chicago.startDate < chicago.endDate, 'Chicago segment must have positive duration');
  });

  it('east-of-UTC first-day flight is attributed by tripId', () => {
    // Tokyo trip; flight arrives 05-31 22:00 UTC — on the user's first
    // local day (06-01 JST) but before tripStart UTC. Trip ID matching
    // attributes correctly without needing a date-window buffer.
    const trips = [
      {
        summary: 'Tokyo Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-05'),
        location: 'Tokyo',
        geo: null,
        tripId: '200'
      }
    ];
    const flights = [
      { arrivalDate: new Date('2026-05-31T22:00:00Z'), tzAbbr: 'JST', arrivalCity: 'Tokyo', tripId: '200' }
    ];
    const segments = buildTimezoneSegments(trips, flights);
    const tokyo = segments.find((s) => s.timezone === 'Asia/Tokyo');
    assert.ok(tokyo, 'first-day flight before tripStart UTC should still produce a Tokyo segment');
  });

  it('trip with tripId rejects records without tripId (no buffer fallback)', () => {
    // Trip has a parsed tripId. A flight in the trip's date window but
    // without a tripId (URL parsing failed) must NOT attach — it could
    // be from an adjacent trip that lost its URL. Trip-ID is
    // authoritative once parsed.
    const trips = [
      {
        summary: 'Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-10'),
        location: 'Berlin',
        geo: null,
        tripId: 'X'
      }
    ];
    const flights = [
      { arrivalDate: new Date('2026-06-01T14:00:00Z'), tzAbbr: 'CEST', arrivalCity: 'Berlin', tripId: 'X' },
      // No tripId — must be excluded.
      { arrivalDate: new Date('2026-06-05T15:00:00Z'), tzAbbr: 'EDT', arrivalCity: 'New York' }
    ];
    const segments = buildTimezoneSegments(trips, flights);
    const stray = segments.find((s) => s.timezone === 'America/New_York');
    assert.equal(stray, undefined, 'flight without tripId must not attach when trip has tripId');
  });

  it('trip without tripId still attaches its records (URL-less trip event edge case)', () => {
    // Trip-level event has no parsed tripId (malformed/URL-less
    // description), but child flights have IDs. Strict matching would
    // orphan the records; the date-overlap fallback applies when the
    // trip itself lacks an ID.
    const trips = [
      {
        summary: 'URL-less Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-10'),
        location: 'Berlin',
        geo: null /* no tripId */
      }
    ];
    const flights = [
      { arrivalDate: new Date('2026-06-01T14:00:00Z'), tzAbbr: 'CEST', arrivalCity: 'Berlin', tripId: 'A' }
    ];
    const segments = buildTimezoneSegments(trips, flights);
    const berlin = segments.find((s) => s.timezone === 'Europe/Berlin');
    assert.ok(berlin, 'records with IDs must still attach when trip has no ID (date-overlap fallback)');
  });

  it('partial GEO covers single-sided open-ended stay alongside resolved stay', () => {
    // Resolved leading stay + trailing TZ-less open-ended stay (only
    // checkin, no checkout). Without extending the missing checkout to
    // trip end, the GEO window stops at the open-ended stay's checkin
    // and the trailing days fall back to the default timezone.
    const trips = [
      {
        summary: 'Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-15'),
        location: 'Cancun',
        geo: { lat: 21.1619, lon: -86.8515 },
        tripId: 'X'
      }
    ];
    const stays = [
      {
        hotelName: 'Resolved',
        checkinDate: new Date('2026-06-02T15:00:00Z'),
        checkoutDate: new Date('2026-06-05T11:00:00Z'),
        timezone: 'Europe/Berlin',
        tripId: 'X'
      },
      {
        hotelName: 'TZ-less Open-ended',
        checkinDate: new Date('2026-06-08T15:00:00Z'),
        checkoutDate: null,
        timezone: null,
        tripId: 'X'
      }
    ];
    const segments = buildTimezoneSegments(trips, [], stays);
    const cancun = segments.find((s) => s.timezone === 'America/Cancun');
    assert.ok(cancun, 'partial GEO must emit when a TZ-less stay coexists with a resolved one');
    // The GEO window must extend past the open-ended stay's checkin to
    // cover trailing days — using only observed timestamps would clip it.
    assert.ok(
      cancun.endDate > '2026-06-08',
      `GEO endDate must extend beyond the open-ended stay's checkin, got ${cancun.endDate}`
    );
  });

  it('partial GEO uses checkout-only stays for window start', () => {
    // Leading stay is checkout-only (TripIt missed checkin). Later stay
    // is resolved with checkin/checkout. Without using the orphan's
    // checkoutDate, stayStart would jump to the later stay's checkin
    // and the orphan's days would be uncovered.
    const trips = [
      {
        summary: 'Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-15'),
        location: 'Cancun',
        geo: { lat: 21.1619, lon: -86.8515 },
        tripId: 'X'
      }
    ];
    const stays = [
      // Leading orphan (TZ-less, no checkin) — its checkout is the only
      // boundary signal for the leading window.
      {
        hotelName: 'Leading Orphan',
        checkinDate: null,
        checkoutDate: new Date('2026-06-04T11:00:00Z'),
        timezone: null,
        tripId: 'X'
      },
      {
        hotelName: 'Real',
        checkinDate: new Date('2026-06-08T15:00:00Z'),
        checkoutDate: new Date('2026-06-12T11:00:00Z'),
        timezone: 'America/Denver',
        tripId: 'X'
      }
    ];
    const segments = buildTimezoneSegments(trips, [], stays);
    const cancun = segments.find((s) => s.timezone === 'America/Cancun');
    assert.ok(cancun);
    assert.ok(
      cancun.startDate <= '2026-06-04',
      `GEO window must include the leading orphan checkout, got startDate=${cancun.startDate}`
    );
  });

  it('flight from adjacent trip does not bleed (different tripId)', () => {
    // Trip A's outbound flight has Trip A's ID; the next trip's outbound
    // flight has a different ID and lands one day past Trip A's endDate.
    // Trip-ID matching cleanly excludes it.
    const trips = [
      {
        summary: 'Trip A',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-04'),
        location: 'Berlin',
        geo: null,
        tripId: 'A'
      }
    ];
    const flights = [
      { arrivalDate: new Date('2026-06-01T14:00:00Z'), tzAbbr: 'CEST', arrivalCity: 'Berlin', tripId: 'A' },
      // Next-trip outbound — different tripId, must NOT attach to Trip A.
      { arrivalDate: new Date('2026-06-05T15:00:00Z'), tzAbbr: 'EDT', arrivalCity: 'New York', tripId: 'B' }
    ];
    const segments = buildTimezoneSegments(trips, flights);
    const stray = segments.find((s) => s.timezone === 'America/New_York');
    assert.equal(stray, undefined, 'next-trip flight must not produce a Trip A segment');
    const berlin = segments.find((s) => s.timezone === 'Europe/Berlin');
    assert.ok(berlin);
    assert.ok(berlin.endDate <= '2026-06-04', 'Berlin segment must not extend past Trip A endDate');
  });

  it('adjacent-trip stay does not attach (different tripId)', () => {
    const trips = [
      {
        summary: 'Trip A',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-04'),
        location: 'Berlin',
        geo: null,
        tripId: 'A'
      }
    ];
    const flights = [
      { arrivalDate: new Date('2026-06-01T14:00:00Z'), tzAbbr: 'CEST', arrivalCity: 'Berlin', tripId: 'A' }
    ];
    const stays = [
      {
        hotelName: 'Next Trip Hotel',
        checkinDate: new Date('2026-06-04T14:00:00Z'),
        checkoutDate: new Date('2026-06-08T11:00:00Z'),
        timezone: 'America/New_York',
        tripId: 'B'
      }
    ];
    const segments = buildTimezoneSegments(trips, flights, stays);
    const berlin = segments.find((s) => s.timezone === 'Europe/Berlin');
    assert.ok(berlin, "Trip A's flight-derived Berlin segment must survive");
    assert.equal(berlin.label, 'Trip A - Berlin');
    const stray = segments.find((s) => s.timezone === 'America/New_York');
    assert.equal(stray, undefined, 'next-trip hotel (different tripId) must not produce a Trip A segment');
  });

  it('timezone-less stay still anchors boundaries (no flight bleed during the stay)', () => {
    // A real stay whose TZ couldn't be resolved must still influence
    // firstCheckinDate. Otherwise a flight arriving during that stay would
    // be classified as pre-lodging and emit a segment over the lodging days.
    const trips = [
      { summary: 'Trip', startDate: new Date('2026-06-01'), endDate: new Date('2026-06-10'), location: '', geo: null }
    ];
    const flights = [
      // Arrives during the timezone-less stay — must NOT be pre-lodging.
      { arrivalDate: new Date('2026-06-04T10:00:00Z'), tzAbbr: 'EDT', arrivalCity: 'New York' }
    ];
    const stays = [
      // Timezone-less stay (resolution failed) covering 06-02 → 06-06.
      {
        hotelName: 'Mystery Inn',
        checkinDate: new Date('2026-06-02T15:00:00Z'),
        checkoutDate: new Date('2026-06-06T11:00:00Z'),
        timezone: null
      },
      {
        hotelName: 'Real Hotel',
        checkinDate: new Date('2026-06-07T15:00:00Z'),
        checkoutDate: new Date('2026-06-09T11:00:00Z'),
        timezone: 'America/Denver'
      }
    ];
    const segments = buildTimezoneSegments(trips, flights, stays);
    const nySeg = segments.find((s) => s.timezone === 'America/New_York');
    // The 06-04 NY flight is AFTER the (TZ-less) Mystery Inn check-in, so
    // it must NOT be classified as pre-lodging. It also isn't a between-stay
    // flight (next stay has no checkin? it has — Real Hotel checks in 06-07,
    // Mystery Inn checks out 06-06: gap exists 06-06→06-07, but the 06-04
    // flight is BEFORE the gap). So no NY segment should be produced.
    assert.equal(nySeg, undefined, 'flight arriving during a TZ-less stay must not become a pre-lodging segment');
  });

  it('carry-over unmatched checkout from previous trip does not bleed', () => {
    // The previous trip's last hotel has a checkout on the morning of THIS
    // trip's start day. extractLodging surfaces it as a checkin-less stay
    // and tags it with the PREVIOUS trip's ID. Trip-ID matching cleanly
    // attributes it to the right trip — no carry-over bleed into the new
    // trip's segments.
    const trips = [
      {
        summary: 'New Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-05'),
        location: 'Berlin',
        geo: null,
        tripId: 'NEW'
      }
    ];
    const flights = [
      { arrivalDate: new Date('2026-06-01T14:00:00Z'), tzAbbr: 'CEST', arrivalCity: 'Berlin', tripId: 'NEW' }
    ];
    const stays = [
      // Carry-over: previous trip's hotel checkout at 9 AM new-trip-start.
      // Different tripId — TripIt files it under the previous trip.
      {
        hotelName: 'Previous Hotel',
        checkinDate: null,
        checkoutDate: new Date('2026-06-01T09:00:00Z'),
        timezone: 'America/Chicago',
        tripId: 'PREV'
      }
    ];
    const segments = buildTimezoneSegments(trips, flights, stays);
    // Berlin flight-derived segment must drive the trip; carry-over Chicago
    // must not appear at all.
    const stray = segments.find((s) => s.timezone === 'America/Chicago');
    assert.equal(stray, undefined, 'carry-over hotel checkout must not produce a segment in the new trip');
    const berlin = segments.find((s) => s.timezone === 'Europe/Berlin');
    assert.ok(berlin, 'flight-derived Berlin segment must drive the new trip');
  });

  it('legitimate within-trip orphan checkout (well past trip start) is honored', () => {
    // Mid-trip unmatched checkout (TripIt missed the check-in event):
    // checkout falls late on day 4, well past the 12-hour carry-over
    // cutoff. The orphan's TZ should cover its window in the trip.
    const trips = [
      { summary: 'Trip', startDate: new Date('2026-06-01'), endDate: new Date('2026-06-10'), location: '', geo: null }
    ];
    const stays = [
      {
        hotelName: 'Orphan Mid-Trip',
        checkinDate: null,
        checkoutDate: new Date('2026-06-04T14:00:00Z'),
        timezone: 'America/Chicago'
      }
    ];
    const segments = buildTimezoneSegments(trips, [], stays);
    const chicagoSeg = segments.find((s) => s.timezone === 'America/Chicago');
    assert.ok(chicagoSeg, 'legitimate within-trip orphan must produce a segment');
    // Must have positive duration — a zero-length segment would be dropped
    // by the production sync pipeline before reaching Reclaim.
    assert.ok(chicagoSeg.startDate < chicagoSeg.endDate, 'orphan segment must have positive duration');
  });

  it('resolved orphan checkout after a resolved stay still emits a real segment', () => {
    // Stays sequence: a normal resolved stay 06-02→06-04, then an orphan
    // (TZ but no checkin) checking out 06-08. Without trailing-stay
    // handling that stops before resolved orphans, the prior segment
    // would extend to the orphan's checkout and the orphan's own
    // segment would collapse to zero length.
    const trips = [
      {
        summary: 'Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-10'),
        location: '',
        geo: null,
        tripId: 'X'
      }
    ];
    const stays = [
      {
        hotelName: 'First',
        checkinDate: new Date('2026-06-02T15:00:00Z'),
        checkoutDate: new Date('2026-06-04T11:00:00Z'),
        timezone: 'America/Chicago',
        tripId: 'X'
      },
      {
        hotelName: 'Resolved Orphan',
        checkinDate: null,
        checkoutDate: new Date('2026-06-08T11:00:00Z'),
        timezone: 'America/Denver',
        tripId: 'X'
      }
    ];
    const segments = buildTimezoneSegments(trips, [], stays);
    const orphanSeg = segments.find((s) => s.timezone === 'America/Denver');
    assert.ok(orphanSeg);
    assert.ok(orphanSeg.startDate < orphanSeg.endDate, 'resolved orphan must have positive duration');
    const firstSeg = segments.find((s) => s.timezone === 'America/Chicago');
    assert.ok(firstSeg);
    assert.ok(firstSeg.endDate <= '2026-06-04', 'first stay must not reach into the orphan window');
  });

  it('trailing TZ-less stays still get coverage from the prior resolved TZ', () => {
    // Last resolved stay is followed by TZ-less stays that extend toward
    // trip end. The resolved segment must extend through them rather than
    // ending at its own checkout, otherwise trailing unresolved-hotel days
    // fall back to the default timezone.
    const trips = [
      { summary: 'Trip', startDate: new Date('2026-06-01'), endDate: new Date('2026-06-15'), location: '', geo: null }
    ];
    const stays = [
      {
        hotelName: 'Berlin Hotel',
        checkinDate: new Date('2026-06-02T15:00:00Z'),
        checkoutDate: new Date('2026-06-05T11:00:00Z'),
        timezone: 'Europe/Berlin'
      },
      {
        hotelName: 'Mystery Late',
        checkinDate: new Date('2026-06-05T15:00:00Z'),
        checkoutDate: new Date('2026-06-09T11:00:00Z'),
        timezone: null
      }
    ];
    const segments = buildTimezoneSegments(trips, [], stays);
    const berlinSeg = segments.find((s) => s.timezone === 'Europe/Berlin');
    assert.ok(berlinSeg);
    assert.equal(berlinSeg.endDate, '2026-06-09', "Berlin should extend to the trailing TZ-less stay's checkout");
  });

  it('orphan checkout does not eclipse an earlier resolved stay back to trip start', () => {
    // Resolved Berlin stay days 2-5, then a mid-trip orphan checkout day 8.
    // Without lastEmittedEnd tracking, the orphan would start at rangeStart
    // (trip.startDate) and emit a segment day 1 → day 8 in its own TZ,
    // eclipsing the Berlin segment after dedup-clip.
    const trips = [
      { summary: 'Trip', startDate: new Date('2026-06-01'), endDate: new Date('2026-06-12'), location: '', geo: null }
    ];
    const stays = [
      {
        hotelName: 'Berlin',
        checkinDate: new Date('2026-06-02T15:00:00Z'),
        checkoutDate: new Date('2026-06-05T11:00:00Z'),
        timezone: 'Europe/Berlin'
      },
      {
        hotelName: 'Mid-trip Orphan',
        checkinDate: null,
        checkoutDate: new Date('2026-06-08T11:00:00Z'),
        timezone: 'America/Chicago'
      }
    ];
    const segments = buildTimezoneSegments(trips, [], stays);
    const berlinSeg = segments.find((s) => s.timezone === 'Europe/Berlin');
    const orphanSeg = segments.find((s) => s.timezone === 'America/Chicago');
    assert.ok(berlinSeg);
    assert.ok(orphanSeg);
    // Orphan must not start before the Berlin checkout — otherwise it would
    // eclipse Berlin all the way back to the trip start.
    assert.ok(
      orphanSeg.startDate >= '2026-06-05',
      `orphan start ${orphanSeg.startDate} must be at or after the previous resolved stay's checkout`
    );
  });

  it('TZ-less stay between resolved stays does not leave a gap', () => {
    // A resolved stay (Berlin), followed by a TZ-less stay, followed by
    // another resolved stay (London). The Berlin segment should extend
    // across the TZ-less window to the London check-in, not end at the
    // TZ-less stay's check-in (which would leave the unresolved-hotel
    // days falling back to Reclaim's default timezone).
    const trips = [
      { summary: 'Trip', startDate: new Date('2026-06-01'), endDate: new Date('2026-06-15'), location: '', geo: null }
    ];
    const stays = [
      {
        hotelName: 'Berlin Hotel',
        checkinDate: new Date('2026-06-02T15:00:00Z'),
        checkoutDate: new Date('2026-06-05T11:00:00Z'),
        timezone: 'Europe/Berlin'
      },
      {
        hotelName: 'Mystery',
        checkinDate: new Date('2026-06-05T15:00:00Z'),
        checkoutDate: new Date('2026-06-08T11:00:00Z'),
        timezone: null
      },
      {
        hotelName: 'London Hotel',
        checkinDate: new Date('2026-06-08T15:00:00Z'),
        checkoutDate: new Date('2026-06-12T11:00:00Z'),
        timezone: 'Europe/London'
      }
    ];
    const segments = buildTimezoneSegments(trips, [], stays);
    const berlinSeg = segments.find((s) => s.timezone === 'Europe/Berlin');
    assert.ok(berlinSeg);
    // Berlin extends to London check-in, not Mystery's check-in.
    assert.equal(
      berlinSeg.endDate,
      '2026-06-08',
      'Berlin segment should extend across TZ-less stay to London check-in'
    );
  });

  it('GEO segment does not eclipse pre-lodging flight at trip edge', () => {
    // Pre-lodging flight starts on the same calendar day as the GEO
    // fallback segment. If GEO covers the whole trip window, dedup
    // (which clips by startDate day) eclipses the flight segment.
    // GEO bounded to the stay window leaves the flight segment alone.
    const trips = [
      {
        summary: 'Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-10'),
        location: 'Cancun',
        geo: { lat: 21.1619, lon: -86.8515 },
        tripId: 'X'
      }
    ];
    const flights = [
      // Pre-lodging arrival on day 1 — must produce a segment that survives
      // through dedup, not be eclipsed by a competing GEO segment at the same
      // start date.
      { arrivalDate: new Date('2026-06-01T14:00:00Z'), tzAbbr: 'EDT', arrivalCity: 'Atlanta', tripId: 'X' }
    ];
    const stays = [
      {
        hotelName: 'Mystery Resort',
        checkinDate: new Date('2026-06-02T15:00:00Z'),
        checkoutDate: new Date('2026-06-08T11:00:00Z'),
        timezone: null,
        tripId: 'X'
      }
    ];
    const segments = buildTimezoneSegments(trips, flights, stays);
    // Pin the future-filter reference date before the fixtures so this test
    // stays deterministic as wall-clock time moves past June 2026.
    const dedup = deduplicateSegments(filterFutureSegments(segments, '2026-05-01'));
    // Atlanta segment must exist post-dedup, covering at least one day
    // before the stay check-in — i.e. the pre-lodging flight survived.
    const atl = dedup.find((s) => s.timezone === 'America/New_York');
    assert.ok(atl, 'pre-lodging Atlanta segment must survive dedup, not be eclipsed by GEO');
    assert.ok(atl.startDate <= '2026-06-01' && atl.endDate >= '2026-06-02');
  });

  it('GEO covers leading TZ-less stay window when later stay is resolved', () => {
    // Stays: TZ-less leading then resolved trailing. Lodging-primary emits
    // only the resolved segment from its check-in. Days during the leading
    // TZ-less stay are uncovered by lodging; GEO must cover them, bounded
    // to the stay window (earliest checkin to latest checkout).
    const trips = [
      {
        summary: 'Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-15'),
        location: 'Cancun',
        geo: { lat: 21.1619, lon: -86.8515 },
        tripId: 'X'
      }
    ];
    const stays = [
      {
        hotelName: 'Mystery Leading',
        checkinDate: new Date('2026-06-02T15:00:00Z'),
        checkoutDate: new Date('2026-06-05T11:00:00Z'),
        timezone: null,
        tripId: 'X'
      },
      {
        hotelName: 'Real',
        checkinDate: new Date('2026-06-05T15:00:00Z'),
        checkoutDate: new Date('2026-06-12T11:00:00Z'),
        timezone: 'America/Denver',
        tripId: 'X'
      }
    ];
    const segments = buildTimezoneSegments(trips, [], stays);
    const cancun = segments.find((s) => s.timezone === 'America/Cancun');
    assert.ok(cancun, 'GEO fallback must emit when any stay is TZ-less');
    // GEO must start at the earliest check-in (06-02), not at trip start (06-01).
    assert.equal(cancun.startDate, '2026-06-02');
  });

  it('GEO covers single-sided TZ-less stay with positive duration', () => {
    // TZ-less stay with only a checkin (open-ended). Earlier code emitted
    // a zero-length GEO segment that filterFutureSegments dropped.
    const trips = [
      {
        summary: 'Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-10'),
        location: 'Cancun',
        geo: { lat: 21.1619, lon: -86.8515 },
        tripId: 'X'
      }
    ];
    const stays = [
      {
        hotelName: 'Open-ended Mystery',
        checkinDate: new Date('2026-06-03T15:00:00Z'),
        checkoutDate: null,
        timezone: null,
        tripId: 'X'
      }
    ];
    const segments = buildTimezoneSegments(trips, [], stays);
    const cancun = segments.find((s) => s.timezone === 'America/Cancun');
    assert.ok(cancun, 'partial GEO must fire even when stay has only one boundary');
    assert.ok(cancun.startDate < cancun.endDate, 'partial GEO segment must have positive duration');
  });

  it('partial GEO is clamped to the trip window', () => {
    // Fallback-attributed (no-tripId) stay extends slightly past the trip
    // window via matchesTrip's buffer. The emitted GEO segment must NOT
    // extend past trip.endDate or before trip.startDate.
    const trips = [
      {
        summary: 'Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-10'),
        location: 'Cancun',
        geo: { lat: 21.1619, lon: -86.8515 }
      }
    ];
    const stays = [
      // No tripId on either side — matchesTrip uses the date-overlap
      // fallback. Checkin within window; checkout 6h past trip end.
      {
        hotelName: 'Spillover Mystery',
        checkinDate: new Date('2026-06-09T15:00:00Z'),
        checkoutDate: new Date('2026-06-10T06:00:00Z'),
        timezone: null
      }
    ];
    const segments = buildTimezoneSegments(trips, [], stays);
    const cancun = segments.find((s) => s.timezone === 'America/Cancun');
    assert.ok(cancun);
    assert.ok(cancun.endDate <= '2026-06-10', 'GEO endDate must not exceed trip endDate');
    assert.ok(cancun.startDate >= '2026-06-01', 'GEO startDate must not precede trip startDate');
  });

  it('no-checkout prev stay leaves a window for a following resolved orphan', () => {
    // First stay has a checkin but no checkout (data-quality issue), the
    // next stay is a resolved orphan with a known checkout. Without the
    // 1-day reservation, the prev stay extended to rangeEnd and the
    // orphan collapsed to a zero/negative-length segment.
    const trips = [
      {
        summary: 'Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-15'),
        location: '',
        geo: null,
        tripId: 'X'
      }
    ];
    const stays = [
      {
        hotelName: 'No-Checkout Prev',
        checkinDate: new Date('2026-06-02T15:00:00Z'),
        checkoutDate: null,
        timezone: 'America/Chicago',
        tripId: 'X'
      },
      {
        hotelName: 'Orphan Next',
        checkinDate: null,
        checkoutDate: new Date('2026-06-08T11:00:00Z'),
        timezone: 'America/Denver',
        tripId: 'X'
      }
    ];
    const segments = buildTimezoneSegments(trips, [], stays);
    const orphan = segments.find((s) => s.timezone === 'America/Denver');
    assert.ok(orphan, 'orphan must still emit a segment when prev has no checkout');
    assert.ok(orphan.startDate < orphan.endDate, 'orphan segment must have positive duration');
    const prev = segments.find((s) => s.timezone === 'America/Chicago');
    assert.ok(prev);
    // Prev must not extend all the way to trip end.
    assert.ok(prev.endDate < '2026-06-15', `prev must not extend to rangeEnd, got endDate=${prev.endDate}`);
  });

  it('TZ-less stays + flights + no GEO falls through to flight-only path', () => {
    // No resolved stay, no GEO. Lodging-primary would produce no
    // segments; the trip would be silently empty. Should fall through
    // to flight-only so flight arrivals still drive the timeline.
    const trips = [
      {
        summary: 'Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-10'),
        location: '',
        geo: null,
        tripId: 'X'
      }
    ];
    const flights = [
      { arrivalDate: new Date('2026-06-01T14:00:00Z'), tzAbbr: 'CDT', arrivalCity: 'Chicago', tripId: 'X' },
      { arrivalDate: new Date('2026-06-09T22:00:00Z'), tzAbbr: 'CDT', arrivalCity: 'Nashville', tripId: 'X' }
    ];
    const stays = [
      {
        hotelName: 'Mystery',
        checkinDate: new Date('2026-06-02T15:00:00Z'),
        checkoutDate: new Date('2026-06-08T11:00:00Z'),
        timezone: null,
        tripId: 'X'
      }
    ];
    const segments = buildTimezoneSegments(trips, flights, stays);
    const chicagoSeg = segments.find((s) => s.timezone === 'America/Chicago');
    assert.ok(chicagoSeg, 'flight-derived Chicago segment must exist when no resolved stay and no GEO');
  });

  it('post-lodging skipped when last stay is open-ended (no checkout)', () => {
    // Last stay has no checkout — the user may still be there. Anchoring
    // on an earlier stay's checkout would manufacture a post-lodging
    // segment inside the still-ongoing lodging window. Conservative
    // behavior: skip post-lodging entirely; the trailing days fall under
    // the open-ended stay's segment via lodging-segments.
    const trips = [
      {
        summary: 'Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-15'),
        location: '',
        geo: null,
        tripId: 'X'
      }
    ];
    const flights = [
      { arrivalDate: new Date('2026-06-08T22:00:00Z'), tzAbbr: 'CDT', arrivalCity: 'Nashville', tripId: 'X' }
    ];
    const stays = [
      {
        hotelName: 'First',
        checkinDate: new Date('2026-06-02T15:00:00Z'),
        checkoutDate: new Date('2026-06-05T11:00:00Z'),
        timezone: 'Europe/Berlin',
        tripId: 'X'
      },
      {
        hotelName: 'Open-ended Last',
        checkinDate: new Date('2026-06-06T15:00:00Z'),
        checkoutDate: null,
        timezone: 'Europe/London',
        tripId: 'X'
      }
    ];
    const segments = buildTimezoneSegments(trips, flights, stays);
    // No post-lodging Chicago segment from the 06-08 flight — the
    // open-ended London stay still claims the trip end.
    const homeAfterCheckout = segments.find((s) => s.timezone === 'America/Chicago' && s.startDate >= '2026-06-08');
    assert.equal(homeAfterCheckout, undefined, 'post-lodging must not fire while last stay is still open-ended');
  });

  it('orphan-only stay claims its window; flights without checkin context are not pre-lodging', () => {
    // The only stay is an orphan checkout — we know the user was at
    // that hotel UNTIL checkout, but not when they arrived. A flight
    // arriving before the checkout could have been DURING the stay
    // (e.g., a day trip), so it must NOT be classified as pre-lodging
    // and steal the orphan's TZ window. The orphan claims trip start
    // → checkout itself.
    const trips = [
      {
        summary: 'Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-15'),
        location: '',
        geo: null,
        tripId: 'X'
      }
    ];
    const flights = [
      { arrivalDate: new Date('2026-06-01T14:00:00Z'), tzAbbr: 'EDT', arrivalCity: 'Atlanta', tripId: 'X' }
    ];
    const stays = [
      {
        hotelName: 'Orphan Only',
        checkinDate: null,
        checkoutDate: new Date('2026-06-08T11:00:00Z'),
        timezone: 'America/Denver',
        tripId: 'X'
      }
    ];
    const segments = buildTimezoneSegments(trips, flights, stays);
    // Pin the future-filter reference date before the fixtures so this test
    // stays deterministic as wall-clock time moves past June 2026.
    const dedup = deduplicateSegments(filterFutureSegments(segments, '2026-05-01'));
    const denver = dedup.find((s) => s.timezone === 'America/Denver');
    assert.ok(denver, 'orphan must claim its window when no real check-in exists');
    // No NY pre-lodging segment should appear before the orphan's window
    // — a flight arriving during a checkout-only stay can't be confidently
    // classified as pre-lodging.
    const nyEclipsing = dedup.find((s) => s.timezone === 'America/New_York' && s.startDate < '2026-06-08');
    assert.equal(
      nyEclipsing,
      undefined,
      'flight before orphan checkout must not become pre-lodging when no real checkin exists'
    );
  });

  it("orphan stay segment ends at its own checkout, not at next stay's checkin", () => {
    // Orphan checkout 6/4 followed by a real hotel that doesn't check in
    // until 6/10. The only evidence we have for the orphan is that the
    // user was there UNTIL 6/4 — extending its TZ through 6/10 would
    // claim days the user was elsewhere.
    const trips = [
      {
        summary: 'Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-15'),
        location: '',
        geo: null,
        tripId: 'X'
      }
    ];
    const stays = [
      {
        hotelName: 'Orphan',
        checkinDate: null,
        checkoutDate: new Date('2026-06-04T11:00:00Z'),
        timezone: 'America/Chicago',
        tripId: 'X'
      },
      {
        hotelName: 'Real',
        checkinDate: new Date('2026-06-10T15:00:00Z'),
        checkoutDate: new Date('2026-06-12T11:00:00Z'),
        timezone: 'America/Denver',
        tripId: 'X'
      }
    ];
    const segments = buildTimezoneSegments(trips, [], stays);
    const orphanSeg = segments.find((s) => s.timezone === 'America/Chicago');
    assert.ok(orphanSeg);
    assert.ok(
      orphanSeg.endDate <= '2026-06-04',
      `orphan TZ must not extend past its checkout, got endDate=${orphanSeg.endDate}`
    );
  });

  it('extractLodging does not pair check-in and check-out across different trips', () => {
    // Same hotel name, two trips. The pairing logic was hotel-name +
    // date-proximity only; without the tripId guard, the first trip's
    // check-in could pair with the second trip's check-out.
    const checkin1 = makeLodgingCheckin('Hilton Garden Inn', '2026-06-01T15:00:00Z', { tzAbbr: 'CET', uid: 'ci1' });
    checkin1.description = `https://www.tripit.com/trip/show/id/100\n${checkin1.description}`;
    const checkout1 = makeLodgingCheckout('Hilton Garden Inn', '2026-06-03T11:00:00Z', { tzAbbr: 'CET', uid: 'co1' });
    checkout1.description = `https://www.tripit.com/trip/show/id/100\n${checkout1.description}`;
    const checkin2 = makeLodgingCheckin('Hilton Garden Inn', '2026-06-15T15:00:00Z', { tzAbbr: 'CET', uid: 'ci2' });
    checkin2.description = `https://www.tripit.com/trip/show/id/200\n${checkin2.description}`;
    const checkout2 = makeLodgingCheckout('Hilton Garden Inn', '2026-06-17T11:00:00Z', { tzAbbr: 'CET', uid: 'co2' });
    checkout2.description = `https://www.tripit.com/trip/show/id/200\n${checkout2.description}`;
    const stays = extractLodging([checkin1, checkout1, checkin2, checkout2]);
    assert.equal(stays.length, 2, 'two trips should produce two distinct stays');
    const tripIds = stays.map((s) => s.tripId).sort();
    assert.deepEqual(tripIds, ['100', '200']);
    // Each stay's checkout must be on the SAME trip's date, not the other's.
    const trip100 = stays.find((s) => s.tripId === '100');
    const trip200 = stays.find((s) => s.tripId === '200');
    assert.equal(trip100.checkoutDate.toISOString().slice(0, 10), '2026-06-03');
    assert.equal(trip200.checkoutDate.toISOString().slice(0, 10), '2026-06-17');
  });

  it("extractLodging never pairs URL-less checkin with URL'd checkout (or vice versa)", () => {
    // A URL-less checkin (data quality issue) must NOT pair with a
    // checkout that does have a tripId — that would re-introduce the
    // cross-trip pairing bug. Only same-id matches in pass 1; only
    // both-missing in pass 2.
    const ciNoUrl = makeLodgingCheckin('Hilton', '2026-06-01T15:00:00Z', { tzAbbr: 'EDT', uid: 'a' });
    ciNoUrl.description = 'no URL here\n3:00 PM EDT\n[Lodging] Arrive Hilton';
    const coWithId = makeLodgingCheckout('Hilton', '2026-06-03T11:00:00Z', { tzAbbr: 'EDT', uid: 'b' });
    coWithId.description = `https://www.tripit.com/trip/show/id/500\n${coWithId.description}`;
    const stays = extractLodging([ciNoUrl, coWithId]);
    // The URL-less checkin and URL'd checkout must not pair into one stay.
    // Either two unmatched stays (one with checkout only, one with checkin
    // only) or some other split — but never one stay with mismatched IDs.
    if (stays.length === 1) {
      assert.fail("URL-less checkin and URL'd checkout must not pair into a single stay");
    }
    assert.equal(stays.length, 2, 'should produce two unmatched stays, not one cross-id paired stay');
  });

  it('extractLodging dedupBy keeps same-hotel-same-time events from different trips', () => {
    // Edge case: two trips' check-ins for the same hotel chain happen at
    // the same UTC timestamp (rare; e.g., a late-night and a same-time
    // booking in different cities). dedupBy keying only on hotelName+time
    // would collapse one and lose its tripId.
    const ci1 = makeLodgingCheckin('Marriott', '2026-06-01T15:00:00Z', { tzAbbr: 'EDT', uid: 'a' });
    ci1.description = `https://www.tripit.com/trip/show/id/300\n${ci1.description}`;
    const co1 = makeLodgingCheckout('Marriott', '2026-06-02T11:00:00Z', { tzAbbr: 'EDT', uid: 'b' });
    co1.description = `https://www.tripit.com/trip/show/id/300\n${co1.description}`;
    const ci2 = makeLodgingCheckin('Marriott', '2026-06-01T15:00:00Z', { tzAbbr: 'CDT', uid: 'c' });
    ci2.description = `https://www.tripit.com/trip/show/id/400\n${ci2.description}`;
    const co2 = makeLodgingCheckout('Marriott', '2026-06-02T11:00:00Z', { tzAbbr: 'CDT', uid: 'd' });
    co2.description = `https://www.tripit.com/trip/show/id/400\n${co2.description}`;
    const stays = extractLodging([ci1, co1, ci2, co2]);
    assert.equal(stays.length, 2, 'same-hotel-same-time events from different trips must not collapse');
    const tripIds = new Set(stays.map((s) => s.tripId));
    assert.ok(tripIds.has('300') && tripIds.has('400'));
  });

  it('GEO covers TZ-less stay window even when gap-fill flights exist', () => {
    // Trip with flights AND a single TZ-less stay. Pre-lodging and
    // post-lodging flight gap-fill produce useful segments at the edges,
    // but the stay window itself has no resolvable TZ. The GEO fallback
    // must fire to cover those middle days; without it they fall back
    // to Reclaim's default timezone.
    const trips = [
      {
        summary: 'Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-10'),
        location: 'Cancun',
        geo: { lat: 21.1619, lon: -86.8515 },
        tripId: 'X'
      }
    ];
    const flights = [
      { arrivalDate: new Date('2026-06-01T14:00:00Z'), tzAbbr: 'CST', arrivalCity: 'Cancun', tripId: 'X' },
      { arrivalDate: new Date('2026-06-09T22:00:00Z'), tzAbbr: 'CST', arrivalCity: 'Nashville', tripId: 'X' }
    ];
    const stays = [
      {
        hotelName: 'Mystery Resort',
        checkinDate: new Date('2026-06-02T15:00:00Z'),
        checkoutDate: new Date('2026-06-08T11:00:00Z'),
        timezone: null,
        tripId: 'X'
      }
    ];
    const segments = buildTimezoneSegments(trips, flights, stays);
    // Cancun (GEO-derived) must appear so the unresolved-stay window has TZ coverage.
    const cancunSeg = segments.find((s) => s.timezone === 'America/Cancun');
    assert.ok(cancunSeg, 'GEO fallback must emit a segment when stay window is unresolved');
  });

  it('GEO fallback fires when lodging-primary produces no segments', () => {
    // Trip has a stay (so it enters the lodging-primary path) but the stay
    // has no resolved timezone and there are no usable flights. The
    // trip-level GEO must still produce a fallback segment instead of the
    // trip ending up with no timezone at all.
    const trips = [
      {
        summary: 'Beach Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-05'),
        location: 'Cancun',
        geo: { lat: 21.1619, lon: -86.8515 }
      }
    ];
    const stays = [
      {
        hotelName: 'Mystery Resort',
        checkinDate: new Date('2026-06-01T15:00:00Z'),
        checkoutDate: new Date('2026-06-04T11:00:00Z'),
        timezone: null
      }
    ];
    const segments = buildTimezoneSegments(trips, [], stays);
    assert.ok(segments.length >= 1, 'GEO fallback must produce a segment when lodging-primary emits nothing');
    const geoSeg = segments.find((s) => s.timezone === 'America/Cancun');
    assert.ok(geoSeg, 'expected GEO-derived Cancun segment as fallback');
  });

  it('post-lodging gap: return-home flight on last day', () => {
    // Trip ends with a hotel checkout, then a flight home before trip end.
    const trips = [
      {
        summary: 'Conf',
        startDate: new Date('2026-06-05'),
        endDate: new Date('2026-06-07'),
        location: 'London',
        geo: null
      }
    ];
    const flights = [{ arrivalDate: new Date('2026-06-06T22:09:00Z'), tzAbbr: 'CDT', arrivalCity: 'Nashville' }];
    const stays = [
      {
        hotelName: 'Hilton Heathrow',
        checkinDate: new Date('2026-06-05T15:00:00Z'),
        checkoutDate: new Date('2026-06-06T11:00:00Z'),
        timezone: 'Europe/London'
      }
    ];
    const segments = buildTimezoneSegments(trips, flights, stays);
    const homeSeg = segments.find((s) => s.timezone === 'America/Chicago');
    assert.ok(homeSeg);
    assert.equal(homeSeg.startDate, '2026-06-06');
    assert.equal(homeSeg.endDate, '2026-06-07');
  });
});

// ── deduplicateSegments ──

describe('deduplicateSegments', () => {
  it('merges consecutive segments with same timezone', () => {
    const segments = [
      { startDate: '2026-03-07', endDate: '2026-03-10', timezone: 'America/Chicago', label: 'A' },
      { startDate: '2026-03-10', endDate: '2026-03-15', timezone: 'America/Chicago', label: 'B' }
    ];
    const result = deduplicateSegments(segments);
    assert.equal(result.length, 1);
    assert.equal(result[0].startDate, '2026-03-07');
    assert.equal(result[0].endDate, '2026-03-15');
    assert.ok(result[0].label.includes('A'));
    assert.ok(result[0].label.includes('B'));
  });

  it('keeps segments with different timezones separate', () => {
    const segments = [
      { startDate: '2026-03-07', endDate: '2026-03-15', timezone: 'America/Chicago', label: 'A' },
      { startDate: '2026-03-15', endDate: '2026-03-18', timezone: 'America/New_York', label: 'B' }
    ];
    const result = deduplicateSegments(segments);
    assert.equal(result.length, 2);
  });

  it('returns empty array for empty input', () => {
    assert.deepEqual(deduplicateSegments([]), []);
  });

  it('sorts by start date before deduplicating', () => {
    const segments = [
      { startDate: '2026-03-15', endDate: '2026-03-18', timezone: 'America/Chicago', label: 'B' },
      { startDate: '2026-03-07', endDate: '2026-03-15', timezone: 'America/Chicago', label: 'A' }
    ];
    const result = deduplicateSegments(segments);
    assert.equal(result.length, 1);
    assert.equal(result[0].startDate, '2026-03-07');
    assert.equal(result[0].endDate, '2026-03-18');
  });

  it('clips overlapping segments with different timezones', () => {
    const segments = [
      { startDate: '2026-05-22', endDate: '2026-06-01', timezone: 'America/Chicago', label: 'Home' },
      { startDate: '2026-05-31', endDate: '2026-06-06', timezone: 'Europe/London', label: 'London' }
    ];
    const result = deduplicateSegments(segments);
    assert.equal(result.length, 2);
    assert.equal(result[0].endDate, '2026-05-31', 'first segment should be clipped to start of second');
    assert.equal(result[1].startDate, '2026-05-31');
    assert.equal(result[1].endDate, '2026-06-06');
  });

  it('removes segments fully eclipsed by a later-starting different-timezone segment', () => {
    const segments = [
      { startDate: '2026-05-10', endDate: '2026-05-12', timezone: 'America/Chicago', label: 'Short' },
      { startDate: '2026-05-10', endDate: '2026-05-20', timezone: 'Europe/London', label: 'Long' }
    ];
    const result = deduplicateSegments(segments);
    assert.equal(result.length, 1);
    assert.equal(result[0].timezone, 'Europe/London');
  });
});

// ── filterIgnoredTrips ──

describe('filterIgnoredTrips', () => {
  const trips = [
    { summary: 'Work trip to Berlin', startDate: new Date('2026-06-01'), endDate: new Date('2026-06-10') },
    { summary: "Daniel's Trip to London", startDate: new Date('2026-07-01'), endDate: new Date('2026-07-08') },
    { summary: 'Family vacation to Paris', startDate: new Date('2026-08-01'), endDate: new Date('2026-08-15') },
    { summary: 'Sarah and Daniel spring break', startDate: new Date('2026-04-01'), endDate: new Date('2026-04-10') }
  ];

  it('returns all trips when no ignore patterns', () => {
    const result = filterIgnoredTrips(trips);
    assert.equal(result.length, 4);
  });

  it('returns all trips when ignore lists are empty', () => {
    const result = filterIgnoredTrips(trips, [], []);
    assert.equal(result.length, 4);
  });

  it('filters by exact trip name (case-insensitive substring)', () => {
    const result = filterIgnoredTrips(trips, ['family vacation to paris'], []);
    assert.equal(result.length, 3);
    assert.ok(result.every((t) => t.summary !== 'Family vacation to Paris'));
  });

  it('filters by keyword', () => {
    const result = filterIgnoredTrips(trips, [], ['daniel']);
    assert.equal(result.length, 2);
    assert.deepEqual(
      result.map((t) => t.summary),
      ['Work trip to Berlin', 'Family vacation to Paris']
    );
  });

  it('filters by multiple keywords', () => {
    const result = filterIgnoredTrips(trips, [], ['daniel', 'family']);
    assert.equal(result.length, 1);
    assert.equal(result[0].summary, 'Work trip to Berlin');
  });

  it('combines trip names and keywords', () => {
    const result = filterIgnoredTrips(trips, ['work trip to berlin'], ['daniel']);
    assert.equal(result.length, 1);
    assert.equal(result[0].summary, 'Family vacation to Paris');
  });

  it('matching is case-insensitive', () => {
    const result = filterIgnoredTrips(trips, [], ['DANIEL']);
    assert.equal(result.length, 2);
  });

  it('partial substring match works', () => {
    const result = filterIgnoredTrips(trips, ['berlin'], []);
    assert.equal(result.length, 3);
    assert.ok(result.every((t) => !t.summary.includes('Berlin')));
  });

  it('non-matching patterns leave all trips intact', () => {
    const result = filterIgnoredTrips(trips, ['nonexistent'], ['nobody']);
    assert.equal(result.length, 4);
  });
});

// ── ignored trips excluded from segments and OOO ──

describe('ignored trips produce no segments or OOO candidates', () => {
  // Two trips: one work, one family. Each has its own flight.
  const workTrip = {
    summary: 'Work trip to Berlin',
    startDate: new Date('2026-06-01'),
    endDate: new Date('2026-06-10'),
    location: 'Berlin',
    geo: null
  };
  const familyTrip = {
    summary: "Daniel's Trip to London",
    startDate: new Date('2026-07-01'),
    endDate: new Date('2026-07-08'),
    location: 'London',
    geo: null
  };
  const allTrips = [workTrip, familyTrip];

  const berlinFlight = { arrivalDate: new Date('2026-06-01T14:00:00Z'), tzAbbr: 'CET', arrivalCity: 'Berlin' };
  const londonFlight = { arrivalDate: new Date('2026-07-01T10:00:00Z'), tzAbbr: 'BST', arrivalCity: 'London' };
  const allFlights = [berlinFlight, londonFlight];

  it('ignored trip flights do not leak into segments', () => {
    const trips = filterIgnoredTrips(allTrips, [], ['daniel']);
    const segments = buildTimezoneSegments(trips, allFlights);
    assert.equal(segments.length, 1);
    assert.ok(segments[0].label.includes('Berlin'));
    assert.equal(segments[0].timezone, 'Europe/Berlin');
  });

  it('ignored trip is excluded from future OOO candidates', () => {
    const trips = filterIgnoredTrips(allTrips, [], ['daniel']);
    // Pin the future-filter reference date before the fixtures so this test
    // stays deterministic as wall-clock time moves past the 2026 trip dates.
    const futureTrips = filterFutureTrips(trips, '2026-05-01');
    assert.equal(futureTrips.length, 1);
    assert.equal(futureTrips[0].summary, 'Work trip to Berlin');
  });

  it('all trips produce segments when nothing is ignored', () => {
    const trips = filterIgnoredTrips(allTrips, [], []);
    const segments = buildTimezoneSegments(trips, allFlights);
    assert.equal(segments.length, 2);
    assert.ok(segments.some((s) => s.label.includes('Berlin')));
    assert.ok(segments.some((s) => s.label.includes('London')));
  });
});

// ── filterFutureTrips ──

describe('filterFutureTrips', () => {
  beforeEach((context) => {
    assert.ok('mock' in context, 'date fixtures require a per-test mock context');
    context.mock.timers.enable({ apis: ['Date'], now: Date.parse('2024-01-01T00:00:00Z') });
  });
  it('returns future trips with formatted dates', () => {
    const trips = [
      { summary: 'Future Trip', startDate: new Date('2024-06-01'), endDate: new Date('2024-06-10'), location: 'Paris' }
    ];
    const result = filterFutureTrips(trips);
    assert.equal(result.length, 1);
    assert.equal(result[0].summary, 'Future Trip');
    assert.equal(result[0].startDate, '2024-06-01');
    assert.equal(result[0].endDate, '2024-06-10');
  });

  it('filters out past trips', () => {
    const trips = [
      { summary: 'Past Trip', startDate: new Date('2020-01-01'), endDate: new Date('2020-01-10'), location: 'London' },
      { summary: 'Future Trip', startDate: new Date('2024-06-01'), endDate: new Date('2024-06-10'), location: 'Paris' }
    ];
    const result = filterFutureTrips(trips);
    assert.equal(result.length, 1);
    assert.equal(result[0].summary, 'Future Trip');
  });

  it('returns empty array when no future trips', () => {
    const trips = [
      { summary: 'Old Trip', startDate: new Date('2020-01-01'), endDate: new Date('2020-01-10'), location: 'London' }
    ];
    const result = filterFutureTrips(trips);
    assert.equal(result.length, 0);
  });

  it('omits trips at their exclusive end date', () => {
    const trips = [
      {
        summary: 'Ending Today',
        startDate: new Date('2024-06-09'),
        endDate: new Date('2024-06-10'),
        location: 'Berlin'
      }
    ];
    assert.deepEqual(filterFutureTrips(trips, '2024-06-10'), []);
    assert.equal(filterFutureTrips(trips, '2024-06-09').length, 1);
  });
});

// ── filterFutureSegments ──

describe('filterFutureSegments', () => {
  beforeEach((context) => {
    assert.ok('mock' in context, 'date fixtures require a per-test mock context');
    context.mock.timers.enable({ apis: ['Date'], now: Date.parse('2024-01-01T00:00:00Z') });
  });
  it('filters out past segments', () => {
    const segments = [
      { startDate: '2020-01-01', endDate: '2020-01-10', timezone: 'America/Chicago', label: 'Past' },
      { startDate: '2024-06-01', endDate: '2024-06-10', timezone: 'America/Denver', label: 'Future' }
    ];
    const result = filterFutureSegments(segments);
    assert.equal(result.length, 1);
    assert.equal(result[0].label, 'Future');
  });

  it('filters out segments shorter than 1 day', () => {
    const segments = [
      { startDate: '2024-06-01', endDate: '2024-06-01', timezone: 'America/Chicago', label: 'Same day' }
    ];
    const result = filterFutureSegments(segments);
    assert.equal(result.length, 0);
  });

  it('keeps segments ending today or later', () => {
    const tomorrow = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
    const dayAfter = new Date(Date.now() + 4 * 86400000).toISOString().slice(0, 10);
    const segments = [{ startDate: tomorrow, endDate: dayAfter, timezone: 'America/Chicago', label: 'Soon' }];
    const result = filterFutureSegments(segments);
    assert.equal(result.length, 1);
  });
});

// ── ISO-datetime boundaries (jbaruch/nanoclaw-admin#229) ──
//
// Every segment carries BOTH `startDate` / `endDate` (YYYY-MM-DD,
// preserved verbatim for back-compat with the Reclaim API + the host's
// pre-#543-followup walker) AND `startDateTime` / `endDateTime` (ISO
// 8601 UTC). The datetime fields are the fix for the wall-clock
// stripping that caused `tz_state.current_tz` to flip at UTC midnight
// of departure-day instead of at actual arrival time.

describe('segment ISO-datetime boundaries', () => {
  it('flight-only segments carry the underlying arrival datetimes', () => {
    const trips = [
      { summary: 'Trip', startDate: new Date('2026-05-12'), endDate: new Date('2026-05-15'), location: '', geo: null }
    ];
    const flights = [{ arrivalDate: new Date('2026-05-12T13:30:00Z'), tzAbbr: 'EST', arrivalCity: 'Atlanta' }];
    const segments = buildTimezoneSegments(trips, flights);
    assert.equal(segments.length, 1);
    const seg = segments[0];
    assert.equal(seg.startDate, '2026-05-12');
    assert.equal(
      seg.startDateTime,
      '2026-05-12T13:30:00.000Z',
      'flight segment must preserve the flight arrival datetime, not collapse to UTC midnight'
    );
    assert.equal(seg.timezone, 'America/New_York');
  });

  it('lodging segments carry the check-in / check-out datetimes', () => {
    const trips = [
      {
        summary: 'Road Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-10'),
        location: '',
        geo: null
      }
    ];
    const stays = [
      {
        hotelName: 'Denver Hotel',
        checkinDate: new Date('2026-06-01T21:00:00Z'),
        checkoutDate: new Date('2026-06-04T17:00:00Z'),
        timezone: 'America/Denver'
      }
    ];
    const segments = buildTimezoneSegments(trips, [], stays);
    assert.equal(segments.length, 1);
    const seg = segments[0];
    assert.equal(
      seg.startDateTime,
      '2026-06-01T21:00:00.000Z',
      'lodging segment startDateTime must match the check-in timestamp'
    );
    assert.equal(
      seg.endDateTime,
      '2026-06-04T17:00:00.000Z',
      'lodging segment endDateTime must match the check-out timestamp'
    );
  });

  it('trip-level GEO fallback emits midnight-UTC datetimes (date-only origin)', () => {
    const trips = [
      {
        summary: 'Beach Trip',
        startDate: new Date('2026-06-01'),
        endDate: new Date('2026-06-05'),
        location: 'Cancun',
        geo: { lat: 21.1619, lon: -86.8515 }
      }
    ];
    const segments = buildTimezoneSegments(trips, []);
    assert.equal(segments.length, 1);
    const seg = segments[0];
    assert.equal(seg.startDate, '2026-06-01');
    assert.equal(
      seg.startDateTime,
      '2026-06-01T00:00:00.000Z',
      'trip-GEO segments come from all-day VEVENTs; midnight-UTC is the truthful datetime'
    );
    assert.equal(seg.endDateTime, '2026-06-05T00:00:00.000Z');
  });

  it('every emitted segment shape includes both date and datetime fields', () => {
    // Lodging-primary path with pre/post flight gap-fill — exercises
    // all three flight code paths plus the lodging emitter in one run.
    const trips = [
      { summary: 'Trip', startDate: new Date('2026-03-07'), endDate: new Date('2026-03-22'), location: '', geo: null }
    ];
    const flights = [
      { arrivalDate: new Date('2026-03-07T22:00:00Z'), tzAbbr: 'CST', arrivalCity: 'Mexico City' },
      { arrivalDate: new Date('2026-03-15T20:00:00Z'), tzAbbr: 'EDT', arrivalCity: 'Atlanta' }
    ];
    const stays = [
      {
        hotelName: 'Boulder Marriott',
        checkinDate: new Date('2026-03-18T21:00:00Z'),
        checkoutDate: new Date('2026-03-21T17:00:00Z'),
        timezone: 'America/Denver'
      }
    ];
    const segments = buildTimezoneSegments(trips, flights, stays);
    assert.ok(segments.length > 0, 'sanity: segments produced');
    for (const seg of segments) {
      assert.equal(typeof seg.startDate, 'string', `segment missing startDate: ${JSON.stringify(seg)}`);
      assert.equal(typeof seg.endDate, 'string', `segment missing endDate: ${JSON.stringify(seg)}`);
      assert.equal(typeof seg.startDateTime, 'string', `segment missing startDateTime: ${JSON.stringify(seg)}`);
      assert.equal(typeof seg.endDateTime, 'string', `segment missing endDateTime: ${JSON.stringify(seg)}`);
      // ISO 8601 with milliseconds + Z
      assert.match(seg.startDateTime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.match(seg.endDateTime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      // date prefix of datetime must equal the date-only field
      assert.equal(seg.startDateTime.slice(0, 10), seg.startDate);
      assert.equal(seg.endDateTime.slice(0, 10), seg.endDate);
    }
  });

  it('deduplicateSegments propagates datetime fields on merge', () => {
    const segments = [
      {
        startDate: '2026-06-01',
        endDate: '2026-06-04',
        startDateTime: '2026-06-01T15:00:00.000Z',
        endDateTime: '2026-06-04T11:00:00.000Z',
        timezone: 'America/New_York',
        label: 'A'
      },
      {
        startDate: '2026-06-04',
        endDate: '2026-06-08',
        startDateTime: '2026-06-04T13:00:00.000Z',
        endDateTime: '2026-06-08T10:00:00.000Z',
        timezone: 'America/New_York',
        label: 'B'
      }
    ];
    const result = deduplicateSegments(segments);
    assert.equal(result.length, 1, 'same-tz adjacent segments must merge');
    assert.equal(result[0].endDate, '2026-06-08');
    assert.equal(
      result[0].endDateTime,
      '2026-06-08T10:00:00.000Z',
      'merged endDateTime must advance to the later segment, not stay at the earlier one'
    );
  });

  it('deduplicateSegments propagates datetime fields on clip', () => {
    const segments = [
      {
        startDate: '2026-06-01',
        endDate: '2026-06-05',
        startDateTime: '2026-06-01T15:00:00.000Z',
        endDateTime: '2026-06-05T18:00:00.000Z',
        timezone: 'America/New_York',
        label: 'A'
      },
      {
        startDate: '2026-06-04',
        endDate: '2026-06-08',
        startDateTime: '2026-06-04T13:00:00.000Z',
        endDateTime: '2026-06-08T10:00:00.000Z',
        timezone: 'America/Denver',
        label: 'B'
      }
    ];
    const result = deduplicateSegments(segments);
    assert.equal(result.length, 2, 'different-tz overlap clips the earlier segment, keeps both');
    assert.equal(result[0].endDate, '2026-06-04', 'A clipped at B start');
    assert.equal(
      result[0].endDateTime,
      '2026-06-04T13:00:00.000Z',
      'A endDateTime must clip to B startDateTime, not retain A original end'
    );
    assert.equal(result[1].startDate, '2026-06-04');
    assert.equal(result[1].startDateTime, '2026-06-04T13:00:00.000Z');
  });

  it('clips same-calendar-date overlap when datetimes truly overlap', () => {
    // Nashville segment runs through 2026-05-12 18:00Z while the next
    // Denver segment starts at 2026-05-12 10:00Z — same calendar date,
    // and the later segment's start precedes the earlier segment's
    // end by 8 hours. Date-only compare sees endDate=startDate and
    // misses the overlap; datetime compare catches it and clips
    // Nashville back to the Denver start.
    const segments = [
      {
        startDate: '2026-05-10',
        endDate: '2026-05-12',
        startDateTime: '2026-05-10T14:00:00.000Z',
        endDateTime: '2026-05-12T18:00:00.000Z',
        timezone: 'America/New_York',
        label: 'Nashville'
      },
      {
        startDate: '2026-05-12',
        endDate: '2026-05-15',
        startDateTime: '2026-05-12T10:00:00.000Z',
        endDateTime: '2026-05-15T22:00:00.000Z',
        timezone: 'America/Denver',
        label: 'Denver'
      }
    ];
    const result = deduplicateSegments(segments);
    assert.equal(result.length, 2, 'both segments kept; earlier one clipped');
    assert.equal(result[0].endDate, '2026-05-12', 'first segment endDate clipped to second start');
    assert.equal(
      result[0].endDateTime,
      '2026-05-12T10:00:00.000Z',
      'first segment endDateTime clipped to second startDateTime, ' + 'not retained at 18:00'
    );
    assert.equal(result[1].startDateTime, '2026-05-12T10:00:00.000Z');
  });

  it('advances endDateTime on same-tz merge even when endDate is unchanged', () => {
    // Two overlapping same-tz stays both ending the same calendar
    // date — but the later stay extends to a later wall-clock time.
    // The merged segment must take the later endDateTime; otherwise
    // a sub-day-aware consumer sees the earlier boundary and flips
    // the active timezone too soon.
    const segments = [
      {
        startDate: '2026-06-01',
        endDate: '2026-06-05',
        startDateTime: '2026-06-01T15:00:00.000Z',
        endDateTime: '2026-06-05T11:00:00.000Z',
        timezone: 'America/Chicago',
        label: 'Hotel A'
      },
      {
        startDate: '2026-06-04',
        endDate: '2026-06-05',
        startDateTime: '2026-06-04T13:00:00.000Z',
        endDateTime: '2026-06-05T18:00:00.000Z',
        timezone: 'America/Chicago',
        label: 'Hotel B'
      }
    ];
    const result = deduplicateSegments(segments);
    assert.equal(result.length, 1, 'same-tz overlapping segments must merge');
    assert.equal(result[0].endDate, '2026-06-05', 'endDate unchanged — both segments end the same calendar date');
    assert.equal(
      result[0].endDateTime,
      '2026-06-05T18:00:00.000Z',
      'endDateTime must advance to the later 18:00 boundary, ' + 'not stay pinned at the earlier 11:00'
    );
  });

  it('sorts deterministically by datetime when segments share a start date', () => {
    // Same calendar start date, different wall-clock starts —
    // sort key must be datetime so order is deterministic regardless
    // of input order. Input order is reversed; output must put the
    // earlier datetime first.
    const segments = [
      {
        startDate: '2026-07-04',
        endDate: '2026-07-05',
        startDateTime: '2026-07-04T20:00:00.000Z',
        endDateTime: '2026-07-05T08:00:00.000Z',
        timezone: 'Europe/Berlin',
        label: 'Late'
      },
      {
        startDate: '2026-07-04',
        endDate: '2026-07-06',
        startDateTime: '2026-07-04T06:00:00.000Z',
        endDateTime: '2026-07-06T10:00:00.000Z',
        timezone: 'Europe/London',
        label: 'Early'
      }
    ];
    const result = deduplicateSegments(segments);
    assert.equal(result[0].label.split(' + ')[0], 'Early', 'segment with earlier startDateTime must sort first');
  });

  it('falls back to date-only compare when datetime fields are absent', () => {
    // Legacy callers (and downstream consumers that haven't adopted
    // the datetime fields) still pass plain date-only segments.
    // Dedup must behave as before for those inputs.
    const segments = [
      { startDate: '2026-08-01', endDate: '2026-08-05', timezone: 'America/Chicago', label: 'A' },
      { startDate: '2026-08-05', endDate: '2026-08-10', timezone: 'America/Chicago', label: 'B' }
    ];
    const result = deduplicateSegments(segments);
    assert.equal(result.length, 1, 'adjacent same-tz date-only segments still merge');
    assert.equal(result[0].startDate, '2026-08-01');
    assert.equal(result[0].endDate, '2026-08-10');
    assert.equal(result[0].endDateTime, undefined, 'no datetime in inputs → no datetime in output');
  });
});

describe('resolveHomeTimezone', () => {
  it('prefers HOME_TZ env over Reclaim default', () => {
    assert.equal(resolveHomeTimezone('America/Chicago', 'Europe/Berlin'), 'America/Chicago');
  });

  it('trims whitespace from the env value', () => {
    assert.equal(resolveHomeTimezone('  America/Chicago  ', null), 'America/Chicago');
  });

  it('falls back to a string Reclaim default when env is unset', () => {
    assert.equal(resolveHomeTimezone(undefined, 'America/Chicago'), 'America/Chicago');
    assert.equal(resolveHomeTimezone('', 'America/Chicago'), 'America/Chicago');
    assert.equal(resolveHomeTimezone('   ', 'America/Chicago'), 'America/Chicago');
  });

  it('extracts the IANA name from common object shapes', () => {
    assert.equal(resolveHomeTimezone(null, { timezone: 'America/Chicago' }), 'America/Chicago');
    assert.equal(resolveHomeTimezone(null, { ianaName: 'America/Chicago' }), 'America/Chicago');
    assert.equal(resolveHomeTimezone(null, { id: 'America/Chicago' }), 'America/Chicago');
    assert.equal(resolveHomeTimezone(null, { name: 'America/Chicago' }), 'America/Chicago');
  });

  it('handles the real Reclaim defaultTimezone object shape', () => {
    // Verified against the live Reclaim API (GET /api/time-window-overrides):
    // defaultTimezone is an object whose `.id` carries the IANA name.
    const reclaimDefault = { id: 'America/Chicago', displayName: 'Central Time', abbreviation: 'CT' };
    assert.equal(resolveHomeTimezone(undefined, reclaimDefault), 'America/Chicago');
  });

  it('returns null when nothing usable is available', () => {
    assert.equal(resolveHomeTimezone(undefined, undefined), null);
    assert.equal(resolveHomeTimezone('', null), null);
    assert.equal(resolveHomeTimezone('', ''), null);
    assert.equal(resolveHomeTimezone('', {}), null);
    assert.equal(resolveHomeTimezone('', { offset: -6 }), null);
  });
});

describe('filterHomeTimezoneSegments', () => {
  const seg = (timezone, label) => ({
    timezone,
    label,
    startDate: '2026-06-19',
    endDate: '2026-06-20'
  });

  it('drops segments that restate the home timezone', () => {
    const segments = [
      seg('Europe/Berlin', 'Berlin'),
      seg('America/Chicago', 'Chicago'),
      seg('Europe/London', 'London'),
      seg('America/Chicago', 'Nashville')
    ];
    const { kept, dropped } = filterHomeTimezoneSegments(segments, 'America/Chicago');
    assert.deepEqual(
      kept.map((s) => s.label),
      ['Berlin', 'London']
    );
    assert.deepEqual(
      dropped.map((s) => s.label),
      ['Chicago', 'Nashville']
    );
  });

  it('keeps everything when home timezone is unknown', () => {
    const segments = [seg('America/Chicago', 'Chicago'), seg('Europe/Berlin', 'Berlin')];
    for (const homeTz of [null, undefined, '']) {
      const { kept, dropped } = filterHomeTimezoneSegments(segments, homeTz);
      assert.equal(kept.length, 2);
      assert.equal(dropped.length, 0);
    }
  });

  it('does not match on substrings or differing case', () => {
    const segments = [seg('America/Chicago', 'home'), seg('America/Chicago_X', 'other')];
    const { kept, dropped } = filterHomeTimezoneSegments(segments, 'America/Chicago');
    assert.deepEqual(
      kept.map((s) => s.label),
      ['other']
    );
    assert.deepEqual(
      dropped.map((s) => s.label),
      ['home']
    );
  });
});
