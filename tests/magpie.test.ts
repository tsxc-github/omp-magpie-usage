import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_GATEWAY_ORIGIN,
	type MagpieQuotaEntry,
	type MagpieUsageConfig,
	OMP_NO_AUTH_SENTINEL,
	SENTINEL_API_KEY_ENV,
	buildUsageReport,
	computeCacheVersion,
	deriveStatus,
	fetchMagpieUsage,
	formatUsageSummary,
	loadEffectiveProviderConfig,
	parseHttpOrigin,
	parseQuotasPayload,
	parseWindowMeta,
	resolveGatewayAuthHeaders,
	resolveGatewayEndpoint,
	resolveOmpAgentDir,
	shouldRefreshEntry,
} from "../src/magpie.ts";

const baseConfig: MagpieUsageConfig = {
	ompProvider: "magpie",
	usageProvider: "magpie-usage",
	autoRefresh: true,
	refreshMaxAgeMs: 4 * 60 * 1000,
	getTimeoutMs: 5_000,
	refreshTimeoutMs: 25_000,
};

describe("parseHttpOrigin & resolveGatewayEndpoint", () => {
	test("parses explicit http(s) URLs and strips trailing /v1", () => {
		expect(parseHttpOrigin("http://127.0.0.1:3425/v1")).toBe("http://127.0.0.1:3425");
		expect(parseHttpOrigin("https://gw.example.com/proxy/v1/")).toBe("https://gw.example.com/proxy");
	});

	test("parses bare IPv4, DNS hostname:port, and bracketed IPv6 hosts", () => {
		expect(parseHttpOrigin("127.0.0.1:3425")).toBe("http://127.0.0.1:3425");
		expect(parseHttpOrigin("magpie.lan:3425")).toBe("http://magpie.lan:3425");
		expect(parseHttpOrigin("magpie.lan:3425/v1")).toBe("http://magpie.lan:3425");
		expect(parseHttpOrigin("[::1]:3425/v1")).toBe("http://[::1]:3425");
	});

	test("rejects non-http schemes and malformed URLs", () => {
		expect(parseHttpOrigin("ftp://127.0.0.1:3425")).toBeNull();
		expect(parseHttpOrigin("javascript:alert(1)")).toBeNull();
		expect(parseHttpOrigin("data:text/plain,hello")).toBeNull();
		expect(parseHttpOrigin("http://bad host:3425")).toBeNull();
	});

	test("fails closed on invalid explicit OMP_MAGPIE_URL or invalid baseUrl", () => {
		expect(
			resolveGatewayEndpoint({
				configuredBaseUrl: "http://127.0.0.1:3425/v1",
				envOverride: "ftp://bad-override:3425",
			}).ok,
		).toBe(false);

		expect(
			resolveGatewayEndpoint({
				configuredBaseUrl: "javascript:alert(1)",
			}).ok,
		).toBe(false);

		expect(resolveGatewayEndpoint({})).toEqual({
			ok: true,
			origin: DEFAULT_GATEWAY_ORIGIN,
			isOverrideGateway: false,
		});
	});

	test("tracks whether envOverride targets a different gateway than OMP baseUrl", () => {
		expect(
			resolveGatewayEndpoint({
				configuredBaseUrl: "https://gw-a.example.com/v1",
				envOverride: "https://gw-b.example.com/v1",
			}),
		).toEqual({
			ok: true,
			origin: "https://gw-b.example.com",
			isOverrideGateway: true,
		});

		expect(
			resolveGatewayEndpoint({
				configuredBaseUrl: "https://gw-a.example.com/v1",
				envOverride: "https://gw-a.example.com",
			}),
		).toEqual({
			ok: true,
			origin: "https://gw-a.example.com",
			isOverrideGateway: false,
		});
	});
});

describe("resolveGatewayAuthHeaders", () => {
	test("never forwards OMP gateway-A credential to override gateway B", () => {
		expect(
			resolveGatewayAuthHeaders({
				isOverrideGateway: true,
				ompApiKey: "secret-for-a",
				envMap: {},
			}),
		).toEqual({});

		expect(
			resolveGatewayAuthHeaders({
				isOverrideGateway: true,
				ompApiKey: "secret-for-a",
				overrideApiKey: "secret-for-b",
				envMap: {},
			}),
		).toEqual({ Authorization: "Bearer secret-for-b" });
	});

	test("uses OMP credential for matching gateway and ignores kNoAuth or unset sentinel", () => {
		expect(
			resolveGatewayAuthHeaders({
				isOverrideGateway: false,
				ompApiKey: "secret-for-a",
				envMap: {},
			}),
		).toEqual({ Authorization: "Bearer secret-for-a" });

		expect(
			resolveGatewayAuthHeaders({
				isOverrideGateway: false,
				ompApiKey: OMP_NO_AUTH_SENTINEL,
				envMap: {},
			}),
		).toEqual({});

		expect(
			resolveGatewayAuthHeaders({
				isOverrideGateway: false,
				ompApiKey: SENTINEL_API_KEY_ENV,
				envMap: {},
			}),
		).toEqual({});
	});
});

describe("computeCacheVersion", () => {
	test("changes when gateway URL or provider filter changes and stays stable when normalized identical", () => {
		const vDefault = computeCacheVersion({});
		const vCustomUrl = computeCacheVersion({ envOverride: "https://gw-b.example.com/v1" });
		const vFiltered = computeCacheVersion({ providerFilter: ["agy-cli"] });
		const vFilteredAlt = computeCacheVersion({ providerFilter: [" AGY-CLI ", "agy-cli"] });

		expect(Number.isInteger(vDefault)).toBe(true);
		expect(vDefault).toBeGreaterThan(0);
		expect(vCustomUrl).not.toBe(vDefault);
		expect(vFiltered).not.toBe(vDefault);
		expect(vFiltered).toBe(vFilteredAlt);
	});
});

describe("parseWindowMeta & deriveStatus", () => {
	test("parses Magpie pool dot-separated window names and shorthands", () => {
		expect(parseWindowMeta("Gemini · 7 days", "Gemini")).toEqual({
			pool: "Gemini",
			windowId: "7d",
			windowLabel: "7 days",
			durationMs: 7 * 86_400_000,
			displayLabel: "Gemini 7 days",
		});
		expect(parseWindowMeta("5h")).toMatchObject({ windowId: "5h", windowLabel: "5 hours" });
		expect(parseWindowMeta("Weekly")).toMatchObject({ windowId: "7d", windowLabel: "7 days" });
	});

	test("classifies exhaustion before rounding (99.996% is warning, not exhausted)", () => {
		expect(deriveStatus(0)).toBe("ok");
		expect(deriveStatus(79.999)).toBe("ok");
		expect(deriveStatus(80)).toBe("warning");
		expect(deriveStatus(99.996)).toBe("warning");
		expect(deriveStatus(100)).toBe("exhausted");
		expect(deriveStatus(-1)).toBe("unknown");
		expect(deriveStatus(Number.NaN)).toBe("unknown");
	});
});

describe("shouldRefreshEntry", () => {
	const now = Date.parse("2026-12-03T02:10:00Z");

	test("refreshes unread entries and skips unrelated error entries", () => {
		expect(
			shouldRefreshEntry(
				{ provider: "agy-cli", windows: [], error: "not read yet: magpie reads allowances only when you ask" },
				now,
				240_000,
			),
		).toBe(true);
		expect(
			shouldRefreshEntry({ provider: "agy-cli", windows: [], readDeferred: true }, now, 240_000),
		).toBe(true);
		expect(
			shouldRefreshEntry({ provider: "agy-cli", windows: [], error: "unauthorized" }, now, 240_000),
		).toBe(false);
	});

	test("uses asOf fallback and does not repeatedly refresh fresh balance-only cards", () => {
		expect(
			shouldRefreshEntry(
				{ provider: "deepseek", kind: "balance", balance: 12.5, windows: [], asOf: "2026-12-03T02:09:00Z" },
				now,
				240_000,
			),
		).toBe(false);
		expect(
			shouldRefreshEntry(
				{ provider: "deepseek", kind: "balance", balance: 12.5, windows: [] },
				now,
				240_000,
			),
		).toBe(false);
		expect(
			shouldRefreshEntry(
				{ provider: "deepseek", kind: "balance", balance: 12.5, windows: [], asOf: "2026-12-03T01:00:00Z" },
				now,
				240_000,
			),
		).toBe(true);
	});
});

describe("parseQuotasPayload", () => {
	test("rejects invalid envelopes and malformed entries", () => {
		expect(parseQuotasPayload(null)).toBeNull();
		expect(parseQuotasPayload({ data: "not-array" })).toBeNull();
		expect(parseQuotasPayload({ data: [null] })).toBeNull();
		expect(parseQuotasPayload({ data: [{ provider: 123 }] })).toBeNull();
		expect(parseQuotasPayload({ data: [{ provider: "agy-cli", windows: "bad" }] })).toBeNull();
		expect(parseQuotasPayload({ data: [{ provider: "agy-cli", windows: [{}] }] })).toBeNull();
	});
});

describe("buildUsageReport", () => {
	test("preserves precision, sorts shorter windows first, and uses asOf fallback", () => {
		const entries: MagpieQuotaEntry[] = [
			{
				provider: "agy-cli",
				user: "user@example.com",
				asOf: "2026-12-03T02:01:00Z",
				windows: [
					{ name: "Gemini · 7 days", used: 7.611227, remaining: 92.388773, pool: "Gemini" },
					{ name: "Gemini · 5 hours", used: 99.996, remaining: 0.004, pool: "Gemini" },
				],
			},
		];

		const report = buildUsageReport(entries, {
			reportProvider: "magpie",
			nowMs: Date.parse("2026-12-03T02:10:00Z"),
		});
		expect(report).not.toBeNull();
		expect(report!.fetchedAt).toBe(Date.parse("2026-12-03T02:01:00Z"));
		expect(report!.limits.map(l => l.label)).toEqual(["Gemini 5 hours", "Gemini 7 days"]);
		expect(report!.limits[0].amount.used).toBe(99.996);
		expect(report!.limits[0].status).toBe("warning");
		expect(report!.metadata).toEqual({ email: "user@example.com", planType: "agy-cli" });
		expect(formatUsageSummary(report!)).toContain("Gemini 5 hours: 100.0% used (warning)");
	});

	test("keeps account identifiers out of limit labels and IDs and uses conservative min fetchedAt", () => {
		const entries: MagpieQuotaEntry[] = [
			{
				provider: "agy-cli",
				user: "alice.secret@example.com",
				readAt: "2026-12-03T01:00:00Z",
				windows: [{ name: "Gemini · 5 hours", used: 10, pool: "Gemini" }],
			},
			{
				provider: "agy-cli",
				user: "bob.secret@example.com",
				readAt: "2026-12-03T02:09:00Z",
				windows: [{ name: "Gemini · 5 hours", used: 20, pool: "Gemini" }],
			},
		];

		const report = buildUsageReport(entries, {
			reportProvider: "magpie-usage",
			nowMs: Date.parse("2026-12-03T02:10:00Z"),
		});
		expect(report).not.toBeNull();
		// Conservative timestamp: oldest entry wins over newer entry.
		expect(report!.fetchedAt).toBe(Date.parse("2026-12-03T01:00:00Z"));
		expect(report!.limits.map(l => l.label)).toEqual([
			"agy-cli #1 Gemini 5 hours",
			"agy-cli #2 Gemini 5 hours",
		]);
		for (const limit of report!.limits) {
			expect(limit.id).not.toContain("alice");
			expect(limit.id).not.toContain("bob");
			expect(limit.id).not.toContain("example");
			expect(limit.label).not.toContain("alice");
			expect(limit.label).not.toContain("bob");
		}
		// Identities live only in fields OMP `--redact` masks.
		expect(report!.limits[0].scope.accountId).toBe("alice.secret@example.com");
		expect(report!.limits[1].scope.accountId).toBe("bob.secret@example.com");
		expect(report!.metadata?.email).toBeUndefined();
	});

	test("skips text/unlimited windows and renders wallet balances with real units instead of 0% used", () => {
		const entries: MagpieQuotaEntry[] = [
			{
				provider: "deepseek",
				user: "wallet@example.com",
				kind: "balance",
				readAt: "2026-12-03T02:09:00Z",
				windows: [
					{ name: "Note", used: 0, text: true },
					{ name: "Unlimited tier", used: 0, unlimited: true },
					{ name: "Wallet", used: 0, balance: 18.75, unit: "USD" },
				],
			},
		];

		const report = buildUsageReport(entries, {
			reportProvider: "magpie",
			nowMs: Date.parse("2026-12-03T02:10:00Z"),
		});
		expect(report).not.toBeNull();
		expect(report!.limits).toHaveLength(1);
		expect(report!.limits[0].amount).toEqual({ remaining: 18.75, unit: "usd" });
		expect(report!.limits[0].status).toBe("ok");
		expect(formatUsageSummary(report!)).toContain("Wallet: $18.75 left (ok)");
	});
});

describe("fetchMagpieUsage", () => {
	test("uses ?kept=1 for GET and includes provider+user in POST refresh", async () => {
		const calls: Array<{ url: string; method: string; auth: string | null }> = [];
		let refreshed = false;

		const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const headers = new Headers(init?.headers);
			calls.push({ url, method, auth: headers.get("authorization") });

			if (method === "POST" && url.includes("/v1/magpie/quotas/refresh")) {
				refreshed = true;
				return new Response(JSON.stringify({ data: [] }), { status: 200 });
			}
			if (method === "GET" && url.endsWith("/v1/magpie/quotas?kept=1")) {
				if (!refreshed) {
					return new Response(
						JSON.stringify({
							data: [{ provider: "agy-cli", user: "u@example.com", windows: [], error: "not read yet" }],
						}),
						{ status: 200 },
					);
				}
				return new Response(
					JSON.stringify({
						data: [
							{
								provider: "agy-cli",
								user: "u@example.com",
								readAt: "2026-12-03T02:10:00Z",
								windows: [{ name: "Gemini · 5 hours", used: 15, remaining: 85, pool: "Gemini" }],
							},
						],
					}),
					{ status: 200 },
				);
			}
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		const report = await fetchMagpieUsage({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			fetchImpl: mockFetch,
			config: baseConfig,
			nowMs: Date.parse("2026-12-03T02:10:00Z"),
			envMap: {},
		});

		expect(report).not.toBeNull();
		expect(report!.limits[0].amount.used).toBe(15);
		expect(calls).toEqual([
			{ url: "http://127.0.0.1:3425/v1/magpie/quotas?kept=1", method: "GET", auth: null },
			{
				url: "http://127.0.0.1:3425/v1/magpie/quotas/refresh?provider=agy-cli&user=u%40example.com",
				method: "POST",
				auth: null,
			},
			{ url: "http://127.0.0.1:3425/v1/magpie/quotas?kept=1", method: "GET", auth: null },
		]);
	});

	test("keeps prior cached snapshot if post-refresh GET returns invalid envelope", async () => {
		let getCount = 0;
		const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "POST") {
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			getCount++;
			if (getCount === 1) {
				return new Response(
					JSON.stringify({
						data: [
							{
								provider: "agy-cli",
								user: "u@example.com",
								readAt: "2026-12-03T01:00:00Z",
								windows: [{ name: "Gemini · 5 hours", used: 33, remaining: 67, pool: "Gemini" }],
							},
						],
					}),
					{ status: 200 },
				);
			}
			return new Response(JSON.stringify({ unexpected: true }), { status: 200 });
		}) as unknown as typeof fetch;

		const report = await fetchMagpieUsage({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			fetchImpl: mockFetch,
			config: baseConfig,
			nowMs: Date.parse("2026-12-03T02:10:00Z"),
			envMap: {},
		});

		expect(report).not.toBeNull();
		expect(report!.limits[0].amount.used).toBe(33);
	});

	test("aborts underlying POST when last waiting caller aborts, and returns stale snapshot", async () => {
		const refreshStarted = Promise.withResolvers<void>();
		let postSignalAborted = false;

		const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "POST") {
				refreshStarted.resolve();
				await new Promise<void>((_, reject) => {
					init.signal?.addEventListener(
						"abort",
						() => {
							postSignalAborted = true;
							reject(new Error("aborted"));
						},
						{ once: true },
					);
				});
			}
			return new Response(
				JSON.stringify({
					data: [
						{
							provider: "agy-cli",
							user: "u@example.com",
							readAt: "2026-12-03T01:00:00Z",
							windows: [{ name: "Gemini · 5 hours", used: 27, remaining: 73, pool: "Gemini" }],
						},
					],
				}),
				{ status: 200 },
			);
		}) as unknown as typeof fetch;

		const controller = new AbortController();
		const pending = fetchMagpieUsage({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			signal: controller.signal,
			fetchImpl: mockFetch,
			config: baseConfig,
			nowMs: Date.parse("2026-12-03T02:10:00Z"),
			envMap: {},
		});

		await refreshStarted.promise;
		controller.abort();

		const report = await pending;
		expect(postSignalAborted).toBe(true);
		expect(report).not.toBeNull();
		expect(report!.limits[0].amount.used).toBe(27);
	});

	test("isolates refresh flights by credential scope and recovers after synchronous fetchImpl throw", async () => {
		const authsSeen: Array<string | null> = [];
		let postAttempt = 0;

		const mockFetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			const auth = new Headers(init?.headers).get("authorization");
			if (method === "POST") {
				authsSeen.push(auth);
				postAttempt++;
				if (postAttempt === 1) {
					throw new Error("sync transport failure");
				}
				return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
			}
			return Promise.resolve(
				new Response(
					JSON.stringify({
						data: [
							{
								provider: "agy-cli",
								user: "u@example.com",
								readAt: "2026-12-03T01:00:00Z",
								windows: [{ name: "Gemini · 5 hours", used: 12, remaining: 88, pool: "Gemini" }],
							},
						],
					}),
					{ status: 200 },
				),
			);
		}) as unknown as typeof fetch;

		// First call throws synchronously inside POST; second call with same key must retry and recover.
		const first = await fetchMagpieUsage({
			configuredBaseUrl: "https://gw.example.com/v1",
			ompApiKey: "key-1",
			fetchImpl: mockFetch,
			config: baseConfig,
			nowMs: Date.parse("2026-12-03T02:10:00Z"),
			envMap: {},
		});
		const second = await fetchMagpieUsage({
			configuredBaseUrl: "https://gw.example.com/v1",
			ompApiKey: "key-1",
			fetchImpl: mockFetch,
			config: baseConfig,
			nowMs: Date.parse("2026-12-03T02:10:00Z"),
			envMap: {},
		});
		const thirdDifferentKey = await fetchMagpieUsage({
			configuredBaseUrl: "https://gw.example.com/v1",
			ompApiKey: "key-2",
			fetchImpl: mockFetch,
			config: baseConfig,
			nowMs: Date.parse("2026-12-03T02:10:00Z"),
			envMap: {},
		});

		expect(first!.limits[0].amount.used).toBe(12);
		expect(second!.limits[0].amount.used).toBe(12);
		expect(thirdDifferentKey!.limits[0].amount.used).toBe(12);
		expect(authsSeen).toEqual(["Bearer key-1", "Bearer key-1", "Bearer key-2"]);
	});

	test("fails closed on invalid OMP_MAGPIE_URL without issuing requests", async () => {
		let called = false;
		const mockFetch = (async () => {
			called = true;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;

		const report = await fetchMagpieUsage({
			configuredBaseUrl: "http://127.0.0.1:3425/v1",
			ompApiKey: "secret",
			fetchImpl: mockFetch,
			config: { ...baseConfig, gatewayUrl: "javascript:alert(1)" },
			envMap: {},
		});

		expect(report).toBeNull();
		expect(called).toBe(false);
	});
});

describe("effective OMP models config loading", () => {
	test("supports models.yaml, quoted apiKey keys, and models.json", () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-magpie-test-"));
		try {
			writeFileSync(
				join(dir, "models.yaml"),
				`providers:\n  magpie:\n    baseUrl: "https://gw.example.com/v1"\n    "apiKey": "sk-quoted"\n`,
				"utf8",
			);
			expect(loadEffectiveProviderConfig("magpie", dir)).toEqual({
				hasExplicitApiKey: true,
				baseUrl: "https://gw.example.com/v1",
			});

			writeFileSync(
				join(dir, "models.yml"),
				`providers:\n  magpie:\n    baseUrl: http://127.0.0.1:3425/v1\n    auth: none\n`,
				"utf8",
			);
			// models.yml takes precedence over models.yaml (matches OMP ConfigFile).
			expect(loadEffectiveProviderConfig("magpie", dir)).toEqual({
				hasExplicitApiKey: false,
				baseUrl: "http://127.0.0.1:3425/v1",
				authMode: "none",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("resolves OMP profile and PI_CODING_AGENT_DIR precedence", () => {
		expect(resolveOmpAgentDir({ OMP_PROFILE: "work", PI_CODING_AGENT_DIR: "/custom" }, "/home/u")).toBe(
			"/home/u/.omp/profiles/work/agent",
		);
		expect(resolveOmpAgentDir({ OMP_PROFILE: "", PI_PROFILE: "legacy", PI_CODING_AGENT_DIR: "/custom" }, "/home/u")).toBe(
			"/custom",
		);
		expect(resolveOmpAgentDir({ PI_PROFILE: "legacy" }, "/home/u")).toBe("/home/u/.omp/profiles/legacy/agent");
	});
});
