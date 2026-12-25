import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPreviewRegistryDigests } from "../deploy/ack/preview-registry-pull.ts";

const digest = "sha256:" + "a".repeat(64);
const prefix = "registry.example/team/agent-infra/preview/p2";
const realm = "https://registry.example/service/token";
const service = "fixture-registry";
const reference = prefix + "/web@" + digest;

for (const [index, step] of ["challenge", "token", "manifest"].entries())
	test(
		"initial p3 expiry before the " + step + " preserves only earlier requests",
		async () => {
			const calls = [];
			let checks = 0;
			const scope = prefix.replace("/preview/p2", "/preview/p3");
			await assert.rejects(
				checkPreviewRegistryDigests({
					prefix: scope,
					references: [scope + "/web@" + digest],
					authority: { realm, service },
					auth: "fixture-basic",
					beforeRequest() {
						if (checks++ === index)
							throw new Error("PREVIEW_INITIAL_NETWORK_INVALID");
					},
					async fetch(url) {
						calls.push(new URL(url).pathname);
						if (calls.length === 1)
							return new Response(null, {
								status: 401,
								headers: {
									"www-authenticate": `Bearer realm="${realm}",service="${service}"`,
								},
							});
						if (calls.length === 2) return Response.json({ token: "fixture" });
						return new Response(null, {
							headers: { "docker-content-digest": digest },
						});
					},
				}),
				/PREVIEW_INITIAL_NETWORK_INVALID/,
			);
			assert.deepEqual(calls, ["/v2/", "/service/token"].slice(0, index));
			assert.equal(checks, index + 1);
		},
	);

test("a failed initial pull leaves its outstanding token request unable to start a manifest read", async () => {
	const scope = prefix.replace("/preview/p2", "/preview/p3");
	const calls = [];
	const late = Promise.withResolvers();
	await assert.rejects(
		checkPreviewRegistryDigests({
			prefix: scope,
			references: ["web", "api"].map(
				(name) => scope + "/" + name + "@" + digest,
			),
			authority: { realm, service },
			auth: "fixture-basic",
			beforeRequest() {},
			async fetch(url) {
				calls.push(new URL(url).pathname);
				if (calls.length === 1)
					return new Response(null, {
						status: 401,
						headers: {
							"www-authenticate": `Bearer realm="${realm}",service="${service}"`,
						},
					});
				if (calls.length === 2) throw new Error("unavailable");
				return late.promise;
			},
		}),
		/PREVIEW_RELEASE_IMAGES_UNAVAILABLE/,
	);
	late.resolve(Response.json({ token: "fixture" }));
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(calls, ["/v2/", "/service/token", "/service/token"]);
});

test("a protected preview pull check verifies the exact digest through its approved read-only Registry realm", async () => {
	const calls = [];
	const fetch = async (url, opts) => {
		calls.push([new URL(url), opts]);
		if (calls.length === 1)
			return new Response(null, {
				status: 401,
				headers: {
					"www-authenticate": `Bearer realm="${realm}",service="${service}"`,
				},
			});
		if (calls.length === 2)
			return Response.json({ token: "read-only-test-token" });
		return new Response(null, { headers: { "docker-content-digest": digest } });
	};
	assert.equal(
		await checkPreviewRegistryDigests({
			prefix,
			references: [reference],
			authority: { realm, service },
			auth: "fixture-basic",
			fetch,
		}),
		1,
	);
	assert.deepEqual(
		calls.map(([url, opts]) => [
			url.pathname,
			opts.method ?? "GET",
			opts.redirect,
		]),
		[
			["/v2/", "GET", "error"],
			["/service/token", "GET", "error"],
			[
				"/v2/team/agent-infra/preview/p2/web/manifests/" + digest,
				"HEAD",
				"error",
			],
		],
	);
	assert.equal(
		calls[1][0].searchParams.get("scope"),
		"repository:team/agent-infra/preview/p2/web:pull",
	);
	assert.equal(calls[1][1].headers.authorization, "Basic fixture-basic");
	assert.equal(
		calls[2][1].headers.authorization,
		"Bearer read-only-test-token",
	);
});

test("a foreign Registry path or unapproved challenge cannot receive the preview pull credential", async () => {
	const authority = { realm, service };
	const foreign = (slot) =>
		reference.replace("/preview/p2/", slot ? "/preview/" + slot + "/" : "/");
	for (const wrong of [foreign("p3"), foreign("p1"), foreign("")]) {
		await assert.rejects(
			checkPreviewRegistryDigests({
				prefix,
				references: [wrong],
				authority,
				auth: "fixture-basic",
				fetch: async () => assert.fail("wrong input must not be contacted"),
			}),
			/PREVIEW_RELEASE_IMAGES_INVALID/,
		);
	}
	const calls = [];
	await assert.rejects(
		checkPreviewRegistryDigests({
			prefix,
			references: [reference],
			authority,
			auth: "fixture-basic",
			fetch: async (url, options) => {
				calls.push({ url, authorization: options.headers?.authorization });
				return new Response(null, {
					status: 401,
					headers: {
						"www-authenticate": `Bearer realm="https://auth.example/foreign",service="${service}"`,
					},
				});
			},
		}),
		/PREVIEW_RELEASE_IMAGES_UNAVAILABLE/,
	);
	assert.deepEqual(calls, [
		{ url: "https://registry.example/v2/", authorization: undefined },
	]);
});

test("a readable response without the approved physical digest does not pass", async () => {
	await assert.rejects(
		checkPreviewRegistryDigests({
			prefix,
			references: [reference],
			authority: { realm, service },
			auth: "fixture-basic",
			fetch: async (url) => {
				const path = new URL(url).pathname;
				if (path === "/v2/") {
					return new Response(null, {
						status: 401,
						headers: {
							"www-authenticate": `Bearer realm="${realm}",service="${service}"`,
						},
					});
				}
				if (path === "/service/token")
					return Response.json({ token: "fixture" });
				return new Response(null, {
					headers: { "docker-content-digest": `sha256:${"b".repeat(64)}` },
				});
			},
		}),
		/PREVIEW_RELEASE_IMAGES_UNAVAILABLE/,
	);
});

test("approved PostgreSQL stays in its shared repository without granting other images an exception", async () => {
	const postgres = prefix.replace("/preview/p2", "") + "/postgres@" + digest;
	const authority = { realm, service };
	const calls = [];
	const verify = (references, approvedPostgres = postgres) =>
		checkPreviewRegistryDigests({
			prefix,
			references,
			approvedPostgres,
			authority,
			auth: "fixture-basic",
			fetch: async (url) => {
				const path = new URL(url).pathname;
				calls.push(path);
				if (path === "/v2/")
					return new Response(null, {
						status: 401,
						headers: {
							"www-authenticate": `Bearer realm="${realm}",service="${service}"`,
						},
					});
				if (path === "/service/token")
					return Response.json({ token: "fixture" });
				return new Response(null, {
					headers: { "docker-content-digest": digest },
				});
			},
		});
	assert.equal(await verify([reference, postgres]), 1);
	assert.equal(calls.length, 3);
	assert.ok(calls.every((path) => !path.includes("/postgres/")));
	calls.length = 0;
	for (const [foreign, approved] of [
		[postgres.replace("a".repeat(64), "b".repeat(64)), postgres],
		[postgres.replace("/postgres@", "/platform-worker@"), postgres],
		[postgres.replace("/postgres@", "/preview/p3/postgres@"), postgres],
		[
			postgres.replace("/postgres@", "/preview/p3/postgres@"),
			postgres.replace("/postgres@", "/preview/p3/postgres@"),
		],
	])
		await assert.rejects(
			verify([reference, foreign], approved),
			/PREVIEW_RELEASE_IMAGES_INVALID/,
		);
	assert.deepEqual(calls, []);
});
