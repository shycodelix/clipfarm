# Trend feed v1

Trend profiles are local editing guidance, not live or scraped platform trends. The bundled
profiles work offline. To opt into a custom feed, run:

```bash
clipfarm trends --refresh https://your-host.example/trends.json
# A slow host can raise the response timeout; it is clamped to 5–120 seconds.
clipfarm trends --refresh https://your-host.example/trends.json --timeout 90
```

The feed is a JSON array described by the [v1 JSON Schema](trends-v1.schema.json); a
[small example](trends-v1.example.json) is included. A partial array is valid: any
niche/platform pair it omits continues to use the bundled profile.

## Validation and safety

- Refresh is an explicit user action and accepts HTTPS only. Connection attempts time out
  after a quarter of the response timeout (capped at 8 seconds); the default response
  timeout is 30 seconds and `--timeout` clamps it to 5–120, with a 2 MiB response limit.
- The response must be UTF-8 JSON containing at least one profile. Niche, platform, and
  caption style are enums; durations must be finite and within 2–60 seconds with the
  minimum below the maximum; cut intervals must be positive; hook patterns and hashtags
  must be non-empty.
- Profile IDs and niche/platform pairs must be unique. There are at most 21 combinations.
- Invalid, oversized, unreachable, or non-HTTPS feeds do not replace the last valid local
  profile file. The replacement is written atomically after the whole response validates.
- A successful refresh stores the source host and UTC refresh time with each profile.
  Credentials, path, query parameters, and fragments are not persisted. Legacy profiles
  without this metadata remain valid and show their source without a refresh time.
- Runtime validation is authoritative; JSON Schema does not express cross-field checks
  such as `min_seconds < max_seconds` or uniqueness of each niche/platform pair.

The local override is `<data>/trends.json`. To see its source and last refresh, open Trend
Desk or run `clipfarm trends`. To use the bundled profiles again, remove that file after
reviewing its contents.


## When a refresh fails

A failed refresh never throws away the profiles that already work: `trends.json`
stays as it was, and the failure is written beside it in
`<data>/trends.last-error.json` (`at`, `message`). `clipfarm trends` prints that
timestamp, so "the feed is stale since 12:04" is answerable instead of only "the
profiles are old". A successful refresh deletes the failure record.
