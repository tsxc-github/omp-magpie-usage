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

async function isAliasColliding(opts: {
	usageProvider: string;
	ompProvider: string;
	modelsAllProviders: string[];
	registry?: ModelRegistryLike;
	aliasRegistered: boolean;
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

	try {
		const models = registry.getProviderModels?.(opts.usageProvider);
		if (Array.isArray(models) && models.length > 0) return true;
	} catch {
		// Ignore inspection failure
	}

	try {
		if (registry.getProviderBaseUrl?.(opts.usageProvider) !== undefined) return true;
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

	pi.setLabel("Magpie Usage");

	function getLiveBaseUrl(): string | undefined {
		if (liveModelRegistry && typeof liveModelRegistry.getProviderBaseUrl === "function") {
			try {
				return liveModelRegistry.getProviderBaseUrl(config.ompProvider);
			} catch {
				// Fall back to models config
			}
		}
		return loadEffectiveModelsConfig(config.ompProvider, getOmpAgentDir(pi)).provider.baseUrl;
	}

	const aliasProviderRegistration: ProviderConfig = {
		apiKey: SENTINEL_API_KEY_ENV,
		usage: {
			id: config.usageProvider,
			validatesCredentials: false,
			supports(): boolean {
				// Synchronously yield if a runtime `--api-key` override is active on the inference provider.
				try {
					if (liveModelRegistry?.authStorage?.keys?.source?.(config.ompProvider)?.kind === "runtime") {
						return false;
					}
				} catch {
					// Proceed to async check in fetchUsage
				}
				return true;
			},
			get cacheVersion(): number {
				return computeCacheVersion({
					configuredBaseUrl: getLiveBaseUrl(),
					envOverride: config.gatewayUrl,
					providerFilter: config.providerFilter,
					usesOmpCredential: false,
					overrideApiKey: process.env[SENTINEL_API_KEY_ENV],
					envMap: process.env,
				});
			},
			async fetchUsage(
				params: { signal?: AbortSignal },
				ctx: {
					fetch?: typeof fetch;
					logger?: { warn?: (...args: unknown[]) => void; debug?: (...args: unknown[]) => void };
				},
			) {
				// Re-check live auth/config before polling so the alias yields cleanly if
				// the inference provider gained a key since the last lifecycle hook.
				if (liveModelRegistry) {
					await reconcileAliasRegistration(liveModelRegistry);
					if (!aliasRegistered) return null;
				}
				return fetchMagpieUsage({
					reportProvider: config.usageProvider,
					configuredBaseUrl: getLiveBaseUrl(),
					overrideApiKey: process.env[SENTINEL_API_KEY_ENV],
					signal: params.signal,
					fetchImpl: ctx.fetch ?? globalThis.fetch,
					config,
					logger: ctx.logger,
				});
			},
		},
	};

	async function reconcileAliasRegistration(registry: ModelRegistryLike): Promise<void> {
		liveModelRegistry = registry;
		try {
			await registry.refreshIfStale?.();
		} catch {
			// Continue with current loaded registry snapshot if refresh fails
		}

		const modelsCfg = loadEffectiveModelsConfig(config.ompProvider, getOmpAgentDir(pi));
		const ompHasRequestKey = await hasOmpRequestKey(registry, config.ompProvider);
		const collision = await isAliasColliding({
			usageProvider: config.usageProvider,
			ompProvider: config.ompProvider,
			modelsAllProviders: modelsCfg.allProviders,
			registry,
			aliasRegistered,
		});

		const shouldRegister = !collision && !ompHasRequestKey;
		if (shouldRegister && !aliasRegistered) {
			pi.registerProvider(config.usageProvider, aliasProviderRegistration);
			aliasRegistered = true;
			warnedCollision = false;
		} else if (!shouldRegister && aliasRegistered) {
			pi.unregisterProvider(config.usageProvider);
			aliasRegistered = false;
			if (collision) {
				warnedCollision = true;
				pi.logger?.warn?.(
					`Unregistered Magpie usage-only alias "${config.usageProvider}": provider ID is now owned by another provider.`,
				);
			}
		} else if (collision && !aliasRegistered && !warnedCollision) {
			warnedCollision = true;
			pi.logger?.warn?.(
				`Skipping Magpie usage-only alias "${config.usageProvider}": provider ID is already owned by another provider.`,
			);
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
					configuredBaseUrl: getLiveBaseUrl(),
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
					configuredBaseUrl: params.baseUrl ?? getLiveBaseUrl(),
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

	// Inspect OMP's real AuthStorage and ModelRegistry at load time so both one-shot CLI
	// (`omp usage`) and interactive sessions:
	// 1. Reserve `config.usageProvider` against built-in, configured, and credentialed providers.
	// 2. Register the keyless alias ONLY when OMP cannot supply a request key for `config.ompProvider`.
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
		const ompHasRequestKey = probeRegistry
			? await hasOmpRequestKey(probeRegistry, config.ompProvider)
			: initialModelsCfg.provider.hasExplicitApiKey;
		const collision = await isAliasColliding({
			usageProvider: config.usageProvider,
			ompProvider: config.ompProvider,
			modelsAllProviders: initialModelsCfg.allProviders,
			registry: probeRegistry,
			aliasRegistered: false,
		});

		if (collision) {
			warnedCollision = true;
			pi.logger?.warn?.(
				`Skipping Magpie usage-only alias "${config.usageProvider}": provider ID is already owned by another provider.`,
			);
		} else if (!ompHasRequestKey) {
			pi.registerProvider(config.usageProvider, aliasProviderRegistration);
			aliasRegistered = true;
		}
	} finally {
		probeAuth?.close?.();
	}

	// Re-evaluate alias registration in live sessions after startup, switches, config edits,
	// `--api-key` runtime overrides, and credential changes.
	const onLifecycle = async (_event: unknown, ctx: { modelRegistry?: ModelRegistryLike }) => {
		if (ctx?.modelRegistry) {
			await reconcileAliasRegistration(ctx.modelRegistry);
		}
	};
	pi.on("session_start", onLifecycle);
	pi.on("session_switch", onLifecycle);
	pi.on("input", onLifecycle);
	pi.on("before_agent_start", onLifecycle);
	pi.on("credential_disabled", onLifecycle);

	pi.registerCommand("magpie-quota", {
		description: "Show Magpie gateway subscription quotas (pass 'refresh' to force refresh)",
		handler: async (args, ctx) => {
			const forceRefresh = /\brefresh\b/i.test(args);
			if (forceRefresh) {
				ctx.ui.notify("Refreshing Magpie quotas...", "info");
			}

			// Refresh stale models.yml state and reconcile alias registration BEFORE resolving
			// live gateway URL and credentials so recent config edits take effect immediately.
			await reconcileAliasRegistration(ctx.modelRegistry);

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
