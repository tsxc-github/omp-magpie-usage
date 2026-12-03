import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface MagpieQuotaWindow {
	name: string;
	used?: number;
	remaining?: number;
	resetsAt?: string;
	pool?: string;
	aside?: string;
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
	kind?: string;
	readAt?: string;
	asOf?: string;
	readDeferred?: boolean;
	readWhenAsked?: boolean;
	balance?: number;
	windows?: MagpieQuotaWindow[];
	error?: string;
}

export type UsageStatus = "ok" | "warning" | "exhausted" | "unknown";
export type UsageUnit = "percent" | "usd" | "credits" | "tokens" | "requests" | "minutes" | "bytes" | "unknown";

export interface UsageLimit {
	id: string;
	label: string;
	scope: {
		shared?: boolean;
		windowId?: string;
		accountId?: string;
		tier?: string;
	};
	window?: {
		id: string;
		label: string;
		durationMs?: number;
		resetsAt?: number;
		resetInMs?: number;
	};
	amount: {
		used?: number;
		remaining?: number;
		limit?: number;
		usedFraction?: number;
		remainingFraction?: number;
		unit: UsageUnit;
	};
	status?: UsageStatus;
}

export interface UsageReport {
	provider: string;
	fetchedAt: number;
	limits: UsageLimit[];
	metadata?: Record<string, unknown>;
}

export interface MagpieUsageConfig {
	ompProvider: string;
	usageProvider: string;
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

export interface FetchMagpieUsageOptions {
	/** Provider ID written into the returned UsageReport (matches registered OMP usage provider). */
	reportProvider?: string;
	/** Provider baseUrl configured in OMP (from ModelRegistry or models.yml). */
	configuredBaseUrl?: string;
	/** Credential resolved by OMP for `configuredBaseUrl` (never sent to a different override gateway). */
	ompApiKey?: string;
	/** Explicit credential for an override gateway (e.g. MAGPIE_API_KEY env var). */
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

export const DEFAULT_GATEWAY_ORIGIN = "http://127.0.0.1:3425";
export const DEFAULT_REFRESH_MAX_AGE_MS = 4 * 60 * 1000;
export const DEFAULT_GET_TIMEOUT_MS = 5_000;
export const DEFAULT_REFRESH_TIMEOUT_MS = 25_000;
export const SENTINEL_API_KEY_ENV = "MAGPIE_API_KEY";
export const OMP_NO_AUTH_SENTINEL = "N/A";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MIN_MS = 60_000;

const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const BARE_IPV6_HOST_RE = /^\[[0-9a-fA-F:]+\](?::\d{1,5})?(?:\/.*)?$/;
const BARE_HOST_PORT_RE = /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*(?::\d{1,5})?(?:\/.*)?$/;
const PROFILE_NAME_RE = /^[a-zA-Z0-9._-]+$/;
const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i;

interface RefreshFlight {
	promise: Promise<boolean>;
	waiters: number;
	cancel: () => void;
}

const inFlightRefreshes = new WeakMap<typeof fetch, Map<string, RefreshFlight>>();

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
	| { ok: true; origin: string; isOverrideGateway: boolean }
	| { ok: false; reason: string };

/**
 * Resolve the effective Magpie gateway origin and track whether it differs from
 * OMP's configured provider gateway so OMP credentials are never sent to a different host.
 * Fails closed when an explicitly provided URL is invalid.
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
			return { ok: false, reason: `Invalid OMP_MAGPIE_URL: ${envRaw}` };
		}
		const configuredOrigin = cfgRaw ? parseHttpOrigin(cfgRaw) : null;
		const isOverrideGateway = !configuredOrigin || overrideOrigin !== configuredOrigin;
		return { ok: true, origin: overrideOrigin, isOverrideGateway };
	}

	if (cfgRaw) {
		const configuredOrigin = parseHttpOrigin(cfgRaw);
		if (!configuredOrigin) {
			return { ok: false, reason: `Invalid provider baseUrl: ${cfgRaw}` };
		}
		return { ok: true, origin: configuredOrigin, isOverrideGateway: false };
	}

	return { ok: true, origin: DEFAULT_GATEWAY_ORIGIN, isOverrideGateway: false };
}

/**
 * Compute a deterministic positive 32-bit integer `cacheVersion` incorporating the
 * effective quota gateway and normalized provider filter so OMP's SQLite usage cache
 * never serves stale reports across `OMP_MAGPIE_URL` or `OMP_MAGPIE_QUOTA_PROVIDERS` changes.
 */
export function computeCacheVersion(opts: {
	configuredBaseUrl?: string;
	envOverride?: string;
	providerFilter?: string[];
}): number {
	const envRaw = opts.envOverride?.trim();
	const cfgRaw = opts.configuredBaseUrl?.trim();
	let endpointKey: string;
	if (envRaw) {
		const parsed = parseHttpOrigin(envRaw);
		endpointKey = parsed ? `override:${parsed}` : `override-invalid:${envRaw}`;
	} else if (cfgRaw) {
		const parsed = parseHttpOrigin(cfgRaw);
		endpointKey = parsed ? `configured:${parsed}` : `configured-invalid:${cfgRaw}`;
	} else {
		endpointKey = `default:${DEFAULT_GATEWAY_ORIGIN}`;
	}

	const filterKey = opts.providerFilter?.length
		? [...new Set(opts.providerFilter.map(s => s.trim().toLowerCase()).filter(Boolean))].sort().join(",")
		: "*";

	const digest = createHash("sha256").update(`magpie-quota-v2\0${endpointKey}\0${filterKey}`).digest();
	return (digest.readUInt32BE(0) % 0x7fff_fffe) + 1;
}

export interface ParsedWindowMeta {
	pool?: string;
	windowId: string;
	windowLabel: string;
	durationMs?: number;
	displayLabel: string;
}

function slugify(value: string): string {
	return (
		value
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "") || "default"
	);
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

export function shouldRefreshEntry(entry: MagpieQuotaEntry, nowMs: number, maxAgeMs: number): boolean {
	if (entry.readDeferred === true || isUnreadError(entry.error)) return true;

	const hasWindows = Array.isArray(entry.windows) && entry.windows.length > 0;
	if (!hasWindows) {
		if (entry.error) return false;
		// Balance-only cards legitimately carry no quota windows; only refresh them when stale.
		const ts = resolveEntryTimestampMs(entry);
		if (isBalanceCard(entry)) {
			return ts !== undefined && nowMs - ts >= maxAgeMs;
		}
		if (ts === undefined) return true;
		return nowMs - ts >= maxAgeMs;
	}

	const ts = resolveEntryTimestampMs(entry);
	if (ts === undefined) return false;
	return nowMs - ts >= maxAgeMs;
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
	isOverrideGateway: boolean;
	ompApiKey?: string;
	overrideApiKey?: string;
	envMap?: Record<string, string | undefined>;
}): Record<string, string> {
	const envMap = opts.envMap ?? process.env;
	let token: string | undefined;
	if (opts.isOverrideGateway) {
		// Never forward OMP's credential for gateway A to override gateway B.
		token = normalizeExplicitKey(opts.overrideApiKey ?? envMap[SENTINEL_API_KEY_ENV], envMap);
	} else {
		token =
			normalizeExplicitKey(opts.ompApiKey, envMap) ??
			normalizeExplicitKey(opts.overrideApiKey, envMap);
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
		pool: typeof raw.pool === "string" ? raw.pool : undefined,
		aside: typeof raw.aside === "string" ? raw.aside : undefined,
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
 * Returns `null` for malformed envelopes or structurally invalid entries so a
 * corrupt response never replaces a valid cached snapshot.
 */
export function parseQuotasPayload(payload: unknown): MagpieQuotaEntry[] | null {
	if (!isPlainRecord(payload) || !Array.isArray(payload.data)) return null;
	const entries: MagpieQuotaEntry[] = [];
	for (const item of payload.data) {
		if (!isPlainRecord(item)) return null;
		if (typeof item.provider !== "string" || !item.provider.trim()) return null;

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

		entries.push({
			provider: item.provider.trim(),
			user: typeof item.user === "string" && item.user.trim() ? item.user.trim() : undefined,
			kind: typeof item.kind === "string" ? item.kind : undefined,
			readAt: typeof item.readAt === "string" ? item.readAt : undefined,
			asOf: typeof item.asOf === "string" ? item.asOf : undefined,
			readDeferred: typeof item.readDeferred === "boolean" ? item.readDeferred : undefined,
			readWhenAsked: typeof item.readWhenAsked === "boolean" ? item.readWhenAsked : undefined,
			balance: typeof item.balance === "number" ? item.balance : undefined,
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

async function awaitFlightWithSignal(
	flight: RefreshFlight,
	signal?: AbortSignal,
): Promise<{ ok: true; value: boolean } | { ok: false }> {
	flight.waiters += 1;
	let released = false;
	const release = (aborted: boolean) => {
		if (released) return;
		released = true;
		flight.waiters = Math.max(0, flight.waiters - 1);
		if (aborted && flight.waiters === 0) {
			flight.cancel();
		}
	};

	if (!signal) {
		try {
			return { ok: true, value: await flight.promise };
		} finally {
			release(false);
		}
	}

	if (signal.aborted) {
		release(true);
		return { ok: false };
	}

	const { promise: abortPromise, resolve } = Promise.withResolvers<{ ok: false }>();
	const onAbort = () => {
		release(true);
		resolve({ ok: false });
	};
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		const outcome = await Promise.race([
			flight.promise.then(value => ({ ok: true as const, value })),
			abortPromise,
		]);
		release(!outcome.ok);
		return outcome;
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

interface RefreshTarget {
	provider: string;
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
	const key = `${origin}\0${target.provider}\0${target.user ?? ""}\0${authScope}`;
	const existing = perFetch.get(key);
	if (existing) return existing;

	const timed = createTimedSignal(timeoutMs);
	const url = new URL(`${origin}/v1/magpie/quotas/refresh`);
	url.searchParams.set("provider", target.provider);
	if (target.user) {
		url.searchParams.set("user", target.user);
	}

	const flight: RefreshFlight = {
		promise: Promise.resolve(false),
		waiters: 0,
		cancel: timed.abort,
	};

	// Install the flight in the map BEFORE invoking `fetchImpl` (via deferred microtask)
	// so even a synchronous throw from `fetchImpl` cleans up cleanly in `finally`.
	perFetch.set(key, flight);
	flight.promise = Promise.resolve()
		.then(async () => {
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
	if (normalized === "$" || normalized === "usd" || normalized === "dollars") return "usd";
	if (normalized === "credit" || normalized === "credits") return "credits";
	if (normalized === "token" || normalized === "tokens") return "tokens";
	if (normalized === "request" || normalized === "requests" || normalized === "req" || normalized === "reqs") {
		return "requests";
	}
	if (normalized === "m" || normalized === "min" || normalized === "mins" || normalized === "minute" || normalized === "minutes") {
		return "minutes";
	}
	if (normalized === "b" || normalized === "byte" || normalized === "bytes") return "bytes";
	return "unknown";
}

function isPercentageUnit(rawUnit?: string): boolean {
	const normalized = rawUnit?.trim().toLowerCase();
	return !normalized || normalized === "%" || normalized === "percent";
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
		providerSlug: string;
		accountToken?: string;
		accountId?: string;
		labelPrefix: string;
		nowMs: number;
		seenIds: Set<string>;
	},
): UsageLimit | null {
	if (win.text === true || win.unlimited === true) return null;

	const meta = parseWindowMeta(win.name, win.pool);
	const resetsAt = parseTimestampMs(win.resetsAt);
	const resetInMs = resetsAt !== undefined ? Math.max(0, resetsAt - opts.nowMs) : undefined;
	const poolSlug = meta.pool ? slugify(meta.pool) : undefined;
	const baseId = [opts.providerSlug, opts.accountToken, poolSlug, meta.windowId].filter(Boolean).join(":");
	const scope = {
		shared: true,
		windowId: meta.windowId,
		...(opts.accountId ? { accountId: opts.accountId } : {}),
	};
	const windowObj = {
		id: meta.windowId,
		label: meta.windowLabel,
		...(meta.durationMs !== undefined ? { durationMs: meta.durationMs } : {}),
		...(resetsAt !== undefined ? { resetsAt, resetInMs } : {}),
	};

	// Wallet balance window: report real remaining balance, never as a 0% usage bar.
	if (typeof win.balance === "number" && Number.isFinite(win.balance)) {
		const unit = mapMagpieUnit(win.unit ?? "usd");
		if (unit === "percent" || unit === "unknown") return null;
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
		};
	}

	// Non-percentage metered window with explicit amount/limit.
	if (!isPercentageUnit(win.unit)) {
		const unit = mapMagpieUnit(win.unit);
		if (
			unit !== "unknown" &&
			typeof win.amount === "number" &&
			Number.isFinite(win.amount) &&
			typeof win.limit === "number" &&
			Number.isFinite(win.limit) &&
			win.limit > 0
		) {
			const used = Math.max(0, win.amount);
			const remaining = Math.max(0, win.limit - used);
			const usedFraction = Math.max(0, Math.min(1, used / win.limit));
			const remainingFraction = Math.max(0, Math.min(1, 1 - usedFraction));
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
			};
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

export function buildUsageReport(
	rawEntries: MagpieQuotaEntry[],
	opts: { reportProvider: string; nowMs: number; providerFilter?: string[] },
): UsageReport | null {
	const scopedEntries = filterEntries(rawEntries, opts.providerFilter);
	if (scopedEntries.length === 0) return null;

	// Count accounts per provider to determine whether non-identifying ordinals (#1, #2) are needed.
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
		// Opaque, non-identifying token for multi-entry IDs so `--redact` cannot leak emails via limit.id.
		const accountToken = multiEntry
			? `acct-${shortHash(`${entry.provider}\0${entry.user ?? ""}\0${ordinal}`, 8)}`
			: undefined;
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
					providerSlug,
					accountToken,
					accountId: entry.user,
					labelPrefix,
					nowMs: opts.nowMs,
					seenIds,
				});
				if (built) entryLimits.push(built);
			}
		} else if (isBalanceCard(entry) && typeof entry.balance === "number" && Number.isFinite(entry.balance)) {
			const baseId = [providerSlug, accountToken, "balance"].filter(Boolean).join(":");
			entryLimits.push({
				id: uniqueLimitId(baseId, seenIds),
				label: `${labelPrefix}Balance`,
				scope: {
					shared: true,
					...(entry.user ? { accountId: entry.user } : {}),
				},
				amount: {
					remaining: entry.balance,
					unit: "usd",
				},
				status: entry.balance <= 0 ? "exhausted" : "ok",
			});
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

export async function fetchMagpieUsage(opts: FetchMagpieUsageOptions): Promise<UsageReport | null> {
	const nowMs = opts.nowMs ?? Date.now();
	const endpoint = resolveGatewayEndpoint({
		configuredBaseUrl: opts.configuredBaseUrl,
		envOverride: opts.config.gatewayUrl,
	});
	if (!endpoint.ok) {
		opts.logger?.warn?.(endpoint.reason);
		return null;
	}

	const headers = resolveGatewayAuthHeaders({
		isOverrideGateway: endpoint.isOverrideGateway,
		ompApiKey: opts.ompApiKey,
		overrideApiKey: opts.overrideApiKey,
		envMap: opts.envMap,
	});

	const initialEntries = await fetchQuotasList(
		endpoint.origin,
		headers,
		opts.config.getTimeoutMs,
		opts.fetchImpl,
		opts.signal,
	);
	if (!initialEntries) return null;

	let entries = initialEntries;
	const scopedEntries = filterEntries(entries, opts.config.providerFilter);

	const targetsToRefresh: RefreshTarget[] = [];
	if (opts.forceRefresh || opts.config.autoRefresh) {
		const seenTargets = new Set<string>();
		for (const entry of scopedEntries) {
			if (!opts.forceRefresh && !shouldRefreshEntry(entry, nowMs, opts.config.refreshMaxAgeMs)) {
				continue;
			}
			const provider = entry.provider.trim();
			if (!provider) continue;
			const user = entry.user?.trim() || undefined;
			const targetKey = `${provider}\0${user ?? ""}`;
			if (seenTargets.has(targetKey)) continue;
			seenTargets.add(targetKey);
			targetsToRefresh.push({ provider, user });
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
		}
	}

	return buildUsageReport(entries, {
		reportProvider: opts.reportProvider ?? opts.config.ompProvider,
		nowMs: opts.nowMs ?? Date.now(),
		providerFilter: opts.config.providerFilter,
	});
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
 * Resolve OMP's effective agent directory matching OMP's `DirResolver`:
 * `OMP_PROFILE` / `PI_PROFILE` → `~/.omp/profiles/<name>/agent`,
 * else `PI_CODING_AGENT_DIR`, else `~/.omp/agent`.
 */
export function resolveOmpAgentDir(
	envMap: Record<string, string | undefined> = process.env,
	homeDir: string = homedir(),
): string {
	const rawProfile = envMap.OMP_PROFILE !== undefined ? envMap.OMP_PROFILE : envMap.PI_PROFILE;
	const profile = normalizeProfileNameSafe(rawProfile);
	if (profile) {
		return join(homeDir, ".omp", "profiles", profile, "agent");
	}
	const override = envMap.PI_CODING_AGENT_DIR?.trim();
	if (override) {
		return resolve(override);
	}
	return join(homeDir, ".omp", "agent");
}

function parseConfigContent(filePath: string, content: string): unknown {
	const bunRuntime = globalThis as unknown as {
		Bun?: {
			YAML?: { parse(input: string): unknown };
			JSONC?: { parse(input: string): unknown };
		};
	};
	if (filePath.endsWith(".json") || filePath.endsWith(".jsonc")) {
		if (bunRuntime.Bun?.JSONC?.parse) return bunRuntime.Bun.JSONC.parse(content);
		return JSON.parse(content);
	}
	if (bunRuntime.Bun?.YAML?.parse) return bunRuntime.Bun.YAML.parse(content);
	return JSON.parse(content);
}

/**
 * Extract provider config from OMP's parsed models config object (`models.yml`, `models.yaml`,
 * `models.json`, or `models.jsonc`).
 */
export function extractProviderConfigFromParsedModels(
	parsed: unknown,
	providerName: string,
): EffectiveProviderConfig {
	if (!isPlainRecord(parsed) || !isPlainRecord(parsed.providers)) {
		return { hasExplicitApiKey: false };
	}
	const providerEntry = parsed.providers[providerName];
	if (!isPlainRecord(providerEntry)) {
		return { hasExplicitApiKey: false };
	}
	const apiKey = typeof providerEntry.apiKey === "string" ? providerEntry.apiKey.trim() : "";
	const baseUrl = typeof providerEntry.baseUrl === "string" ? providerEntry.baseUrl.trim() : "";
	const authMode = typeof providerEntry.auth === "string" ? providerEntry.auth.trim() : "";
	return {
		hasExplicitApiKey: apiKey.length > 0,
		...(baseUrl ? { baseUrl } : {}),
		...(authMode ? { authMode } : {}),
	};
}

/**
 * Load effective provider settings from OMP's models config following OMP's `ConfigFile`
 * precedence (`models.yml` → `models.yaml` → `models.json` → `models.jsonc`).
 */
export function loadEffectiveProviderConfig(
	providerName: string,
	agentDir: string = resolveOmpAgentDir(),
): EffectiveProviderConfig {
	const candidates = ["models.yml", "models.yaml", "models.json", "models.jsonc"];
	for (const filename of candidates) {
		const filePath = join(agentDir, filename);
		if (!existsSync(filePath)) continue;
		try {
			const raw = readFileSync(filePath, "utf8");
			const parsed = parseConfigContent(filePath, raw);
			return extractProviderConfigFromParsedModels(parsed, providerName);
		} catch {
			return { hasExplicitApiKey: false };
		}
	}
	return { hasExplicitApiKey: false };
}

export function formatUsageSummary(report: UsageReport): string {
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
		} else if (limit.amount.unit === "usd" && limit.amount.remaining !== undefined && limit.amount.limit === undefined) {
			amountText = `$${limit.amount.remaining.toFixed(2)} left`;
		} else if (limit.amount.used !== undefined && limit.amount.limit !== undefined) {
			const unitLabel = limit.amount.unit === "usd" ? "" : ` ${limit.amount.unit}`;
			const usedStr = limit.amount.unit === "usd" ? `$${limit.amount.used.toFixed(2)}` : String(limit.amount.used);
			const limitStr =
				limit.amount.unit === "usd" ? `$${limit.amount.limit.toFixed(2)}` : String(limit.amount.limit);
			amountText = `${usedStr} / ${limitStr}${unitLabel}`;
		} else if (limit.amount.remaining !== undefined) {
			amountText = `${limit.amount.remaining} ${limit.amount.unit} left`;
		} else {
			amountText = "n/a";
		}

		const resetSuffix =
			limit.window?.resetInMs !== undefined
				? ` · resets in ${formatShortDuration(limit.window.resetInMs)}`
				: "";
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
