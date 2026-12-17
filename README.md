# TripIt → Reclaim.ai Travel Timezone Sync

Automatically syncs travel timezones from your TripIt trips to [Reclaim.ai](https://reclaim.ai), so your scheduling links, habits, and working hours all adjust to wherever you're traveling.

Parses your TripIt iCal feed to extract timezones from flights and hotel stays, builds timezone segments for each trip, and pushes them to Reclaim's travel timezone settings via REST API. Optionally notifies via Telegram when changes are detected.

## How it works

1. Fetches your TripIt iCal calendar feed
2. Identifies trip-level events (date ranges), flights, and hotel/lodging stays
3. Builds timezone segments using a priority chain: flights → hotel stays → trip-level geo-coordinates
4. For hotels, disambiguates timezone abbreviations (CST, IST, EST) using the location's country
5. Filters to future segments, deduplicates consecutive same-timezone periods
6. Skips sync if nothing changed; otherwise clears existing Reclaim entries and creates new ones
7. Sends a Telegram notification when timezone overrides change (if configured)

## Prerequisites

### Get your TripIt iCal feed URL

1. Go to [tripit.com](https://www.tripit.com) and log in
2. Navigate to **Settings** (gear icon) → **Calendar Feed**
3. Enable the iCal feed if not already enabled
4. Copy the **private feed URL** — it looks like:
   ```
   https://www.tripit.com/feed/ical/private/XXXXXXXX-XXXXXXXXXXXXXXXXXXXX/tripit.ics
   ```

### Get your Reclaim.ai API token

1. Go to [app.reclaim.ai/settings/developer](https://app.reclaim.ai/settings/developer)
2. Generate a new API key
3. Copy the token

## Deployment options

### Run locally

Use stable Node.js 26.0.0 or later. Node.js 22 and 24 are no longer supported.

```bash
npm install

# Dry run — shows what would be synced without making changes
TRIPIT_ICAL_URL="..." RECLAIM_API_TOKEN="..." node sync.mjs dry-run

# Full sync
TRIPIT_ICAL_URL="..." RECLAIM_API_TOKEN="..." node sync.mjs sync

# JSON output (for scripts, agents, or automation)
TRIPIT_ICAL_URL="..." RECLAIM_API_TOKEN="..." node sync.mjs sync --output=json
```

The `--output=json` flag works with both `dry-run` and `sync` modes. When set, the script outputs a single JSON object to stdout instead of human-readable text:

```json
{
  "mode": "sync",
  "noChanges": false,
  "timezoneChanges": [
    { "action": "create", "timezone": "America/Chicago", "from": "2026-04-01", "to": "2026-04-05" }
  ],
  "segments": [
    {
      "timezone": "America/Chicago",
      "from": "2026-04-01",
      "to": "2026-04-05",
      "from_dt": "2026-04-01T20:15:00.000Z",
      "to_dt": "2026-04-05T17:00:00.000Z",
      "label": "KubeCon - Austin"
    }
  ],
  "ooo": { "created": 2, "deleted": 1, "setToP2": 1 },
  "conflicts": [
    { "trip1": "KubeCon", "trip2": "DevOps Days", "overlap": "2026-04-03" }
  ],
  "errors": []
}
```

Each segment carries both date-only (`from`/`to`) and ISO 8601 UTC datetime (`from_dt`/`to_dt`) boundaries. Date-only is preserved verbatim for the Reclaim API contract and for date-only consumers; datetime is for sub-day-aware downstream consumers that need to resolve the active timezone at actual flight arrival or check-in time, not at UTC midnight of the boundary date.

Human-readable output remains the default.

### Run with Docker

The Docker image includes a digest-pinned Node.js 26 runtime.

Build the image:

```bash
docker build -t tripit-reclaim-sync .
```

Run the container:

```bash
docker run -d \
  --name tripit-reclaim-sync \
  --restart unless-stopped \
  -e TRIPIT_ICAL_URL="https://www.tripit.com/feed/ical/private/YOUR-FEED-ID/tripit.ics" \
  -e RECLAIM_API_TOKEN="your-reclaim-api-token" \
  tripit-reclaim-sync
```

The container syncs immediately on startup, then daily at 3:00 AM.

If you're using a NAS or other Docker UI (Portainer, Synology, UGREEN, etc.), the environment variables will appear pre-populated in the container creation form — just fill in the values.

For a NAS or remote host with a different architecture, build for the target platform:

```bash
# For x86_64 NAS (Intel/AMD)
docker buildx build --platform linux/amd64 -t tripit-reclaim-sync .

# Export as tar.gz to transfer to the NAS
docker save tripit-reclaim-sync | gzip > tripit-reclaim-sync.tar.gz
```

On the NAS, load and run:

```bash
docker load < tripit-reclaim-sync.tar.gz
```

### Deploy on AWS

For a serverless deployment that runs as a scheduled ECS Fargate task (~$0.01/month), see [AWS_DEPLOYMENT.md](https://github.com/jbaruch/reclaim-tripit-timezones-sync/blob/main/AWS_DEPLOYMENT.md).

### Run as an AI agent tile

Install the [Tessl](https://tessl.io) tile to let any AI agent run the sync on your behalf:

```bash
tessl install jbaruch/reclaim-tripit-sync
```

The tile provides two skills:
- **`sync-reclaim-timezones`** — runs the sync with `--output=json`, interprets the result, and reports changes (or stays silent if nothing changed)
- **`onboard-tripit-reclaim`** — guided credential setup with dry-run validation

NanoClaw registers `sync-reclaim-timezones` on a daily cadence (`0 9 * * *`)
using `claude-haiku-5-5` in groups that load the skill.

The agent downloads and installs the sync tool on first use — no pre-configuration needed beyond setting your environment variables. Telegram and SNS notification variables are not needed when running as a tile; the agent handles reporting.

## OOO calendar blocks (optional)

Automatically creates Google Calendar blocks for every future TripIt trip and sets their Reclaim priority to P2 (high) instead of the default P1 (critical). By default these are native Out-of-Office events on the primary calendar. Set `OOO_GOOGLE_CALENDAR_ID` to use regular opaque events on a dedicated calendar instead.

### Why you'd want this

Reclaim scheduling links respect priority levels. Google Calendar's built-in OOO events sync to Reclaim as P1 (critical), which means ALL your scheduling links treat those days as unavailable. That's usually fine — except when it isn't.

By creating our own OOO events at P2 priority, you get a useful split:
- **Regular scheduling links** (default priority) — still see the OOO blocks, still respect your travel days
- **A special "critical-only" scheduling link** — sees P2 blocks as available time, lets people book through travel days

Use case: you're traveling but technically reachable. You want a booking link that says "I'm on a plane but sure, let's talk" for important meetings, while your regular links still show you as out of office.

### How to configure Reclaim scheduling links

1. In Reclaim → **Scheduling Links** → create or edit a link
2. Set **Availability** or **Minimum priority** to **Critical**
3. This link will ignore P2 (high) OOO blocks and show those days as bookable
4. Regular links at default priority still respect the OOO blocks

### How to get Google Calendar API credentials

1. Go to [Google Cloud Console](https://console.cloud.google.com/) → create a project (or use an existing one)
2. Enable the **Google Calendar API** (APIs & Services → Library → search "Google Calendar API" → Enable)
3. Create **OAuth 2.0 credentials**:
   - APIs & Services → Credentials → Create Credentials → OAuth client ID
   - Application type: **Desktop app**
   - Note the **Client ID** and **Client Secret**
4. Configure the **OAuth consent screen** (APIs & Services → OAuth consent screen) — "External" is fine for personal use, just add yourself as a test user
5. Get a **refresh token** — run this one-time auth flow:
   ```bash
   # Open this URL in your browser (replace YOUR_CLIENT_ID):
   # https://accounts.google.com/o/oauth2/v2/auth?client_id=YOUR_CLIENT_ID&redirect_uri=http://localhost&response_type=code&scope=https://www.googleapis.com/auth/calendar&access_type=offline&prompt=consent

   # After authorizing, you'll be redirected to localhost with a ?code= parameter
   # Exchange that code for tokens:
   curl -s -X POST https://oauth2.googleapis.com/token \
     -d "code=AUTH_CODE_FROM_REDIRECT" \
     -d "client_id=YOUR_CLIENT_ID" \
     -d "client_secret=YOUR_CLIENT_SECRET" \
     -d "redirect_uri=http://localhost" \
     -d "grant_type=authorization_code" | jq .refresh_token
   ```
6. Set the three environment variables: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`

The feature auto-activates when all three are present. If any are missing, OOO sync is silently skipped.

### Dedicated calendar setup

1. Create a separate Google Calendar and copy its **Calendar ID** from Google Calendar settings.
2. In Reclaim → **Calendars**, add that calendar under **Connected calendars that affect your availability**.
3. Add a Reclaim Calendar Sync from the dedicated calendar to the work calendar and configure it to show events as **Busy**.
4. Set `OOO_GOOGLE_CALENDAR_ID` to the copied Google Calendar ID.
5. Run the sync. It creates the dedicated copies before removing matching `[TripIt OOO]` events from the primary calendar; if creation fails or Reclaim cannot resolve the connected calendar, the primary copies remain.
6. Untick the dedicated calendar in the phone calendar app to hide the trip blocks there.

Priority updates for events on a connected non-primary calendar have not been verified against a live Reclaim account. Check the first sync's `setToP2`/`prioritySet` count and confirm the events show as P2 in Reclaim. Until that is confirmed, a Critical scheduling link may still treat these blocks as P1 and refuse to book over them.

### How it works

On each sync run (after timezone sync):
1. Gets future trips from TripIt
2. Lists existing `[TripIt OOO]` events in Google Calendar
3. Creates missing OOO events, deletes stale ones (trip removed or its dates or times changed)
4. Searches Reclaim for the synced OOO events and sets their priority to P2
5. If Reclaim hasn't synced the new Google Calendar events yet, the next run catches them

With no dedicated calendar configured, the events are native Google OOO events with `autoDeclineMode: declineNone`, covering the trip's dates from home-zone midnight. Dedicated-calendar events are regular opaque events.

On the dedicated calendar each trip is one timed block. The sync matches flights by TripIt trip ID without distinguishing travelers:

- If the first flight departs on or before the trip's first day, the block starts 3 hours before departure. The printed clock and abbreviation must agree with the departure instant and, when known, the airport's zone. If the flight departs later in the trip, the block starts at midnight on the first trip day. If the local departure date can't be verified, the block starts at midnight or 3 hours before departure, whichever comes first.
- The trip's last day is the calendar day before TripIt's exclusive all-day `DTEND`. If the last flight lands on or after the last day, the block ends 90 minutes after landing. A landing before noon local time ends the block at noon that day instead. If the flight lands earlier in the trip, the block ends at the start of `DTEND` in the home zone.
- The sync validates the printed arrival offset against the airport's timezone, including during daylight-saving changes. When the airport zone is unknown but the printed offset is clear, the sync uses the offset without naming a zone. Trips without matched flights cover whole days through the last trip day, as do trips where an unreadable, conflicting, or ambiguous arrival prevents identifying the last landing. An ambiguous connection does not force a fallback when all its possible landing times precede a resolved landing. Midnight fallbacks use the home zone, or UTC when the home zone is unknown.

The sync log names the flights that set each boundary or explains the midnight fallback. A companion's flight in the same TripIt trip can set a boundary, so check the log when a block looks too long. The sync matches existing blocks by their exact start and end, so a rerun with unchanged boundaries leaves the calendar alone. It sets P2 only on the blocks it keeps or creates. When an upgrade changes a block's boundaries, the sync creates its replacement before deleting the old event. Google free/busy lookups for the personal address itself only count the primary calendar, so the dedicated blocks depend on the configured Reclaim connection and work-calendar sync to expose busy time.

## Ignoring trips (optional)

Some trips in TripIt don't need timezone sync or OOO blocks — family members traveling without you, trips you're tracking for logistics but not attending. Two env vars let you skip them:

- **`TRIPIT_IGNORE_TRIPS`** — comma-separated trip names (case-insensitive substring match)
- **`TRIPIT_IGNORE_KEYWORDS`** — comma-separated keywords that match against any trip name

```bash
# Skip a specific trip
TRIPIT_IGNORE_TRIPS="Family trip to Paris"

# Skip any trip with a family member's name in it
TRIPIT_IGNORE_KEYWORDS=alice,daniel,nicole
```

Ignored trips are excluded from both timezone segments and OOO calendar blocks. Their flights and lodging data won't leak into other trips' segments.

## OneCLI / credential-gateway mode (optional)

When the sync is launched under [OneCLI](https://github.com/onecli/onecli) (`onecli run node sync.mjs`), real TripIt / Reclaim / Google credentials can live in the OneCLI vault instead of the process environment. The sync sends **placeholder** values; the gateway MITM-swaps them on the outbound request.

**Everything here is opt-in and gated on `ONECLI_URL`.** When `ONECLI_URL` is unset, HTTP routing matches a normal run — no ProxyAgent, no dispatcher swap, OAuth refresh for Google as before. (The `undici` package is still a declared dependency and may load if something imports `lib/proxy.mjs`.)

```bash
# onecli run injects ONECLI_URL, HTTPS_PROXY, and NODE_EXTRA_CA_CERTS
onecli run node sync.mjs sync
```

| Credential | Host | Gateway injection | Placeholder the sync sends |
|---|---|---|---|
| TripIt iCal | `www.tripit.com` | URL **path** segment | `…/feed/ical/private/<placeholder>/tripit.ics` |
| Reclaim | `api.app.reclaim.ai` | `Authorization: Bearer` header | `Bearer <placeholder>` |
| Google Calendar | `www.googleapis.com` | `Authorization: Bearer` header (OneCLI Google connection) | `Bearer onecli-managed` |

### What changes under OneCLI

1. **Proxy + CA** — `lib/proxy.mjs` installs an undici `ProxyAgent` so global `fetch` (Reclaim, TripIt iCal, Telegram) routes through `HTTPS_PROXY`. Node trusts the MITM CA via `NODE_EXTRA_CA_CERTS` (set by `onecli run`). If `ONECLI_URL` is set but `HTTPS_PROXY` is not, the process fails fast with an actionable error.
2. **TripIt** — the iCal feed is pulled with global `fetch` (not node-ical's internal client) so the request hits the gateway.
3. **Google Calendar** — no client-side OAuth refresh. googleapis is given a static access token so it never POSTs `oauth2.googleapis.com/token`. The gateway's built-in Google Calendar connection injects a real Bearer on `www.googleapis.com`. **Prerequisite:** configure that connection once (`onecli apps configure` with your Google `client_id`/`secret`) and authorize it so the gateway has a token to inject. Otherwise Calendar calls 401.
4. **OOO opt-in** — Google env vars are ignored for auth in OneCLI mode. Enable OOO with `ENABLE_OOO=1` (or keep the three `GOOGLE_*` placeholders present as a convenience marker). `ENABLE_OOO=0` forces OOO off.
5. **Telegram** — also routes through the proxy automatically. To use notify under OneCLI you need a gateway vault entry for `api.telegram.org` with path injection for the bot token; otherwise pass a real token or leave notify disabled (NanoClaw uses `--output=json`, which already skips notify).

### Verifying Google Calendar under OneCLI

googleapis does not use the undici `ProxyAgent` from `lib/proxy.mjs`. Its transport (gaxios) reads `HTTPS_PROXY` itself and trusts the MITM CA only via `NODE_EXTRA_CA_CERTS`, which Node reads at process start. `onecli run` sets both.

- **Covered by `npm test`:** a local recording proxy shows that Calendar calls send `CONNECT www.googleapis.com:443` through `HTTPS_PROXY`, and that nothing connects to `oauth2.googleapis.com` (no client-side token refresh).
- **Not covered by tests:** CA trust, the gateway's token swap, and real Calendar data. Before you enable `ENABLE_OOO` in a OneCLI deployment, run these live checks. They need a OneCLI CLI that has `run` and `apps` (1.1.0 has neither) and a configured, authorized Google Calendar connection. Use a throwaway test calendar:

```bash
CAL=<throwaway non-primary calendar id> ENABLE_OOO=1 onecli run --agent <agent> node scripts/probe-gcal-onecli.mjs
```

The script lists events, creates one dedicated probe event on 2099-01-01, checks that the event appears, and then deletes that exact event. Once the create call succeeds, the delete runs even if a later step fails. It prints only a JSON status line such as `{"ok":true,"cleanedUp":true}` on stdout. On a failed Calendar call it also writes one stderr line naming the failed step, the status and what to check. An error that is neither a Calendar API nor a transport failure stops the script after cleanup. It never prints credentials, event IDs, event data or Google response bodies. It refuses to run against `primary`.

Expected result: exit 0 with `{"ok":true,"cleanedUp":true}`, and no `self-signed certificate` or `unable to verify` error. Then repeat the same command with an agent that has no Google connection. That run should exit 1 with `"failedStep":"list","status":401`. If it succeeds, the sync authenticated without the gateway, which is a bug. If the output shows `"cleanedUp":false`, delete the `[TripIt OOO] probe` event from the test calendar by hand.

SNS / AWS SigV4 is out of scope for gateway injection and is unchanged.

## Telegram notifications (optional)

Get notified when timezone overrides change. To set up:

1. Create a bot via [@BotFather](https://t.me/BotFather) and copy the bot token
2. Send any message to your bot, then get your chat ID from `https://api.telegram.org/bot<TOKEN>/getUpdates`
3. Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` environment variables

When configured, you'll receive a message listing the new timezone overrides whenever the sync detects changes. If the variables are not set, notifications are silently skipped.

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `TRIPIT_ICAL_URL` | Yes | Your private TripIt iCal feed URL (placeholder path token OK under OneCLI) |
| `RECLAIM_API_TOKEN` | Yes | Reclaim.ai API token (placeholder OK under OneCLI) |
| `HOME_TZ` | No | Your home timezone (IANA, e.g. `America/Chicago`). Segments in this timezone are skipped as redundant home→home overrides. Defaults to Reclaim's account timezone when readable |
| `TELEGRAM_BOT_TOKEN` | No | Telegram bot token for change notifications |
| `TELEGRAM_CHAT_ID` | No | Telegram chat ID to send notifications to |
| `GOOGLE_CLIENT_ID` | No | Google OAuth2 client ID (enables OOO blocks; ignored for auth under OneCLI) |
| `GOOGLE_CLIENT_SECRET` | No | Google OAuth2 client secret |
| `GOOGLE_REFRESH_TOKEN` | No | Google OAuth2 refresh token |
| `OOO_GOOGLE_CALENDAR_ID` | No | Google Calendar ID for a dedicated OOO calendar. Unset keeps native OOO events on the primary calendar |
| `TRIPIT_IGNORE_TRIPS` | No | Comma-separated trip names to ignore (case-insensitive substring match) |
| `TRIPIT_IGNORE_KEYWORDS` | No | Comma-separated keywords — any trip whose name contains one matches |
| `ONECLI_URL` | No | Set by `onecli run`. Gates proxy routing + placeholder-credential mode. Do not set by hand unless you also provide `HTTPS_PROXY` |
| `HTTPS_PROXY` | No* | Gateway proxy URL. Required when `ONECLI_URL` is set (injected by `onecli run`) |
| `NODE_EXTRA_CA_CERTS` | No | Path to the OneCLI MITM CA. Injected by `onecli run`; Node trusts it at process start |
| `ENABLE_OOO` | No | OneCLI only: `1`/`true` enables OOO without Google env vars; `0`/`false` disables OOO even if placeholders are present |

## Updating airport locations

Dedicated-calendar timing uses a checked-in snapshot of public-domain [OurAirports coordinates](https://ourairports.com/data/). The runtime resolves those coordinates with the existing `geo-tz` dependency and uses Node's timezone rules for each flight date. No airport lookup calls an external service or requires a separate timezone-data dependency.

To refresh the snapshot, run `python3 scripts/update-airport-locations.py <commit-sha>` with a commit from the [OurAirports data repository](https://github.com/davidmegginson/ourairports-data), then run the tests. The generated file records the exact source revision.

## Releasing a new version

The plugin is versioned (see `CHANGELOG.md`). The version lives in
`.tessl-plugin/plugin.json`. The installer at
`skills/sync-reclaim-timezones/scripts/install-sync.sh` points at a tagged tarball, so installs pull
the exact version the plugin expects rather than whatever happens to be on
`main`.

### Automated flow

`.github/workflows/publish-plugin.yml` runs on every push to `main` that
touches the plugin content (`.tessl-plugin/**`, `rules/**`, `skills/**`,
`evals/**`, `README.md`, `.tesslignore`). It uses [`tesslio/setup-tessl`][gha]
to install the Tessl CLI, then runs plugin lint, the changed-skills review
gate at threshold 85, and `tessl plugin publish`.

The published version is always exactly what's in `.tessl-plugin/plugin.json`
— unlike tiles, plugin publish does not auto-bump the patch number. So the
version is whatever you set in the manifest.

When a push changes the `plugin.json` version, the workflow creates and
pushes the matching `vX.Y.Z` git tag BEFORE publishing, so the in-skill
`curl ... archive/refs/tags/vX.Y.Z.tar.gz` URL resolves the moment the
registry has the new version. Pushes that don't change the version are
no-ops on the tagging side.

[gha]: https://github.com/tesslio/setup-tessl

The workflow needs a `TESSL_TOKEN` repo secret. Create one with
`tessl api-key create --workspace <ws> --name "ci-publish" --role publisher`
and add it under Settings → Secrets and variables → Actions.

### Cutting a release

Every release is explicit — set the version, then push:

```bash
# 1. Bump the plugin version and update the installer, eval criteria, and research notes
scripts/bump-version.sh 0.3.0

# 2. Add an entry to CHANGELOG.md, commit, open a PR, merge
```

The publish-plugin workflow takes over from there: it pushes the
`v0.3.0` tag at the merge commit and publishes the plugin to the
registry. No manual tagging needed.

### Two distribution channels

- The **GitHub tag** (`v0.3.0`) is what the in-skill install URL
  resolves to. The skill's
  `curl ... archive/refs/tags/v<version>.tar.gz` step downloads the
  runtime library (`sync.mjs`) at install time.
- The **Tessl registry** is what `tessl install jbaruch/reclaim-tripit-sync`
  resolves to. It carries the plugin bundle (rules + skills + manifest).

Already-installed agent plugins continue to work on whatever version they
were pinned to; only fresh installs and `tessl update` pick up the new
version.
