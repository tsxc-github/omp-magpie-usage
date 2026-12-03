import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	DEFAULT_GET_TIMEOUT_MS,
	DEFAULT_REFRESH_MAX_AGE_MS,
	DEFAULT_REFRESH_TIMEOUT_MS,
	type MagpieUsageConfig,
	type ModelsYamlProviderHint,
	SENTINEL_API_KEY_ENV,
	fetchMagpieUsage,
	formatUsageSummary,
	parseModelsYamlProvider,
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

function detectModelsYamlProviderHint(providerName: string): ModelsYamlProviderHint {
	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".omp", "agent");
	const modelsPath = join(agentDir, "models.yml");
	try {
		const content = readFileSync(modelsPath, "utf8");
		return parseModelsYamlProvider(content, providerName);
	} catch {
		return { hasApiKey: false };
	}
}

export default function magpieUsageExtension(pi: ExtensionAPI) {
	const config = loadConfig();
	const modelsHint = detectModelsYamlProviderHint(config.ompProvider);
	let lastSeenBaseUrl: string | undefined = modelsHint.baseUrl;
	let lastSeenApiKey: string | undefined;

	pi.setLabel("Magpie Usage");

	pi.registerProvider(config.ompProvider, {
		// OMP only polls `usage.fetchUsage` for providers with a credential entry.
		// Keep `models.yml`'s explicit `apiKey` untouched if present; otherwise supply
		// the `MAGPIE_API_KEY` env-var sentinel so keyless local Magpie setups still
		// appear in `omp usage` / `/usage` while env-based remote keys work out of the box.
		...(modelsHint.hasApiKey ? {} : { apiKey: SENTINEL_API_KEY_ENV }),
		usage: {
			id: config.ompProvider,
			cacheVersion: "magpie-quota-v1",
			validatesCredentials: false,
			async fetchUsage(
				params: { baseUrl?: string; credential?: { apiKey?: string }; signal?: AbortSignal },
				ctx: { fetch?: typeof fetch; logger?: { warn?: (...args: unknown[]) => void; debug?: (...args: unknown[]) => void } },
			) {
				if (params.baseUrl) lastSeenBaseUrl = params.baseUrl;
				if (params.credential?.apiKey) lastSeenApiKey = params.credential.apiKey;
				return fetchMagpieUsage({
					baseUrl: params.baseUrl ?? lastSeenBaseUrl,
					apiKey: params.credential?.apiKey,
					signal: params.signal,
					fetchImpl: ctx.fetch ?? globalThis.fetch,
					config,
					logger: ctx.logger,
				});
			},
		},
	});

	pi.registerCommand("magpie-quota", {
		description: "Show Magpie gateway subscription quotas (pass 'refresh' to force refresh)",
		handler: async (args, ctx) => {
			const forceRefresh = /\brefresh\b/i.test(args);
			if (forceRefresh) {
				ctx.ui.notify("Refreshing Magpie quotas...", "info");
			}
			const report = await fetchMagpieUsage({
				baseUrl: lastSeenBaseUrl,
				apiKey: lastSeenApiKey ?? process.env[SENTINEL_API_KEY_ENV],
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
