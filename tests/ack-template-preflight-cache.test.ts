import assert from "node:assert/strict";
import test from "node:test";
import {
	admitTemplatePreflightImages,
	checkTemplatePreflightCaches,
} from "../deploy/ack/template-preflight-cache.ts";

const namespace = "fixture";
const image = `registry.example/agent-runtime-pi@sha256:${"a".repeat(64)}`;
const now = Date.UTC(2026, 0, 1);
const policy = {
	kind: "ValidatingAdmissionPolicy",
	metadata: {
		name: "fixture-session-image-cache",
		labels: { "app.kubernetes.io/name": "agent-infra" },
	},
	spec: {
		matchConstraints: {
			namespaceSelector: {
				matchLabels: { "kubernetes.io/metadata.name": namespace },
			},
		},
		variables: [
			{ name: "caches", expression: JSON.stringify({ "imc-123": [image] }) },
		],
	},
};
const ready = {
	metadata: {
		labels: {
			"app.kubernetes.io/name": "agent-infra",
			"agent-infra.agora.io/cache-owner": namespace,
		},
	},
	status: {
		phase: "Ready",
		imageCacheId: "imc-123",
		expireDateTime: "2026-01-02T00:00:00Z",
	},
	spec: { images: [image] },
};
type CacheCheck = Parameters<typeof checkTemplatePreflightCaches>[0];
const check = (
	caches: ReturnType<CacheCheck["readCaches"]>,
	policies: CacheCheck["policies"] = [policy],
	images = [image],
) =>
	checkTemplatePreflightCaches({
		namespace,
		images,
		policies,
		readCaches: () => caches,
		now,
	});

test("advisory Failed and Pending caches never delay or reject preflight", () => {
	for (const phase of ["Pending", "Failed"]) {
		let reads = 0;
		checkTemplatePreflightCaches({
			namespace,
			images: [image],
			policies: [],
			readCaches: () => {
				reads++;
				return [{ ...ready, status: { ...ready.status, phase } }];
			},
		});
		assert.equal(reads, 0);
	}
});

test("strict admission binds each complete group to its current Ready provider cache", () => {
	check([ready]);
	for (const cache of [
		{ ...ready, status: { ...ready.status, phase: "Pending" } },
		{ ...ready, status: { ...ready.status, phase: "Failed" } },
		{ ...ready, status: { ...ready.status, imageCacheId: "imc-456" } },
		{
			...ready,
			status: { ...ready.status, expireDateTime: "2026-01-01T00:01:00Z" },
		},
		{
			...ready,
			metadata: {
				...ready.metadata,
				deletionTimestamp: "2026-01-01T00:00:00Z",
			},
		},
		{ ...ready, spec: { images: [image, "another-image"] } },
	])
		assert.throws(() => check([cache]), /CACHE_NOT_READY/u);
	assert.throws(() => check([]), /CACHE_NOT_READY/u);
	assert.throws(() => check([ready, ready]), /CACHE_NOT_READY/u);
	assert.throws(
		() => check([ready], [policy], ["another-image"]),
		/CACHE_GROUP_MISSING/u,
	);
	assert.throws(
		() => check([ready], [{ ...policy, metadata: { name: "foreign" } }]),
		/CACHE_POLICY_INVALID/u,
	);
	assert.throws(
		() =>
			checkTemplatePreflightCaches({
				namespace,
				images: [image],
				policies: [],
				strictRequested: true,
				readCaches: () =>
					assert.fail("missing policy must fail before reading caches"),
			}),
		/CACHE_POLICY_MISSING/u,
	);
});

test("strict caches belong to the owning chart or the upstream release cache controller", () => {
	const cache = (labels: Record<string, unknown>) => ({
		...ready,
		metadata: { labels },
	});
	check([
		cache({
			"agent-infra.agora.io/cache-owner": "agent-infra-release-cache-v1",
		}),
	]);
	for (const labels of [
		{},
		{ "agent-infra.agora.io/cache-owner": namespace },
		{ ...ready.metadata.labels, "agent-infra.agora.io/cache-owner": "foreign" },
	])
		assert.throws(() => check([cache(labels)]), /CACHE_OWNER_MISMATCH/u);
});

test("strict admission requires exactly one provider ID per unordered image group", () => {
	const other = `registry.example/worker@sha256:${"b".repeat(64)}`;
	const group = [image, other];
	const groups = { "imc-123": group, "imc-456": [...group].reverse() };
	const policyWithOverlap = {
		...policy,
		spec: {
			...policy.spec,
			variables: [{ name: "caches", expression: JSON.stringify(groups) }],
		},
	};
	const caches = Object.entries(groups).map(([imageCacheId, images]) => ({
		...ready,
		status: { ...ready.status, imageCacheId },
		spec: { images },
	}));
	assert.throws(
		() => check(caches, [policyWithOverlap]),
		/CACHE_GROUP_AMBIGUOUS/u,
	);
});

test("checks active and rendered caches but requires the singleton in the target policy", () => {
	const other = `registry.example/worker@sha256:${"b".repeat(64)}`;
	const target = {
		...policy,
		spec: {
			...policy.spec,
			variables: [
				{ name: "caches", expression: JSON.stringify({ "imc-456": [other] }) },
			],
		},
	};
	const successor = {
		...ready,
		status: { ...ready.status, imageCacheId: "imc-456" },
		spec: { images: [other] },
	};
	check([ready, successor], [policy, target], [other]);
	assert.throws(() => check([ready, successor], [policy, target], [image]), {
		message: "TEMPLATE_PREFLIGHT_CACHE_GROUP_MISSING",
	});
	assert.throws(() => check([successor], [policy, target], [other]), {
		message: "TEMPLATE_PREFLIGHT_CACHE_NOT_READY",
	});
	assert.throws(
		() =>
			check([
				{
					...ready,
					status: {
						...ready.status,
						expireDateTime: new Date(now + 300_000).toISOString(),
					},
				},
			]),
		{ message: "TEMPLATE_PREFLIGHT_CACHE_NOT_READY" },
	);
});

test("redacts malformed cache policy expressions", () => {
	const invalid = {
		...policy,
		spec: {
			...policy.spec,
			variables: [
				{ name: "caches", expression: "SYNTHETIC_PRIVATE_POLICY_TEXT" },
			],
		},
	};
	assert.throws(() => check([ready], [invalid]), {
		message: "TEMPLATE_PREFLIGHT_CACHE_POLICY_INVALID",
	});
});

test("admission reads the active policy first and validates all matching rendered policies against one list", () => {
	const targetImage = image.replace("agent-runtime-pi", "agent-runtime-codex");
	const target = {
		...policy,
		spec: {
			...policy.spec,
			variables: [
				{
					name: "caches",
					expression: JSON.stringify({ "imc-456": [targetImage] }),
				},
			],
		},
	};
	const inventory = [
		ready,
		{
			...ready,
			status: { ...ready.status, imageCacheId: "imc-456" },
			spec: { images: [targetImage] },
		},
	];
	const foreign = JSON.stringify({ ...policy, metadata: { name: "foreign" } });
	const renderedManifest = [foreign, JSON.stringify(target)].join("\n---\n");
	const run = (images: string[], caches: typeof inventory) => {
		const reads: string[] = [];
		const action = () =>
			admitTemplatePreflightImages({
				namespace,
				images,
				renderedManifest,
				now,
				readActivePolicy: (name) => {
					reads.push(name);
					return JSON.stringify(policy);
				},
				readCaches: () => {
					reads.push("inventory");
					return caches;
				},
			});
		return { action, reads };
	};
	const good = run([targetImage], inventory);
	good.action();
	assert.deepEqual(good.reads, [policy.metadata.name, "inventory"]);
	const onlyActive = run([image], inventory);
	assert.throws(onlyActive.action, {
		message: "TEMPLATE_PREFLIGHT_CACHE_GROUP_MISSING",
	});
	assert.deepEqual(onlyActive.reads, good.reads);
	const staleActive = run([targetImage], inventory.slice(1));
	assert.throws(staleActive.action, {
		message: "TEMPLATE_PREFLIGHT_CACHE_NOT_READY",
	});
	assert.deepEqual(staleActive.reads, good.reads);
});

test("cache admission returns fixed errors for malformed policy, render and read failures", () => {
	const options = {
		namespace,
		images: [image],
		now,
		readActivePolicy: () => "",
		readCaches: () => assert.fail("inventory read"),
	};
	assert.throws(
		() =>
			admitTemplatePreflightImages({
				...options,
				readActivePolicy: () => "unparseable fixture",
			}),
		{
			message: "TEMPLATE_PREFLIGHT_CACHE_POLICY_INVALID",
		},
	);
	assert.throws(
		() =>
			admitTemplatePreflightImages({
				...options,
				renderedManifest: "broken: [",
			}),
		{
			message: "TEMPLATE_PREFLIGHT_RENDER_INVALID",
		},
	);
	const failure = () => {
		throw new Error("SYNTHETIC_PRIVATE_CANARY");
	};
	assert.throws(
		() =>
			admitTemplatePreflightImages({ ...options, readActivePolicy: failure }),
		{
			message: "TEMPLATE_PREFLIGHT_CACHE_READ_FAILED",
		},
	);
	assert.throws(
		() =>
			admitTemplatePreflightImages({
				...options,
				readActivePolicy: () => JSON.stringify(policy),
				readCaches: failure,
			}),
		{
			message: "TEMPLATE_PREFLIGHT_CACHE_READ_FAILED",
		},
	);
});
