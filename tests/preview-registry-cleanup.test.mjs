import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { cleanPreviewImages } from "../deploy/release/preview-registry-cleanup.ts";

const registryEnv = {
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
const prefixSha256 = createHash("sha256")
	.update("registry.example.invalid/project/eep/agent-infra/preview/p1")
	.digest("hex");
const installed = names.map((name, i) => ({
	name,
	digest: artifact(i + 1).digest,
	prefixSha256,
}));
const web = installed.find((image) => image.name === "web");
const encode = (images) =>
	Buffer.from(JSON.stringify(images)).toString("base64");
const env = { ...registryEnv, PREVIEW_CLEANUP_IMAGES: encode(installed) };
const reply = (status, value) =>
	new Response(value === undefined ? null : JSON.stringify(value), { status });

function harbor(rows = [], override = () => undefined, expected = installed) {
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
		assert.ok(
			expected.some(
				(image) =>
					image.name === name &&
					image.digest === digest &&
					image.prefixSha256 === prefixSha256,
			),
			"only recorded digests in the original slot repository may be requested",
		);
		const call = { name, digest, method };
		calls.push(call);
		const overridden = override(call);
		if (overridden) return overridden;
		if (name !== "web") return reply(404);
		if (method === "DELETE") return reply(items.delete(digest) ? 200 : 404);
		assert.equal(method, "GET");
		assert.equal(url.searchParams.get("with_tag"), "true");
		return items.has(digest) ? reply(200, items.get(digest)) : reply(404);
	};
	return { fetch, calls, items };
}

test("cleanup deletes only the installed digest and leaves other builds in the same repository", async () => {
	const candidate = artifact(names.indexOf("web") + 1);
	const otherBuild = artifact(101);
	const { fetch, calls, items } = harbor([candidate, otherBuild]);
	assert.deepEqual(await cleanPreviewImages(env, fetch), {
		deleted: [{ name: web.name, digest: web.digest }],
		preserved: 0,
	});
	assert.deepEqual([...items.keys()], [otherBuild.digest]);
	assert.deepEqual(new Set(calls.map((call) => call.name)), new Set(names));
	assert.deepEqual(
		calls.filter((call) => call.name === "web").map((call) => call.method),
		["GET", "DELETE", "GET"],
	);
	assert.deepEqual(await cleanPreviewImages(env, fetch), {
		deleted: [],
		preserved: 0,
	});
});

test("cleanup follows installed revisions and retains digests from other repository prefixes", async () => {
	const prior = artifact(names.indexOf("web") + 1);
	const next = artifact(101);
	const builtOnly = artifact(102);
	const migrated = artifact(103);
	const previousPrefix = createHash("sha256")
		.update("registry.example.invalid/old-project/eep/agent-infra/preview/p1")
		.digest("hex");
	const newerWeb = { ...web, digest: next.digest };
	const movedWeb = {
		...web,
		digest: migrated.digest,
		prefixSha256: previousPrefix,
	};
	const history = [
		...installed,
		...installed.map((image) => (image.name === "web" ? newerWeb : image)),
		movedWeb,
		movedWeb,
	];
	const { fetch, items, calls } = harbor(
		[prior, next, builtOnly, migrated],
		undefined,
		history,
	);
	const result = await cleanPreviewImages(
		{ ...env, PREVIEW_CLEANUP_IMAGES: encode(history) },
		fetch,
	);
	assert.deepEqual(result, {
		deleted: [web, newerWeb].map(({ name, digest }) => ({ name, digest })),
		preserved: 1,
	});
	assert.deepEqual([...items.keys()], [builtOnly.digest, migrated.digest]);
	assert.deepEqual(
		calls
			.filter((call) => call.name === "web")
			.map(({ method, digest }) => [method, digest]),
		[
			["GET", prior.digest],
			["DELETE", prior.digest],
			["GET", prior.digest],
			["GET", next.digest],
			["DELETE", next.digest],
			["GET", next.digest],
		],
	);
	assert.equal(
		calls.filter((call) => call.name !== "web").length,
		names.length - 1,
	);
});

test("cleanup preserves untagged artifacts, old tags and aliases on an installed digest", async () => {
	const item = artifact(names.indexOf("web") + 1);
	for (const tags of [
		[],
		null,
		[{ name: "old" }],
		[...item.tags, { name: "retained" }],
	]) {
		const { fetch, calls } = harbor([{ ...item, tags }]);
		assert.deepEqual(await cleanPreviewImages(env, fetch), {
			deleted: [],
			preserved: 1,
		});
		assert.ok(calls.every((call) => call.method === "GET"));
	}
});

test("cleanup only reaches the selected slot and preserves foreign prefixes", async () => {
	const selected = "p5";
	const selectedHash = createHash("sha256")
		.update(registryEnv.MIRROR_REPOSITORY_PREFIX + "/preview/p5")
		.digest("hex");
	const otherHashes = [
		prefixSha256,
		createHash("sha256")
			.update(registryEnv.MIRROR_REPOSITORY_PREFIX + "/preview/p2")
			.digest("hex"),
		createHash("sha256")
			.update(registryEnv.MIRROR_REPOSITORY_PREFIX)
			.digest("hex"),
	];
	const all = [selectedHash, ...otherHashes].flatMap((hash) =>
		installed.map((image) => ({ ...image, prefixSha256: hash })),
	);
	const requests = [];
	const selectedEnv = {
		...env,
		PREVIEW_SLOT: selected,
		PREVIEW_CLEANUP_IMAGES: encode(all),
	};
	const result = await cleanPreviewImages(selectedEnv, async (target) => {
		requests.push(target);
		assert.match(
			decodeURIComponent(decodeURIComponent(target)),
			/\/preview\/p5\//u,
		);
		return reply(404);
	});
	assert.deepEqual(result, { deleted: [], preserved: 30 });
	assert.equal(requests.length, 10);
	await assert.rejects(
		cleanPreviewImages({ ...selectedEnv, PREVIEW_SLOT: "prod" }, () => {
			assert.fail("production must be rejected before registry access");
		}),
		/PREVIEW_SLOT_INVALID/u,
	);
});

test("an explicitly empty installed image list performs no registry requests", async () => {
	const { fetch, calls } = harbor();
	assert.deepEqual(
		await cleanPreviewImages({ PREVIEW_CLEANUP_IMAGES: encode([]) }, fetch),
		{ deleted: [], preserved: 0 },
	);
	assert.deepEqual(calls, []);
});

test("missing, malformed and noncanonical installation inputs fail before any registry request", async () => {
	const malformed = Buffer.from("sensitive-input").toString("base64");
	for (const encoded of [
		undefined,
		"",
		malformed,
		encode(null),
		encode({}),
		encode(installed) + "!",
		encode(installed.slice(0, -1)),
		encode([...installed.slice(0, -1), web]),
		encode([
			...installed.slice(0, -1),
			{ ...installed.at(-1), prefixSha256: "other-prefix" },
		]),
		encode([
			...installed.slice(0, -1),
			{ ...installed.at(-1), prefixSha256: undefined },
		]),
		encode([
			...installed.slice(0, -1),
			{ name: "other/project", digest: web.digest },
		]),
		encode([
			...installed.slice(0, -1),
			{ ...installed.at(-1), digest: "invalid" },
		]),
	]) {
		const { fetch, calls } = harbor();
		await assert.rejects(
			cleanPreviewImages({ ...env, PREVIEW_CLEANUP_IMAGES: encoded }, fetch),
			/PREVIEW_REGISTRY_INPUT_INVALID/,
		);
		assert.deepEqual(calls, []);
	}
});

test("cleanup requires Harbor to return the requested artifact digest", async () => {
	const { fetch, calls } = harbor([], () => reply(200, artifact(999)));
	await assert.rejects(
		cleanPreviewImages(env, fetch),
		/PREVIEW_REGISTRY_DIGEST_MISMATCH/,
	);
	assert.ok(calls.every((call) => call.method === "GET"));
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
	const item = artifact(names.indexOf("web") + 1);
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
		const item = artifact(names.indexOf("web") + 1);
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
	const item = artifact(names.indexOf("web") + 1);
	const { fetch } = harbor([item], (call) =>
		call.method === "DELETE" ? reply(200) : undefined,
	);
	await assert.rejects(
		cleanPreviewImages(env, fetch),
		/PREVIEW_REGISTRY_DELETE_UNCONFIRMED/,
	);
});
