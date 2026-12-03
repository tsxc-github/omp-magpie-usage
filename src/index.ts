import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	DEFAULT_GET_TIMEOUT_MS,
	DEFAULT_REFRESH_MAX_AGE_MS,
	DEFAULT_REFRESH_TIMEOUT_MS,
	type MagpieUsageConfig,
	OMP_NO_AUTH_SENTINEL,
	SENTINEL_API_KEY_ENV,
	computeCacheVersion,
	fetchMagpieUsage,
	formatUsageSummary,
	loadEffectiveProviderConfig,
	resolveOmpAgentDir,
} from "./magpie.ts";

function parseBooleanEnv(raw: string | undefined, defaultValue: boolean): boolean {
	if (raw === undefined || raw.trim() === "") return defaultValue;
	const lower = raw.trim().toLowerCase();
	if (lower === "0" || lower === "false" || lower === "no" || lower === "off") return false;
	if (lower === "1" || lower === "true" || lower === "yes" || lower === "on") return true;
	return defaultValue;
}

function parseNonNegativeIntEnv(raw: string | undefined, defaultValue: number): number {
	if (raw === undefined || raw.trim() === "") return defaultValue;
	const parsed = Number.parseInt(raw.trim(), 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : defaultValue;
}

function loadConfig(): MagpieUsageConfig {
	const ompProvider = process.env.OMP_MAGPIE_PROVIDER?.trim() || "magpie";
	const rawUsageProvider = process.env.OMP_MAGPIE_USAGE_PROVIDER?.trim();
	// Keep any usage-only sentinel provider strictly distinct from the inference provider
	// so we never mutate the inference provider's auth cascade.
	const usageProvider =
		rawUsageProvider && rawUsageProvider !== ompProvider ? rawUsageProvider : `${ompProvider}-usage`;

	const gatewayUrl = process.env.OMP_MAGPIE_URL?.trim() || undefined;
	const autoRefresh = parseBooleanEnv(process.env.OMP_MAGPIE_AUTO_REFRESH, true);
	const refreshMaxAgeMs = parseNonNegativeIntEnv(
		process.env.OMP_MAGPIE_REFRESH_MAX_AGE_MS,
		DEFAULT_REFRESH_MAX_AGE_MS,
	);
	const filterRaw = process.env.OMP_MAGPIE_QUOTA_PROVIDERS?.trim();
	const providerFilter = filterRaw
		? filterRaw
				.split(",")
				.map(s => s.trim())
				.filter(Boolean)
		: undefined;

	return {
		ompProvider,
		usageProvider,
		gatewayUrl,
		autoRefresh,
		refreshMaxAgeMs,
		providerFilter,
		getTimeoutMs: parseNonNegativeIntEnv(process.env.OMP_MAGPIE_GET_TIMEOUT_MS, DEFAULT_GET_TIMEOUT_MS),
		refreshTimeoutMs: parseNonNegativeIntEnv(
			process.env.OMP_MAGPIE_REFRESH_TIMEOUT_MS,
			DEFAULT_REFRESH_TIMEOUT_MS,
		),
	};
}

function sanitizeOmpApiKey(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed || trimmed === OMP_NO_AUTH_SENTINEL) return undefined;
	return trimmed;
}

export default function magpieUsageExtension(pi: ExtensionAPI) {
	const config = loadConfig();
	const initialProviderCfg = loadEffectiveProviderConfig(config.ompProvider, resolveOmpAgentDir());

	pi.setLabel("Magpie Usage");

	// Always attach the usage fetcher to the configured inference provider WITHOUT setting `apiKey`.
	// This leaves `auth: none` and `models.{yml,yaml,json}` inference authentication 100% untouched
	// while polling automatically whenever the provider carries a real OMP credential.
	pi.registerProvider(config.ompProvider, {
		usage: {
			id: config.ompProvider,
			usesRequestKey: true,
			validatesCredentials: false,
			get cacheVersion(): number {
				const liveCfg = loadEffectiveProviderConfig(config.ompProvider, resolveOmpAgentDir());
				return computeCacheVersion({
					configuredBaseUrl: liveCfg.baseUrl,
					envOverride: config.gatewayUrl,
					providerFilter: config.providerFilter,
				});
			},
			async fetchUsage(
				params: { baseUrl?: string; credential?: { apiKey?: string }; signal?: AbortSignal },
				ctx: {
					fetch?: typeof fetch;
					logger?: { warn?: (...args: unknown[]) => void; debug?: (...args: unknown[]) => void };
				},
			) {
				const liveCfg = loadEffectiveProviderConfig(config.ompProvider, resolveOmpAgentDir());
				return fetchMagpieUsage({
					reportProvider: config.ompProvider,
					configuredBaseUrl: params.baseUrl ?? liveCfg.baseUrl,
					ompApiKey: sanitizeOmpApiKey(params.credential?.apiKey),
					overrideApiKey: process.env[SENTINEL_API_KEY_ENV],
					signal: params.signal,
					fetchImpl: ctx.fetch ?? globalThis.fetch,
					config,
					logger: ctx.logger,
				});
			},
		},
	});

	// For keyless setups (e.g. `auth: none` with no `apiKey` in models.{yml,yaml,json}),
	// OMP skips usage polling on providers without credentials. Register a dedicated
	// usage-only provider ID (`<ompProvider>-usage`) with the env-var sentinel so `omp usage`
	// still polls Magpie without installing any `apiKey` into the inference provider's cascade.
	if (!initialProviderCfg.hasExplicitApiKey) {
		pi.registerProvider(config.usageProvider, {
			apiKey: SENTINEL_API_KEY_ENV,
			usage: {
				id: config.usageProvider,
				validatesCredentials: false,
				get cacheVersion(): number {
					const liveCfg = loadEffectiveProviderConfig(config.ompProvider, resolveOmpAgentDir());
					return computeCacheVersion({
						configuredBaseUrl: liveCfg.baseUrl,
						envOverride: config.gatewayUrl,
						providerFilter: config.providerFilter,
					});
				},
				async fetchUsage(
					params: { signal?: AbortSignal },
					ctx: {
						fetch?: typeof fetch;
						logger?: { warn?: (...args: unknown[]) => void; debug?: (...args: unknown[]) => void };
					},
				) {
					const liveCfg = loadEffectiveProviderConfig(config.ompProvider, resolveOmpAgentDir());
					return fetchMagpieUsage({
						reportProvider: config.usageProvider,
						configuredBaseUrl: liveCfg.baseUrl,
						overrideApiKey: process.env[SENTINEL_API_KEY_ENV],
						signal: params.signal,
						fetchImpl: ctx.fetch ?? globalThis.fetch,
						config,
						logger: ctx.logger,
					});
				},
			},
		});
	}

	pi.registerCommand("magpie-quota", {
		description: "Show Magpie gateway subscription quotas (pass 'refresh' to force refresh)",
		handler: async (args, ctx) => {
			const forceRefresh = /\brefresh\b/i.test(args);
			if (forceRefresh) {
				ctx.ui.notify("Refreshing Magpie quotas...", "info");
			}

			// Resolve the current baseUrl and credential live from ModelRegistry on every invocation
			// so key rotations take effect immediately and first-run invocations work before any usage poll.
			const configuredBaseUrl = ctx.modelRegistry.getProviderBaseUrl(config.ompProvider);
			let ompApiKey: string | undefined;
			try {
				ompApiKey = sanitizeOmpApiKey(await ctx.modelRegistry.getApiKeyForProvider(config.ompProvider));
			} catch {
				ompApiKey = undefined;
			}

			const report = await fetchMagpieUsage({
				reportProvider: config.ompProvider,
				configuredBaseUrl,
				ompApiKey,
				overrideApiKey: process.env[SENTINEL_API_KEY_ENV],
				fetchImpl: globalThis.fetch,
				config,
				forceRefresh,
			});
			if (!report) {
				ctx.ui.notify("No Magpie quota data available (is Magpie gateway running?)", "warning");
				return;
			}
			ctx.ui.notify(formatUsageSummary(report), "info");
		},
	});
}
