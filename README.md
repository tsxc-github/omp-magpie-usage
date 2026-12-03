# omp-magpie-usage

An [OMP (oh-my-pi)](https://omp.sh) plugin that surfaces [Magpie](https://usemagpie.ai) gateway subscription quotas (such as Antigravity `agy-cli` Gemini / Claude & GPT 5h and 7d windows) directly inside `omp usage`, `/usage`, and `/magpie-quota`.

## How it works

1. Attaches a `UsageProvider` to your configured Magpie inference provider (default: `magpie`) **without** modifying its inference authentication cascade (`auth: none` and `models.{yml,yaml,json}` keys stay completely untouched).
2. For keyless setups (`auth: none`, no `apiKey` in `models.{yml,yaml,json}`), registers a separate usage-only provider (`magpie-usage` by default) so `omp usage` and `/usage` still poll Magpie automatically without injecting any credential into inference requests.
3. Reads cached snapshots via `GET <gateway>/v1/magpie/quotas?kept=1` so read-only calls never trigger unexpected upstream vendor fetches.
4. When an entry is unread (`"not read yet"` / `readDeferred`) or older than `OMP_MAGPIE_REFRESH_MAX_AGE_MS` (default: 4 minutes), triggers `POST <gateway>/v1/magpie/quotas/refresh?provider=<id>&user=<user>` (deduplicated per gateway, account, and credential scope) and re-reads `?kept=1`.
5. Keeps account emails strictly in OMP's redaction-aware metadata/scope fields so `omp usage --redact` never discloses identities through limit labels or IDs.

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

# Keyed provider (`apiKey` configured in models.yml)
omp usage --provider magpie

# Keyless local provider (`auth: none` in models.yml)
omp usage --provider magpie-usage
```

Inside an interactive session, use `/usage` or `/magpie-quota` (`/magpie-quota refresh` forces an immediate upstream refresh).

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `OMP_MAGPIE_PROVIDER` | `magpie` | Inference provider ID in `models.{yml,yaml,json}` |
| `OMP_MAGPIE_USAGE_PROVIDER` | `<OMP_MAGPIE_PROVIDER>-usage` | Dedicated usage-only provider ID used when the inference provider is keyless (`auth: none`) |
| `OMP_MAGPIE_URL` | `models.*` `baseUrl` or `http://127.0.0.1:3425` | Override Magpie gateway origin (fails closed if invalid; never forwards OMP's original gateway key to a different host) |
| `MAGPIE_API_KEY` | unset | Optional gateway bearer token for a protected or override Magpie gateway |
| `OMP_MAGPIE_AUTO_REFRESH` | `true` | Set `0`/`false` to read cached `?kept=1` quotas without triggering `POST .../refresh` |
| `OMP_MAGPIE_REFRESH_MAX_AGE_MS` | `240000` (4m) | Refresh cached entries older than this threshold |
| `OMP_MAGPIE_QUOTA_PROVIDERS` | all | Comma-separated Magpie upstream provider filter (e.g. `agy-cli`) |
| `OMP_MAGPIE_GET_TIMEOUT_MS` | `5000` | HTTP timeout for `GET /v1/magpie/quotas?kept=1` |
| `OMP_MAGPIE_REFRESH_TIMEOUT_MS` | `25000` | HTTP timeout for `POST /v1/magpie/quotas/refresh` |

## Development

```bash
bun test
```
