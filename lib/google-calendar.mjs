import { google } from 'googleapis';
import { isValidTimeZone } from './tripit.mjs';

const OOO_PREFIX = '[TripIt OOO] ';

// Placeholder Bearer sent in OneCLI mode. OneCLI's built-in Google Calendar
// connection overwrites Authorization on www.googleapis.com with a real
// access token. Must NOT trigger a client-side OAuth refresh.
const ONECLI_ACCESS_TOKEN = 'onecli-managed';

/**
 * Create a Google Calendar API client.
 *
 * Default path: OAuth2 refresh token (returns null if any credential is missing).
 *
 * OneCLI path (`ONECLI_URL` set): ignore the OAuth credentials entirely.
 * googleapis refuses to call Calendar until it has completed its own token
 * refresh — with placeholder vaulted creds that refresh fails before the
 * gateway ever sees an API request. Instead we hand googleapis a static
 * access token (no refresh_token) so it sends
 * `Authorization: Bearer onecli-managed` and the gateway swaps in the real
 * token. gaxios honors HTTPS_PROXY, so Calendar traffic still goes through
 * the MITM proxy set up by `onecli run`.
 *
 * OOO activation in OneCLI mode is opt-in: set ENABLE_OOO=1/true, or keep
 * the three GOOGLE_* env vars present as placeholder markers. ENABLE_OOO=0
 * forces OOO off.
 *
 * Prerequisite (operator): configure OneCLI's Google Calendar connection
 * (`onecli apps configure`) and authorize once so the gateway has a token
 * to inject. Otherwise Calendar calls 401.
 *
 * @param {Object} [credentials] - { clientId, clientSecret, refreshToken }
 * @returns {import('googleapis').calendar_v3.Calendar|null}
 */
export function createGCalClient(credentials = {}) {
  if (process.env.ONECLI_URL) {
    if (!isOooOptedIn(credentials)) return null;

    const auth = new google.auth.OAuth2();
    // Static token only — no refresh_token, so googleapis will not POST
    // oauth2.googleapis.com/token. Far-future expiry_date is belt-and-
    // suspenders in case a googleapis version treats a missing expiry as
    // "expired, refresh now".
    auth.setCredentials({
      access_token: ONECLI_ACCESS_TOKEN,
      expiry_date: Date.now() + 365 * 24 * 60 * 60 * 1000
    });
    return google.calendar({ version: 'v3', auth });
  }

  const { clientId, clientSecret, refreshToken } = credentials;
  if (!clientId || !clientSecret || !refreshToken) return null;

  const auth = new google.auth.OAuth2(clientId, clientSecret);
  auth.setCredentials({ refresh_token: refreshToken });

  return google.calendar({ version: 'v3', auth });
}

/**
 * Normalize ENABLE_OOO env values. Case-insensitive for true/false;
 * also accepts 1/0. Returns 'on' | 'off' | null (unset / unrecognized).
 */
function enableOooFlag() {
  const raw = process.env.ENABLE_OOO;
  if (raw == null || raw === '') return null;
  const flag = String(raw).trim().toLowerCase();
  if (flag === '0' || flag === 'false' || flag === 'no' || flag === 'off') return 'off';
  if (flag === '1' || flag === 'true' || flag === 'yes' || flag === 'on') return 'on';
  return null;
}

/**
 * Whether OOO / Google Calendar is opted in under the current env.
 * Used by createGCalClient and by sync.mjs skip messaging.
 */
export function isOooOptedIn(credentials = {}) {
  if (process.env.ONECLI_URL) {
    const flag = enableOooFlag();
    if (flag === 'off') return false;
    if (flag === 'on') return true;
    // Convenience: presence of the three Google env placeholders still
    // means "I want OOO; gateway holds the real auth".
    const { clientId, clientSecret, refreshToken } = credentials;
    return Boolean(clientId && clientSecret && refreshToken);
  }
  const { clientId, clientSecret, refreshToken } = credentials;
  return Boolean(clientId && clientSecret && refreshToken);
}

/**
 * Human-readable reason OOO is skipped (when createGCalClient returns null).
 * Distinguishes OneCLI opt-in from missing local OAuth credentials.
 */
// eslint-disable-next-line no-unused-vars -- Preserve the public credentials argument; skip explanations depend only on opt-in environment.
export function oooSkipReason(_credentials = {}) {
  if (process.env.ONECLI_URL) {
    if (enableOooFlag() === 'off') {
      return 'OOO disabled under OneCLI (ENABLE_OOO=0)';
    }
    return 'OOO not opted in under OneCLI (set ENABLE_OOO=1, or set GOOGLE_* placeholders as opt-in markers)';
  }
  return 'Google Calendar credentials not configured';
}

export { ONECLI_ACCESS_TOKEN };

/**
 * A resolver for the home-local calendar date (YYYY-MM-DD) an OOO boundary reads
 * as. Google returns OOO `dateTime` in the calendar's zone; formatting the instant
 * in the home tz yields the date the block reads as there, so reconciliation
 * compares like-for-like and a legacy UTC-midnight block (which lands the evening
 * before in a behind-UTC home zone) is seen as changed and migrated to home
 * midnight. Builds one formatter per run (reused across every boundary). With no
 * valid home tz, resolves to the UTC date (the prior behavior).
 */
function makeOooDateResolver(timeZone) {
  const fmt = isValidTimeZone(timeZone)
    ? new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      })
    : null;
  return (raw) => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw; // all-day `date` value
    return fmt ? fmt.format(new Date(raw)) : new Date(raw).toISOString().slice(0, 10);
  };
}

/** Resolve a reconciliation instant in the same home zone as OOO boundaries. */
export function oooDateAt(timeZone, instant = new Date()) {
  return makeOooDateResolver(timeZone)(instant.toISOString());
}

/**
 * List existing [TripIt OOO] events in Google Calendar.
 * Returns array of { id, summary, startDate, endDate, startAt, endAt }. `timeZone`
 * is the home tz the dates are resolved in (see makeOooDateResolver); omit or pass
 * an invalid zone for the UTC-date fallback. `startAt` / `endAt` are the boundary
 * instants as ISO UTC strings, so timed dedicated blocks compare exactly whatever
 * offset Google renders them in. `timeMin` aligns the dedicated listing with the
 * point in time used to select desired blocks.
 * @param {string} [timeZone]
 * @param {string} [timeMin]
 */
export async function listOooEvents(gcal, calendarId, timeZone, dedicated = false, timeMin) {
  const events = [];
  const toLocalDate = makeOooDateResolver(timeZone);
  let pageToken;

  do {
    const res = await gcal.events.list({
      calendarId,
      eventTypes: [dedicated ? 'default' : 'outOfOffice'],
      singleEvents: true,
      timeMin: timeMin ?? new Date().toISOString(),
      maxResults: 250,
      pageToken
    });

    for (const ev of res.data.items || []) {
      if (!ev.summary?.startsWith(OOO_PREFIX)) continue;

      const startRaw = ev.start?.date || ev.start?.dateTime;
      const endRaw = ev.end?.date || ev.end?.dateTime;
      if (!startRaw || !endRaw) continue;

      // Resolve each boundary to its home-local calendar date so it compares
      // like-for-like against the desired trip dates.
      events.push({
        id: ev.id,
        summary: ev.summary,
        startDate: toLocalDate(startRaw),
        endDate: toLocalDate(endRaw),
        startAt: new Date(startRaw).toISOString(),
        endAt: new Date(endRaw).toISOString()
      });
    }

    pageToken = res.data.nextPageToken;
  } while (pageToken);

  return events;
}

/**
 * Create an OOO event in Google Calendar.
 *
 * Primary calendar: a native outOfOffice event. Google requires OOO events to use
 * dateTime (not date). We anchor the block at LOCAL midnight in the home timezone
 * (`timeZone` + a zone-naive `T00:00:00`), so it reads as a clean whole-day block.
 * Anchoring at UTC midnight instead renders as the evening before in a behind-UTC
 * home zone (00:00Z shows as 19:00 the prior day in America/Chicago). When no home
 * tz is known we fall back to UTC midnight (the prior behavior).
 *
 * Dedicated calendar (`dedicated`): a plain private event spanning the block's
 * exact instants (`startAt` / `endAt`, ISO), displayed in `startTimeZone` /
 * `endTimeZone` when known (see buildTripBlocks).
 * @param {{ summary: string, startDate?: string, endDate?: string, timeZone?: string, dedicated?: boolean,
 *   startAt?: string, endAt?: string, startTimeZone?: string | null, endTimeZone?: string | null }} opts
 *   dates are YYYY-MM-DD; timeZone is the home IANA zone (optional — UTC fallback)
 * @returns {Promise<string>} The created event's ID
 */
export async function createOooEvent(gcal, calendarId, opts) {
  const { summary, dedicated = false } = opts;
  /** @type {Record<string, unknown>} */
  const requestBody = {
    summary: `${OOO_PREFIX}${summary}`,
    transparency: 'opaque',
    visibility: dedicated ? 'private' : 'public'
  };
  if (dedicated) {
    const at = (dateTime, timeZone) => (timeZone ? { dateTime, timeZone } : { dateTime });
    requestBody.start = at(opts.startAt, opts.startTimeZone);
    requestBody.end = at(opts.endAt, opts.endTimeZone);
  } else {
    // A valid home tz anchors at local midnight; an absent or typo'd zone (Intl /
    // Google would reject it) falls back to UTC midnight rather than failing.
    const homeTz = isValidTimeZone(opts.timeZone) ? opts.timeZone : null;
    const at = (date) =>
      homeTz ? { dateTime: `${date}T00:00:00`, timeZone: homeTz } : { dateTime: `${date}T00:00:00Z` };
    requestBody.start = at(opts.startDate);
    requestBody.end = at(opts.endDate);
    requestBody.eventType = 'outOfOffice';
    requestBody.outOfOfficeProperties = { autoDeclineMode: 'declineNone' };
  }
  const res = await gcal.events.insert({ calendarId, requestBody });

  return res.data.id;
}

/**
 * Delete an OOO event from Google Calendar.
 */
export async function deleteOooEvent(gcal, calendarId, eventId) {
  await gcal.events.delete({ calendarId, eventId });
}

export { OOO_PREFIX };
