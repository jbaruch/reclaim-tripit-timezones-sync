import ical from 'node-ical';

/**
 * @typedef {{summary: string, departs: string, departure: string, arrival: string, arrive?: string,
 *   tripId?: string | null}} FixtureFlight
 *   `departs` is the DTSTART instant (ISO UTC); `departure` / `arrival` are TripIt's local
 *   "6:00 PM CDT" lines; `arrive` is the "London (LHR)" destination; `tripId` overrides the trip's.
 * @typedef {{summary: string, start: string, end: string, geo?: string, tripId?: string,
 *   flights?: FixtureFlight[]}} FixtureTrip
 *   `end` is the exclusive DTEND date, not the trip's final day.
 */

/**
 * Parse a TripIt-shaped iCal feed for tests: all-day trip events with optional trip
 * IDs, plus flight events laid out as TripIt writes them. Test-only.
 * @param {FixtureTrip[]} rows
 */
export function tripitFeed(rows) {
  const ics = (instant) => instant.replace(/[-:]/g, '').replace(/\.\d+/, '');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0'];
  for (const [index, trip] of rows.entries()) {
    lines.push(
      'BEGIN:VEVENT',
      `UID:fixture-trip-${index}`,
      'DTSTAMP:20240101T000000Z',
      `SUMMARY:${trip.summary}`,
      `DTSTART;VALUE=DATE:${trip.start.replaceAll('-', '')}`,
      `DTEND;VALUE=DATE:${trip.end.replaceAll('-', '')}`
    );
    if (trip.geo) lines.push(`GEO:${trip.geo}`);
    if (trip.tripId) lines.push(`DESCRIPTION:TripIt : https://www.tripit.com/trip/show?id=${trip.tripId}`);
    lines.push('END:VEVENT');
    for (const [leg, flight] of (trip.flights || []).entries()) {
      const tripId = 'tripId' in flight ? flight.tripId : trip.tripId;
      const link = tripId ? `TripIt : https://www.tripit.com/trip/show/id/${tripId}\\n\\n` : '';
      lines.push(
        'BEGIN:VEVENT',
        `UID:fixture-flight-${index}-${leg}`,
        'DTSTAMP:20240101T000000Z',
        `SUMMARY:${flight.summary}`,
        `DTSTART:${ics(flight.departs)}`,
        `DTEND:${ics(new Date(Date.parse(flight.departs) + 3600000).toISOString())}`,
        `DESCRIPTION:${link}${flight.departure}\\n[Flight] ${flight.summary}\\n\\n${flight.arrival}${flight.arrive ? `\\nArrive ${flight.arrive}` : ''}`,
        'END:VEVENT'
      );
    }
  }
  lines.push('END:VCALENDAR');
  return Object.values(ical.sync.parseICS(lines.join('\r\n'))).filter((event) => event.type === 'VEVENT');
}
