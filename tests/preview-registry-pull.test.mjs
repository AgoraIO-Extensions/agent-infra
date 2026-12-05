import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPreviewRegistryDigests } from "../deploy/ack/preview-registry-pull.ts";

const digest = "sha256:" + "a".repeat(64);
const prefix = "registry.example/team/agent-infra/preview/p2";
const realm = "https://registry.example/service/token";
const service = "fixture-registry";
const reference = prefix + "/web@" + digest;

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
