import assert from "node:assert/strict";
import test from "node:test";
import { cleanPreviewImages } from "../deploy/release/preview-registry-cleanup.ts";

const env = {
	MIRROR_REPOSITORY_PREFIX: "registry.example.invalid/project/eep/agent-infra",
	MIRROR_REGISTRY_USERNAME: "preview-test-user",
	MIRROR_REGISTRY_PASSWORD: "preview-test-password",
};
const names = [
	"agent-runtime-host",
	"agent-runtime-codex",
	"agent-runtime-claude",
	"agent-runtime-opencode",
	"agent-runtime-pi",
	"custom-agent-base",
	"web",
	"platform-api",
	"platform-worker",
	"enterprise-directory-sync",
];
const artifact = (n) => {
	const hex = n.toString(16).padStart(64, "0");
	return { digest: `sha256:${hex}`, tags: [{ name: `sha256-${hex}` }] };
};
const reply = (status, value) =>
	new Response(value === undefined ? null : JSON.stringify(value), { status });

function harbor(rows = [], override = () => undefined) {
	const paths = new Map(
		names.map((name) => {
			const repo = encodeURIComponent(
				encodeURIComponent(`eep/agent-infra/preview/p1/${name}`),
			);
			return [
				`/api/v2.0/projects/project/repositories/${repo}/artifacts`,
				name,
			];
		}),
	);
	const items = new Map(rows.map((item) => [item.digest, item]));
	const calls = [];
	const fetch = async (input, options) => {
		const request = new Request(input, options);
		const url = new URL(request.url);
		assert.equal(url.origin, "https://registry.example.invalid");
		assert.ok(["error", "manual"].includes(request.redirect));
		assert.equal(
			request.headers.get("Authorization"),
			"Basic " +
				Buffer.from(
					`${env.MIRROR_REGISTRY_USERNAME}:${env.MIRROR_REGISTRY_PASSWORD}`,
				).toString("base64"),
		);
		const index = url.pathname.indexOf("/artifacts") + "/artifacts".length;
		const name = paths.get(url.pathname.slice(0, index));
		assert.ok(
			name,
			"every Harbor request must target an exact p1 mirror repository",
		);
		const digest = decodeURIComponent(url.pathname.slice(index + 1));
		const method = request.method;
		const page = Number(url.searchParams.get("page"));
		const call = { name, digest, method, page };
		calls.push(call);
		const overridden = override(call);
		if (overridden) return overridden;
		if (!digest) {
			assert.equal(method, "GET");
			assert.equal(url.searchParams.get("with_tag"), "true");
			assert.equal(url.searchParams.get("page_size"), "100");
			assert.ok(Number.isInteger(page) && page >= 1);
			if (name !== "web") return reply(404);
			return reply(
				200,
				[...items.values()].slice((page - 1) * 100, page * 100),
			);
		}
		assert.equal(name, "web");
		if (method === "DELETE") return reply(items.delete(digest) ? 200 : 404);
		assert.equal(method, "GET");
		assert.equal(url.searchParams.get("with_tag"), "true");
		return items.has(digest) ? reply(200, items.get(digest)) : reply(404);
	};
	return { fetch, calls, items };
}

test("cleanup enumerates every page before deletion, preserves other tags, and can run twice", async () => {
	const aliases = Array.from({ length: 98 }, (_, i) => {
		const item = artifact(i + 1);
		item.tags.push({ name: "retained" });
		return item;
	});
	const untagged = { ...artifact(99), tags: [] };
	const oldTag = { ...artifact(100), tags: [{ name: "previous-release" }] };
	const first = artifact(101);
	const last = artifact(102);
	const { fetch, calls, items } = harbor([
		first,
		...aliases,
		oldTag,
		untagged,
		last,
	]);
	const receipt = await cleanPreviewImages(env, fetch);
	assert.deepEqual(
		receipt.deleted.map((item) => item.name),
		["web", "web"],
	);
	assert.deepEqual(
		receipt.deleted.map((item) => item.digest).sort(),
		[first.digest, last.digest].sort(),
	);
	assert.equal(receipt.preserved, 100);
	assert.equal(items.size, 100);
	assert.deepEqual(new Set(calls.map((call) => call.name)), new Set(names));
	for (const item of [first, last]) {
		assert.deepEqual(
			calls
				.filter((call) => call.digest === item.digest)
				.map((call) => call.method),
			["GET", "DELETE", "GET"],
		);
	}
	assert.deepEqual(await cleanPreviewImages(env, fetch), {
		deleted: [],
		preserved: 100,
	});
});

test("cleanup preserves an artifact when an alias appears between listing and reading its digest", async () => {
	const item = artifact(2);
	const { fetch, calls } = harbor([item], (call) => {
		if (call.digest === item.digest && call.method === "GET")
			return reply(200, {
				...item,
				tags: [...item.tags, { name: "retained" }],
			});
	});
	assert.deepEqual(await cleanPreviewImages(env, fetch), {
		deleted: [],
		preserved: 1,
	});
	assert.ok(calls.every((call) => call.method !== "DELETE"));
});

test("cleanup fails on denied access or redirected requests without exposing request or response details", async () => {
	for (const status of [401, 403, 302]) {
		const listing = harbor(
			[],
			() =>
				new Response("private-response-detail", {
					status,
					headers: { Location: "https://other.example.invalid/" },
				}),
		);
		await assert.rejects(cleanPreviewImages(env, listing.fetch), (error) => {
			for (const value of [
				...Object.values(env),
				"registry.example.invalid",
				"private-response-detail",
				"other.example.invalid",
			])
				assert.ok(!String(error).includes(value));
			return true;
		});
		assert.equal(listing.calls.length, 1);
		assert.equal(listing.calls[0].method, "GET");
	}
});

test("cleanup requires a confirmed 404 after deletion and retries from Harbor state", async () => {
	const item = artifact(3);
	let deleted = false;
	const { fetch, calls } = harbor([item], (call) => {
		if (call.method === "DELETE") deleted = true;
		if (deleted && call.method === "GET" && call.digest === item.digest) {
			deleted = false;
			return reply(503);
		}
	});
	await assert.rejects(cleanPreviewImages(env, fetch));
	assert.deepEqual(
		calls
			.filter((call) => call.digest === item.digest)
			.map((call) => call.method),
		["GET", "DELETE", "GET"],
	);
	assert.deepEqual(await cleanPreviewImages(env, fetch), {
		deleted: [],
		preserved: 0,
	});
});

test("cleanup skips a digest concurrently removed before or during deletion", async () => {
	for (const missingAt of ["GET", "DELETE"]) {
		const item = artifact(4);
		const { fetch, items } = harbor([item], (call) => {
			if (call.digest === item.digest && call.method === missingAt) {
				items.delete(item.digest);
				return reply(404);
			}
		});
		assert.deepEqual(await cleanPreviewImages(env, fetch), {
			deleted: [],
			preserved: 0,
		});
	}
});

test("cleanup fails if the digest still exists after Harbor accepts deletion", async () => {
	const item = artifact(5);
	const { fetch } = harbor([item], (call) =>
		call.method === "DELETE" ? reply(200) : undefined,
	);
	await assert.rejects(
		cleanPreviewImages(env, fetch),
		/PREVIEW_REGISTRY_DELETE_UNCONFIRMED/,
	);
});
