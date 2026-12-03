import { describe, expect, test } from "bun:test";
import {
	DEFAULT_GATEWAY_ORIGIN,
	type MagpieQuotaEntry,
	type MagpieUsageConfig,
	SENTINEL_API_KEY_ENV,
	buildUsageReport,
	deriveStatus,
	fetchMagpieUsage,
	formatUsageSummary,
	parseModelsYamlProvider,
	parseWindowMeta,
	resolveGatewayOrigin,
	shouldRefreshEntry,
} from "../src/magpie.ts";

const baseConfig: MagpieUsageConfig = {
	ompProvider: "magpie",
	autoRefresh: true,
	refreshMaxAgeMs: 4 * 60 * 1000,
	getTimeoutMs: 5_000,
	refreshTimeoutMs: 25_000,
};

describe("resolveGatewayOrigin", () => {
	test("strips trailing /v1 from models.yml baseUrl", () => {
		expect(resolveGatewayOrigin("http://127.0.0.1:3425/v1")).toBe("http://127.0.0.1:3425");
		expect(resolveGatewayOrigin("http://127.0.0.1:3425/v1/")).toBe("http://127.0.0.1:3425");
	});

	test("prefers env override over baseUrl", () => {
		expect(resolveGatewayOrigin("http://127.0.0.1:3425/v1", "https://gw.example.com/proxy/v1")).toBe(
			"https://gw.example.com/proxy",
		);
	});

	test("accepts bare host:port and rejects non-http schemes", () => {
		expect(resolveGatewayOrigin("127.0.0.1:3425/v1")).toBe("http://127.0.0.1:3425");
		expect(resolveGatewayOrigin(undefined, undefined)).toBe(DEFAULT_GATEWAY_ORIGIN);
		expect(resolveGatewayOrigin("ftp://127.0.0.1:3425")).toBe(DEFAULT_GATEWAY_ORIGIN);
		expect(resolveGatewayOrigin("javascript:alert(1)")).toBe(DEFAULT_GATEWAY_ORIGIN);
	});
});

describe("parseWindowMeta", () => {
	test("parses Magpie pool dot-separated window names", () => {
		expect(parseWindowMeta("Gemini · 7 days", "Gemini")).toEqual({
			pool: "Gemini",
			windowId: "7d",
			windowLabel: "7 days",
			durationMs: 7 * 86_400_000,
			displayLabel: "Gemini 7 days",
		});

		expect(parseWindowMeta("Claude & GPT · 5 hours", "Claude & GPT")).toEqual({
			pool: "Claude & GPT",
			windowId: "5h",
			windowLabel: "5 hours",
			durationMs: 5 * 3_600_000,
			displayLabel: "Claude & GPT 5 hours",
		});
	});

	test("handles shorthand and unknown labels", () => {
		expect(parseWindowMeta("5h")).toMatchObject({
			windowId: "5h",
			windowLabel: "5 hours",
			durationMs: 5 * 3_600_000,
		});
		expect(parseWindowMeta("Weekly")).toMatchObject({
			windowId: "7d",
			windowLabel: "7 days",
			durationMs: 7 * 86_400_000,
		});
		expect(parseWindowMeta("Custom Bucket")).toMatchObject({
			windowId: "custom-bucket",
			windowLabel: "Custom Bucket",
		});
	});
});

describe("deriveStatus", () => {
	test("classifies ok, warning, exhausted, and unknown", () => {
		expect(deriveStatus(0)).toBe("ok");
		expect(deriveStatus(79.9)).toBe("ok");
		expect(deriveStatus(80)).toBe("warning");
		expect(deriveStatus(99.9)).toBe("warning");
		expect(deriveStatus(100)).toBe("exhausted");
		expect(deriveStatus(-1)).toBe("unknown");
		expect(deriveStatus(Number.NaN)).toBe("unknown");
	});
});

describe("shouldRefreshEntry", () => {
	const now = Date.parse("2026-12-03T02:10:00Z");

	test("refreshes unread agy-cli entry with empty windows", () => {
		expect(
			shouldRefreshEntry(
				{
					provider: "agy-cli",
					windows: [],
					error: "not read yet: magpie reads allowances only when you ask",
				},
				now,
				240_000,
			),
		).toBe(true);
	});

	test("does not refresh entry with unrelated error and empty windows", () => {
		expect(
			shouldRefreshEntry(
				{
					provider: "agy-cli",
					windows: [],
					error: "unauthorized: invalid credentials",
				},
				now,
				240_000,
			),
		).toBe(false);
	});

	test("skips refresh when readAt is fresh and refreshes when stale", () => {
		const fresh: MagpieQuotaEntry = {
			provider: "agy-cli",
			readAt: "2026-12-03T02:08:00Z",
			windows: [{ name: "Gemini · 5 hours", used: 10 }],
		};
		const stale: MagpieQuotaEntry = {
			provider: "agy-cli",
			readAt: "2026-12-03T02:04:00Z",
			windows: [{ name: "Gemini · 5 hours", used: 10 }],
		};
		expect(shouldRefreshEntry(fresh, now, 240_000)).toBe(false);
		expect(shouldRefreshEntry(stale, now, 240_000)).toBe(true);
	});
});

describe("buildUsageReport", () => {
	test("sorts shorter windows first within each pool and maps percentages", () => {
		const entries: MagpieQuotaEntry[] = [
			{
				provider: "agy-cli",
				user: "user@example.com",
				readAt: "2026-12-03T02:09:13Z",
				windows: [
					{
						name: "Gemini · 7 days",
						used: 7.611227,
						remaining: 92.388773,
						resetsAt: "2026-12-10T00:35:22Z",
						pool: "Gemini",
					},
					{
						name: "Gemini · 5 hours",
						used: 20.734239,
						remaining: 79.265761,
						resetsAt: "2026-12-03T05:35:22Z",
						pool: "Gemini",
					},
					{ name: "Claude & GPT · 7 days", used: 0, remaining: 100, pool: "Claude & GPT" },
					{ name: "Claude & GPT · 5 hours", used: 85, remaining: 15, pool: "Claude & GPT" },
				],
			},
		];

		const report = buildUsageReport(entries, {
			ompProvider: "magpie",
			nowMs: Date.parse("2026-12-03T02:10:00Z"),
		});
		expect(report).not.toBeNull();
		expect(report!.provider).toBe("magpie");
		expect(report!.fetchedAt).toBe(Date.parse("2026-12-03T02:09:13Z"));
		expect(report!.metadata).toEqual({ email: "user@example.com", planType: "agy-cli" });
		expect(report!.limits.map(l => l.label)).toEqual([
			"Gemini 5 hours",
			"Gemini 7 days",
			"Claude & GPT 5 hours",
			"Claude & GPT 7 days",
		]);
		expect(report!.limits[0].amount.used).toBe(20.73);
		expect(report!.limits[0].amount.remaining).toBe(79.27);
		expect(report!.limits[0].status).toBe("ok");
		expect(report!.limits[2].status).toBe("warning");
		expect(formatUsageSummary(report!)).toContain("Gemini 5 hours: 20.7% used (ok)");
	});

	test("disambiguates multi-account entries and applies providerFilter", () => {
		const entries: MagpieQuotaEntry[] = [
			{
				provider: "agy-cli",
				user: "a@example.com",
				windows: [{ name: "Gemini · 5 hours", used: 10, pool: "Gemini" }],
			},
			{
				provider: "claude",
				user: "b@example.com",
				windows: [{ name: "5 hours", used: 100 }],
			},
		];

		const all = buildUsageReport(entries, { ompProvider: "magpie", nowMs: 1_000 });
		expect(all!.limits.map(l => l.label)).toEqual([
			"agy-cli (a@example.com) Gemini 5 hours",
			"claude (b@example.com) 5 hours",
		]);
		expect(all!.limits[1].status).toBe("exhausted");

		const filtered = buildUsageReport(entries, {
			ompProvider: "magpie",
			nowMs: 1_000,
			providerFilter: ["agy-cli"],
		});
		expect(filtered!.limits).toHaveLength(1);
		expect(filtered!.limits[0].label).toBe("Gemini 5 hours");
	});

	test("returns null when no entries contain windows", () => {
		expect(
			buildUsageReport([{ provider: "agy-cli", windows: [], error: "not read yet" }], {
				ompProvider: "magpie",
				nowMs: 1_000,
			}),
		).toBeNull();
	});
});

describe("fetchMagpieUsage", () => {
	test("triggers POST refresh when unread and omits Authorization for unset sentinel key", async () => {
		const calls: Array<{ url: string; method: string; auth: string | null }> = [];
		let refreshed = false;

		const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const headers = new Headers(init?.headers);
			calls.push({ url, method, auth: headers.get("authorization") });

			if (method === "POST" && url.includes("/v1/magpie/quotas/refresh?provider=agy-cli")) {
				refreshed = true;
				return new Response(JSON.stringify({ data: [] }), { status: 200 });
			}
			if (method === "GET" && url.endsWith("/v1/magpie/quotas")) {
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

		const prevEnv = process.env[SENTINEL_API_KEY_ENV];
		delete process.env[SENTINEL_API_KEY_ENV];
		try {
			const report = await fetchMagpieUsage({
				baseUrl: "http://127.0.0.1:3425/v1",
				apiKey: SENTINEL_API_KEY_ENV,
				fetchImpl: mockFetch,
				config: baseConfig,
				nowMs: Date.parse("2026-12-03T02:10:00Z"),
			});
			expect(report).not.toBeNull();
			expect(report!.limits[0].amount.used).toBe(15);
			expect(calls).toEqual([
				{ url: "http://127.0.0.1:3425/v1/magpie/quotas", method: "GET", auth: null },
				{ url: "http://127.0.0.1:3425/v1/magpie/quotas/refresh?provider=agy-cli", method: "POST", auth: null },
				{ url: "http://127.0.0.1:3425/v1/magpie/quotas", method: "GET", auth: null },
			]);
		} finally {
			if (prevEnv !== undefined) process.env[SENTINEL_API_KEY_ENV] = prevEnv;
		}
	});

	test("sends Bearer token for real API key and skips refresh when cache is fresh", async () => {
		const calls: Array<{ method: string; auth: string | null }> = [];
		const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			calls.push({ method: init?.method ?? "GET", auth: headers.get("authorization") });
			return new Response(
				JSON.stringify({
					data: [
						{
							provider: "agy-cli",
							user: "u@example.com",
							readAt: "2026-12-03T02:09:30Z",
							windows: [{ name: "Gemini · 5 hours", used: 42, remaining: 58, pool: "Gemini" }],
						},
					],
				}),
				{ status: 200 },
			);
		}) as unknown as typeof fetch;

		const report = await fetchMagpieUsage({
			baseUrl: "https://magpie.example.com/v1",
			apiKey: "mgp_live_secret",
			fetchImpl: mockFetch,
			config: baseConfig,
			nowMs: Date.parse("2026-12-03T02:10:00Z"),
		});
		expect(report).not.toBeNull();
		expect(report!.limits[0].amount.used).toBe(42);
		expect(calls).toEqual([{ method: "GET", auth: "Bearer mgp_live_secret" }]);
	});

	test("falls back to stale cached data if refresh fails", async () => {
		const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "POST") {
				return new Response("upstream timeout", { status: 504 });
			}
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
		}) as unknown as typeof fetch;

		const report = await fetchMagpieUsage({
			baseUrl: "http://127.0.0.1:3425/v1",
			fetchImpl: mockFetch,
			config: baseConfig,
			nowMs: Date.parse("2026-12-03T02:10:00Z"),
		});
		expect(report).not.toBeNull();
		expect(report!.limits[0].amount.used).toBe(33);
	});

	test("returns cached stale data promptly when caller signal aborts during slow refresh", async () => {
		const refreshStarted = Promise.withResolvers<void>();
		const refreshGate = Promise.withResolvers<void>();
		let postCount = 0;
		const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "POST") {
				postCount++;
				refreshStarted.resolve();
				await refreshGate.promise;
				return new Response(JSON.stringify({ data: [] }), { status: 200 });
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
			baseUrl: "http://127.0.0.1:3425/v1",
			signal: controller.signal,
			fetchImpl: mockFetch,
			config: baseConfig,
			nowMs: Date.parse("2026-12-03T02:10:00Z"),
		});
		await refreshStarted.promise;
		controller.abort();

		const report = await pending;
		expect(postCount).toBe(1);
		expect(report).not.toBeNull();
		expect(report!.limits[0].amount.used).toBe(27);
		refreshGate.resolve();
	});

	test("deduplicates concurrent refreshes for the same provider", async () => {
		const refreshStarted = Promise.withResolvers<void>();
		const refreshGate = Promise.withResolvers<void>();
		let postCount = 0;
		const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "POST") {
				postCount++;
				refreshStarted.resolve();
				await refreshGate.promise;
				return new Response(JSON.stringify({ data: [] }), { status: 200 });
			}
			return new Response(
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
			);
		}) as unknown as typeof fetch;

		const first = fetchMagpieUsage({
			baseUrl: "http://127.0.0.1:3425/v1",
			fetchImpl: mockFetch,
			config: baseConfig,
			nowMs: Date.parse("2026-12-03T02:10:00Z"),
		});
		await refreshStarted.promise;
		const second = fetchMagpieUsage({
			baseUrl: "http://127.0.0.1:3425/v1",
			fetchImpl: mockFetch,
			config: baseConfig,
			nowMs: Date.parse("2026-12-03T02:10:00Z"),
		});
		await Promise.resolve();
		refreshGate.resolve();

		const [a, b] = await Promise.all([first, second]);
		expect(postCount).toBe(1);
		expect(a!.limits[0].amount.used).toBe(12);
		expect(b!.limits[0].amount.used).toBe(12);
	});
});

describe("parseModelsYamlProvider", () => {
	test("extracts direct apiKey presence and baseUrl without matching nested keys or empty values", () => {
		const keylessYaml = `
providers:
  magpie:
    baseUrl: http://127.0.0.1:3425/v1
    api: openai-completions
    auth: none
    modelOverrides:
      foo:
        apiKey: nested-should-not-match
  other:
    apiKey: sk-other
`;
		expect(parseModelsYamlProvider(keylessYaml, "magpie")).toEqual({
			hasApiKey: false,
			baseUrl: "http://127.0.0.1:3425/v1",
		});
		expect(parseModelsYamlProvider(keylessYaml, "other")).toEqual({
			hasApiKey: true,
		});

		const keyedYaml = `
providers:
  magpie:
    baseUrl: "https://gw.example.com/v1" # inline comment
    apiKey: sk-real-key # inline comment
`;
		expect(parseModelsYamlProvider(keyedYaml, "magpie")).toEqual({
			hasApiKey: true,
			baseUrl: "https://gw.example.com/v1",
		});

		const emptyKeyYaml = `
providers:
  magpie:
    apiKey: ""
`;
		expect(parseModelsYamlProvider(emptyKeyYaml, "magpie")).toEqual({
			hasApiKey: false,
		});
	});
});
