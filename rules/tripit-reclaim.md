# TripIt-Reclaim Sync Rules

**Never implement sync logic yourself.** Always run `sync.mjs` via the provided skill. The sync is deterministic code — your role is to execute the script and interpret its structured JSON output. Do not call TripIt or Reclaim APIs directly, do not reconstruct timezone logic, do not improvise.

Follow `shouldReport` and the reporting instructions in Step 4 of `sync-reclaim-timezones`.
