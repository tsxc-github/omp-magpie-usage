export interface MagpieQuotaWindow {
	name: string;
	used: number;
	remaining?: number;
	resetsAt?: string;
	pool?: string;
	family?: string;
	holdsWhy?: string;
	aside?: boolean;
}

export interface MagpieQuotaEntry {
	provider: string;
	name?: string;
	kind?: string;
	user?: string;
	windows?: MagpieQuotaWindow[];
	error?: string;
	readAt?: string;
	lastServedAt?: string;
	last?: boolean;
}

export interface MagpieQuotasResponse {
	data?: MagpieQuotaEntry[];
	object?: string;
}

export type UsageStatus = "ok" | "warning" | "exhausted" | "unknown";

export interface UsageLimit {
	id: string;
	label: string;
	scope: {
		provider: string;
		windowId?: string;
		tier?: string;
		shared?: boolean;
	};
	window?: {
		id: string;
		label: string;
		durationMs?: number;
		resetsAt?: number;
	};
	amount: {
		used?: number;
		limit?: number;
		remaining?: number;
		usedFraction?: number;
		remainingFraction?: number;
		unit: "percent";
	};
	status: UsageStatus;
}

export interface UsageReport {
	provider: string;
	fetchedAt: number;
	limits: UsageLimit[];
	metadata?: Record<string, unknown>;
}

export interface MagpieUsageConfig {
	ompProvider: string;
	gatewayUrl?: string;
	autoRefresh: boolean;
	refreshMaxAgeMs: number;
	providerFilter?: string[];
	getTimeoutMs: number;
	refreshTimeoutMs: number;
}

export interface FetchMagpieUsageOptions {
	baseUrl?: string;
	apiKey?: string;
	signal?: AbortSignal;
	fetchImpl: typeof fetch;
	config: MagpieUsageConfig;
	forceRefresh?: boolean;
	nowMs?: number;
	logger?: { warn?: (...args: unknown[]) => void; debug?: (...args: unknown[]) => void };
}

export const DEFAULT_GATEWAY_ORIGIN = "http://127.0.0.1:3425";
export const DEFAULT_REFRESH_MAX_AGE_MS = 4 * 60 * 1000;
export const DEFAULT_GET_TIMEOUT_MS = 5_000;
export const DEFAULT_REFRESH_TIMEOUT_MS = 25_000;
export const SENTINEL_API_KEY_ENV = "MAGPIE_API_KEY";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MIN_MS = 60_000;

const inFlightRefreshes = new WeakMap<typeof fetch, Map<string, Promise<boolean>>>();

export function resolveGatewayOrigin(baseUrl?: string, envOverride?: string): string {
	const candidates = [envOverride, baseUrl, DEFAULT_GATEWAY_ORIGIN];
	for (const raw of candidates) {
		const trimmed = raw?.trim();
		if (!trimmed) continue;
		const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `http://${trimmed}`;
		try {
			const parsed = new URL(withScheme);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
			const cleanPath = parsed.pathname.replace(/\/v1\/?$/i, "").replace(/\/+$/, "");
			return `${parsed.origin}${cleanPath}`;
		} catch {
			// Try next candidate
		}
	}
	return DEFAULT_GATEWAY_ORIGIN;
}

export interface ParsedWindowMeta {
	pool?: string;
	windowId: string;
	windowLabel: string;
	durationMs?: number;
	displayLabel: string;
}

function slugify(value: string): string {
	const slug = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || "default";
}

function parseDurationPart(raw: string): { id: string; label: string; durationMs?: number } {
	const text = raw.trim();
	const lower = text.toLowerCase();

	const match = lower.match(/^(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks)$/);
	if (match) {
		const n = Number(match[1]);
		const unit = match[2];
		if (unit.startsWith("m")) {
			return { id: `${n}m`, label: n === 1 ? "1 minute" : `${n} minutes`, durationMs: n * MIN_MS };
		}
		if (unit.startsWith("h")) {
			return { id: `${n}h`, label: n === 1 ? "1 hour" : `${n} hours`, durationMs: n * HOUR_MS };
		}
		if (unit.startsWith("d")) {
			return { id: `${n}d`, label: n === 1 ? "1 day" : `${n} days`, durationMs: n * DAY_MS };
		}
		if (unit.startsWith("w")) {
			const days = n * 7;
			return { id: `${days}d`, label: `${days} days`, durationMs: days * DAY_MS };
		}
	}

	if (lower === "daily") return { id: "24h", label: "24 hours", durationMs: DAY_MS };
	if (lower === "weekly") return { id: "7d", label: "7 days", durationMs: 7 * DAY_MS };
	if (lower === "monthly") return { id: "30d", label: "30 days", durationMs: 30 * DAY_MS };

	return { id: slugify(text), label: text };
}

export function parseWindowMeta(windowName: string, pool?: string): ParsedWindowMeta {
	const trimmedName = windowName.trim();
	const dotIdx = trimmedName.indexOf("·");
	let resolvedPool = pool?.trim() || undefined;
	let durationPart = trimmedName;

	if (dotIdx !== -1) {
		const left = trimmedName.slice(0, dotIdx).trim();
		const right = trimmedName.slice(dotIdx + 1).trim();
		if (!resolvedPool && left) resolvedPool = left;
		if (right) durationPart = right;
	}

	const parsed = parseDurationPart(durationPart);
	const displayLabel = resolvedPool ? `${resolvedPool} ${parsed.label}` : parsed.label;
	return {
		pool: resolvedPool,
		windowId: parsed.id,
		windowLabel: parsed.label,
		durationMs: parsed.durationMs,
		displayLabel,
	};
}

export function deriveStatus(usedPercent: number): UsageStatus {
	if (!Number.isFinite(usedPercent) || usedPercent < 0) return "unknown";
	if (usedPercent >= 100) return "exhausted";
	if (usedPercent >= 80) return "warning";
	return "ok";
}

function clampPercent(value: number): number {
	if (!Number.isFinite(value)) return 0;
	if (value < 0) return 0;
	if (value > 100) return 100;
	return value;
}

function parseTimestampMs(raw?: string): number | undefined {
	if (!raw) return undefined;
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? ms : undefined;
}

export function filterEntries(entries: MagpieQuotaEntry[], providerFilter?: string[]): MagpieQuotaEntry[] {
	if (!providerFilter || providerFilter.length === 0) return entries;
	const allowed = new Set(providerFilter.map(p => p.trim().toLowerCase()).filter(Boolean));
	if (allowed.size === 0) return entries;
	return entries.filter(e => allowed.has(e.provider.trim().toLowerCase()));
}

export function shouldRefreshEntry(entry: MagpieQuotaEntry, nowMs: number, maxAgeMs: number): boolean {
	if (!entry.provider?.trim()) return false;
	const windows = entry.windows ?? [];
	if (windows.length === 0) {
		if (!entry.error) return true;
		return /not read yet|refresh/i.test(entry.error);
	}
	if (maxAgeMs <= 0) return true;
	const readAtMs = parseTimestampMs(entry.readAt);
	if (readAtMs === undefined) return true;
	return nowMs - readAtMs >= maxAgeMs;
}

function resolveBearerHeader(apiKey?: string, envMap: Record<string, string | undefined> = process.env): Record<string, string> {
	const trimmed = apiKey?.trim();
	if (!trimmed) return {};
	// When the plugin supplies apiKey: "MAGPIE_API_KEY" as a sentinel for keyless local Magpie,
	// OMP resolves it to the literal string "MAGPIE_API_KEY" if the env var is unset.
	if (trimmed === SENTINEL_API_KEY_ENV && !envMap[SENTINEL_API_KEY_ENV]?.trim()) {
		return {};
	}
	return { Authorization: `Bearer ${trimmed}` };
}

function createTimedSignal(timeoutMs: number, parentSignal?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error(`Magpie request timed out after ${timeoutMs}ms`)), timeoutMs);

	const onParentAbort = () => controller.abort(parentSignal?.reason);
	if (parentSignal) {
		if (parentSignal.aborted) {
			controller.abort(parentSignal.reason);
		} else {
			parentSignal.addEventListener("abort", onParentAbort, { once: true });
		}
	}

	return {
		signal: controller.signal,
		cleanup: () => {
			clearTimeout(timer);
			if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
		},
	};
}

async function fetchQuotasList(
	origin: string,
	headers: Record<string, string>,
	timeoutMs: number,
	fetchImpl: typeof fetch,
	parentSignal?: AbortSignal,
): Promise<MagpieQuotaEntry[] | null> {
	const { signal, cleanup } = createTimedSignal(timeoutMs, parentSignal);
	try {
		const response = await fetchImpl(`${origin}/v1/magpie/quotas`, {
			method: "GET",
			headers: { Accept: "application/json", ...headers },
			signal,
		});
		if (!response.ok) return null;
		const payload = (await response.json()) as MagpieQuotasResponse | MagpieQuotaEntry[];
		if (Array.isArray(payload)) return payload;
		return Array.isArray(payload?.data) ? payload.data : [];
	} catch {
		return null;
	} finally {
		cleanup();
	}
}

async function awaitWithSignal<T>(
	promise: Promise<T>,
	signal?: AbortSignal,
): Promise<{ ok: true; value: T } | { ok: false }> {
	if (!signal) return { ok: true, value: await promise };
	if (signal.aborted) return { ok: false };
	const { promise: abortPromise, resolve } = Promise.withResolvers<{ ok: false }>();
	const onAbort = () => resolve({ ok: false });
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([promise.then(value => ({ ok: true as const, value })), abortPromise]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

function refreshProvider(
	origin: string,
	provider: string,
	headers: Record<string, string>,
	timeoutMs: number,
	fetchImpl: typeof fetch,
): Promise<boolean> {
	let perFetch = inFlightRefreshes.get(fetchImpl);
	if (!perFetch) {
		perFetch = new Map();
		inFlightRefreshes.set(fetchImpl, perFetch);
	}
	const flightKey = `${origin}|${provider}`;
	const existing = perFetch.get(flightKey);
	if (existing) return existing;

	const run = (async () => {
		const { signal, cleanup } = createTimedSignal(timeoutMs);
		try {
			const url = `${origin}/v1/magpie/quotas/refresh?provider=${encodeURIComponent(provider)}`;
			const response = await fetchImpl(url, {
				method: "POST",
				headers: { Accept: "application/json", ...headers },
				signal,
			});
			return response.ok;
		} catch {
			return false;
		} finally {
			cleanup();
			perFetch.delete(flightKey);
		}
	})();

	perFetch.set(flightKey, run);
	return run;
}

export function buildUsageReport(
	rawEntries: MagpieQuotaEntry[],
	opts: { ompProvider: string; nowMs: number; providerFilter?: string[] },
): UsageReport | null {
	const entries = filterEntries(rawEntries, opts.providerFilter).filter(
		e => Array.isArray(e.windows) && e.windows.length > 0,
	);
	if (entries.length === 0) return null;

	const multiEntry = entries.length > 1;
	const seenIds = new Set<string>();
	const limits: UsageLimit[] = [];
	let freshestReadMs: number | undefined;

	for (const entry of entries) {
		const readAtMs = parseTimestampMs(entry.readAt);
		if (readAtMs !== undefined && (freshestReadMs === undefined || readAtMs > freshestReadMs)) {
			freshestReadMs = readAtMs;
		}

		const providerSlug = slugify(entry.provider);
		const userSlug = entry.user ? slugify(entry.user) : undefined;
		const entryPrefix = multiEntry
			? entry.user
				? `${entry.provider} (${entry.user}) `
				: `${entry.provider} `
			: "";

		const decorated = (entry.windows ?? [])
			.filter(w => typeof w?.name === "string" && Number.isFinite(w?.used))
			.map((w, index) => ({
				raw: w,
				meta: parseWindowMeta(w.name, w.pool),
				index,
			}));

		// Group windows by pool in original appearance order, then sort shorter durations first within each pool
		const poolOrder = new Map<string, number>();
		for (const item of decorated) {
			const key = item.meta.pool ?? "";
			if (!poolOrder.has(key)) poolOrder.set(key, poolOrder.size);
		}
		decorated.sort((a, b) => {
			const pa = poolOrder.get(a.meta.pool ?? "") ?? 0;
			const pb = poolOrder.get(b.meta.pool ?? "") ?? 0;
			if (pa !== pb) return pa - pb;
			const da = a.meta.durationMs ?? Number.POSITIVE_INFINITY;
			const db = b.meta.durationMs ?? Number.POSITIVE_INFINITY;
			if (da !== db) return da - db;
			return a.index - b.index;
		});

		for (const { raw, meta } of decorated) {
			const used = Math.round(clampPercent(raw.used) * 100) / 100;
			const remainingRaw = Number.isFinite(raw.remaining) ? clampPercent(raw.remaining as number) : 100 - used;
			const remaining = Math.round(remainingRaw * 100) / 100;
			const usedFraction = Math.round((used / 100) * 10_000) / 10_000;
			const remainingFraction = Math.round((remaining / 100) * 10_000) / 10_000;
			const resetsAt = parseTimestampMs(raw.resetsAt);

			const idParts = [opts.ompProvider, providerSlug];
			if (userSlug) idParts.push(userSlug);
			if (meta.pool) idParts.push(slugify(meta.pool));
			idParts.push(meta.windowId);
			let id = idParts.join(":");
			if (seenIds.has(id)) {
				let suffix = 2;
				while (seenIds.has(`${id}:${suffix}`)) suffix++;
				id = `${id}:${suffix}`;
			}
			seenIds.add(id);

			const windowObj: UsageLimit["window"] = {
				id: meta.windowId,
				label: meta.windowLabel,
				...(meta.durationMs !== undefined ? { durationMs: meta.durationMs } : {}),
				...(resetsAt !== undefined ? { resetsAt } : {}),
			};

			limits.push({
				id,
				label: `${entryPrefix}${meta.displayLabel}`,
				scope: {
					provider: opts.ompProvider,
					windowId: meta.windowId,
					...(meta.pool ? { tier: meta.pool } : {}),
				},
				window: windowObj,
				amount: {
					used,
					limit: 100,
					remaining,
					usedFraction,
					remainingFraction,
					unit: "percent",
				},
				status: deriveStatus(used),
			});
		}
	}

	if (limits.length === 0) return null;

	const users = [...new Set(entries.map(e => e.user?.trim()).filter((u): u is string => Boolean(u)))];
	const providers = [...new Set(entries.map(e => e.provider.trim()).filter(Boolean))];
	const metadata: Record<string, unknown> = {};
	if (users.length > 0) metadata.email = users.join(", ");
	if (providers.length > 0) metadata.planType = providers.join(", ");

	return {
		provider: opts.ompProvider,
		fetchedAt: freshestReadMs ?? opts.nowMs,
		limits,
		...(Object.keys(metadata).length > 0 ? { metadata } : {}),
	};
}

export async function fetchMagpieUsage(opts: FetchMagpieUsageOptions): Promise<UsageReport | null> {
	const nowMs = opts.nowMs ?? Date.now();
	const origin = resolveGatewayOrigin(opts.baseUrl, opts.config.gatewayUrl);
	const headers = resolveBearerHeader(opts.apiKey);

	const initialEntries = await fetchQuotasList(
		origin,
		headers,
		opts.config.getTimeoutMs,
		opts.fetchImpl,
		opts.signal,
	);
	if (!initialEntries) return null;

	let entries = initialEntries;
	const scopedEntries = filterEntries(entries, opts.config.providerFilter);

	const providersToRefresh =
		opts.forceRefresh || opts.config.autoRefresh
			? [
					...new Set(
						scopedEntries
							.filter(entry => opts.forceRefresh || shouldRefreshEntry(entry, nowMs, opts.config.refreshMaxAgeMs))
							.map(entry => entry.provider.trim())
							.filter(Boolean),
					),
				]
			: [];

	if (providersToRefresh.length > 0) {
		const refreshBatch = Promise.all(
			providersToRefresh.map(provider =>
				refreshProvider(origin, provider, headers, opts.config.refreshTimeoutMs, opts.fetchImpl),
			),
		);
		const settled = await awaitWithSignal(refreshBatch, opts.signal);
		if (settled.ok && settled.value.some(Boolean)) {
			const refreshed = await fetchQuotasList(
				origin,
				headers,
				opts.config.getTimeoutMs,
				opts.fetchImpl,
				opts.signal,
			);
			if (refreshed) entries = refreshed;
		}
	}

	return buildUsageReport(entries, {
		ompProvider: opts.config.ompProvider,
		nowMs: Date.now(),
		providerFilter: opts.config.providerFilter,
	});
}

export interface ModelsYamlProviderHint {
	hasApiKey: boolean;
	baseUrl?: string;
}

function unquoteYamlScalar(raw: string): string {
	const trimmed = raw.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		return trimmed.slice(1, -1).trim();
	}
	return trimmed;
}

/**
 * Lightweight parser extracting direct `apiKey` presence and `baseUrl` for the target
 * provider under `providers:` in models.yml without pulling in a YAML dependency.
 */
export function parseModelsYamlProvider(yamlContent: string, providerName: string): ModelsYamlProviderHint {
	const lines = yamlContent.split(/\r?\n/);
	let inProviders = false;
	let providersIndent = -1;
	let inTargetProvider = false;
	let targetIndent = -1;
	let childIndent = -1;
	const result: ModelsYamlProviderHint = { hasApiKey: false };

	for (const rawLine of lines) {
		const stripped = rawLine.replace(/(^|\s)#.*$/, "");
		if (!stripped.trim()) continue;
		const indent = rawLine.length - rawLine.trimStart().length;
		const trimmed = stripped.trim();

		if (!inProviders) {
			if (trimmed === "providers:") {
				inProviders = true;
				providersIndent = indent;
			}
			continue;
		}

		if (indent <= providersIndent) {
			inProviders = false;
			inTargetProvider = false;
			continue;
		}

		if (!inTargetProvider) {
			const match = trimmed.match(/^["']?([^"':]+)["']?\s*:\s*$/);
			if (match && match[1] === providerName) {
				inTargetProvider = true;
				targetIndent = indent;
				childIndent = -1;
			}
			continue;
		}

		if (indent <= targetIndent) {
			inTargetProvider = false;
			childIndent = -1;
			const match = trimmed.match(/^["']?([^"':]+)["']?\s*:\s*$/);
			if (match && match[1] === providerName) {
				inTargetProvider = true;
				targetIndent = indent;
			}
			continue;
		}

		if (childIndent === -1) {
			childIndent = indent;
		}
		if (indent !== childIndent) {
			continue;
		}

		const apiKeyMatch = trimmed.match(/^apiKey\s*:\s*(.+)$/);
		if (apiKeyMatch) {
			const val = unquoteYamlScalar(apiKeyMatch[1]);
			if (val && val !== "null" && val !== "~") {
				result.hasApiKey = true;
			}
			continue;
		}

		const baseUrlMatch = trimmed.match(/^baseUrl\s*:\s*(.+)$/);
		if (baseUrlMatch) {
			const val = unquoteYamlScalar(baseUrlMatch[1]);
			if (val && val !== "null" && val !== "~") {
				result.baseUrl = val;
			}
		}
	}

	return result;
}

export function formatUsageSummary(report: UsageReport): string {
	const headerParts = [`Magpie (${report.provider})`];
	if (typeof report.metadata?.email === "string") headerParts.push(report.metadata.email);
	if (typeof report.metadata?.planType === "string") headerParts.push(report.metadata.planType);

	const lines = [headerParts.join(" · ")];
	for (const limit of report.limits) {
		const used = limit.amount.used !== undefined ? `${limit.amount.used.toFixed(1)}%` : "n/a";
		const resetStr = limit.window?.resetsAt ? ` · resets ${new Date(limit.window.resetsAt).toISOString()}` : "";
		lines.push(`  - ${limit.label}: ${used} used (${limit.status})${resetStr}`);
	}
	return lines.join("\n");
}
