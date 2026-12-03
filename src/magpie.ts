import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type {
	UsageAmount,
	UsageLimit,
	UsageReport,
	UsageScope,
	UsageStatus,
	UsageUnit,
	UsageWindow,
} from "@oh-my-pi/pi-ai";

export type { UsageAmount, UsageLimit, UsageReport, UsageScope, UsageStatus, UsageUnit, UsageWindow };

export interface MagpieQuotaWindow {
	name: string;
	used?: number;
	remaining?: number;
	resetsAt?: string;
	display?: string;
	pool?: string;
	aside?: boolean | string;
	text?: boolean;
	balance?: number;
	unlimited?: boolean;
	unit?: string;
	amount?: number;
	limit?: number;
}

export interface MagpieQuotaEntry {
	provider: string;
	user?: string;
	from?: string;
	kind?: string;
	readAt?: string;
	asOf?: string;
	readDeferred?: boolean;
	readWhenAsked?: boolean;
	balance?: string | number;
	windows?: MagpieQuotaWindow[];
	error?: string;
}

export interface MagpieUsageConfig {
	ompProvider: string;
	usageProvider: string;
	usageProviderExplicit?: boolean;
	gatewayUrl?: string;
	autoRefresh: boolean;
	refreshMaxAgeMs: number;
	providerFilter?: string[];
	getTimeoutMs: number;
	refreshTimeoutMs: number;
}

export interface EffectiveProviderConfig {
	hasExplicitApiKey: boolean;
	baseUrl?: string;
	authMode?: string;
}

export interface EffectiveModelsConfig {
	provider: EffectiveProviderConfig;
	allProviders: string[];
	hasFile: boolean;
	hasProviderEntry: boolean;
}

export interface FetchMagpieUsageOptions {
	/** Provider ID written into the returned UsageReport (matches registered OMP usage provider). */
	reportProvider?: string;
	/** Provider baseUrl configured in OMP (from ModelRegistry or models.yml). */
	configuredBaseUrl?: string;
	/** Credential resolved by OMP for `configuredBaseUrl` (never sent without a verified matching gateway). */
	ompApiKey?: string;
	/** Explicit credential for an override or unverified loopback gateway (e.g. MAGPIE_API_KEY env var). */
	overrideApiKey?: string;
	signal?: AbortSignal;
	fetchImpl: typeof fetch;
	config: MagpieUsageConfig;
	forceRefresh?: boolean;
	nowMs?: number;
	envMap?: Record<string, string | undefined>;
	logger?: {
		warn?: (...args: unknown[]) => void;
		debug?: (...args: unknown[]) => void;
	};
}

export interface FetchMagpieUsageResult {
	report: UsageReport | null;
	diagnostic?: string;
}

export const DEFAULT_GATEWAY_ORIGIN = "http://127.0.0.1:3425";
export const DEFAULT_REFRESH_MAX_AGE_MS = 4 * 60 * 1000;
export const DEFAULT_GET_TIMEOUT_MS = 5_000;
export const DEFAULT_REFRESH_TIMEOUT_MS = 30_000;
export const MAGPIE_REFRESH_COOLDOWN_MS = 30_000;
export const SENTINEL_API_KEY_ENV = "MAGPIE_API_KEY";
export const OMP_NO_AUTH_SENTINEL = "N/A";
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MIN_MS = 60_000;

const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const BARE_IPV6_HOST_RE = /^\[[0-9a-fA-F:]+\](?::\d{1,5})?(?:\/.*)?$/;
const BARE_HOST_PORT_RE = /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*(?::\d{1,5})?(?:\/.*)?$/;
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i;

interface RefreshFlight {
	promise: Promise<boolean>;
	waiters: number;
	cancelled: boolean;
	cancel: () => void;
}
const inFlightRefreshes = new WeakMap<typeof fetch, Map<string, RefreshFlight>>();
const emptyBootstrapCooldowns = new WeakMap<typeof fetch, Map<string, number>>();
function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shortHash(value: string, length = 8): string {
	return createHash("sha256").update(value).digest("hex").slice(0, length);
}

/**
 * Strictly parse an HTTP(S) gateway origin/base path.
 * Supports explicit `http://` / `https://` URLs and bare `host[:port][/path]`
 * (IPv4, DNS hostnames like `magpie.lan:3425`, and bracketed IPv6 like `[::1]:3425`).
 * Rejects non-HTTP schemes (`ftp://`, `javascript:`, `data:`, etc.) and malformed URLs.
 */
export function parseHttpOrigin(raw?: string): string | null {
	const trimmed = raw?.trim();
	if (!trimmed) return null;

	let candidate: string;
	if (EXPLICIT_SCHEME_RE.test(trimmed)) {
		candidate = trimmed;
	} else if (BARE_IPV6_HOST_RE.test(trimmed) || BARE_HOST_PORT_RE.test(trimmed)) {
		candidate = `http://${trimmed}`;
	} else {
		return null;
	}

	try {
		const parsed = new URL(candidate);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		if (!parsed.hostname) return null;
		const cleanPath = parsed.pathname.replace(/\/v1\/?$/i, "").replace(/\/+$/, "");
		return `${parsed.origin}${cleanPath}`;
	} catch {
		return null;
	}
}

export type GatewayEndpointResolution =
	| {
			ok: true;
			origin: string;
			source: "override" | "configured" | "default";
			/** True ONLY when OMP explicitly configured a gateway matching `origin`. */
			allowOmpApiKey: boolean;
	  }
	| { ok: false; reason: string };

/**
 * Resolve the effective Magpie gateway origin and determine whether OMP's provider
 * credential may be forwarded to it.
 *
 * Security invariants:
 * - Fails closed when an explicitly provided URL is invalid (never logs the raw URL).
 * - Never forwards an OMP credential to a different override gateway OR to the
 *   unverified loopback default when OMP has no configured `baseUrl`.
 */
export function resolveGatewayEndpoint(opts: {
	configuredBaseUrl?: string;
	envOverride?: string;
}): GatewayEndpointResolution {
	const envRaw = opts.envOverride?.trim();
	const cfgRaw = opts.configuredBaseUrl?.trim();

	if (envRaw) {
		const overrideOrigin = parseHttpOrigin(envRaw);
		if (!overrideOrigin) {
			return { ok: false, reason: "Invalid OMP_MAGPIE_URL: expected an http(s) URL or host[:port]" };
		}
		const configuredOrigin = cfgRaw ? parseHttpOrigin(cfgRaw) : null;
		const matchesConfigured = configuredOrigin !== null && overrideOrigin === configuredOrigin;
		return {
			ok: true,
			origin: overrideOrigin,
			source: matchesConfigured ? "configured" : "override",
			allowOmpApiKey: matchesConfigured,
		};
	}

	if (cfgRaw) {
		const configuredOrigin = parseHttpOrigin(cfgRaw);
		if (!configuredOrigin) {
			return { ok: false, reason: "Invalid provider baseUrl: expected an http(s) URL or host[:port]" };
		}
		return {
			ok: true,
			origin: configuredOrigin,
			source: "configured",
			allowOmpApiKey: true,
		};
	}

	return {
		ok: true,
		origin: DEFAULT_GATEWAY_ORIGIN,
		source: "default",
		allowOmpApiKey: false,
	};
}

/**
 * Compute a deterministic positive 32-bit integer `cacheVersion` incorporating the
 * effective quota gateway, normalized provider filter, and a non-reversible fingerprint
 * of the effective bearer when OMP's own credential identity does not represent the
 * bearer actually sent (override gateway, unverified loopback default, or alias adapter).
 */
export function computeCacheVersion(opts: {
	configuredBaseUrl?: string;
	envOverride?: string;
	providerFilter?: string[];
	/** True for the inference provider adapter whose OMP credential identity is sent when `allowOmpApiKey` holds. */
	usesOmpCredential?: boolean;
	overrideApiKey?: string;
	envMap?: Record<string, string | undefined>;
}): number {
	const endpoint = resolveGatewayEndpoint({
		configuredBaseUrl: opts.configuredBaseUrl,
		envOverride: opts.envOverride,
	});

	let endpointKey: string;
	let bearerScope: string;
	if (!endpoint.ok) {
		endpointKey = `invalid:${shortHash(`${opts.envOverride ?? ""}\0${opts.configuredBaseUrl ?? ""}`, 16)}`;
		bearerScope = "none";
	} else {
		endpointKey = `${endpoint.source}:${endpoint.origin}`;
		if (opts.usesOmpCredential && endpoint.allowOmpApiKey) {
			// OMP's own UsageCache.reportKey already keys on `usageCacheIdentity(request.credential)`
			// for the exact bearer sent to this matching gateway.
			bearerScope = "omp-credential";
		} else {
			const headers = resolveGatewayAuthHeaders({
				allowOmpApiKey: false,
				overrideApiKey: opts.overrideApiKey,
				envMap: opts.envMap,
			});
			bearerScope = headers.Authorization
				? `bearer:${createHash("sha256").update(headers.Authorization).digest("hex")}`
				: "anon";
		}
	}

	const filterKey = opts.providerFilter?.length
		? [...new Set(opts.providerFilter.map(s => s.trim().toLowerCase()).filter(Boolean))].sort().join(",")
		: "*";

	const digest = createHash("sha256")
		.update(`magpie-quota-v3\0${endpointKey}\0${filterKey}\0${bearerScope}`)
		.digest();
	return (digest.readUInt32BE(0) % 0x7fff_fffe) + 1;
}

/**
 * Verify that a usage-only alias provider ID does not collide with the inference
 * provider or any other owned/built-in/configured provider ID.
 */
export function isUsageProviderIdAvailable(opts: {
	usageProvider: string;
	ompProvider: string;
	existingProviders: Iterable<string>;
}): boolean {
	const candidate = opts.usageProvider.trim().toLowerCase();
	if (!candidate) return false;
	if (candidate === opts.ompProvider.trim().toLowerCase()) return false;
	for (const existing of opts.existingProviders) {
		if (existing.trim().toLowerCase() === candidate) return false;
	}
	return true;
}

export interface ParsedWindowMeta {
	pool?: string;
	windowId: string;
	windowLabel: string;
	durationMs?: number;
	displayLabel: string;
}

function slugify(value: string): string {
	const ascii = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (ascii) return ascii;
	const trimmed = value.trim().toLowerCase();
	return trimmed ? `u-${shortHash(trimmed, 6)}` : "default";
}

function parseDurationPart(raw: string): { id: string; label: string; durationMs?: number } {
	const trimmed = raw.trim();
	const lower = trimmed.toLowerCase();

	const hoursMatch = lower.match(/^(\d+)\s*(?:h|hr|hrs|hour|hours)$/);
	if (hoursMatch) {
		const n = Number(hoursMatch[1]);
		return { id: `${n}h`, label: `${n} ${n === 1 ? "hour" : "hours"}`, durationMs: n * HOUR_MS };
	}

	const daysMatch = lower.match(/^(\d+)\s*(?:d|day|days)$/);
	if (daysMatch) {
		const n = Number(daysMatch[1]);
		return { id: `${n}d`, label: `${n} ${n === 1 ? "day" : "days"}`, durationMs: n * DAY_MS };
	}

	const minutesMatch = lower.match(/^(\d+)\s*(?:m|min|mins|minute|minutes)$/);
	if (minutesMatch) {
		const n = Number(minutesMatch[1]);
		return { id: `${n}m`, label: `${n} ${n === 1 ? "min" : "mins"}`, durationMs: n * MIN_MS };
	}

	if (lower === "weekly" || lower === "1w" || lower === "week") {
		return { id: "7d", label: "7 days", durationMs: 7 * DAY_MS };
	}
	if (lower === "daily") {
		return { id: "1d", label: "1 day", durationMs: DAY_MS };
	}

	return { id: slugify(trimmed), label: trimmed || "window" };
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
	return Math.max(0, Math.min(100, value));
}

function parseTimestampMs(raw?: string): number | undefined {
	if (!raw) return undefined;
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? ms : undefined;
}

export function resolveEntryTimestampMs(entry: MagpieQuotaEntry): number | undefined {
	return parseTimestampMs(entry.readAt) ?? parseTimestampMs(entry.asOf);
}

export function filterEntries(entries: MagpieQuotaEntry[], providerFilter?: string[]): MagpieQuotaEntry[] {
	if (!providerFilter || providerFilter.length === 0) return entries;
	const allowed = new Set(providerFilter.map(p => p.trim().toLowerCase()).filter(Boolean));
	if (allowed.size === 0) return entries;
	return entries.filter(e => allowed.has(e.provider.trim().toLowerCase()));
}

function isUnreadError(error?: string): boolean {
	if (!error) return false;
	return /not read yet|only when you ask/i.test(error);
}

function isBalanceCard(entry: MagpieQuotaEntry): boolean {
	return entry.kind?.trim().toLowerCase() === "balance";
}

function hasCardBalanceValue(entry: MagpieQuotaEntry): boolean {
	if (typeof entry.balance === "number") return Number.isFinite(entry.balance);
	if (typeof entry.balance === "string") return entry.balance.trim().length > 0;
	return false;
}

export function shouldRefreshEntry(entry: MagpieQuotaEntry, nowMs: number, maxAgeMs: number): boolean {
	if (entry.readDeferred === true || isUnreadError(entry.error)) return true;

	const hasWindows = Array.isArray(entry.windows) && entry.windows.length > 0;
	if (!hasWindows) {
		if (entry.error) return false;
		const ts = resolveEntryTimestampMs(entry);
		if (isBalanceCard(entry) && hasCardBalanceValue(entry)) {
			return ts !== undefined && nowMs - ts >= maxAgeMs;
		}
		if (ts === undefined) return true;
		return nowMs - ts >= maxAgeMs;
	}

	const ts = resolveEntryTimestampMs(entry);
	if (ts === undefined) return false;
	return nowMs - ts >= maxAgeMs;
}

function normalizeOmpKey(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed || trimmed === OMP_NO_AUTH_SENTINEL) return undefined;
	return trimmed;
}

function normalizeExplicitKey(
	raw: string | undefined,
	envMap: Record<string, string | undefined>,
): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed || trimmed === OMP_NO_AUTH_SENTINEL) return undefined;
	if (trimmed === SENTINEL_API_KEY_ENV) {
		const envValue = envMap[SENTINEL_API_KEY_ENV]?.trim();
		return envValue || undefined;
	}
	return trimmed;
}

export function resolveGatewayAuthHeaders(opts: {
	allowOmpApiKey: boolean;
	ompApiKey?: string;
	overrideApiKey?: string;
	envMap?: Record<string, string | undefined>;
}): Record<string, string> {
	const envMap = opts.envMap ?? process.env;
	let token: string | undefined;
	if (opts.allowOmpApiKey) {
		token =
			normalizeOmpKey(opts.ompApiKey) ??
			normalizeExplicitKey(opts.overrideApiKey, envMap);
	} else {
		// Never forward an OMP credential without a verified matching gateway.
		token = normalizeExplicitKey(opts.overrideApiKey ?? envMap[SENTINEL_API_KEY_ENV], envMap);
	}
	return token ? { Authorization: `Bearer ${token}` } : {};
}

function createTimedSignal(
	timeoutMs: number,
	parentSignal?: AbortSignal,
): { signal: AbortSignal; abort: () => void; cleanup: () => void } {
	const controller = new AbortController();
	const onParentAbort = () => controller.abort(parentSignal?.reason);

	if (parentSignal?.aborted) {
		controller.abort(parentSignal.reason);
	} else if (parentSignal) {
		parentSignal.addEventListener("abort", onParentAbort, { once: true });
	}

	let timer: ReturnType<typeof setTimeout> | undefined;
	if (timeoutMs > 0 && !controller.signal.aborted) {
		timer = setTimeout(() => controller.abort(new Error(`Magpie request timed out after ${timeoutMs}ms`)), timeoutMs);
		(timer as { unref?: () => void }).unref?.();
	}

	const cleanup = () => {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
		if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
	};

	const abort = () => {
		cleanup();
		if (!controller.signal.aborted) controller.abort(new Error("Magpie request aborted"));
	};

	return { signal: controller.signal, abort, cleanup };
}

function validateQuotaWindow(raw: unknown): MagpieQuotaWindow | null {
	if (!isPlainRecord(raw)) return null;
	if (typeof raw.name !== "string" || !raw.name.trim()) return null;
	return {
		name: raw.name,
		used: typeof raw.used === "number" ? raw.used : undefined,
		remaining: typeof raw.remaining === "number" ? raw.remaining : undefined,
		resetsAt: typeof raw.resetsAt === "string" ? raw.resetsAt : undefined,
		display: typeof raw.display === "string" ? raw.display : undefined,
		pool: typeof raw.pool === "string" ? raw.pool : undefined,
		aside: typeof raw.aside === "boolean" || typeof raw.aside === "string" ? raw.aside : undefined,
		text: typeof raw.text === "boolean" ? raw.text : undefined,
		balance: typeof raw.balance === "number" ? raw.balance : undefined,
		unlimited: typeof raw.unlimited === "boolean" ? raw.unlimited : undefined,
		unit: typeof raw.unit === "string" ? raw.unit : undefined,
		amount: typeof raw.amount === "number" ? raw.amount : undefined,
		limit: typeof raw.limit === "number" ? raw.limit : undefined,
	};
}

/**
 * Strictly validate Magpie `/v1/magpie/quotas` JSON payload at the HTTP boundary.
 * Rejects malformed envelopes, non-string identity fields (`provider`, `user`, `from`),
 * and invalid window entries so corrupt responses never broaden refresh targets or
 * overwrite a valid cached snapshot.
 */
export function parseQuotasPayload(payload: unknown): MagpieQuotaEntry[] | null {
	if (!isPlainRecord(payload) || !Array.isArray(payload.data)) return null;
	const entries: MagpieQuotaEntry[] = [];
	for (const item of payload.data) {
		if (!isPlainRecord(item)) return null;
		if (typeof item.provider !== "string" || !item.provider.trim()) return null;

		// Preserve account scope strictly: reject malformed non-string identity fields
		// instead of silently dropping `user` and broadening refresh POSTs to all accounts.
		if (item.user !== undefined && item.user !== null && typeof item.user !== "string") return null;
		if (item.from !== undefined && item.from !== null && typeof item.from !== "string") return null;

		let windows: MagpieQuotaWindow[] | undefined;
		if (item.windows !== undefined && item.windows !== null) {
			if (!Array.isArray(item.windows)) return null;
			windows = [];
			for (const rawWindow of item.windows) {
				const parsedWindow = validateQuotaWindow(rawWindow);
				if (!parsedWindow) return null;
				windows.push(parsedWindow);
			}
		}

		let balance: string | number | undefined;
		if (typeof item.balance === "string") {
			const trimmed = item.balance.trim();
			if (trimmed) balance = trimmed;
		} else if (typeof item.balance === "number" && Number.isFinite(item.balance)) {
			balance = item.balance;
		}

		entries.push({
			provider: item.provider.trim(),
			user: typeof item.user === "string" && item.user.trim() ? item.user.trim() : undefined,
			from: typeof item.from === "string" && item.from.trim() ? item.from.trim() : undefined,
			kind: typeof item.kind === "string" ? item.kind : undefined,
			readAt: typeof item.readAt === "string" ? item.readAt : undefined,
			asOf: typeof item.asOf === "string" ? item.asOf : undefined,
			readDeferred: typeof item.readDeferred === "boolean" ? item.readDeferred : undefined,
			readWhenAsked: typeof item.readWhenAsked === "boolean" ? item.readWhenAsked : undefined,
			balance,
			windows,
			error: typeof item.error === "string" ? item.error : undefined,
		});
	}
	return entries;
}

async function cancelBodySafely(res: Response): Promise<void> {
	try {
		await res.body?.cancel();
	} catch {
		// Ignore body cancellation failures
	}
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
		// `?kept=1` keeps GET strictly cache-only in Magpie; POST refresh is the sole upstream trigger.
		const res = await fetchImpl(`${origin}/v1/magpie/quotas?kept=1`, {
			method: "GET",
			headers: { Accept: "application/json", ...headers },
			signal,
		});
		if (!res.ok) {
			await cancelBodySafely(res);
			return null;
		}
		const payload: unknown = await res.json();
		return parseQuotasPayload(payload);
	} catch {
		return null;
	} finally {
		cleanup();
	}
}

function isTimeoutAbortReason(reason: unknown): boolean {
	if (!reason || typeof reason !== "object") return false;
	return (reason as { name?: unknown }).name === "TimeoutError";
}

async function awaitFlightWithSignal(
	flight: RefreshFlight,
	signal?: AbortSignal,
): Promise<{ ok: true; value: boolean } | { ok: false; timedOut: boolean }> {
	flight.waiters += 1;
	let released = false;
	const release = (aborted: boolean, timedOut: boolean) => {
		if (released) return;
		released = true;
		flight.waiters = Math.max(0, flight.waiters - 1);
		// Explicit caller cancellation aborts and evicts an orphaned flight immediately.
		// A caller deadline timeout (e.g. OMP's 10s probe timeout) lets the gateway refresh
		// finish in the background up to `refreshTimeoutMs` so Magpie warms its cache instead
		// of aborting upstream work and consuming its 30s throttle slot for nothing.
		if (aborted && !timedOut && flight.waiters === 0) {
			flight.cancel();
		}
	};

	if (!signal) {
		try {
			return { ok: true, value: await flight.promise };
		} finally {
			release(false, false);
		}
	}

	if (signal.aborted) {
		const timedOut = isTimeoutAbortReason(signal.reason);
		release(true, timedOut);
		return { ok: false, timedOut };
	}

	const { promise: abortPromise, resolve } = Promise.withResolvers<{ ok: false; timedOut: boolean }>();
	const onAbort = () => {
		const timedOut = isTimeoutAbortReason(signal.reason);
		release(true, timedOut);
		resolve({ ok: false, timedOut });
	};
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		const outcome = await Promise.race([
			flight.promise.then(value => ({ ok: true as const, value })),
			abortPromise,
		]);
		release(!outcome.ok, !outcome.ok && outcome.timedOut);
		return outcome;
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

interface RefreshTarget {
	/** Omitted only when bootstrapping all cards via `POST /v1/magpie/quotas/refresh`. */
	provider?: string;
	user?: string;
}

function getOrStartRefreshFlight(
	origin: string,
	target: RefreshTarget,
	headers: Record<string, string>,
	timeoutMs: number,
	fetchImpl: typeof fetch,
): RefreshFlight {
	let perFetch = inFlightRefreshes.get(fetchImpl);
	if (!perFetch) {
		perFetch = new Map();
		inFlightRefreshes.set(fetchImpl, perFetch);
	}

	const authScope = headers.Authorization ? shortHash(headers.Authorization, 16) : "anon";
	const key = `${origin}\0${target.provider ?? "*"}\0${target.user ?? ""}\0${authScope}`;
	const existing = perFetch.get(key);
	if (existing && !existing.cancelled) return existing;

	const timed = createTimedSignal(timeoutMs);
	const url = new URL(`${origin}/v1/magpie/quotas/refresh`);
	if (target.provider) {
		url.searchParams.set("provider", target.provider);
		if (target.user) {
			url.searchParams.set("user", target.user);
		}
	}

	const flight: RefreshFlight = {
		promise: Promise.resolve(false),
		waiters: 0,
		cancelled: false,
		cancel: () => {
			flight.cancelled = true;
			if (perFetch.get(key) === flight) {
				perFetch.delete(key);
			}
			timed.abort();
		},
	};

	// Install the flight in the map BEFORE invoking `fetchImpl` (via deferred microtask)
	// so even a synchronous throw from `fetchImpl` cleans up cleanly in `finally`.
	perFetch.set(key, flight);
	flight.promise = Promise.resolve().then(async () => {
		try {
			const res = await fetchImpl(url.toString(), {
				method: "POST",
				headers: { Accept: "application/json", ...headers },
				signal: timed.signal,
			});
			await cancelBodySafely(res);
			return res.ok;
		} catch {
			return false;
		} finally {
			timed.cleanup();
			if (perFetch.get(key) === flight) {
				perFetch.delete(key);
			}
		}
	});

	return flight;
}

function mapMagpieUnit(rawUnit?: string): UsageUnit {
	const normalized = rawUnit?.trim().toLowerCase();
	if (!normalized || normalized === "%" || normalized === "percent") return "percent";
	if (normalized === "$" || normalized === "us$" || normalized === "usd" || normalized === "dollars") return "usd";
	if (normalized === "credit" || normalized === "credits") return "credits";
	if (normalized === "token" || normalized === "tokens") return "tokens";
	if (normalized === "request" || normalized === "requests" || normalized === "req" || normalized === "reqs") {
		return "requests";
	}
	if (
		normalized === "m" ||
		normalized === "min" ||
		normalized === "mins" ||
		normalized === "minute" ||
		normalized === "minutes"
	) {
		return "minutes";
	}
	if (normalized === "b" || normalized === "byte" || normalized === "bytes") return "bytes";
	return "unknown";
}

function isPercentageUnit(rawUnit?: string): boolean {
	const normalized = rawUnit?.trim().toLowerCase();
	return !normalized || normalized === "%" || normalized === "percent";
}

function formatGroupedNumber(value: number): string {
	const rounded = Math.round(value * 100) / 100;
	const negative = rounded < 0;
	const absStr = Math.abs(rounded).toString();
	const [whole, frac] = absStr.split(".");
	const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
	return `${negative ? "-" : ""}${grouped}${frac ? `.${frac}` : ""}`;
}

const SAFE_CURRENCY_SYMBOL_RE = /^[¥￥€£]$/;
const SAFE_UNIT_TOKEN_RE = /^[\p{L}\p{N}_./-]{1,16}$/u;

/**
 * Validate a short currency symbol or unit token before rendering into `limit.notes`.
 * Rejects control characters (C0/C1/ANSI escapes), whitespace, email addresses, and URLs
 * so arbitrary gateway text never survives `--redact` or injects terminal escape sequences.
 */
export function sanitizeUnitToken(rawUnit?: string): string | undefined {
	if (!rawUnit) return undefined;
	const trimmed = rawUnit.trim();
	if (!trimmed) return undefined;
	if (/[\x00-\x1f\x7f-\x9f\s@]/.test(trimmed) || trimmed.includes("://")) return undefined;
	if (SAFE_CURRENCY_SYMBOL_RE.test(trimmed)) return trimmed;
	if (SAFE_UNIT_TOKEN_RE.test(trimmed)) return trimmed;
	return undefined;
}

function formatBalanceNote(balance: number, rawUnit?: string): string {
	const unit = sanitizeUnitToken(rawUnit);
	if (!unit) return `${formatGroupedNumber(balance)} left`;
	if (SAFE_CURRENCY_SYMBOL_RE.test(unit)) {
		const sign = balance < 0 ? "-" : "";
		return `${sign}${unit}${Math.abs(balance).toFixed(2)} left`;
	}
	return `${formatGroupedNumber(balance)} ${unit} left`;
}

export interface ParsedBalanceText {
	value: number;
	unit: UsageUnit;
	note?: string;
}

/**
 * Parse Magpie's card-level `balance` string (e.g. `"$12.34"`, `"¥12.00"`, `"6,291 points left"`,
 * `"500 credits"`) or numeric value without inventing a currency or percentage.
 * Notes are synthesized strictly from parsed numeric values and sanitized unit tokens — raw
 * gateway prose is never forwarded into `limit.notes`.
 */
export function parseCardBalance(raw: string | number): ParsedBalanceText | null {
	if (typeof raw === "number") {
		if (!Number.isFinite(raw)) return null;
		return {
			value: raw,
			unit: "unknown",
			note: formatBalanceNote(raw),
		};
	}

	const trimmed = raw.trim();
	if (!trimmed) return null;

	// Explicit USD currency strings: "$12.34", "-$5.00", "$-5.00", "US$12.34", "USD 12.34", "12.34 USD"
	const usdPrefix = trimmed.match(/^(-)?\s*(?:US\$|\$|USD)\s*(-)?([\d,]+(?:\.\d+)?)(?:\s+left)?$/i);
	if (usdPrefix && !(usdPrefix[1] && usdPrefix[2])) {
		const num = Number(usdPrefix[3].replace(/,/g, ""));
		if (Number.isFinite(num)) {
			const signed = usdPrefix[1] || usdPrefix[2] ? -num : num;
			return { value: signed, unit: "usd" };
		}
	}
	const usdSuffix = trimmed.match(/^(-?[\d,]+(?:\.\d+)?)\s*(?:USD|dollars?)(?:\s+left)?$/i);
	if (usdSuffix) {
		const num = Number(usdSuffix[1].replace(/,/g, ""));
		if (Number.isFinite(num)) {
			return { value: num, unit: "usd" };
		}
	}

	// Explicit known non-USD OMP units: "<num> credits|tokens|requests|minutes|bytes [left]"
	const unitMatch = trimmed.match(/^(-?[\d,]+(?:\.\d+)?)\s+([a-zA-Z]+)(?:\s+left)?$/);
	if (unitMatch) {
		const num = Number(unitMatch[1].replace(/,/g, ""));
		const mapped = mapMagpieUnit(unitMatch[2]);
		if (Number.isFinite(num) && mapped !== "percent" && mapped !== "unknown") {
			return { value: num, unit: mapped };
		}
	}

	// Non-USD currency symbol/code prefix (e.g. "¥12.00", "€5.00", "CNY 12.00"):
	// synthesize note strictly from parsed number + currency token, dropping trailing raw text.
	const prefixSignNum = trimmed.match(/^(-)?\s*([¥￥€£]|CNY|RMB|EUR|GBP|JPY|HKD|TWD)\s*(-)?([\d,]+(?:\.\d+)?)/i);
	if (prefixSignNum && !(prefixSignNum[1] && prefixSignNum[3])) {
		const num = Number(prefixSignNum[4].replace(/,/g, ""));
		if (Number.isFinite(num)) {
			const signed = prefixSignNum[1] || prefixSignNum[3] ? -num : num;
			const rawCurrency = prefixSignNum[2];
			const normalizedCurrency = SAFE_CURRENCY_SYMBOL_RE.test(rawCurrency)
				? rawCurrency
				: rawCurrency.toUpperCase();
			return { value: signed, unit: "unknown", note: formatBalanceNote(signed, normalizedCurrency) };
		}
	}

	// Leading number with optional sanitized unit token (e.g. "6,291 points left", "100积分"):
	// synthesize note strictly from parsed number + sanitized unit token.
	const leadingNum = trimmed.match(/^(-?[\d,]+(?:\.\d+)?)(?:\s*([^\s\x00-\x1f\x7f-\x9f@]+))?/);
	if (leadingNum) {
		const num = Number(leadingNum[1].replace(/,/g, ""));
		if (Number.isFinite(num)) {
			const rawToken = leadingNum[2];
			const unitToken =
				rawToken && rawToken.toLowerCase() !== "left" ? sanitizeUnitToken(rawToken) : undefined;
			return { value: num, unit: "unknown", note: formatBalanceNote(num, unitToken) };
		}
	}

	// Unparseable prose: never forward raw gateway text into limit.notes.
	return null;
}

function uniqueLimitId(baseId: string, seenIds: Set<string>): string {
	let id = baseId;
	let suffix = 2;
	while (seenIds.has(id)) {
		id = `${baseId}:${suffix++}`;
	}
	seenIds.add(id);
	return id;
}

function buildWindowLimit(
	win: MagpieQuotaWindow,
	opts: {
		reportProvider: string;
		providerSlug: string;
		accountToken?: string;
		accountId?: string;
		labelPrefix: string;
		seenIds: Set<string>;
	},
): UsageLimit | null {
	if (win.text === true || win.unlimited === true) return null;

	const meta = parseWindowMeta(win.name, win.pool);
	const resetsAt = parseTimestampMs(win.resetsAt);
	const poolSlug = meta.pool ? slugify(meta.pool) : undefined;
	const baseId = [opts.providerSlug, opts.accountToken, poolSlug, meta.windowId].filter(Boolean).join(":");
	const scope: UsageScope = {
		provider: opts.reportProvider,
		shared: true,
		windowId: meta.windowId,
		...(opts.accountId ? { accountId: opts.accountId } : {}),
	};
	const windowObj: UsageWindow = {
		id: meta.windowId,
		label: meta.windowLabel,
		...(meta.durationMs !== undefined ? { durationMs: meta.durationMs } : {}),
		...(resetsAt !== undefined ? { resetsAt } : {}),
	};

	// Wallet balance window: preserve known units cleanly; for unrecognized units (e.g. 积分, ¥, points),
	// keep the real value and original unit in `notes` without inventing USD or a percentage.
	if (typeof win.balance === "number" && Number.isFinite(win.balance)) {
		const mappedUnit = win.unit ? mapMagpieUnit(win.unit) : "unknown";
		const unit: UsageUnit = mappedUnit === "percent" ? "unknown" : mappedUnit;
		const notes = unit === "unknown" ? [formatBalanceNote(win.balance, win.unit)] : undefined;
		return {
			id: uniqueLimitId(baseId, opts.seenIds),
			label: `${opts.labelPrefix}${meta.displayLabel}`,
			scope,
			window: windowObj,
			amount: {
				remaining: win.balance,
				unit,
			},
			status: win.balance <= 0 ? "exhausted" : "ok",
			...(notes ? { notes } : {}),
		};
	}

	// Non-percentage metered window with explicit limit.
	// Magpie's Go schema uses `json:"amount,omitempty"`, so freshly reset windows omit `amount` when 0.
	if (!isPercentageUnit(win.unit)) {
		const unit = mapMagpieUnit(win.unit);
		if (typeof win.limit === "number" && Number.isFinite(win.limit) && win.limit > 0) {
			const hasExplicitAmount = typeof win.amount === "number" && Number.isFinite(win.amount);
			const isZeroUsageReset =
				win.amount === undefined &&
				(win.used === 0 || (win.used === undefined && win.remaining === 100));

			if (hasExplicitAmount || isZeroUsageReset) {
				const used = hasExplicitAmount ? Math.max(0, win.amount!) : 0;
				const remaining = Math.max(0, win.limit - used);
				const usedFraction = Math.max(0, Math.min(1, used / win.limit));
				const remainingFraction = Math.max(0, Math.min(1, 1 - usedFraction));
				const safeUnit = sanitizeUnitToken(win.unit);
				const notes =
					unit === "unknown"
						? [
								safeUnit
									? `${formatGroupedNumber(used)} / ${formatGroupedNumber(win.limit)} ${safeUnit}`
									: `${formatGroupedNumber(used)} / ${formatGroupedNumber(win.limit)}`,
							]
						: undefined;
				return {
					id: uniqueLimitId(baseId, opts.seenIds),
					label: `${opts.labelPrefix}${meta.displayLabel}`,
					scope,
					window: windowObj,
					amount: {
						used,
						remaining,
						limit: win.limit,
						usedFraction,
						remainingFraction,
						unit,
					},
					status: deriveStatus((used / win.limit) * 100),
					...(notes ? { notes } : {}),
				};
			}
		}
		return null;
	}

	// Standard percentage quota window: preserve full precision for status & fractions.
	const hasUsed = typeof win.used === "number" && Number.isFinite(win.used);
	const hasRemaining = typeof win.remaining === "number" && Number.isFinite(win.remaining);
	if (!hasUsed && !hasRemaining) return null;

	const rawUsedPct = hasUsed ? win.used! : 100 - win.remaining!;
	const usedPct = clampPercent(rawUsedPct);
	const remPct = hasRemaining ? clampPercent(win.remaining!) : clampPercent(100 - usedPct);
	const usedFraction = usedPct / 100;
	const remainingFraction = remPct / 100;

	return {
		id: uniqueLimitId(baseId, opts.seenIds),
		label: `${opts.labelPrefix}${meta.displayLabel}`,
		scope,
		window: windowObj,
		amount: {
			used: usedPct,
			remaining: remPct,
			limit: 100,
			usedFraction,
			remainingFraction,
			unit: "percent",
		},
		status: deriveStatus(usedPct),
	};
}

/**
 * Derive a stable, privacy-preserving account identifier independent of card count or order
 * so OMP usage history never splits one account into multiple series when cards appear/reorder.
 */
function stableAccountToken(entry: MagpieQuotaEntry): string | undefined {
	const userNorm = entry.user?.trim().toLowerCase();
	const fromNorm = entry.from?.trim().toLowerCase();
	if (!userNorm && !fromNorm) return undefined;
	return `acct-${shortHash(`${entry.provider.trim().toLowerCase()}\0${fromNorm ?? ""}\0${userNorm ?? ""}`, 8)}`;
}

export function buildUsageReport(
	rawEntries: MagpieQuotaEntry[],
	opts: { reportProvider: string; nowMs: number; providerFilter?: string[] },
): UsageReport | null {
	const scopedEntries = filterEntries(rawEntries, opts.providerFilter);
	if (scopedEntries.length === 0) return null;

	// Count accounts per provider to determine whether non-identifying ordinals (#1, #2) are needed in labels.
	const providerCounts = new Map<string, number>();
	for (const entry of scopedEntries) {
		const key = entry.provider.toLowerCase();
		providerCounts.set(key, (providerCounts.get(key) ?? 0) + 1);
	}

	const multiEntry = scopedEntries.length > 1;
	const providerOrdinals = new Map<string, number>();
	const seenIds = new Set<string>();
	const limits: UsageLimit[] = [];
	const includedEntries: MagpieQuotaEntry[] = [];

	for (const entry of scopedEntries) {
		const providerLower = entry.provider.toLowerCase();
		const ordinal = (providerOrdinals.get(providerLower) ?? 0) + 1;
		providerOrdinals.set(providerLower, ordinal);

		const providerSlug = slugify(entry.provider);
		// Stable opaque account token regardless of card count or order; ordinals stay display-only.
		const accountToken = stableAccountToken(entry);
		const multipleForProvider = (providerCounts.get(providerLower) ?? 0) > 1;
		const labelPrefix = !multiEntry
			? ""
			: multipleForProvider
				? `${entry.provider} #${ordinal} `
				: `${entry.provider} `;

		const entryLimits: UsageLimit[] = [];
		const windows = Array.isArray(entry.windows) ? entry.windows : [];
		if (windows.length > 0) {
			const poolOrder = new Map<string, number>();
			const enriched = windows.map((win, index) => {
				const meta = parseWindowMeta(win.name, win.pool);
				const poolKey = (meta.pool ?? "").toLowerCase();
				if (!poolOrder.has(poolKey)) poolOrder.set(poolKey, poolOrder.size);
				return {
					win,
					poolRank: poolOrder.get(poolKey)!,
					durationMs: meta.durationMs ?? Number.MAX_SAFE_INTEGER,
					index,
				};
			});

			enriched.sort((a, b) => a.poolRank - b.poolRank || a.durationMs - b.durationMs || a.index - b.index);

			for (const item of enriched) {
				const built = buildWindowLimit(item.win, {
					reportProvider: opts.reportProvider,
					providerSlug,
					accountToken,
					accountId: entry.user,
					labelPrefix,
					seenIds,
				});
				if (built) entryLimits.push(built);
			}
		} else if (isBalanceCard(entry) && entry.balance !== undefined) {
			const parsedBalance = parseCardBalance(entry.balance);
			if (parsedBalance) {
				const baseId = [providerSlug, accountToken, "balance"].filter(Boolean).join(":");
				const status: UsageStatus =
					parsedBalance.value === undefined
						? "unknown"
						: parsedBalance.value <= 0
							? "exhausted"
							: "ok";
				entryLimits.push({
					id: uniqueLimitId(baseId, seenIds),
					label: `${labelPrefix}Balance`,
					scope: {
						provider: opts.reportProvider,
						shared: true,
						...(entry.user ? { accountId: entry.user } : {}),
					},
					amount: {
						...(parsedBalance.value !== undefined ? { remaining: parsedBalance.value } : {}),
						unit: parsedBalance.unit,
					},
					status,
					...(parsedBalance.note ? { notes: [parsedBalance.note] } : {}),
				});
			}
		}

		if (entryLimits.length > 0) {
			limits.push(...entryLimits);
			includedEntries.push(entry);
		}
	}

	if (limits.length === 0) return null;

	// Conservative timestamp: take the oldest known reading across included entries
	// so one fresh account never masks a stale account's age.
	let oldestReadMs: number | undefined;
	for (const entry of includedEntries) {
		const ts = resolveEntryTimestampMs(entry);
		if (ts !== undefined && (oldestReadMs === undefined || ts < oldestReadMs)) {
			oldestReadMs = ts;
		}
	}

	const users = [...new Set(includedEntries.map(e => e.user?.trim()).filter((u): u is string => Boolean(u)))];
	const providers = [...new Set(includedEntries.map(e => e.provider.trim()).filter(Boolean))];
	const metadata: Record<string, unknown> = {};
	// Put identity only in structured fields OMP `--redact` masks.
	if (users.length === 1) metadata.email = users[0];
	if (providers.length > 0) metadata.planType = providers.join(", ");

	return {
		provider: opts.reportProvider,
		fetchedAt: oldestReadMs ?? opts.nowMs,
		limits,
		...(Object.keys(metadata).length > 0 ? { metadata } : {}),
	};
}

const SCOPED_COLD_CACHE_WARNING =
	"Magpie returned no cached quota cards after refresh. If using a scoped API key, Magpie's unfiltered refresh only updates already-cached cards — prime quotas on the gateway (e.g. `magpie quota refresh`) or set OMP_MAGPIE_QUOTA_PROVIDERS.";
const REFRESH_DEADLINE_WARNING =
	"Magpie quota refresh exceeded caller deadline; gateway refresh may still complete in the background (retry shortly or run /magpie-quota refresh).";

export async function fetchMagpieUsageWithDiagnostics(
	opts: FetchMagpieUsageOptions,
): Promise<FetchMagpieUsageResult> {
	const nowMs = opts.nowMs ?? Date.now();
	const endpoint = resolveGatewayEndpoint({
		configuredBaseUrl: opts.configuredBaseUrl,
		envOverride: opts.config.gatewayUrl,
	});
	if (!endpoint.ok) {
		opts.logger?.warn?.(endpoint.reason);
		return { report: null, diagnostic: endpoint.reason };
	}

	const headers = resolveGatewayAuthHeaders({
		allowOmpApiKey: endpoint.allowOmpApiKey,
		ompApiKey: opts.ompApiKey,
		overrideApiKey: opts.overrideApiKey,
		envMap: opts.envMap,
	});
	const authScope = headers.Authorization ? shortHash(headers.Authorization, 16) : "anon";
	const bootstrapCooldownKey = `${endpoint.origin}\0${authScope}`;

	const initialEntries = await fetchQuotasList(
		endpoint.origin,
		headers,
		opts.config.getTimeoutMs,
		opts.fetchImpl,
		opts.signal,
	);
	if (!initialEntries) return { report: null };

	let entries = initialEntries;
	const scopedEntries = filterEntries(entries, opts.config.providerFilter);
	const normalizedFilter = opts.config.providerFilter?.map(p => p.trim()).filter(Boolean);
	const isUnfilteredEmptyBootstrap =
		scopedEntries.length === 0 && (!normalizedFilter || normalizedFilter.length === 0);

	let diagnostic: string | undefined;
	const targetsToRefresh: RefreshTarget[] = [];
	if (opts.forceRefresh || opts.config.autoRefresh) {
		const seenTargets = new Set<string>();
		const pushTarget = (target: RefreshTarget) => {
			const key = `${target.provider?.toLowerCase() ?? "*"}\0${target.user?.toLowerCase() ?? ""}`;
			if (seenTargets.has(key)) return;
			seenTargets.add(key);
			targetsToRefresh.push(target);
		};

		if (scopedEntries.length === 0 || (opts.forceRefresh && (!normalizedFilter || normalizedFilter.length === 0))) {
			if (normalizedFilter && normalizedFilter.length > 0) {
				for (const provider of normalizedFilter) {
					pushTarget({ provider });
				}
			} else {
				const cooldownMap = emptyBootstrapCooldowns.get(opts.fetchImpl);
				const lastEmptyAt = cooldownMap?.get(bootstrapCooldownKey);
				const withinCooldown =
					isUnfilteredEmptyBootstrap &&
					!opts.forceRefresh &&
					lastEmptyAt !== undefined &&
					nowMs - lastEmptyAt < MAGPIE_REFRESH_COOLDOWN_MS;
				if (withinCooldown) {
					diagnostic = SCOPED_COLD_CACHE_WARNING;
					opts.logger?.debug?.(SCOPED_COLD_CACHE_WARNING);
				} else {
					pushTarget({});
				}
			}
		} else {
			const presentProviders = new Set<string>();
			for (const entry of scopedEntries) {
				const provider = entry.provider.trim();
				if (!provider) continue;
				presentProviders.add(provider.toLowerCase());
				if (!opts.forceRefresh && !shouldRefreshEntry(entry, nowMs, opts.config.refreshMaxAgeMs)) {
					continue;
				}
				const user = entry.user?.trim() || undefined;
				pushTarget({ provider, user });
			}
			// If a provider filter names providers absent from the kept snapshot, bootstrap those too.
			if (normalizedFilter && normalizedFilter.length > 0) {
				for (const provider of normalizedFilter) {
					if (!presentProviders.has(provider.toLowerCase())) {
						pushTarget({ provider });
					}
				}
			}
		}
	}

	if (targetsToRefresh.length > 0) {
		const refreshOutcomes = await Promise.all(
			targetsToRefresh.map(target => {
				const flight = getOrStartRefreshFlight(
					endpoint.origin,
					target,
					headers,
					opts.config.refreshTimeoutMs,
					opts.fetchImpl,
				);
				return awaitFlightWithSignal(flight, opts.signal);
			}),
		);

		const anyTimedOut = refreshOutcomes.some(outcome => !outcome.ok && outcome.timedOut);
		if (anyTimedOut) {
			diagnostic = REFRESH_DEADLINE_WARNING;
			opts.logger?.warn?.(REFRESH_DEADLINE_WARNING);
		}

		const anySucceeded = refreshOutcomes.some(outcome => outcome.ok && outcome.value);
		if (anySucceeded && !opts.signal?.aborted) {
			const refreshed = await fetchQuotasList(
				endpoint.origin,
				headers,
				opts.config.getTimeoutMs,
				opts.fetchImpl,
				opts.signal,
			);
			// Only replace prior snapshot when the re-read is structurally valid.
			if (refreshed) entries = refreshed;

			// Detect scoped-key empty-cache bootstrap failure: Magpie's scoped unfiltered refresh
			// only updates CachedCards, so an empty cache remains empty and consumes the 30s slot.
			if (isUnfilteredEmptyBootstrap && filterEntries(entries, opts.config.providerFilter).length === 0) {
				let cooldownMap = emptyBootstrapCooldowns.get(opts.fetchImpl);
				if (!cooldownMap) {
					cooldownMap = new Map();
					emptyBootstrapCooldowns.set(opts.fetchImpl, cooldownMap);
				}
				cooldownMap.set(bootstrapCooldownKey, nowMs);
				diagnostic = SCOPED_COLD_CACHE_WARNING;
				opts.logger?.warn?.(SCOPED_COLD_CACHE_WARNING);
			}
		}
	}

	const report = buildUsageReport(entries, {
		reportProvider: opts.reportProvider ?? opts.config.ompProvider,
		nowMs: opts.nowMs ?? Date.now(),
		providerFilter: opts.config.providerFilter,
	});
	return { report, ...(diagnostic ? { diagnostic } : {}) };
}

export async function fetchMagpieUsage(opts: FetchMagpieUsageOptions): Promise<UsageReport | null> {
	const result = await fetchMagpieUsageWithDiagnostics(opts);
	return result.report;
}

function normalizeProfileNameSafe(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed || trimmed === "default") return undefined;
	if (
		trimmed === "." ||
		trimmed === ".." ||
		trimmed.endsWith(".") ||
		!PROFILE_NAME_RE.test(trimmed) ||
		WINDOWS_RESERVED_BASENAME_RE.test(trimmed)
	) {
		return undefined;
	}
	return trimmed;
}

/**
 * Fallback OMP agent directory resolution matching OMP's `DirResolver`
 * (`PI_CONFIG_DIR` + `OMP_PROFILE`/`PI_PROFILE` → `PI_CODING_AGENT_DIR` → `<home>/<PI_CONFIG_DIR>/agent`).
 * Prefer OMP's injected `pi.pi.getAgentDir()` at runtime.
 */
export function resolveOmpAgentDir(
	envMap: Record<string, string | undefined> = process.env,
	homeDir: string = homedir(),
): string {
	const configDirName = envMap.PI_CONFIG_DIR || ".omp";
	const rawProfile = envMap.OMP_PROFILE !== undefined ? envMap.OMP_PROFILE : envMap.PI_PROFILE;
	const profile = normalizeProfileNameSafe(rawProfile);
	if (profile) {
		return join(homeDir, configDirName, "profiles", profile, "agent");
	}
	const override = envMap.PI_CODING_AGENT_DIR?.trim();
	if (override) {
		return resolve(override);
	}
	return join(homeDir, configDirName, "agent");
}

function parseConfigContent(filePath: string, content: string): unknown {
	const bunRuntime = globalThis as unknown as {
		Bun?: {
			YAML?: { parse(input: string): unknown };
		};
	};
	if (filePath.endsWith(".json")) {
		return JSON.parse(content);
	}
	if (bunRuntime.Bun?.YAML?.parse) return bunRuntime.Bun.YAML.parse(content);
	return JSON.parse(content);
}

/**
 * Extract provider config and all configured provider IDs from OMP's parsed models config object.
 */
export function extractModelsConfigFromParsed(
	parsed: unknown,
	providerName: string,
	hasFile = true,
): EffectiveModelsConfig {
	if (!isPlainRecord(parsed) || !isPlainRecord(parsed.providers)) {
		return { provider: { hasExplicitApiKey: false }, allProviders: [], hasFile, hasProviderEntry: false };
	}
	const allProviders = Object.keys(parsed.providers);
	const providerEntry = parsed.providers[providerName];
	if (!isPlainRecord(providerEntry)) {
		return { provider: { hasExplicitApiKey: false }, allProviders, hasFile, hasProviderEntry: false };
	}
	const apiKey = typeof providerEntry.apiKey === "string" ? providerEntry.apiKey.trim() : "";
	const baseUrl = typeof providerEntry.baseUrl === "string" ? providerEntry.baseUrl.trim() : "";
	const authMode = typeof providerEntry.auth === "string" ? providerEntry.auth.trim() : "";
	return {
		provider: {
			hasExplicitApiKey: apiKey.length > 0,
			...(baseUrl ? { baseUrl } : {}),
			...(authMode ? { authMode } : {}),
		},
		allProviders,
		hasFile,
		hasProviderEntry: true,
	};
}

export function extractProviderConfigFromParsedModels(
	parsed: unknown,
	providerName: string,
): EffectiveProviderConfig {
	return extractModelsConfigFromParsed(parsed, providerName).provider;
}

/**
 * Load effective models config following OMP's `ModelsConfigFile` selection:
 * `models.yml` → `models.yaml` fallback → legacy `models.json` (never standalone `models.jsonc`).
 */
export function loadEffectiveModelsConfig(
	providerName: string,
	agentDir: string = resolveOmpAgentDir(),
): EffectiveModelsConfig {
	const candidates = ["models.yml", "models.yaml", "models.json"];
	for (const filename of candidates) {
		const filePath = join(agentDir, filename);
		if (!existsSync(filePath)) continue;
		try {
			const raw = readFileSync(filePath, "utf8");
			const parsed = parseConfigContent(filePath, raw);
			return extractModelsConfigFromParsed(parsed, providerName, true);
		} catch {
			return { provider: { hasExplicitApiKey: false }, allProviders: [], hasFile: true, hasProviderEntry: false };
		}
	}
	return { provider: { hasExplicitApiKey: false }, allProviders: [], hasFile: false, hasProviderEntry: false };
}
export function loadEffectiveProviderConfig(
	providerName: string,
	agentDir: string = resolveOmpAgentDir(),
): EffectiveProviderConfig {
	return loadEffectiveModelsConfig(providerName, agentDir).provider;
}

export function formatUsageSummary(report: UsageReport, nowMs: number = Date.now()): string {
	const lines: string[] = [];
	const meta = report.metadata ?? {};
	const headerParts = [report.provider];
	if (typeof meta.email === "string" && meta.email) headerParts.push(meta.email);
	if (typeof meta.planType === "string" && meta.planType) headerParts.push(`plan: ${meta.planType}`);
	lines.push(headerParts.join(" · "));

	for (const limit of report.limits) {
		const status = limit.status ?? "unknown";
		let amountText: string;
		if (limit.amount.unit === "percent" && limit.amount.used !== undefined) {
			amountText = `${limit.amount.used.toFixed(1)}% used`;
		} else if (
			limit.amount.unit === "usd" &&
			limit.amount.remaining !== undefined &&
			limit.amount.limit === undefined
		) {
			amountText = `$${limit.amount.remaining.toFixed(2)} left`;
		} else if (limit.amount.unit === "unknown" && limit.notes && limit.notes.length > 0) {
			amountText =
				limit.amount.usedFraction !== undefined
					? `${limit.notes[0]} (${(limit.amount.usedFraction * 100).toFixed(1)}% used)`
					: limit.notes[0];
		} else if (limit.amount.used !== undefined && limit.amount.limit !== undefined) {
			const unitLabel = limit.amount.unit === "usd" ? "" : ` ${limit.amount.unit}`;
			const usedStr =
				limit.amount.unit === "usd" ? `$${limit.amount.used.toFixed(2)}` : String(limit.amount.used);
			const limitStr =
				limit.amount.unit === "usd" ? `$${limit.amount.limit.toFixed(2)}` : String(limit.amount.limit);
			amountText = `${usedStr} / ${limitStr}${unitLabel}`;
		} else if (limit.amount.remaining !== undefined) {
			amountText = `${limit.amount.remaining} ${limit.amount.unit} left`;
		} else {
			amountText = "n/a";
		}

		const resetInMs =
			limit.window?.resetsAt !== undefined ? Math.max(0, limit.window.resetsAt - nowMs) : undefined;
		const resetSuffix = resetInMs !== undefined ? ` · resets in ${formatShortDuration(resetInMs)}` : "";
		lines.push(`  ${limit.label}: ${amountText} (${status})${resetSuffix}`);
	}

	return lines.join("\n");
}

function formatShortDuration(ms: number): string {
	const totalMinutes = Math.max(0, Math.round(ms / MIN_MS));
	const days = Math.floor(totalMinutes / (60 * 24));
	const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
	const mins = totalMinutes % 60;
	if (days > 0) return `${days}d${hours}h`;
	if (hours > 0) return `${hours}h${mins}m`;
	return `${mins}m`;
}
