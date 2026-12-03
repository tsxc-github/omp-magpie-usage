# omp-magpie-usage

An [OMP (oh-my-pi)](https://omp.sh) plugin that surfaces [Magpie](https://usemagpie.ai) gateway subscription quotas (such as Antigravity `agy-cli` Gemini / Claude & GPT 5h and 7d windows) directly inside `omp usage`, `/usage`, and `/magpie-quota`.

## How it works

1. Registers a custom `UsageProvider` on the `magpie` OMP provider via `pi.registerProvider`.
2. Reads `GET <gateway>/v1/magpie/quotas` (inheriting `baseUrl` from `~/.omp/agent/models.yml`).
3. If an entry has not been read yet (`"not read yet"`) or its `readAt` timestamp is older than `OMP_MAGPIE_REFRESH_MAX_AGE_MS` (default: 4 minutes), triggers `POST <gateway>/v1/magpie/quotas/refresh?provider=<id>` (deduplicated in-flight) and re-reads the summarized windows.
4. Works with both keyless local Magpie (`auth: none` in `models.yml`) and authenticated remote gateways (`apiKey` in `models.yml` or `MAGPIE_API_KEY`).

## Installation

```bash
# Install from GitHub
omp plugin install github:tsxc-github/omp-magpie-usage

# Or link a local clone
omp plugin link /path/to/omp-magpie-usage
```

Restart any open OMP session to load the plugin, then run:

```bash
omp usage --provider magpie
```

Inside an interactive session, use `/usage` or `/magpie-quota` (`/magpie-quota refresh` forces an immediate upstream refresh).

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `OMP_MAGPIE_PROVIDER` | `magpie` | Provider ID in `models.yml` to attach the usage provider to |
| `OMP_MAGPIE_URL` | `models.yml` `baseUrl` or `http://127.0.0.1:3425` | Override Magpie gateway origin |
| `MAGPIE_API_KEY` | unset | Optional gateway key when using a remote/protected Magpie instance |
| `OMP_MAGPIE_AUTO_REFRESH` | `true` | Set `0`/`false` to read cached Magpie quotas without triggering `POST .../refresh` |
| `OMP_MAGPIE_REFRESH_MAX_AGE_MS` | `240000` (4m) | Refresh cached entries older than this threshold |
| `OMP_MAGPIE_QUOTA_PROVIDERS` | all | Comma-separated Magpie upstream provider filter (e.g. `agy-cli`) |
| `OMP_MAGPIE_GET_TIMEOUT_MS` | `5000` | HTTP timeout for `GET /v1/magpie/quotas` |
| `OMP_MAGPIE_REFRESH_TIMEOUT_MS` | `25000` | HTTP timeout for `POST /v1/magpie/quotas/refresh` |

## Development

```bash
bun test
```
