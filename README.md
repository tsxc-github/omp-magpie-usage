# omp-magpie-usage

An [OMP (oh-my-pi)](https://omp.sh) plugin that surfaces [Magpie](https://usemagpie.ai) gateway subscription and wallet quotas (such as Antigravity `agy-cli` Gemini / Claude & GPT 5h and 7d windows) directly inside `omp usage`, `/usage`, and `/magpie-quota`.

## How it works

1. Attaches a `UsageProvider` to your configured Magpie inference provider (default: `magpie`) with `usesRequestKey: true` and **without** setting an extension `apiKey`, so `auth: none` and `models.{yml,yaml,json}` inference authentication stay untouched.
2. When OMP cannot resolve a request key for the inference provider (e.g. local `auth: none` with no stored/runtime key), activates a dedicated usage-only alias (`magpie-usage` by default) only if that provider ID is not owned by any built-in, configured, extension, or credentialed provider. In interactive sessions, the alias synchronously yields to the inference adapter before cache lookup whenever `/login`, `--api-key`, or `models.yml` provides a key, and resumes immediately after `/logout`.
3. Reads cached snapshots via `GET <gateway>/v1/magpie/quotas?kept=1` so read-only calls never trigger unexpected upstream vendor fetches.
4. When a cold gateway has no kept cards, a configured filter provider is missing, or a kept card is unread (`readDeferred` / `"not read yet"`) or older than `OMP_MAGPIE_REFRESH_MAX_AGE_MS` (default: 4 minutes), triggers `POST <gateway>/v1/magpie/quotas/refresh` (account-scoped for known cards, provider-scoped for configured filters, or refresh-all for unfiltered cold bootstrap / forced refresh) and re-reads `?kept=1`. Note: Magpie scoped API keys cannot bootstrap an empty cache without a provider filter — prime the gateway once via `magpie quota refresh` or set `OMP_MAGPIE_QUOTA_PROVIDERS`. If a cold upstream refresh exceeds OMP's 10s probe deadline, use `/magpie-quota refresh` (30s timeout) or `magpie quota refresh`.
5. Never forwards OMP's provider credential to a mismatched `OMP_MAGPIE_URL` or an unverified loopback default, and scopes OMP's usage cache to the effective gateway, filter, and bearer actually sent.
6. Preserves stable opaque limit IDs across account additions/reordering, synthesizes wallet notes strictly from parsed values and sanitized unit tokens (never forwarding raw gateway prose), and keeps emails inside OMP's redaction-aware metadata/scope fields so `omp usage --redact` never leaks identities.

## Installation

```bash
# Install from GitHub
omp plugin install github:tsxc-github/omp-magpie-usage

# Or link a local clone
omp plugin link /path/to/omp-magpie-usage
```

Restart any open OMP session to load the plugin, then run:

```bash
# Show all providers (including Magpie)
omp usage

# Keyed provider (`apiKey` in models.{yml,yaml,json} or stored credential on `magpie`)
omp usage --provider magpie

# Keyless local provider (`auth: none` with no stored key)
omp usage --provider magpie-usage
```

Inside an interactive session, use `/usage` (which also reflects runtime `--api-key` overrides, `/login`, and `/logout` immediately) or `/magpie-quota` (`/magpie-quota refresh` forces an immediate upstream refresh with a 30s timeout).

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `OMP_MAGPIE_PROVIDER` | `magpie` | Inference provider ID in `models.{yml,yaml,json}` |
| `OMP_MAGPIE_USAGE_PROVIDER` | `<OMP_MAGPIE_PROVIDER>-usage` | Dedicated usage-only alias ID used only when the inference provider has no OMP request key and the ID is unowned |
| `OMP_MAGPIE_URL` | `models.*` `baseUrl` or `http://127.0.0.1:3425` | Override Magpie gateway origin (fails closed if invalid; never forwards OMP's original gateway key to a different host) |
| `MAGPIE_API_KEY` | unset | Optional gateway bearer token for a protected, override, or unverified loopback Magpie gateway |
| `OMP_MAGPIE_AUTO_REFRESH` | `true` | Set `0`/`false` to read cached `?kept=1` quotas without triggering `POST .../refresh` |
| `OMP_MAGPIE_REFRESH_MAX_AGE_MS` | `240000` (4m) | Refresh cached entries older than this threshold |
| `OMP_MAGPIE_QUOTA_PROVIDERS` | all | Comma-separated Magpie upstream provider filter (e.g. `agy-cli`) |
| `OMP_MAGPIE_GET_TIMEOUT_MS` | `5000` | HTTP timeout for `GET /v1/magpie/quotas?kept=1` |
| `OMP_MAGPIE_REFRESH_TIMEOUT_MS` | `30000` | HTTP timeout for `POST /v1/magpie/quotas/refresh` |

## Development

```bash
bun test
```
