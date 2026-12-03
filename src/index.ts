import type { UsageProvider } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import {
	DEFAULT_GET_TIMEOUT_MS,
	DEFAULT_REFRESH_MAX_AGE_MS,
	DEFAULT_REFRESH_TIMEOUT_MS,
	type MagpieUsageConfig,
	OMP_NO_AUTH_SENTINEL,
	SENTINEL_API_KEY_ENV,
	computeCacheVersion,
	fetchMagpieUsage,
	fetchMagpieUsageWithDiagnostics,
	formatUsageSummary,
	isUsageProviderIdAvailable,
	loadEffectiveModelsConfig,
	resolveOmpAgentDir,
} from "./magpie.ts";

interface AuthStorageLike {
	close?: () => void;
	keys?: {
		peek?: (provider: string) => Promise<string | undefined>;
		source?: (provider: string) => { kind: string; concrete?: boolean } | undefined;
	};
	credentials?: {
		list?: () => Array<{ provider: string }>;
	};
	usage?: {
		providerFor?: (provider: string) => unknown;
	};
}

interface ModelRegistryLike {
	readonly authStorage?: AuthStorageLike;
	refreshIfStale?: () => Promise<boolean>;
	getProviderBaseUrl?: (provider: string) => string | undefined;
	getProviderModels?: (provider: string) => unknown[];
	getApiKeyForProvider?: (provider: string) => Promise<string | undefined>;
}

interface CodingAgentApiLike {
	getAgentDir?: () => string;
	discoverAuthStorage?: (agentDir?: string) => Promise<AuthStorageLike>;
	ModelRegistry?: new (authStorage: AuthStorageLike) => ModelRegistryLike;
}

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

export function loadConfig(envMap: Record<string, string | undefined> = process.env): MagpieUsageConfig {
	const ompProvider = envMap.OMP_MAGPIE_PROVIDER?.trim() || "magpie";
	const rawUsageProvider = envMap.OMP_MAGPIE_USAGE_PROVIDER?.trim();
	const usageProvider = rawUsageProvider || `${ompProvider}-usage`;

	const gatewayUrl = envMap.OMP_MAGPIE_URL?.trim() || undefined;
	const autoRefresh = parseBooleanEnv(envMap.OMP_MAGPIE_AUTO_REFRESH, true);
	const refreshMaxAgeMs = parseNonNegativeIntEnv(
		envMap.OMP_MAGPIE_REFRESH_MAX_AGE_MS,
		DEFAULT_REFRESH_MAX_AGE_MS,
	);
	const filterRaw = envMap.OMP_MAGPIE_QUOTA_PROVIDERS?.trim();
	const providerFilter = filterRaw
		? filterRaw
				.split(",")
				.map(s => s.trim())
				.filter(Boolean)
		: undefined;

	return {
		ompProvider,
		usageProvider,
		usageProviderExplicit: Boolean(rawUsageProvider),
		gatewayUrl,
		autoRefresh,
		refreshMaxAgeMs,
		providerFilter,
		getTimeoutMs: parseNonNegativeIntEnv(envMap.OMP_MAGPIE_GET_TIMEOUT_MS, DEFAULT_GET_TIMEOUT_MS),
		refreshTimeoutMs: parseNonNegativeIntEnv(
			envMap.OMP_MAGPIE_REFRESH_TIMEOUT_MS,
			DEFAULT_REFRESH_TIMEOUT_MS,
		),
	};
}

function sanitizeOmpApiKey(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed || trimmed === OMP_NO_AUTH_SENTINEL) return undefined;
	return trimmed;
}

function getCodingAgentApi(pi: ExtensionAPI): CodingAgentApiLike | undefined {
	try {
		return (pi as unknown as { pi?: CodingAgentApiLike }).pi;
	} catch {
		return undefined;
	}
}

function getOmpAgentDir(pi: ExtensionAPI): string {
	const api = getCodingAgentApi(pi);
	if (typeof api?.getAgentDir === "function") {
		try {
			return api.getAgentDir();
		} catch {
			// Fall back to env resolution
		}
	}
	return resolveOmpAgentDir();
}

async function hasOmpRequestKey(registry: ModelRegistryLike | undefined, provider: string): Promise<boolean> {
	if (!registry) return false;
	if (typeof registry.authStorage?.keys?.peek === "function") {
		try {
			return sanitizeOmpApiKey(await registry.authStorage.keys.peek(provider)) !== undefined;
		} catch {
			// Fall through to getApiKeyForProvider
		}
	}
	if (typeof registry.getApiKeyForProvider === "function") {
		try {
			return sanitizeOmpApiKey(await registry.getApiKeyForProvider(provider)) !== undefined;
		} catch {
			return false;
		}
	}
	return false;
}

function hasForeignProviderModelsOrBaseUrl(registry: ModelRegistryLike, provider: string): boolean {
	try {
		const models = registry.getProviderModels?.(provider);
		if (Array.isArray(models) && models.length > 0) return true;
	} catch {
		// Ignore inspection failure
	}
	try {
		if (registry.getProviderBaseUrl?.(provider) !== undefined) return true;
	} catch {
		// Ignore inspection failure
	}
	return false;
}

async function isAliasColliding(opts: {
	usageProvider: string;
	ompProvider: string;
	modelsAllProviders: string[];
	registry?: ModelRegistryLike;
	aliasRegistered: boolean;
	aliasUsageProvider: UsageProvider;
}): Promise<boolean> {
	if (
		!isUsageProviderIdAvailable({
			usageProvider: opts.usageProvider,
			ompProvider: opts.ompProvider,
			existingProviders: opts.modelsAllProviders,
		})
	) {
		return true;
	}

	const registry = opts.registry;
	if (!registry) return false;

	const candidateLower = opts.usageProvider.trim().toLowerCase();

	if (hasForeignProviderModelsOrBaseUrl(registry, opts.usageProvider)) {
		return true;
	}

	try {
		const existingUsage = registry.authStorage?.usage?.providerFor?.(opts.usageProvider);
		if (existingUsage !== undefined && existingUsage !== opts.aliasUsageProvider) {
			return true;
		}
	} catch {
		// Ignore inspection failure
	}

	try {
		const storedRows = registry.authStorage?.credentials?.list?.();
		if (Array.isArray(storedRows)) {
			for (const row of storedRows) {
				if (typeof row?.provider === "string" && row.provider.trim().toLowerCase() === candidateLower) {
					return true;
				}
			}
		}
	} catch {
		// Ignore inspection failure
	}

	// Only inspect key sources when we have NOT registered our own sentinel under `usageProvider`.
	if (!opts.aliasRegistered) {
		try {
			if (registry.authStorage?.keys?.source?.(opts.usageProvider) !== undefined) return true;
		} catch {
			// Ignore inspection failure
		}
		try {
			if (sanitizeOmpApiKey(await registry.authStorage?.keys?.peek?.(opts.usageProvider)) !== undefined) {
				return true;
			}
		} catch {
			// Ignore inspection failure
		}
	}

	return false;
}

export default async function magpieUsageExtension(pi: ExtensionAPI) {
	const config = loadConfig();
	let liveModelRegistry: ModelRegistryLike | undefined;
	let aliasRegistered = false;
	let warnedCollision = false;
	let startupOmpHasRequestKey = false;
	let lastConfigKeyResolved: boolean | undefined;
	let lastAliasCacheKey: { baseUrl: string | undefined; cacheVersion: number } | undefined;

	pi.setLabel("Magpie Usage");

	/**
	 * Resolve the configured gateway URL for the inference provider adapter.
	 * Uses `ModelRegistry.getProviderBaseUrl` when live so it matches `params.baseUrl`
	 * that OMP bakes into `UsageCache.reportKey`.
	 */
	function getInferenceConfiguredBaseUrl(): string | undefined {
		if (liveModelRegistry && typeof liveModelRegistry.getProviderBaseUrl === "function") {
			try {
				return liveModelRegistry.getProviderBaseUrl(config.ompProvider);
			} catch {
				// Fall back to models config
			}
		}
		return loadEffectiveModelsConfig(config.ompProvider, getOmpAgentDir(pi)).provider.baseUrl;
	}

	/**
	 * Resolve the configured gateway URL for the usage-only alias synchronously from disk
	 * (offline, no `refreshIfStale`), so `cacheVersion` and `fetchUsage` always target the
	 * exact same gateway even immediately after `models.yml` is edited or removed.
	 */
	function getAliasConfiguredBaseUrl(): string | undefined {
		const modelsCfg = loadEffectiveModelsConfig(config.ompProvider, getOmpAgentDir(pi));
		if (modelsCfg.hasFile) {
			return modelsCfg.hasProviderEntry ? modelsCfg.provider.baseUrl : undefined;
		}
		if (liveModelRegistry && typeof liveModelRegistry.getProviderBaseUrl === "function") {
			try {
				return liveModelRegistry.getProviderBaseUrl(config.ompProvider);
			} catch {
				return undefined;
			}
		}
		return undefined;
	}

	/**
	 * Verify that THIS extension still owns `config.usageProvider` in the live registry
	 * before ever calling `pi.unregisterProvider` (OMP unregisters by name, not by sourceId).
	 */
	function ownsLiveAlias(registry: ModelRegistryLike): boolean {
		if (!aliasRegistered) return false;
		if (hasForeignProviderModelsOrBaseUrl(registry, config.usageProvider)) {
			return false;
		}
		if (typeof registry.authStorage?.usage?.providerFor === "function") {
			try {
				return registry.authStorage.usage.providerFor(config.usageProvider) === aliasUsageProvider;
			} catch {
				return false;
			}
		}
		return true;
	}

	const aliasUsageProvider: UsageProvider = {
		id: config.usageProvider,
		validatesCredentials: false,
		supports(): boolean {
			const modelsCfg = loadEffectiveModelsConfig(config.ompProvider, getOmpAgentDir(pi));
			if (
				!isUsageProviderIdAvailable({
					usageProvider: config.usageProvider,
					ompProvider: config.ompProvider,
					existingProviders: modelsCfg.allProviders,
				})
			) {
				return false;
			}

			if (liveModelRegistry) {
				if (!ownsLiveAlias(liveModelRegistry)) {
					return false;
				}
				// Synchronously check live AuthStorage BEFORE OMP serves a fresh cached alias report
				// or polls Magpie. Covers `--api-key` runtime keys, `/login` stored keys, OAuth,
				// env keys, and loaded `models.yml` keys — and flips back immediately on `/logout`
				// without depending on `credential_disabled` or input hooks.
				try {
					const source = liveModelRegistry.authStorage?.keys?.source?.(config.ompProvider);
					if (source !== undefined) {
						if (source.kind === "config") {
							return lastConfigKeyResolved === false;
						}
						return false;
					}
				} catch {
					// Fall through
				}
				return true;
			}

			return !startupOmpHasRequestKey;
		},
		get cacheVersion(): number {
			const configuredBaseUrl = getAliasConfiguredBaseUrl();
			const version = computeCacheVersion({
				configuredBaseUrl,
				envOverride: config.gatewayUrl,
				providerFilter: config.providerFilter,
				usesOmpCredential: false,
				overrideApiKey: process.env[SENTINEL_API_KEY_ENV],
				envMap: process.env,
			});
			lastAliasCacheKey = { baseUrl: configuredBaseUrl, cacheVersion: version };
			return version;
		},
		async fetchUsage(
			params: { signal?: AbortSignal },
			ctx: {
				fetch?: typeof fetch;
				logger?: { warn?: (...args: unknown[]) => void; debug?: (...args: unknown[]) => void };
			},
		) {
			// Resolve endpoint offline without mutating ModelRegistry mid-fetch; if `models.yml`
			// changed between OMP's cache-key computation and this fetch, defer so Gateway B is
			// never stored under Gateway A's cache key.
			const configuredBaseUrl = getAliasConfiguredBaseUrl();
			const currentVersion = computeCacheVersion({
				configuredBaseUrl,
				envOverride: config.gatewayUrl,
				providerFilter: config.providerFilter,
				usesOmpCredential: false,
				overrideApiKey: process.env[SENTINEL_API_KEY_ENV],
				envMap: process.env,
			});
			if (lastAliasCacheKey !== undefined && lastAliasCacheKey.cacheVersion !== currentVersion) {
				return null;
			}

			// Re-verify live OMP request key asynchronously (catches config `!command`/env refs).
			if (liveModelRegistry && (await hasOmpRequestKey(liveModelRegistry, config.ompProvider))) {
				lastConfigKeyResolved = true;
				return null;
			}

			return fetchMagpieUsage({
				reportProvider: config.usageProvider,
				configuredBaseUrl,
				overrideApiKey: process.env[SENTINEL_API_KEY_ENV],
				signal: params.signal,
				fetchImpl: ctx.fetch ?? globalThis.fetch,
				config,
				logger: ctx.logger,
			});
		},
	};

	const aliasProviderRegistration: ProviderConfig = {
		apiKey: SENTINEL_API_KEY_ENV,
		usage: aliasUsageProvider,
	};

	/**
	 * Offline, non-blocking alias reconciliation against the live session ModelRegistry.
	 * Never calls `refreshIfStale()` so unrelated slow discovery providers cannot delay hooks.
	 * Never calls `unregisterProvider()` unless this extension still owns the live alias.
	 */
	async function reconcileAliasRegistration(registry: ModelRegistryLike): Promise<void> {
		liveModelRegistry = registry;

		// If another extension took over `config.usageProvider` after we registered it,
		// relinquish our local flag without touching the other extension's registration.
		if (aliasRegistered && !ownsLiveAlias(registry)) {
			aliasRegistered = false;
			if (!warnedCollision) {
				warnedCollision = true;
				pi.logger?.warn?.(
					`Relinquished Magpie usage-only alias "${config.usageProvider}": another provider now owns that ID.`,
				);
			}
			return;
		}

		const modelsCfg = loadEffectiveModelsConfig(config.ompProvider, getOmpAgentDir(pi));
		const ompHasRequestKey = await hasOmpRequestKey(registry, config.ompProvider);
		lastConfigKeyResolved = ompHasRequestKey;

		const collision = await isAliasColliding({
			usageProvider: config.usageProvider,
			ompProvider: config.ompProvider,
			modelsAllProviders: modelsCfg.allProviders,
			registry,
			aliasRegistered,
			aliasUsageProvider,
		});

		if (collision) {
			if (aliasRegistered && ownsLiveAlias(registry)) {
				pi.unregisterProvider(config.usageProvider);
				aliasRegistered = false;
				warnedCollision = true;
				pi.logger?.warn?.(
					`Unregistered Magpie usage-only alias "${config.usageProvider}": provider ID is now owned by another provider.`,
				);
			} else if (!warnedCollision) {
				warnedCollision = true;
				pi.logger?.warn?.(
					`Skipping Magpie usage-only alias "${config.usageProvider}": provider ID is already owned by another provider.`,
				);
			}
			return;
		}

		// In live interactive sessions, keep the uncollided alias registered and let
		// `aliasUsageProvider.supports()` gate it synchronously against live AuthStorage
		// so `/login`, `/logout`, and `--api-key` take effect immediately before cache lookup.
		if (!aliasRegistered) {
			pi.registerProvider(config.usageProvider, aliasProviderRegistration);
			aliasRegistered = true;
			warnedCollision = false;
		}
	}

	// Always attach the usage fetcher to the configured inference provider WITHOUT setting `apiKey`.
	// This leaves `auth: none` and `models.{yml,yaml,json}` inference authentication untouched
	// while polling automatically whenever OMP resolves a request key for the inference provider.
	pi.registerProvider(config.ompProvider, {
		usage: {
			id: config.ompProvider,
			usesRequestKey: true,
			validatesCredentials: false,
			get cacheVersion(): number {
				return computeCacheVersion({
					configuredBaseUrl: getInferenceConfiguredBaseUrl(),
					envOverride: config.gatewayUrl,
					providerFilter: config.providerFilter,
					usesOmpCredential: true,
					overrideApiKey: process.env[SENTINEL_API_KEY_ENV],
					envMap: process.env,
				});
			},
			async fetchUsage(
				params: { baseUrl?: string; credential?: { apiKey?: string }; signal?: AbortSignal },
				ctx: {
					fetch?: typeof fetch;
					logger?: { warn?: (...args: unknown[]) => void; debug?: (...args: unknown[]) => void };
				},
			) {
				return fetchMagpieUsage({
					reportProvider: config.ompProvider,
					configuredBaseUrl: params.baseUrl ?? getInferenceConfiguredBaseUrl(),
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

	// Inspect OMP's real AuthStorage and ModelRegistry at load time so one-shot CLI
	// (`omp usage`) reserves `config.usageProvider` against built-in, configured, and
	// credentialed providers, and registers the keyless alias only when needed.
	const agentDir = getOmpAgentDir(pi);
	const initialModelsCfg = loadEffectiveModelsConfig(config.ompProvider, agentDir);
	const ompApi = getCodingAgentApi(pi);
	let probeAuth: AuthStorageLike | undefined;
	let probeRegistry: ModelRegistryLike | undefined;
	if (typeof ompApi?.discoverAuthStorage === "function" && typeof ompApi?.ModelRegistry === "function") {
		try {
			probeAuth = await ompApi.discoverAuthStorage(agentDir);
			probeRegistry = new ompApi.ModelRegistry(probeAuth);
		} catch {
			probeAuth?.close?.();
			probeAuth = undefined;
			probeRegistry = undefined;
		}
	}

	try {
		startupOmpHasRequestKey = probeRegistry
			? await hasOmpRequestKey(probeRegistry, config.ompProvider)
			: initialModelsCfg.provider.hasExplicitApiKey;
		lastConfigKeyResolved = startupOmpHasRequestKey;

		const collision = await isAliasColliding({
			usageProvider: config.usageProvider,
			ompProvider: config.ompProvider,
			modelsAllProviders: initialModelsCfg.allProviders,
			registry: probeRegistry,
			aliasRegistered: false,
			aliasUsageProvider,
		});

		if (collision) {
			warnedCollision = true;
			pi.logger?.warn?.(
				`Skipping Magpie usage-only alias "${config.usageProvider}": provider ID is already owned by another provider.`,
			);
		} else if (!startupOmpHasRequestKey) {
			pi.registerProvider(config.usageProvider, aliasProviderRegistration);
			aliasRegistered = true;
		}
	} finally {
		probeAuth?.close?.();
	}

	// Bind live ModelRegistry on non-input lifecycle events (never blocking `input` with catalog refreshes).
	const onLifecycle = async (_event: unknown, ctx: { modelRegistry?: ModelRegistryLike }) => {
		if (ctx?.modelRegistry) {
			await reconcileAliasRegistration(ctx.modelRegistry);
		}
	};
	pi.on("session_start", onLifecycle);
	pi.on("session_switch", onLifecycle);
	pi.on("before_agent_start", onLifecycle);
	pi.on("credential_disabled", onLifecycle);

	pi.registerCommand("magpie-quota", {
		description: "Show Magpie gateway subscription quotas (pass 'refresh' to force refresh)",
		handler: async (args, ctx) => {
			const forceRefresh = /\brefresh\b/i.test(args);
			if (forceRefresh) {
				ctx.ui.notify("Refreshing Magpie quotas...", "info");
			}

			// Refresh stale models.yml state on this explicit slash command BEFORE resolving
			// live gateway URL and credentials so recent config edits take effect immediately.
			try {
				await ctx.modelRegistry.refreshIfStale?.();
			} catch {
				// Proceed with current loaded registry snapshot if refresh fails
			}
			await reconcileAliasRegistration(ctx.modelRegistry);

			const configuredBaseUrl = ctx.modelRegistry.getProviderBaseUrl(config.ompProvider);
			let ompApiKey: string | undefined;
			try {
				ompApiKey = sanitizeOmpApiKey(await ctx.modelRegistry.getApiKeyForProvider(config.ompProvider));
			} catch {
				ompApiKey = undefined;
			}

			const result = await fetchMagpieUsageWithDiagnostics({
				reportProvider: config.ompProvider,
				configuredBaseUrl,
				ompApiKey,
				overrideApiKey: process.env[SENTINEL_API_KEY_ENV],
				fetchImpl: globalThis.fetch,
				config,
				forceRefresh,
			});
			if (!result.report) {
				ctx.ui.notify(
					result.diagnostic ?? "No Magpie quota data available (is Magpie gateway running?)",
					"warning",
				);
				return;
			}
			ctx.ui.notify(formatUsageSummary(result.report), "info");
		},
	});
}
