import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import magpieUsageExtension, { loadConfig } from "../src/index.ts";
import {
	DEFAULT_GATEWAY_ORIGIN,
	type MagpieQuotaEntry,
	type MagpieUsageConfig,
	OMP_NO_AUTH_SENTINEL,
	buildUsageReport,
	computeCacheVersion,
	deriveStatus,
	fetchMagpieUsage,
	fetchMagpieUsageWithDiagnostics,
	formatUsageSummary,
	isUsageProviderIdAvailable,
	loadEffectiveModelsConfig,
	loadEffectiveProviderConfig,
	parseCardBalance,
	parseHttpOrigin,
	parseQuotasPayload,
	parseWindowMeta,
	resolveGatewayAuthHeaders,
	resolveGatewayEndpoint,
	resolveOmpAgentDir,
	sanitizeUnitToken,
	shouldRefreshEntry,
} from "../src/magpie.ts";

const BASE_CONFIG: MagpieUsageConfig = {
	ompProvider: "magpie",
	usageProvider: "magpie-usage",
	autoRefresh: true,
	refreshMaxAgeMs: 240_000,
	getTimeoutMs: 5_000,
	refreshTimeoutMs: 10_000,
};

function makeJsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

describe("parseHttpOrigin & resolveGatewayEndpoint", () => {
	test("parses http(s), bare host:port, DNS hostnames, and bracketed IPv6", () => {
		expect(parseHttpOrigin("http://127.0.0.1:3425/v1")).toBe("http://127.0.0.1:3425");
		expect(parseHttpOrigin("https://gw.example.com/proxy/v1/")).toBe("https://gw.example.com/proxy");
		expect(parseHttpOrigin("127.0.0.1:3425/v1")).toBe("http://127.0.0.1:3425");
		expect(parseHttpOrigin("magpie.lan:3425/v1")).toBe("http://magpie.lan:3425");
		expect(parseHttpOrigin("[::1]:3425/v1")).toBe("http://[::1]:3425");
		expect(parseHttpOrigin("ftp://127.0.0.1:3425")).toBeNull();
		expect(parseHttpOrigin("javascript:alert(1)")).toBeNull();
		expect(parseHttpOrigin("not a valid url")).toBeNull();
	});

	test("fails closed on invalid URLs without leaking raw URL or embedded credentials", () => {
		const secretOverride = resolveGatewayEndpoint({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			envOverride: "ftp://admin:super-secret-pass@bad.example/v1",
		});
		expect(secretOverride.ok).toBe(false);
		if (!secretOverride.ok) {
			expect(secretOverride.reason).toContain("OMP_MAGPIE_URL");
			expect(secretOverride.reason).not.toContain("super-secret-pass");
			expect(secretOverride.reason).not.toContain("bad.example");
		}

		const badConfigured = resolveGatewayEndpoint({
			configuredBaseUrl: "http://user:top-secret@bad host:3425/v1",
		});
		expect(badConfigured.ok).toBe(false);
		if (!badConfigured.ok) {
			expect(badConfigured.reason).toContain("provider baseUrl");
			expect(badConfigured.reason).not.toContain("top-secret");
		}
	});

	test("never forwards OMP credentials to override gateway or unverified loopback fallback", () => {
		const differentOverride = resolveGatewayEndpoint({
			configuredBaseUrl: "http://gateway-a:3425/v1",
			envOverride: "http://gateway-b:3425/v1",
		});
		expect(differentOverride).toEqual({
			ok: true,
			origin: "http://gateway-b:3425",
			source: "override",
			allowOmpApiKey: false,
		});

		const sameOverride = resolveGatewayEndpoint({
			configuredBaseUrl: "http://gateway-a:3425/v1",
			envOverride: "http://gateway-a:3425",
		});
		expect(sameOverride).toEqual({
			ok: true,
			origin: "http://gateway-a:3425",
			source: "configured",
			allowOmpApiKey: true,
		});

		const unverifiedLoopback = resolveGatewayEndpoint({});
		expect(unverifiedLoopback).toEqual({
			ok: true,
			origin: DEFAULT_GATEWAY_ORIGIN,
			source: "default",
			allowOmpApiKey: false,
		});

		// Stored OMP key MUST NOT be sent to unverified loopback or mismatched override
		expect(
			resolveGatewayAuthHeaders({
				allowOmpApiKey: false,
				ompApiKey: "secret-omp-key",
				envMap: {},
			}),
		).toEqual({});

		expect(
			resolveGatewayAuthHeaders({
				allowOmpApiKey: false,
				ompApiKey: "secret-omp-key",
				overrideApiKey: "explicit-magpie-key",
				envMap: {},
			}),
		).toEqual({ Authorization: "Bearer explicit-magpie-key" });

		// Verified matching gateway forwards OMP key and strips kNoAuth ("N/A")
		expect(
			resolveGatewayAuthHeaders({
				allowOmpApiKey: true,
				ompApiKey: "secret-omp-key",
				envMap: {},
			}),
		).toEqual({ Authorization: "Bearer secret-omp-key" });

		expect(
			resolveGatewayAuthHeaders({
				allowOmpApiKey: true,
				ompApiKey: OMP_NO_AUTH_SENTINEL,
				envMap: {},
			}),
		).toEqual({});
	});
});

describe("computeCacheVersion", () => {
	test("scopes cache to gateway, filter, and actual bearer when OMP credential is not sent", () => {
		// Override gateway: changing or unsetting MAGPIE_API_KEY MUST change cacheVersion
		const broad = computeCacheVersion({
			configuredBaseUrl: "http://gateway-a:3425/v1",
			envOverride: "http://gateway-b:3425/v1",
			usesOmpCredential: true,
			overrideApiKey: "broad-key",
			envMap: {},
		});
		const scoped = computeCacheVersion({
			configuredBaseUrl: "http://gateway-a:3425/v1",
			envOverride: "http://gateway-b:3425/v1",
			usesOmpCredential: true,
			overrideApiKey: "scoped-key",
			envMap: {},
		});
		const unset = computeCacheVersion({
			configuredBaseUrl: "http://gateway-a:3425/v1",
			envOverride: "http://gateway-b:3425/v1",
			usesOmpCredential: true,
			envMap: {},
		});
		expect(broad).toBeGreaterThan(0);
		expect(broad).not.toBe(scoped);
		expect(scoped).not.toBe(unset);
		expect(broad).not.toBe(unset);

		// Unverified loopback default also keys by MAGPIE_API_KEY
		const loopbackWithKey = computeCacheVersion({
			usesOmpCredential: true,
			overrideApiKey: "loopback-key",
			envMap: {},
		});
		const loopbackAnon = computeCacheVersion({
			usesOmpCredential: true,
			envMap: {},
		});
		expect(loopbackWithKey).not.toBe(loopbackAnon);

		// Keyless alias on configured gateway also keys by MAGPIE_API_KEY
		const aliasWithKey = computeCacheVersion({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			usesOmpCredential: false,
			overrideApiKey: "scoped-key",
			envMap: {},
		});
		const aliasAnon = computeCacheVersion({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			usesOmpCredential: false,
			envMap: {},
		});
		expect(aliasWithKey).not.toBe(aliasAnon);

		// Provider filter order/case normalization produces same version; different filter changes it
		const filterA = computeCacheVersion({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			providerFilter: ["codex", "agy-cli"],
			usesOmpCredential: true,
		});
		const filterB = computeCacheVersion({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			providerFilter: ["AGY-CLI", "codex"],
			usesOmpCredential: true,
		});
		const filterAll = computeCacheVersion({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			usesOmpCredential: true,
		});
		expect(filterA).toBe(filterB);
		expect(filterA).not.toBe(filterAll);
	});
});

describe("parseWindowMeta & deriveStatus", () => {
	test("parses pool and duration formats cleanly", () => {
		expect(parseWindowMeta("Gemini · 7 days")).toEqual({
			pool: "Gemini",
			windowId: "7d",
			windowLabel: "7 days",
			durationMs: 7 * 86_400_000,
			displayLabel: "Gemini 7 days",
		});
		expect(parseWindowMeta("Claude & GPT · 5 hours")).toEqual({
			pool: "Claude & GPT",
			windowId: "5h",
			windowLabel: "5 hours",
			durationMs: 5 * 3_600_000,
			displayLabel: "Claude & GPT 5 hours",
		});
		expect(parseWindowMeta("weekly")).toMatchObject({ windowId: "7d", windowLabel: "7 days" });
	});

	test("uses pre-rounding usedPercent thresholds", () => {
		expect(deriveStatus(99.96)).toBe("warning");
		expect(deriveStatus(100)).toBe("exhausted");
		expect(deriveStatus(80)).toBe("warning");
		expect(deriveStatus(79.99)).toBe("ok");
		expect(deriveStatus(-1)).toBe("unknown");
	});
});

describe("parseQuotasPayload & scope preservation", () => {
	test("rejects malformed envelopes, non-string user/from, and invalid windows", () => {
		expect(parseQuotasPayload(null)).toBeNull();
		expect(parseQuotasPayload({ data: "bad" })).toBeNull();
		expect(parseQuotasPayload({ data: [{ provider: "" }] })).toBeNull();
		// Non-string user MUST be rejected rather than silently stripped (which would broaden POST)
		expect(parseQuotasPayload({ data: [{ provider: "agy-cli", user: 12345 }] })).toBeNull();
		expect(parseQuotasPayload({ data: [{ provider: "agy-cli", user: { email: "a@b.com" } }] })).toBeNull();
		expect(parseQuotasPayload({ data: [{ provider: "agy-cli", from: 42 }] })).toBeNull();
		expect(parseQuotasPayload({ data: [{ provider: "agy-cli", windows: [{ name: "" }] }] })).toBeNull();
	});

	test("accepts valid cards including string wallet balances", () => {
		const parsed = parseQuotasPayload({
			data: [
				{
					provider: "deepseek",
					user: "alice@example.com",
					kind: "balance",
					balance: "¥12.00",
					readAt: "2026-12-03T10:00:00Z",
				},
			],
		});
		expect(parsed).toHaveLength(1);
		expect(parsed?.[0]?.balance).toBe("¥12.00");
		expect(parsed?.[0]?.user).toBe("alice@example.com");
	});
});

describe("parseCardBalance, wallet balances, and metered windows", () => {
	test("parses USD, known OMP units, and synthesizes sanitized notes without forwarding raw gateway text", () => {
		expect(parseCardBalance("$12.34")).toEqual({ value: 12.34, unit: "usd" });
		expect(parseCardBalance("-$5.00")).toEqual({ value: -5, unit: "usd" });
		expect(parseCardBalance("500 credits left")).toEqual({ value: 500, unit: "credits" });
		expect(parseCardBalance("¥12.00")).toEqual({ value: 12, unit: "unknown", note: "¥12.00 left" });
		expect(parseCardBalance("¥0.00")).toEqual({ value: 0, unit: "unknown", note: "¥0.00 left" });
		expect(parseCardBalance("6,291 points left")).toEqual({
			value: 6291,
			unit: "unknown",
			note: "6,291 points left",
		});
		expect(parseCardBalance("100积分")).toEqual({ value: 100, unit: "unknown", note: "100 积分 left" });

		// Raw gateway emails, prose, and ANSI terminal escapes MUST NEVER reach limit.notes
		expect(parseCardBalance("¥12.00 (alice@example.com)\x1b[31m")).toEqual({
			value: 12,
			unit: "unknown",
			note: "¥12.00 left",
		});
		expect(parseCardBalance("alice@example.com has no credits")).toBeNull();
		expect(sanitizeUnitToken("积分")).toBe("积分");
		expect(sanitizeUnitToken("bob@example.com")).toBeUndefined();
		expect(sanitizeUnitToken("\x1b[2Jpts")).toBeUndefined();
	});
	test("renders card string balances, custom-unit balance windows, and newly reset metered windows", () => {
		const entries: MagpieQuotaEntry[] = [
			{
				provider: "deepseek",
				user: "cn@example.com",
				kind: "balance",
				balance: "¥12.00",
				readAt: "2026-12-03T10:00:00Z",
			},
			{
				provider: "qwen",
				user: "wallet@example.com",
				kind: "subscription",
				readAt: "2026-12-03T10:00:00Z",
				windows: [
					{ name: "Wallet", balance: 420, unit: "积分" },
					// Newly reset metered window: Go omitempty drops amount=0
					{ name: "Monthly spend", limit: 50, used: 0, remaining: 100, unit: "usd" },
					// Newly reset custom-unit metered window
					{ name: "Bonus pool", limit: 1000, used: 0, remaining: 100, unit: "积分" },
					// Missing amount with non-zero usage must NOT fabricate 0
					{ name: "Incomplete", limit: 50, used: 50, remaining: 50, unit: "usd" },
					// Text/unlimited informational rows must be skipped
					{ name: "Plan info", text: true, display: "Pro" },
					{ name: "Unlimited", unlimited: true },
				],
			},
		];

		const report = buildUsageReport(entries, {
			reportProvider: "magpie",
			nowMs: Date.parse("2026-12-03T10:01:00Z"),
		});
		expect(report).not.toBeNull();
		expect(report?.limits).toHaveLength(4);

		// Every limit MUST carry required scope.provider matching reportProvider
		for (const limit of report!.limits) {
			expect(limit.scope.provider).toBe("magpie");
			if (limit.window) {
				expect("resetInMs" in limit.window).toBe(false);
			}
		}

		const cnyCard = report!.limits[0]!;
		expect(cnyCard.amount).toEqual({ remaining: 12, unit: "unknown" });
		expect(cnyCard.notes).toEqual(["¥12.00 left"]);
		expect(cnyCard.status).toBe("ok");

		const pointsWin = report!.limits[1]!;
		expect(pointsWin.amount).toEqual({ remaining: 420, unit: "unknown" });
		expect(pointsWin.notes).toEqual(["420 积分 left"]);
		expect(pointsWin.status).toBe("ok");
		const resetUsdWin = report!.limits[2]!;
		expect(resetUsdWin.amount).toEqual({
			used: 0,
			remaining: 50,
			limit: 50,
			usedFraction: 0,
			remainingFraction: 1,
			unit: "usd",
		});
		expect(resetUsdWin.status).toBe("ok");

		const resetCustomWin = report!.limits[3]!;
		expect(resetCustomWin.amount).toEqual({
			used: 0,
			remaining: 1000,
			limit: 1000,
			usedFraction: 0,
			remainingFraction: 1,
			unit: "unknown",
		});
		expect(resetCustomWin.notes).toEqual(["0 / 1,000 积分"]);

		const summary = formatUsageSummary(report!, Date.parse("2026-12-03T10:01:00Z"));
		expect(summary).toContain("¥12.00");
		expect(summary).toContain("420 积分 left");
		expect(summary).toContain("$0.00 / $50.00");
	});

	test("never copies raw gateway window.display text or unsafe unit tokens into limit.notes", () => {
		const entries: MagpieQuotaEntry[] = [
			{
				provider: "qwen",
				user: "secret@example.com",
				readAt: "2026-12-03T10:00:00Z",
				windows: [
					{
						name: "Wallet",
						balance: 420,
						unit: "积分",
						display: "420 积分 (secret@example.com)\x1b[2J",
					},
					{
						name: "UnsafeUnit",
						balance: 10,
						unit: "secret@example.com",
						display: "leaked@example.com",
					},
				],
			},
		];
		const report = buildUsageReport(entries, {
			reportProvider: "magpie",
			nowMs: Date.parse("2026-12-03T10:01:00Z"),
		})!;
		expect(report.limits[0]!.notes).toEqual(["420 积分 left"]);
		expect(report.limits[1]!.notes).toEqual(["10 left"]);
		const serialized = JSON.stringify(report.limits.map(l => l.notes));
		expect(serialized).not.toContain("secret@example.com");
		expect(serialized).not.toContain("leaked@example.com");
		expect(serialized).not.toContain("\x1b");
	});
});

describe("buildUsageReport identity stability and redaction safety", () => {
	test("keeps limit IDs identical when accounts appear or reorder, and never puts emails in IDs or labels", () => {
		const cardA: MagpieQuotaEntry = {
			provider: "agy-cli",
			user: "alice@example.com",
			readAt: "2026-12-03T10:00:00Z",
			windows: [{ name: "Gemini · 5 hours", used: 20, remaining: 80 }],
		};
		const cardB: MagpieQuotaEntry = {
			provider: "agy-cli",
			user: "bob@example.com",
			readAt: "2026-12-03T10:05:00Z",
			windows: [{ name: "Gemini · 5 hours", used: 40, remaining: 60 }],
		};

		const single = buildUsageReport([cardA], { reportProvider: "magpie", nowMs: Date.now() })!;
		const ab = buildUsageReport([cardA, cardB], { reportProvider: "magpie", nowMs: Date.now() })!;
		const ba = buildUsageReport([cardB, cardA], { reportProvider: "magpie", nowMs: Date.now() })!;

		const idSingle = single.limits[0]!.id;
		const idInAB = ab.limits.find(l => l.scope.accountId === "alice@example.com")!.id;
		const idInBA = ba.limits.find(l => l.scope.accountId === "alice@example.com")!.id;

		expect(idSingle).toBe(idInAB);
		expect(idInAB).toBe(idInBA);
		expect(idSingle).not.toContain("alice");

		// Multi-card labels use ordinals only, never raw emails
		for (const limit of ab.limits) {
			expect(limit.label).not.toContain("alice");
			expect(limit.label).not.toContain("bob");
			expect(limit.id).not.toContain("alice");
			expect(limit.id).not.toContain("bob");
			expect(limit.scope.provider).toBe("magpie");
		}
		expect(ab.limits[0]!.label).toContain("#1");
		expect(ab.limits[1]!.label).toContain("#2");

		// Conservative oldest timestamp across included entries
		expect(ab.fetchedAt).toBe(Date.parse("2026-12-03T10:00:00Z"));
	});
});

describe("fetchMagpieUsage cold-gateway bootstrap & refresh flight cancellation", () => {
	test("bootstraps cold gateway via unfiltered POST refresh-all when kept=1 is empty", async () => {
		const calls: Array<{ method: string; url: string }> = [];
		let bootstrapped = false;

		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ method, url });

			if (method === "GET") {
				expect(url).toBe("http://127.0.0.1:3425/v1/magpie/quotas?kept=1");
				if (!bootstrapped) return makeJsonResponse({ data: [] });
				return makeJsonResponse({
					data: [
						{
							provider: "agy-cli",
							user: "a@example.com",
							readAt: "2026-12-03T10:00:00Z",
							windows: [{ name: "Gemini · 5 hours", used: 10, remaining: 90 }],
						},
					],
				});
			}
			if (method === "POST") {
				expect(url).toBe("http://127.0.0.1:3425/v1/magpie/quotas/refresh");
				bootstrapped = true;
				return makeJsonResponse({ data: [] });
			}
			return makeJsonResponse({}, 404);
		}) as unknown as typeof fetch;

		const report = await fetchMagpieUsage({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			fetchImpl: mockFetch,
			config: BASE_CONFIG,
			nowMs: Date.parse("2026-12-03T10:01:00Z"),
		});

		expect(report?.limits).toHaveLength(1);
		expect(calls.map(c => `${c.method} ${c.url}`)).toEqual([
			"GET http://127.0.0.1:3425/v1/magpie/quotas?kept=1",
			"POST http://127.0.0.1:3425/v1/magpie/quotas/refresh",
			"GET http://127.0.0.1:3425/v1/magpie/quotas?kept=1",
		]);
	});

	test("bootstraps configured filter providers individually when absent from kept=1", async () => {
		const postUrls: string[] = [];
		let refreshed = false;

		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "GET") {
				return makeJsonResponse({
					data: refreshed
						? [
								{
									provider: "agy-cli",
									user: "a@example.com",
									readAt: "2026-12-03T10:00:00Z",
									windows: [{ name: "Gemini · 5 hours", used: 10, remaining: 90 }],
								},
								{
									provider: "codex",
									user: "c@example.com",
									readAt: "2026-12-03T10:00:00Z",
									windows: [{ name: "5 hours", used: 5, remaining: 95 }],
								},
							]
						: [
								{
									provider: "agy-cli",
									user: "a@example.com",
									readAt: "2026-12-03T10:00:00Z",
									windows: [{ name: "Gemini · 5 hours", used: 10, remaining: 90 }],
								},
							],
				});
			}
			postUrls.push(url);
			refreshed = true;
			return makeJsonResponse({ data: [] });
		}) as unknown as typeof fetch;

		const report = await fetchMagpieUsage({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			fetchImpl: mockFetch,
			config: { ...BASE_CONFIG, providerFilter: ["agy-cli", "codex"] },
			nowMs: Date.parse("2026-12-03T10:01:00Z"),
		});

		// agy-cli is fresh, only missing codex should be bootstrapped
		expect(postUrls).toEqual(["http://127.0.0.1:3425/v1/magpie/quotas/refresh?provider=codex"]);
		expect(report?.limits).toHaveLength(2);
	});

	test("does not join a cancelled refresh flight while its aborted fetch is still settling", async () => {
		const firstPostStarted = Promise.withResolvers<void>();
		const firstPostSettle = Promise.withResolvers<void>();
		let postCount = 0;
		let secondPostDone = false;

		const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			if (method === "GET") {
				return makeJsonResponse({
					data: [
						{
							provider: "agy-cli",
							user: "a@example.com",
							readAt: secondPostDone ? "2026-12-03T10:05:00Z" : "2026-12-03T09:00:00Z",
							windows: [
								{
									name: "Gemini · 5 hours",
									used: secondPostDone ? 55 : 10,
									remaining: secondPostDone ? 45 : 90,
								},
							],
						},
					],
				});
			}

			postCount += 1;
			if (postCount === 1) {
				firstPostStarted.resolve();
				// Deliberately wait before settling even after abort, reproducing the race window
				await firstPostSettle.promise;
				throw new Error("aborted");
			}
			secondPostDone = true;
			return makeJsonResponse({ data: [] });
		}) as unknown as typeof fetch;

		const acA = new AbortController();
		const callA = fetchMagpieUsage({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			fetchImpl: mockFetch,
			config: BASE_CONFIG,
			signal: acA.signal,
			nowMs: Date.parse("2026-12-03T10:05:00Z"),
		});

		await firstPostStarted.promise;
		// Abort caller A while POST #1 has NOT settled yet
		acA.abort(new Error("caller A cancelled"));
		await callA;

		// Caller B arrives BEFORE POST #1 settles — MUST launch a fresh POST #2 and get 55% used!
		const reportB = await fetchMagpieUsage({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			fetchImpl: mockFetch,
			config: BASE_CONFIG,
			nowMs: Date.parse("2026-12-03T10:05:00Z"),
		});

		firstPostSettle.resolve();

		expect(postCount).toBe(2);
		expect(reportB?.limits[0]?.amount.used).toBe(55);
	});

	test("surfaces scoped-key empty-cache limitation and respects 30s cooldown instead of spamming POST", async () => {
		let postCount = 0;
		const warnings: string[] = [];

		const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			if ((init?.method ?? "GET") === "POST") {
				postCount += 1;
				return makeJsonResponse({ data: [] });
			}
			return makeJsonResponse({ data: [] });
		}) as unknown as typeof fetch;

		const first = await fetchMagpieUsageWithDiagnostics({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			ompApiKey: "scoped-key",
			fetchImpl: mockFetch,
			config: BASE_CONFIG,
			nowMs: 1_000_000,
			logger: { warn: (msg: unknown) => warnings.push(String(msg)) },
		});
		expect(first.report).toBeNull();
		expect(first.diagnostic).toContain("scoped API key");
		expect(postCount).toBe(1);
		expect(warnings.some(w => w.includes("magpie quota refresh"))).toBe(true);

		// Second autoRefresh poll 5s later (within Magpie's 30s remoteRefreshGap) MUST NOT spam POST
		const second = await fetchMagpieUsageWithDiagnostics({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			ompApiKey: "scoped-key",
			fetchImpl: mockFetch,
			config: BASE_CONFIG,
			nowMs: 1_005_000,
		});
		expect(second.report).toBeNull();
		expect(second.diagnostic).toContain("scoped API key");
		expect(postCount).toBe(1);
	});

	test("lets refresh flight finish warming gateway cache when caller hits OMP 10s TimeoutError deadline", async () => {
		const postStarted = Promise.withResolvers<void>();
		const postFinish = Promise.withResolvers<void>();
		let postCount = 0;
		let postAborted = false;
		let warm = false;

		const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			if ((init?.method ?? "GET") === "GET") {
				return makeJsonResponse({
					data: warm
						? [
								{
									provider: "agy-cli",
									user: "a@example.com",
									readAt: "2026-12-03T10:05:00Z",
									windows: [{ name: "Gemini · 5 hours", used: 33, remaining: 67 }],
								},
							]
						: [],
				});
			}
			postCount += 1;
			init?.signal?.addEventListener("abort", () => {
				postAborted = true;
			});
			postStarted.resolve();
			await postFinish.promise;
			warm = true;
			return makeJsonResponse({ data: [] });
		}) as unknown as typeof fetch;

		// Caller A simulates OMP's 10s AbortSignal.timeout -> TimeoutError abort
		const timeoutAc = new AbortController();
		const callA = fetchMagpieUsageWithDiagnostics({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			fetchImpl: mockFetch,
			config: BASE_CONFIG,
			signal: timeoutAc.signal,
			nowMs: Date.parse("2026-12-03T10:05:00Z"),
		});

		await postStarted.promise;
		timeoutAc.abort(new DOMException("The operation timed out.", "TimeoutError"));
		const resA = await callA;

		expect(resA.report).toBeNull();
		expect(resA.diagnostic).toContain("exceeded caller deadline");
		// Underlying POST MUST stay alive so Magpie finishes warming its cache
		expect(postAborted).toBe(false);

		// Caller B arrives while POST #1 is still running -> joins the same flight (no second POST / no 30s throttle)
		const callB = fetchMagpieUsageWithDiagnostics({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			fetchImpl: mockFetch,
			config: BASE_CONFIG,
			nowMs: Date.parse("2026-12-03T10:05:00Z"),
		});
		postFinish.resolve();
		const resB = await callB;

		expect(postCount).toBe(1);
		expect(resB.report?.limits[0]?.amount.used).toBe(33);
	});
});

describe("OMP agent dir & models config resolution", () => {
	test("honors PI_CONFIG_DIR, OMP_PROFILE, PI_PROFILE, and PI_CODING_AGENT_DIR", () => {
		expect(resolveOmpAgentDir({ PI_CONFIG_DIR: ".custom-omp" }, "/home/tester")).toBe(
			"/home/tester/.custom-omp/agent",
		);
		expect(
			resolveOmpAgentDir({ PI_CONFIG_DIR: ".custom-omp", OMP_PROFILE: "work" }, "/home/tester"),
		).toBe("/home/tester/.custom-omp/profiles/work/agent");
		expect(
			resolveOmpAgentDir({ PI_CODING_AGENT_DIR: "/tmp/custom-agent-dir" }, "/home/tester"),
		).toBe("/tmp/custom-agent-dir");
	});

	test("reads models.yml -> models.yaml -> models.json and ignores standalone models.jsonc", () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-magpie-models-"));
		try {
			// Standalone models.jsonc MUST NOT be selected as effective config
			writeFileSync(
				join(dir, "models.jsonc"),
				`{"providers":{"magpie":{"baseUrl":"http://wrong:3425/v1","apiKey":"bad"}}}`,
			);
			expect(loadEffectiveProviderConfig("magpie", dir)).toEqual({ hasExplicitApiKey: false });

			// models.json fallback works
			writeFileSync(
				join(dir, "models.json"),
				JSON.stringify({
					providers: {
						magpie: { baseUrl: "http://json-host:3425/v1", auth: "none" },
						other: { baseUrl: "http://other:1234/v1" },
					},
				}),
			);
			const fromJson = loadEffectiveModelsConfig("magpie", dir);
			expect(fromJson.provider).toEqual({
				hasExplicitApiKey: false,
				baseUrl: "http://json-host:3425/v1",
				authMode: "none",
			});
			expect(fromJson.allProviders.sort()).toEqual(["magpie", "other"]);

			// models.yml outranks models.json
			writeFileSync(
				join(dir, "models.yml"),
				"providers:\n  magpie:\n    baseUrl: http://yml-host:3425/v1\n    apiKey: MY_KEY\n",
			);
			expect(loadEffectiveProviderConfig("magpie", dir)).toEqual({
				hasExplicitApiKey: true,
				baseUrl: "http://yml-host:3425/v1",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("extension lifecycle, collision guard, single-adapter selection, and /magpie-quota refresh", () => {
	interface MockRegisteredProvider {
		apiKey?: string;
		usage?: {
			id: string;
			usesRequestKey?: boolean;
			cacheVersion: number;
			supports?: () => boolean;
			fetchUsage: (params: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>;
		};
	}

	type MockEventHandler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<void> | void;
	type MockCommandHandler = (args: string, ctx: Record<string, unknown>) => Promise<void>;

	function createMockExtensionHost(opts: {
		agentDir: string;
		builtInProviders?: Record<string, { models?: unknown[]; baseUrl?: string }>;
		storedCredentials?: Array<{ provider: string }>;
		peekKeys?: Record<string, string | undefined>;
		keySources?: Record<string, { kind: string; concrete?: boolean } | undefined>;
		runtimeBaseUrls?: Record<string, string | undefined>;
		usageProviders?: Map<string, unknown>;
	}) {
		const registered = new Map<string, MockRegisteredProvider>();
		const usageProviders = opts.usageProviders ?? new Map<string, unknown>();
		const unregistered: string[] = [];
		const warnings: string[] = [];
		const handlers = new Map<string, MockEventHandler[]>();
		const commands = new Map<string, { handler: MockCommandHandler }>();
		let refreshIfStaleCalls = 0;
		let closedAuthCount = 0;

		const authStorage = {
			close: () => {
				closedAuthCount += 1;
			},
			keys: {
				peek: async (provider: string) => opts.peekKeys?.[provider],
				source: (provider: string) => opts.keySources?.[provider],
			},
			credentials: {
				list: () => opts.storedCredentials ?? [],
			},
			usage: {
				providerFor: (provider: string) => usageProviders.get(provider),
			},
		};

		const makeRegistry = () => ({
			authStorage,
			refreshIfStale: async () => {
				refreshIfStaleCalls += 1;
				return true;
			},
			getProviderBaseUrl: (provider: string) =>
				opts.runtimeBaseUrls?.[provider] ?? opts.builtInProviders?.[provider]?.baseUrl,
			getProviderModels: (provider: string) => opts.builtInProviders?.[provider]?.models ?? [],
			getApiKeyForProvider: async (provider: string) => opts.peekKeys?.[provider],
		});

		const mockPi = {
			logger: {
				warn: (msg: string) => warnings.push(msg),
				debug: () => {},
			},
			pi: {
				getAgentDir: () => opts.agentDir,
				discoverAuthStorage: async () => authStorage,
				ModelRegistry: class {
					authStorage = authStorage;
					refreshIfStale = makeRegistry().refreshIfStale;
					getProviderBaseUrl = makeRegistry().getProviderBaseUrl;
					getProviderModels = makeRegistry().getProviderModels;
					getApiKeyForProvider = makeRegistry().getApiKeyForProvider;
				},
			},
			setLabel: () => {},
			registerProvider: (name: string, cfg: MockRegisteredProvider) => {
				registered.set(name, cfg);
				if (cfg.usage) usageProviders.set(name, cfg.usage);
			},
			unregisterProvider: (name: string) => {
				registered.delete(name);
				usageProviders.delete(name);
				unregistered.push(name);
			},
			on: (event: string, fn: MockEventHandler) => {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
			},
			registerCommand: (name: string, cmd: { handler: MockCommandHandler }) => {
				commands.set(name, cmd);
			},
		};
		// Minimal test double implementing only the ExtensionAPI members exercised by this plugin.
		const pi = mockPi as unknown as ExtensionAPI;

		return {
			pi,
			registry: makeRegistry(),
			registered,
			usageProviders,
			unregistered,
			warnings,
			handlers,
			commands,
			getRefreshIfStaleCalls: () => refreshIfStaleCalls,
			getClosedAuthCount: () => closedAuthCount,
		};
	}

	test("refuses to register usage-only alias when ID collides with another configured or built-in provider", async () => {
		expect(
			isUsageProviderIdAvailable({
				usageProvider: "openai",
				ompProvider: "magpie",
				existingProviders: ["magpie", "openai"],
			}),
		).toBe(false);

		const dir = mkdtempSync(join(tmpdir(), "omp-magpie-collision-"));
		const prevUsageEnv = process.env.OMP_MAGPIE_USAGE_PROVIDER;
		try {
			writeFileSync(
				join(dir, "models.yml"),
				"providers:\n  magpie:\n    baseUrl: http://127.0.0.1:3425/v1\n    auth: none\n",
			);
			process.env.OMP_MAGPIE_USAGE_PROVIDER = "openai";

			const host = createMockExtensionHost({
				agentDir: dir,
				builtInProviders: { openai: { models: [{ id: "gpt-5" }], baseUrl: "https://api.openai.com/v1" } },
			});

			await magpieUsageExtension(host.pi);

			expect(host.registered.has("magpie")).toBe(true);
			expect(host.registered.has("openai")).toBe(false);
			expect(host.warnings.some(w => w.includes("openai"))).toBe(true);
			expect(host.getClosedAuthCount()).toBe(1);
		} finally {
			if (prevUsageEnv === undefined) delete process.env.OMP_MAGPIE_USAGE_PROVIDER;
			else process.env.OMP_MAGPIE_USAGE_PROVIDER = prevUsageEnv;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("synchronously gates alias on stored/runtime credential changes before cache lookup, with no blocking input hook", async () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-magpie-single-"));
		try {
			writeFileSync(
				join(dir, "models.yml"),
				"providers:\n  magpie:\n    baseUrl: http://127.0.0.1:3425/v1\n    auth: none\n",
			);

			// 1. Starts WITH a stored key for `magpie` -> CLI startup omits alias
			const peekKeys: Record<string, string | undefined> = { magpie: "stored-key-1" };
			const keySources: Record<string, { kind: string; concrete?: boolean } | undefined> = {
				magpie: { kind: "api_key", concrete: true },
			};
			const host = createMockExtensionHost({
				agentDir: dir,
				peekKeys,
				keySources,
			});

			await magpieUsageExtension(host.pi);
			expect(host.registered.has("magpie")).toBe(true);
			expect(host.registered.has("magpie-usage")).toBe(false);
			// Must NEVER install an `input` hook that could block ordinary prompts
			expect(host.handlers.has("input")).toBe(false);

			// 2. Interactive session_start binds live registry (offline — ZERO refreshIfStale calls!)
			for (const fn of host.handlers.get("session_start") ?? []) {
				await fn({}, { modelRegistry: host.registry });
			}
			expect(host.getRefreshIfStaleCalls()).toBe(0);
			expect(host.registered.has("magpie-usage")).toBe(true);
			const aliasUsage = host.registered.get("magpie-usage")?.usage;
			// While stored key exists, supports() returns false synchronously BEFORE cache lookup
			expect(aliasUsage?.supports?.()).toBe(false);

			// 3. Normal `/logout` removes stored key WITHOUT emitting credential_disabled -> supports() flips to true immediately
			peekKeys.magpie = undefined;
			keySources.magpie = undefined;
			expect(aliasUsage?.supports?.()).toBe(true);

			// 4. `/login` adds a stored key -> supports() flips to false immediately (prevents stale alias cache hit!)
			peekKeys.magpie = "stored-key-2";
			keySources.magpie = { kind: "api_key", concrete: true };
			expect(aliasUsage?.supports?.()).toBe(false);

			// 5. Runtime `--api-key` -> supports() also returns false immediately
			keySources.magpie = { kind: "runtime", concrete: true };
			expect(aliasUsage?.supports?.()).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("never unregisters alias if another extension took live ownership of that provider ID", async () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-magpie-owner-"));
		try {
			writeFileSync(
				join(dir, "models.yml"),
				"providers:\n  magpie:\n    baseUrl: http://127.0.0.1:3425/v1\n    auth: none\n",
			);

			const builtInProviders: Record<string, { models?: unknown[]; baseUrl?: string }> = {};
			const host = createMockExtensionHost({
				agentDir: dir,
				builtInProviders,
			});
			await magpieUsageExtension(host.pi);
			expect(host.registered.has("magpie-usage")).toBe(true);

			// Simulate another extension taking ownership of `magpie-usage` after Magpie registered it
			const foreignUsage = { id: "magpie-usage" };
			host.usageProviders.set("magpie-usage", foreignUsage);
			builtInProviders["magpie-usage"] = { models: [{ id: "foreign-model" }] };

			for (const fn of host.handlers.get("session_start") ?? []) {
				await fn({}, { modelRegistry: host.registry });
			}

			// MUST NOT call unregisterProvider (which would delete the other extension's models/hooks/usage!)
			expect(host.unregistered).not.toContain("magpie-usage");
			expect(host.usageProviders.get("magpie-usage")).toBe(foreignUsage);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("defers alias fetch if models.yml gateway changed between cacheVersion and fetchUsage", async () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-magpie-cache-race-"));
		try {
			writeFileSync(
				join(dir, "models.yml"),
				"providers:\n  magpie:\n    baseUrl: http://gateway-a:3425/v1\n    auth: none\n",
			);

			const host = createMockExtensionHost({ agentDir: dir });
			await magpieUsageExtension(host.pi);
			for (const fn of host.handlers.get("session_start") ?? []) {
				await fn({}, { modelRegistry: host.registry });
			}

			const aliasUsage = host.registered.get("magpie-usage")!.usage!;
			const requestedUrls: string[] = [];
			const mockFetch = (async (input: string | URL | Request) => {
				requestedUrls.push(String(input));
				return makeJsonResponse({
					data: [
						{
							provider: "agy-cli",
							user: "b@example.com",
							readAt: "2026-12-03T10:00:00Z",
							windows: [{ name: "Gemini · 5 hours", used: 10, remaining: 90 }],
						},
					],
				});
			}) as unknown as typeof fetch;

			// 1. OMP reads cacheVersion for Gateway A
			const vA = aliasUsage.cacheVersion;

			// 2. models.yml changes on disk to Gateway B before fetchUsage runs
			writeFileSync(
				join(dir, "models.yml"),
				"providers:\n  magpie:\n    baseUrl: http://gateway-b:3425/v1\n    auth: none\n",
			);

			// 3. fetchUsage MUST defer (return null without fetching Gateway B under Gateway A's cache key!)
			const deferred = await aliasUsage.fetchUsage({}, { fetch: mockFetch });
			expect(deferred).toBeNull();
			expect(requestedUrls).toEqual([]);

			// 4. Next poll reads cacheVersion for Gateway B and fetches Gateway B cleanly
			const vB = aliasUsage.cacheVersion;
			expect(vB).not.toBe(vA);
			const ok = await aliasUsage.fetchUsage({}, { fetch: mockFetch });
			expect(ok).not.toBeNull();
			expect(requestedUrls[0]).toBe("http://gateway-b:3425/v1/magpie/quotas?kept=1");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("/magpie-quota refreshes ModelRegistry before resolving baseUrl and apiKey", async () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-magpie-cmd-"));
		const origFetch = globalThis.fetch;
		try {
			writeFileSync(
				join(dir, "models.yml"),
				"providers:\n  magpie:\n    baseUrl: http://old-host:3425/v1\n    auth: none\n",
			);

			const callOrder: string[] = [];
			let activeBaseUrl = "http://old-host:3425/v1";
			let activeApiKey: string | undefined = "old-key";
			const capturedRequests: Array<{ url: string; auth: string | null }> = [];
			const notifications: string[] = [];

			const host = createMockExtensionHost({
				agentDir: dir,
				peekKeys: { magpie: activeApiKey },
			});
			await magpieUsageExtension(host.pi);

			const liveCtxRegistry = {
				authStorage: {
					keys: {
						peek: async () => activeApiKey,
						source: () => (activeApiKey ? { kind: "config", concrete: true } : undefined),
					},
					credentials: { list: () => [] },
				},
				refreshIfStale: async () => {
					callOrder.push("refreshIfStale");
					activeBaseUrl = "http://new-host:3425/v1";
					activeApiKey = "new-key";
					return true;
				},
				getProviderBaseUrl: () => {
					callOrder.push("getProviderBaseUrl");
					return activeBaseUrl;
				},
				getProviderModels: () => [],
				getApiKeyForProvider: async () => {
					callOrder.push("getApiKeyForProvider");
					return activeApiKey;
				},
			};

			globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
				const headers = new Headers(init?.headers);
				capturedRequests.push({ url: String(input), auth: headers.get("Authorization") });
				return makeJsonResponse({
					data: [
						{
							provider: "agy-cli",
							user: "a@example.com",
							readAt: "2026-12-03T10:00:00Z",
							windows: [{ name: "Gemini · 5 hours", used: 15, remaining: 85 }],
						},
					],
				});
			}) as unknown as typeof fetch;

			const cmd = host.commands.get("magpie-quota")!;
			await cmd.handler("", {
				modelRegistry: liveCtxRegistry,
				ui: { notify: (msg: string) => notifications.push(msg) },
			});

			expect(callOrder[0]).toBe("refreshIfStale");
			expect(capturedRequests[0]).toEqual({
				url: "http://new-host:3425/v1/magpie/quotas?kept=1",
				auth: "Bearer new-key",
			});
			expect(notifications.some(n => n.includes("15.0% used"))).toBe(true);
		} finally {
			globalThis.fetch = origFetch;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("loadConfig preserves explicit OMP_MAGPIE_USAGE_PROVIDER so collisions are rejected rather than rewritten", () => {
		const cfg = loadConfig({
			OMP_MAGPIE_PROVIDER: "magpie",
			OMP_MAGPIE_USAGE_PROVIDER: "magpie",
		});
		expect(cfg.usageProvider).toBe("magpie");
		expect(cfg.usageProviderExplicit).toBe(true);
		expect(
			isUsageProviderIdAvailable({
				usageProvider: cfg.usageProvider,
				ompProvider: cfg.ompProvider,
				existingProviders: [],
			}),
		).toBe(false);
	});
});

describe("shouldRefreshEntry", () => {
	test("handles unread, deferred, stale, fresh, and string balance cards", () => {
		const now = Date.parse("2026-12-03T10:10:00Z");
		expect(shouldRefreshEntry({ provider: "agy-cli", readDeferred: true }, now, 240_000)).toBe(true);
		expect(shouldRefreshEntry({ provider: "agy-cli", error: "not read yet" }, now, 240_000)).toBe(true);
		expect(shouldRefreshEntry({ provider: "agy-cli", error: "401 unauthorized" }, now, 240_000)).toBe(false);
		expect(
			shouldRefreshEntry(
				{ provider: "deepseek", kind: "balance", balance: "¥12.00", readAt: "2026-12-03T10:09:00Z" },
				now,
				240_000,
			),
		).toBe(false);
		expect(
			shouldRefreshEntry(
				{ provider: "deepseek", kind: "balance", balance: "¥12.00", readAt: "2026-12-03T10:00:00Z" },
				now,
				240_000,
			),
		).toBe(true);
	});
});
