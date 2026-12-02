#!/usr/bin/env node
// Live probe for Google Calendar under OneCLI (issue #18): list, create, list, delete one
// dedicated probe event on a throwaway non-primary calendar through the gateway.
// Usage: CAL=<throwaway calendar id> ENABLE_OOO=1 onecli run --agent <agent> node scripts/probe-gcal-onecli.mjs
// Stdout: JSON {ok, failedStep?, status?, cleanedUp?}; no credentials, event IDs or event data.
// Diagnostics: actionable stderr lines on every failure. Exit 0: probe passed and cleanup
// succeeded; 1: a Calendar call or cleanup failed (the negative control expects status 401),
// or an unexpected error propagated after cleanup; 2: invalid environment.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Common } from 'googleapis';
import { createGCalClient, listOooEvents, createOooEvent, deleteOooEvent } from '../lib/google-calendar.mjs';

// HTTP status for Calendar API failures; error code (e.g. SELF_SIGNED_CERT_IN_CHAIN) for
// transport failures, or TRANSPORT when gaxios gives neither (a proxy that drops CONNECT).
// Anything else is unexpected and rethrows.
function failureStatus(error) {
  if (error instanceof Common.GaxiosError) {
    if (typeof error.status === 'number') return error.status;
    if (typeof error.code === 'string') return error.code;
    return 'TRANSPORT';
  }
  throw error;
}

/**
 * One actionable stderr line for a failed probe; names only the step and status.
 * @param {{failedStep?: string, status?: number|string}} result
 */
export function diagnosis({ failedStep, status }) {
  if (status === undefined) {
    return 'The created probe event was not listed back: confirm CAL names a calendar the OneCLI agent can read, then rerun.';
  }
  const failed = `Calendar ${failedStep} failed with`;
  if (typeof status === 'string') {
    return `${failed} transport error ${status}: confirm the OneCLI gateway (HTTPS_PROXY) is reachable and NODE_EXTRA_CA_CERTS names its CA, then rerun under \`onecli run\`.`;
  }
  if (status === 401) {
    return `${failed} HTTP 401: connect or reauthorize the agent's OneCLI Google Calendar connection, then rerun (expected in the negative control).`;
  }
  return `${failed} HTTP ${status}: confirm CAL is a throwaway calendar the connected Google account can edit and the OneCLI gateway is healthy, then rerun.`;
}

/**
 * Run the probe. Once create returns an ID, deletion of that exact ID is always attempted.
 * @returns {Promise<{ok: boolean, failedStep?: string, status?: number|string, cleanedUp?: boolean}>}
 */
export async function probe(gcal, calendarId) {
  let step = 'list';
  let id;
  const result = { ok: false };
  try {
    await listOooEvents(gcal, calendarId, 'UTC', true);
    step = 'create';
    id = await createOooEvent(gcal, calendarId, {
      summary: 'probe',
      startAt: '2099-01-01T00:00:00.000Z',
      endAt: '2099-01-02T00:00:00.000Z',
      dedicated: true
    });
    step = 'verify';
    const events = await listOooEvents(gcal, calendarId, 'UTC', true);
    if (events.some((event) => event.id === id)) result.ok = true;
    else result.failedStep = 'verify';
  } catch (error) {
    result.failedStep = step;
    result.status = failureStatus(error);
  } finally {
    if (id) {
      try {
        await deleteOooEvent(gcal, calendarId, id);
        result.cleanedUp = true;
      } catch (error) {
        const status = failureStatus(error); // classify first so an unexpected error still propagates
        result.ok = false;
        result.cleanedUp = false;
        result.failedStep ??= 'delete';
        result.status ??= status;
      }
    }
  }
  return result;
}

async function main() {
  const calendarId = process.env.CAL;
  if (!calendarId || calendarId === 'primary') {
    console.error('Set CAL to a throwaway non-primary test calendar ID.');
    return 2;
  }
  const gcal = createGCalClient({});
  if (!gcal) {
    console.error('Run under `onecli run` with ENABLE_OOO=1 so the OneCLI Google Calendar client is built.');
    return 2;
  }
  const result = await probe(gcal, calendarId);
  console.log(JSON.stringify(result));
  if (!result.ok) console.error(diagnosis(result));
  if (result.cleanedUp === false) {
    console.error('Cleanup failed: delete the "[TripIt OOO] probe" event on 2099-01-01 from the test calendar.');
  }
  return result.ok ? 0 : 1;
}

if (
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
) {
  process.exitCode = await main();
}
