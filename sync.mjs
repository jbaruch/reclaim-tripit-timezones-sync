import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const isCli =
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));

// Reject unsupported CLI runtimes before loading npm dependencies.
if (isCli) {
  const version = /^v([0-9]+)\.[0-9]+\.[0-9]+$/.exec(process.version);
  if (!version || Number(version[1]) < 26) {
    fs.writeSync(2, `Node ${process.version} is unsupported — install Node >=26.0.0 and retry sync.mjs.\n`);
    process.exit(1);
  }
}

// Installing the OneCLI dispatcher is deferred until main has parsed its arguments.
const { installProxyDispatcher } = await import('./lib/proxy.mjs');

const {
  fetchIcalEvents,
  extractTrips,
  extractFlights,
  extractLodging,
  buildTimezoneSegments,
  filterFutureSegments,
  filterReclaimSegments,
  filterFutureTrips,
  filterIgnoredTrips,
  buildTripBlocks,
  deduplicateSegments,
  resolveHomeTimezone,
  filterHomeTimezoneSegments
} = await import('./lib/tripit.mjs');

const {
  createClient,
  listEntries,
  clearAllEntries,
  createEntry,
  getPrimaryCalendar,
  getReclaimCalendarId,
  listReclaimEvents,
  setEventPriority,
  ReclaimApiError
} = await import('./lib/reclaim.mjs');

const { createGCalClient, oooSkipReason, listOooEvents, createOooEvent, deleteOooEvent, oooDateAt, OOO_PREFIX } =
  await import('./lib/google-calendar.mjs');

const { entriesChanged, sendNotification, findOverlaps } = await import('./lib/notify.mjs');
const { oooResult } = await import('./lib/ooo-result.mjs');

const runtimeDependencies = {
  installProxyDispatcher,
  fetchIcalEvents,
  listEntries,
  clearAllEntries,
  createEntry,
  getPrimaryCalendar,
  getReclaimCalendarId,
  listReclaimEvents,
  setEventPriority,
  listOooEvents,
  createOooEvent,
  deleteOooEvent,
  sendNotification
};

/**
 * Run one CLI invocation and return its process status. Imports do not perform IO.
 * @param {string[]} [argv]
 * @param {Partial<typeof runtimeDependencies>} [overrides] IO dependencies for embedded callers and tests.
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2), overrides = {}) {
  const {
    installProxyDispatcher,
    fetchIcalEvents,
    listEntries,
    clearAllEntries,
    createEntry,
    getPrimaryCalendar,
    getReclaimCalendarId,
    listReclaimEvents,
    setEventPriority,
    listOooEvents,
    createOooEvent,
    deleteOooEvent,
    sendNotification
  } = { ...runtimeDependencies, ...overrides };
  // Parse CLI arguments: mode (positional) and --output=json (flag)
  const args = [...argv];
  const outputIdx = args.findIndex((a) => a.startsWith('--output='));
  const outputFormat = outputIdx >= 0 ? args.splice(outputIdx, 1)[0].split('=')[1] : 'text';
  if (outputFormat !== 'text' && outputFormat !== 'json') {
    console.error(`Unknown output format: ${outputFormat}`);
    console.error('Supported: --output=text (default), --output=json');
    return 1;
  }
  const jsonOutput = outputFormat === 'json';

  const mode = args[0] || 'dry-run';
  const VALID_MODES = ['dry-run', 'sync'];

  if (!VALID_MODES.includes(mode)) {
    console.error(`Unknown mode: ${mode}`);
    console.error(`Usage: node sync.mjs [${VALID_MODES.join('|')}] [--output=json]`);
    return 1;
  }

  // In JSON mode, suppress human-readable output and collect structured data instead
  const _log = console.log;
  const _error = console.error;
  try {
    if (jsonOutput) {
      console.log = () => {};
    }

    const result = {
      mode,
      noChanges: true,
      homeTimezone: null,
      timezoneChanges: [],
      segments: [],
      ooo: null,
      conflicts: [],
      errors: []
    };

    function finish(status) {
      if (jsonOutput) {
        // noChanges covers both timezone writes and OOO updates.
        const shouldReport =
          status !== 0 || !result.noChanges || result.errors.length > 0 || result.conflicts.length > 0;
        _log(JSON.stringify({ ...result, shouldReport }));
      }
      return status;
    }

    const TRIPIT_ICAL_URL = process.env.TRIPIT_ICAL_URL;
    const RECLAIM_API_TOKEN = process.env.RECLAIM_API_TOKEN;

    if (!TRIPIT_ICAL_URL) {
      if (jsonOutput) {
        result.errors.push('Missing TRIPIT_ICAL_URL environment variable');
      }
      _error(
        'Missing TRIPIT_ICAL_URL environment variable; configure the TripIt feed through OneCLI or the local .env file, then retry.'
      );
      return finish(1);
    }

    if (!RECLAIM_API_TOKEN) {
      if (jsonOutput) {
        result.errors.push('Missing RECLAIM_API_TOKEN environment variable');
      }
      _error(
        'Missing RECLAIM_API_TOKEN environment variable; configure the Reclaim connection through OneCLI or the local .env file, then retry.'
      );
      return finish(1);
    }

    // Google Calendar credentials (all optional — OOO feature skips if missing)
    const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
    const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
    const GOOGLE_REFRESH_TOKEN = process.env.GOOGLE_REFRESH_TOKEN;

    // Optional: comma-separated trip names to ignore (case-insensitive substring match)
    const IGNORE_TRIPS = (process.env.TRIPIT_IGNORE_TRIPS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    // Optional: comma-separated keywords — any trip whose name contains one of these is ignored
    const IGNORE_KEYWORDS = (process.env.TRIPIT_IGNORE_KEYWORDS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    console.log(`\n=== TripIt → Reclaim Travel Timezone Sync ===`);
    console.log(`Mode: ${mode}\n`);

    try {
      // OneCLI: install undici ProxyAgent before any HTTP. Runs inside try so
      // missing HTTPS_PROXY (etc.) exits through the same fatal path as other
      // errors — including --output=json shaping. No-op when ONECLI_URL unset.
      // Safe here because lib/* only export functions; they do not HTTP at load.
      installProxyDispatcher();

      // Step 1: Fetch and parse iCal feed
      const events = await fetchIcalEvents(TRIPIT_ICAL_URL);
      const referenceNow = new Date();
      const today = referenceNow.toISOString().slice(0, 10);
      const allTrips = extractTrips(events);
      const flights = extractFlights(events);
      const stays = extractLodging(events);

      // Filter out ignored trips (by exact name or keyword match)
      const trips = filterIgnoredTrips(allTrips, IGNORE_TRIPS, IGNORE_KEYWORDS);
      const skipped = allTrips.length - trips.length;
      if (skipped > 0) {
        console.log(`  Ignored ${skipped} trip(s) matching TRIPIT_IGNORE_TRIPS/KEYWORDS`);
      }

      // Step 2: Build timezone segments
      console.log('\nBuilding timezone segments...');
      // Unreadable arrivals protect dedicated OOO coverage, not timezone segments.
      const allSegments = buildTimezoneSegments(
        trips,
        flights.filter((f) => f.arrivalTime),
        stays
      );
      console.log(`  Built ${allSegments.length} segment(s)`);

      // Step 3: Filter and deduplicate
      const future = filterFutureSegments(allSegments, today);
      console.log(`  ${future.length} future segment(s) > 1 day`);

      const deduped = deduplicateSegments(future);
      console.log(`  ${deduped.length} after deduplication`);

      // Connect to Reclaim now (both modes): we need the account's default
      // (home) timezone to drop redundant home→home overrides, and we reuse
      // the same fetch for the change-detection diff in sync mode. Reclaim
      // already falls back to the home timezone wherever no override covers a
      // date, so an override that merely restates home is pure noise in the
      // Travel timezones list. Dry-run now hits this too, so it both reports
      // the exact segment list sync would push and validates the Reclaim
      // token (matching what onboarding promises).
      const client = createClient(RECLAIM_API_TOKEN);
      const current = await listEntries(client);
      const previousEntries = current.entries || [];
      const defTz =
        typeof current.defaultTimezone === 'object'
          ? JSON.stringify(current.defaultTimezone)
          : current.defaultTimezone || 'unknown';
      console.log(`  Default timezone: ${defTz}`);

      const homeTz = resolveHomeTimezone(process.env.HOME_TZ, current.defaultTimezone);
      result.homeTimezone = homeTz;
      if (!homeTz && current.defaultTimezone != null) {
        console.log(
          `  WARNING: could not resolve home timezone from Reclaim (defaultTimezone: ${defTz}). Set HOME_TZ to drop redundant home-timezone overrides.`
        );
      }

      const { kept: segments, dropped: homeDropped } = filterHomeTimezoneSegments(deduped, homeTz);
      const homeCalendarDate = oooDateAt(homeTz, referenceNow);
      const reclaimSegments = filterReclaimSegments(segments, homeCalendarDate);
      if (homeDropped.length > 0) {
        console.log(`  Dropped ${homeDropped.length} redundant home-timezone segment(s) [${homeTz}]`);
      }

      // Check for overlapping trips
      const overlaps = findOverlaps(future);
      if (overlaps.length > 0) {
        console.log(`\n⚠️  OVERLAPPING TRIPS:`);
        for (const o of overlaps) {
          console.log(`  ${o.labelA} (→ ${o.endA}) overlaps ${o.labelB} (${o.startB} →)`);
          result.conflicts.push({ trip1: o.labelA, trip2: o.labelB, overlap: o.startB });
        }
      }

      // Print summary
      console.log(`\n── Timezone segments ──`);
      for (const s of segments) {
        console.log(`  ${s.label}`);
        console.log(`    ${s.startDate} → ${s.endDate}  [${s.timezone}]`);
      }

      // Populate result segments. `from` / `to` (date-only YYYY-MM-DD)
      // preserve the JSON contract existing consumers depend on; the
      // adjacent `from_dt` / `to_dt` (ISO 8601 UTC) carry the underlying
      // wall-clock so a downstream walker can resolve at the actual
      // flight-arrival / check-in moment instead of UTC midnight of the
      // departure day. See jbaruch/nanoclaw-admin#229.
      result.segments = segments.map((s) => ({
        timezone: s.timezone,
        from: s.startDate,
        to: s.endDate,
        from_dt: s.startDateTime,
        to_dt: s.endDateTime,
        label: s.label
      }));

      // Get future trips for OOO sync. The dedicated calendar holds timed blocks
      // instead; keep every block that has not ended, the same rule Google's
      // listing applies (timeMin), so an in-progress block is neither deleted
      // nor recreated.
      const futureTrips = filterFutureTrips(trips, homeCalendarDate);
      const dedicatedGoogleCalendarId = process.env.OOO_GOOGLE_CALENDAR_ID?.trim();
      const oooTrips = dedicatedGoogleCalendarId
        ? buildTripBlocks(trips, flights, homeTz).filter((b) => Date.parse(b.endAt) > referenceNow.getTime())
        : futureTrips;

      // Google Calendar client (null when OOO not configured / not opted in).
      // In OneCLI mode the gateway injects Google auth; createGCalClient ignores
      // the real OAuth values and sends a static placeholder Bearer instead.
      const googleCreds = {
        clientId: GOOGLE_CLIENT_ID,
        clientSecret: GOOGLE_CLIENT_SECRET,
        refreshToken: GOOGLE_REFRESH_TOKEN
      };
      const gcal = createGCalClient(googleCreds);

      if (mode === 'dry-run') {
        console.log('\nDry run complete. No changes made to Reclaim.');

        if (oooTrips.length > 0 && gcal) {
          console.log(`\n── OOO blocks (would create) ──`);
          for (const t of oooTrips) console.log(`  ${oooLabel(t)}`);
        } else if (oooTrips.length > 0) {
          console.log(`\n  OOO blocks: skipped (${oooSkipReason(googleCreds)})`);
        }

        return finish(0);
      }

      // Step 4: Sync to Reclaim
      // `client`, `current`, and `previousEntries` were fetched above (to
      // resolve the home timezone); reuse them here rather than re-querying.
      console.log('\n── Syncing to Reclaim ──');
      console.log(`  Current entries: ${previousEntries.length}`);

      let timezoneChanged = false;

      // Skip timezone sync if nothing changed
      if (!entriesChanged(previousEntries, reclaimSegments)) {
        console.log('  No timezone changes detected — skipping timezone sync.');
      } else {
        timezoneChanged = true;
        result.noChanges = false;

        // Clear existing (pass known entries to avoid redundant API call)
        await clearAllEntries(client, previousEntries);
        for (const e of previousEntries) {
          result.timezoneChanges.push({
            action: 'delete',
            timezone: e.timezone,
            from: e.startDate,
            to: e.endDate
          });
        }

        // Create new entries
        if (reclaimSegments.length === 0) {
          console.log('  No segments to sync.');
        } else {
          for (const s of reclaimSegments) {
            console.log(`  Creating: ${s.timezone} (${s.startDate} → ${s.endDate})`);
            // Await each completed create before the next neighboring segment,
            // avoiding Reclaim's shared-boundary race.
            await createEntry(client, {
              startDate: s.startDate,
              endDate: s.endDate,
              timezone: s.timezone
            });
            result.timezoneChanges.push({
              action: 'create',
              timezone: s.timezone,
              from: s.startDate,
              to: s.endDate
            });
          }
          console.log(`  Created ${reclaimSegments.length} ${reclaimSegments.length === 1 ? 'entry' : 'entries'}`);
        }
      }

      // Step 5: OOO calendar blocks
      let oooStats = null;

      if (!gcal) {
        console.log(`\n  OOO blocks: skipped (${oooSkipReason(googleCreds)})`);
      } else {
        console.log('\n── OOO Calendar Blocks ──');
        try {
          oooStats = await syncOooEvents(
            client,
            gcal,
            oooTrips,
            dedicatedGoogleCalendarId,
            homeTz,
            result.errors,
            referenceNow
          );
        } catch (err) {
          // Surface OneCLI Google-connection misconfig clearly (gateway 401
          // when the built-in Google Calendar connection isn't authorized).
          // Don't assume `err` is an Error — libraries sometimes throw strings
          // or plain objects; always rethrow Error so the top-level catch gets
          // a real message, and preserve the original via `cause`.
          const msg = err instanceof Error ? err.message : String(err);
          if (process.env.ONECLI_URL && /401|unauthorized|invalid.?credential/i.test(msg)) {
            throw new Error(
              `Google Calendar OOO failed under OneCLI (${msg}). ` +
                'Configure and authorize the OneCLI Google Calendar connection ' +
                '(`onecli apps configure`) so the gateway can inject a real Bearer, ' +
                'or set ENABLE_OOO=0 to skip OOO.',
              { cause: err }
            );
          }
          if (err instanceof Error) throw err;
          throw new Error(msg, { cause: err });
        }
        result.ooo = oooResult(oooStats);
        if (oooStats.created > 0 || oooStats.deleted > 0 || oooStats.prioritySet > 0) {
          result.noChanges = false;
        }
      }

      // Notify on changes (never throws)
      if (timezoneChanged || (oooStats && (oooStats.created > 0 || oooStats.deleted > 0 || oooStats.prioritySet > 0))) {
        await sendNotification(
          previousEntries,
          reclaimSegments,
          filterReclaimSegments(future, homeCalendarDate),
          oooStats
        );
      }

      console.log('\nSync complete!');
      // outer-boundary-process-contract: run-sync.sh and the sync-reclaim-timezones skill
      // treat a nonzero exit or invalid JSON stdout as a failed run. Emit JSON
      // errors, stderr and status 1 here; propagation would omit the JSON failure record.
    } catch (err) {
      const fatalMsg = err instanceof Error ? err.message : String(err);
      if (jsonOutput) {
        result.errors.push(fatalMsg);
      }
      _error(`\nFATAL ERROR: ${fatalMsg}`);
      if (err instanceof Error && err.stack) _error(err.stack);
      return finish(1);
    }

    return finish(0);
  } finally {
    console.log = _log;
  }
  /** One log line for a desired OOO block: dates, or timed instants and what set them. */
  function oooLabel(t) {
    return t.startAt
      ? `${OOO_PREFIX}${t.summary}  ${t.startAt} → ${t.endAt}  (${t.basis})`
      : `${OOO_PREFIX}${t.summary}  ${t.startDate} → ${t.endDate}`;
  }

  /**
   * Sync OOO events: create missing, delete stale, set Reclaim priority to P2.
   * `desired` holds trips (primary calendar, matched by home-local dates) or timed
   * blocks from buildTripBlocks (dedicated calendar, matched by exact instants).
   */
  async function syncOooEvents(reclaimClient, gcal, desired, dedicatedGoogleCalendarId, homeTz, errors, referenceNow) {
    const stats = { created: 0, deleted: 0, prioritySet: 0, createdNames: [], deletedNames: [] };

    const primary = await getPrimaryCalendar(reclaimClient);
    if (!primary.googleCalendarId) {
      console.log('  WARNING: Could not determine Google Calendar ID from Reclaim');
      return stats;
    }
    const googleCalendarId = dedicatedGoogleCalendarId || primary.googleCalendarId;
    const dedicated = Boolean(dedicatedGoogleCalendarId);
    const calendarId = dedicated
      ? await getReclaimCalendarId(reclaimClient, dedicatedGoogleCalendarId)
      : primary.calendarId;
    if (calendarId == null) {
      const message = 'Dedicated Google Calendar is not connected in Reclaim; connect it and retry.';
      console.log(`  WARNING: ${message}`);
      errors.push(message);
      return stats;
    }
    if (dedicated) {
      console.log('  Using dedicated Google Calendar for OOO events');
      for (const block of desired) console.log(`  Block: ${oooLabel(block)}`);
    } else {
      console.log(`  Reclaim calendar: ${calendarId}, Google Calendar: ${googleCalendarId}`);
    }

    // List existing OOO events in Google Calendar
    const existingOoo = dedicated
      ? await listOooEvents(gcal, googleCalendarId, homeTz, true, referenceNow.toISOString())
      : await listOooEvents(gcal, googleCalendarId, homeTz);
    console.log(`  Existing OOO events: ${existingOoo.length}`);
    const primaryOoo = dedicated ? await listOooEvents(gcal, primary.googleCalendarId, homeTz) : [];

    const identity = dedicated
      ? (name, event) => JSON.stringify([name, event.startAt, event.endAt])
      : (name, event) => JSON.stringify([name, event.startDate, event.endDate]);

    // Keep same-title trips distinct when their date ranges differ.
    const desiredByIdentity = new Map();
    for (const trip of desired) {
      desiredByIdentity.set(identity(trip.summary, trip), [trip.summary, trip]);
    }

    const existingIdentities = new Set();
    for (const ev of existingOoo) {
      const name = ev.summary.replace(OOO_PREFIX, '');
      existingIdentities.add(identity(name, ev));
    }

    // Identify stale and missing events before mutating either calendar. Kept
    // and created Google event IDs are the intended blocks for Reclaim matching.
    const blockEventIds = new Set();
    const stale = [];
    for (const ev of existingOoo) {
      const name = ev.summary.replace(OOO_PREFIX, '');
      if (desiredByIdentity.has(identity(name, ev))) blockEventIds.add(ev.id);
      else stale.push([name, ev]);
    }

    const missing = [];
    for (const [eventIdentity, wanted] of desiredByIdentity) {
      if (!existingIdentities.has(eventIdentity)) missing.push(wanted);
    }

    if (dedicated) {
      // Finish every create before any delete so failed creation leaves the
      // primary calendar's busy blocks intact.
      for (const [name, block] of missing) {
        console.log(`  Creating: ${oooLabel(block)}`);
        const eventId = await createOooEvent(gcal, googleCalendarId, {
          summary: name,
          startAt: block.startAt,
          endAt: block.endAt,
          startTimeZone: block.startTimeZone,
          endTimeZone: block.endTimeZone,
          dedicated
        });
        blockEventIds.add(eventId);
        stats.created++;
        stats.createdNames.push(name);
      }
      for (const [name, ev] of stale) {
        console.log(`  Deleting stale: ${ev.summary}`);
        await deleteOooEvent(gcal, googleCalendarId, ev.id);
        stats.deleted++;
        stats.deletedNames.push(name);
      }
      for (const ev of primaryOoo) {
        const name = ev.summary.replace(OOO_PREFIX, '');
        console.log(`  Deleting migrated primary event: ${ev.summary}`);
        await deleteOooEvent(gcal, primary.googleCalendarId, ev.id);
        stats.deleted++;
        stats.deletedNames.push(name);
      }
    } else {
      // Preserve the established primary-calendar reconciliation order.
      for (const [name, ev] of stale) {
        console.log(`  Deleting stale: ${ev.summary}`);
        await deleteOooEvent(gcal, googleCalendarId, ev.id);
        stats.deleted++;
        stats.deletedNames.push(name);
      }
      for (const [name, trip] of missing) {
        console.log(`  Creating: ${OOO_PREFIX}${name}  ${trip.startDate} → ${trip.endDate}`);
        await createOooEvent(gcal, googleCalendarId, {
          summary: name,
          startDate: trip.startDate,
          endDate: trip.endDate,
          timeZone: homeTz
        });
        stats.created++;
        stats.createdNames.push(name);
      }
    }

    // Set Reclaim priority to P2 for OOO events
    // Search Reclaim for our OOO events and set priority
    const eventIds = dedicated ? blockEventIds : null;
    const pendingPriority = await setOooPriorities(reclaimClient, calendarId, desired, eventIds, stats, errors);

    // If we just created events and Reclaim hasn't synced them yet, retry in 10 minutes
    if (stats.created > 0 && pendingPriority > 0) {
      const RETRY_DELAY_MS = parseInt(process.env.OOO_RETRY_DELAY_MS, 10) || 60 * 1000;
      console.log(
        `  ${pendingPriority} new event(s) not yet in Reclaim — retrying priority in ${RETRY_DELAY_MS / 1000}s...`
      );
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      await setOooPriorities(reclaimClient, calendarId, desired, eventIds, stats, errors);
    }

    console.log(`  OOO sync: ${stats.created} created, ${stats.deleted} deleted, ${stats.prioritySet} set to P2`);
    return stats;
  }

  /**
   * Find OOO events in Reclaim and set their priority to P2.
   * Primary calendar (`eventIds` null): every prefixed event in the trips' date
   * range, with trips counted by title. Dedicated calendar: only the intended
   * blocks' Google event IDs, so a just-deleted stale copy Reclaim still lists is
   * never touched; the query window is padded a day each side because Reclaim
   * reads its date bounds in its own zone.
   * Returns the number of expected events that weren't found; provider failures
   * are reported through errors and left for the next sync.
   */
  async function setOooPriorities(reclaimClient, calendarId, desired, eventIds, stats, errors) {
    if (desired.length === 0) return 0;

    const DAY_MS = 24 * 60 * 60 * 1000;
    const bounds = eventIds
      ? desired.map((b) => [
          new Date(Date.parse(b.startAt) - DAY_MS).toISOString().slice(0, 10),
          new Date(Date.parse(b.endAt) + DAY_MS).toISOString().slice(0, 10)
        ])
      : desired.map((t) => [t.startDate, t.endDate]);
    const earliest = bounds.reduce((min, [start]) => (start < min ? start : min), bounds[0][0]);
    const latest = bounds.reduce((max, [, end]) => (end > max ? end : max), bounds[0][1]);

    try {
      let reclaimEvents;
      try {
        reclaimEvents = await listReclaimEvents(reclaimClient, calendarId, earliest, latest);
      } catch (err) {
        if (!(err instanceof ReclaimApiError) || !err.retryable) throw err;
        console.log(`  WARNING: ${err.message} Retrying once.`);
        reclaimEvents = await listReclaimEvents(reclaimClient, calendarId, earliest, latest);
      }

      const oooEvents = (reclaimEvents || []).filter(
        (e) => e.title?.startsWith(OOO_PREFIX) && (!eventIds || eventIds.has(e.eventId))
      );
      const needsPriority = oooEvents.filter((e) => e.priority !== 'P2');

      for (const ev of needsPriority) {
        console.log(`  Setting P2 priority: ${ev.title}`);
        try {
          await setEventPriority(reclaimClient, calendarId, ev.eventId, 'P2');
          stats.prioritySet++;
        } catch (err) {
          if (!(err instanceof ReclaimApiError)) throw err;
          let finalError = err;
          if (err.retryable) {
            console.log(`  WARNING: ${err.message} Retrying once.`);
            try {
              await setEventPriority(reclaimClient, calendarId, ev.eventId, 'P2');
              stats.prioritySet++;
              continue;
            } catch (retryError) {
              if (!(retryError instanceof ReclaimApiError)) throw retryError;
              finalError = retryError;
            }
          }
          const message = `Failed to set priority for "${ev.title}": ${finalError.message}`;
          console.log(`  WARNING: ${message}`);
          errors.push(message);
        }
      }

      // How many trips don't have a matching Reclaim event yet?
      const foundCounts = new Map();
      for (const event of oooEvents) {
        foundCounts.set(event.title, (foundCounts.get(event.title) || 0) + 1);
      }
      const missing = desired.filter((trip) => {
        const title = `${OOO_PREFIX}${trip.summary}`;
        const count = foundCounts.get(title) || 0;
        if (count === 0) return true;
        foundCounts.set(title, count - 1);
        return false;
      });
      return missing.length;
    } catch (err) {
      if (!(err instanceof ReclaimApiError)) throw err;
      const message = `Could not list Reclaim events for priority update: ${err.message}`;
      console.log(`  WARNING: ${message}`);
      errors.push(message);
      return 0;
    }
  }
}

if (isCli) {
  const status = await main();
  // Flush the complete JSON/error payload before terminating any idle HTTP agents.
  process.stdout.write('', () => process.stderr.write('', () => process.exit(status)));
}
