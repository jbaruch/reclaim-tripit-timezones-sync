# Changelog

## 0.4.10 — 2026-12-29

- test(ci): audit runtime tests and parallelize both Python suites

## 0.4.9 — 2026-12-29

- Report sync failures and out-of-office changes even when timezone changes are empty.

## 0.4.8 — 2026-12-29

- Publish ACR independently of Tessl skill review. Install the onboarding skill under its callable name, `onboard-tripit-reclaim`.

## 0.4.7 — 2026-12-28

- ci(publish): publish explicit plugin releases to Tessl and ACR (#80)

## 0.4.6 — 2026-12-16

- Rename the Reclaim timezone sync skill to `sync-reclaim-timezones` to avoid
  colliding with NanoClaw's flight tracker, schedule it daily on Haiku, and
  resolve both skills' scripts from their loaded skill directories.

## 0.4.5 — 2026-12-04

- Read signed UTC offsets in flight times so those legs can set trip block
  boundaries and contribute timezone segments. Use destination context for
  ambiguous arrival labels such as IST in Tel Aviv and India.

## 0.4.4 — 2026-12-03

- Fix dedicated Calendar trip block ends. Use TripIt's exclusive all-day
  end date for the midnight fallback and honor return flights on the last
  trip day. Primary-calendar events and timezone sync are unchanged.

## 0.4.3 — 2026-12-03

- Require stable Node.js 26.0.0 or later for the CLI and plugin installer.
  CI runs a single pinned Node 26 job. The Docker image remains digest-pinned.

## 0.4.2 — 2026-12-02

- Update googleapis to 190, optional AWS SNS to 3.1184.0, and node-ical to
  0.27.7. Verify that TripIt feed requests go directly to the origin without
  OneCLI and continue to use the gateway when OneCLI is enabled.
- Run Docker on a digest-pinned Node 26 image. CI covers Node 22, 24, and 26.

## 0.4.1 — 2026-12-02

- Dedicated Google Calendar trip blocks now start 3 hours before the first
  flight and end 90 minutes after the last landing, or at local noon for a
  morning landing. Airport zones are resolved offline and checked against
  printed offsets. A verified offset can set a boundary without a named zone.
  Missing first or last flight coverage falls back to home midnight on that
  side. Driving trips and trips whose final landing cannot be established keep
  whole-day coverage through the last day. Primary-calendar out-of-office
  events are unchanged.

## 0.3.7 — 2026-12-01

- Test that OneCLI-mode Google Calendar calls tunnel through `HTTPS_PROXY` and
  never request a client-side OAuth token. Add `scripts/probe-gcal-onecli.mjs`
  for the live OneCLI checks to run before enabling `ENABLE_OOO`; it always
  deletes the probe event it created, explains each failed Calendar call on
  stderr and rethrows unexpected errors. The test and probe change no
  production sync behavior. The live `onecli run` checks (list, create and
  delete through the OneCLI Google Calendar connection, plus the 401
  negative control) have not run yet and remain pending.
- Runtime changes since 0.3.6 that this release ships: Telegram and SNS
  notifications are now sent one after the other instead of concurrently;
  undici, which provides the OneCLI gateway `ProxyAgent`, moves from 8.7.0 to
  8.14.0; and geo-tz moves from 8.1.5 to 8.1.11.

## 0.3.6 — 2026-12-01

- Write TripIt OOO blocks to an optional dedicated Google Calendar, migrate
  managed primary-calendar copies only after creation succeeds, and preserve
  primary-calendar behavior when the setting is absent.
- Report dedicated-calendar setup and Reclaim priority failures through the
  existing JSON error outcome, retry classified priority transport failures
  once, and keep priority errors recoverable on the next sync.

## 0.3.5 — 2026-10-23

- Include named OOO changes and the prioritySet alias while preserving setToP2.
- Preserve all-day trip dates across process timezones. Resolve Reclaim and OOO expiration at home-local midnight with a UTC fallback. Reconcile only active
  overrides and OOO blocks, retaining the full JSON schedule. Create neighboring
  overrides sequentially and report priority-only changes.

## 0.3.4 — 2026-10-23

- Make onboarding install and validate through tested credential-safe helpers; recover publication tags after a review failure without moving existing tags. Parse runtime dotenv as data.

- Gate runtime changes with pinned formatting, lint, JavaScript diagnostics and
  outcome tests. Package only plugin content, and publish packaging changes.
- Delegate sync installation and execution to guarded, tested scripts. Keep
  operator configuration, repair incomplete legacy installs, and verify runtime
  completion before reuse. Reject unsupported Node versions before installation
  or reuse. Download tools are needed only for installation.

- OOO calendar blocks are now anchored at **home-local midnight** instead of
  UTC midnight. A UTC-midnight block renders as the evening before in a
  behind-UTC home zone (00:00Z shows as 19:00 the prior day in
  `America/Chicago`); `createOooEvent` now emits a zone-naive `T00:00:00` plus
  the home `timeZone` (resolved via `resolveHomeTimezone`), falling back to UTC
  midnight only when no home tz is known. `listOooEvents` resolves each existing
  block's date in the home tz, so legacy UTC-midnight blocks are seen as changed
  and migrated to home midnight on the next sync.
- Optional OneCLI / MITM credential-gateway mode, gated on `ONECLI_URL`.
  When set (via `onecli run`), outbound HTTP routes through `HTTPS_PROXY`,
  TripIt iCal is fetched via proxied global `fetch`, Google Calendar uses a
  static placeholder Bearer with no client-side OAuth refresh, and placeholder
  TripIt/Reclaim credentials are accepted for gateway injection. No behavior
  change when `ONECLI_URL` is unset. Adds `undici` dependency and `lib/proxy.mjs`.

## 0.3.3 — 2026-06-18

- Onboarding skill is now autonomous-first: it resolves the credentials
  source file from an explicitly provided path or common locations and
  acts on it directly, only asking the user when nothing is discoverable.
  Previously it always stopped to ask first, which stalled autonomous
  agents when the file was already available. The "never read/echo
  credential values" guardrail is unchanged.

## 0.3.2 — 2026-06-18

- Stop creating redundant travel-timezone overrides that just restate the
  home timezone (e.g. Central→Central for domestic trips). Reclaim already
  falls back to the home timezone wherever no override applies, so those
  entries were noise. The home timezone is read from the `HOME_TZ` env var
  when set, otherwise from Reclaim's account `defaultTimezone`. Adds a
  `homeTimezone` field to the JSON output. Dry-run now also queries Reclaim,
  so it reports the exact segment list sync would push and validates the
  Reclaim token.

## 0.3.1 — 2026-06-18

- Repackaged from the Tessl *tile* format to the *plugin* format. The
  manifest moved to `.tessl-plugin/plugin.json`; rules and skills now live
  at the repo root and are discovered by convention. Sync behavior is
  unchanged. Publishing is handled by `tessl plugin publish` via the
  `publish-plugin` workflow (the in-skill install URL now pins `v0.3.1`).

## 0.3.0 — 2026-05-11

- Every segment in the JSON output now carries both date-only
  (`from`/`to`) and ISO 8601 UTC datetime (`from_dt`/`to_dt`)
  boundaries. Date-only fields are preserved verbatim for the Reclaim
  API contract; datetime fields are for sub-day-aware downstream
  consumers that need to resolve the active timezone at actual flight
  arrival or check-in time, not at UTC midnight of the boundary date.
  Fixes a downstream walker bug where the active timezone could flip
  hours before the user actually arrived in the new zone.
- `deduplicateSegments` now uses datetime for sort, overlap detection,
  merge advance, and the empty-segment filter (date-only fallback for
  legacy callers). Same-calendar-date overlaps are now correctly
  clipped instead of slipping through.

## 0.2.0 — 2026-05-02

- Lodging is now the primary signal for timezone segments. Where the user
  sleeps determines their timezone; flights only fill pre-first-checkin,
  between-stay, and post-last-checkout gaps. Fixes the case where
  companion-traveler flights to a different destination would override
  the user's actual lodging in Reclaim.
- TripIt trip ID is now the authoritative trip↔event association. Every
  extractor parses the trip ID from the iCal description URL and the
  segment builder filters by ID match. Removes a series of date-overlap
  heuristics that previously bridged the gap.
- Sync library is now installed from a pinned tag URL
  (`v<version>.tar.gz`) instead of `main.tar.gz`, so an agent's copy of
  the library matches the version it expects.

## 0.1.0 — Initial release
