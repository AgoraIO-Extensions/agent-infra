import assert from "node:assert/strict";
import test from "node:test";
import { parseAllDocuments, stringify } from "yaml";
import {
	type PrewarmValues,
	planProductionImageCache,
} from "../deploy/ack/production-image-cache.ts";
import { renderAckChart } from "./support/ack-chart.ts";

const scope = {
	namespace: "agent-infra",
	release: "agent-infra",
	helmHistoryNamespace: "release-history",
};
const ref = (repository: string, value: number) =>
	`registry.example.test/${repository}@sha256:${value.toString(16).padStart(64, "0")}`;
const template = (index: number) =>
	ref(["codex", "claude", "opencode", "pi"][index % 4]!, index);
const history = Array.from({ length: 98 }, (_, index) => template(index));
const current = Array.from({ length: 4 }, (_, index) => template(index + 100));
const extraImages = Array.from({ length: 25 }, (_, index) =>
	ref("explicit-image", index),
);
const retainedGroups = Array.from({ length: 20 }, (_, index) => [
	ref("explicit-template", index),
	ref("explicit-worker", index),
]);
const oldWorker = ref("worker", 1);
const newWorker = ref("worker", 2);
const oldReleaseTemplates = [
	...history,
	...Array.from({ length: 4 }, (_, index) => template(index + 200)),
];

function values(
	templates: string[],
	active: string[],
	worker: string,
	singleVersion: number,
) {
	return {
		agentVersion: "1.0.0",
		workloadNamespace: scope.namespace,
		images: { worker },
		skillHub: { enabled: true, scannerImage: ref("scanner", 1) },
		imageCaches: {
			enabled: true,
			images: [
				...active,
				worker,
				ref("api", singleVersion),
				ref("host", singleVersion),
			],
			groups: templates.map((image) => [image, worker]),
			extraImages,
			retainedGroups,
		},
	};
}

function render(
	values: ReturnType<typeof values>,
	prewarm?: { inspect: true } | PrewarmValues,
) {
	const result = renderAckChart(
		{
			...values,
			imageCaches: {
				...values.imageCaches,
				...(prewarm && { productionPrewarm: prewarm }),
			},
		},
		scope.helmHistoryNamespace,
	);
	assert.equal(result.status, 0, result.stderr);
	return result.stdout;
}

function caches(manifest: string) {
	return parseAllDocuments(manifest)
		.map((doc) => doc.toJSON())
		.filter((resource) => resource?.kind === "ImageCache");
}

function inventory(manifest: string, absentTemplates: string[] = []) {
	return {
		apiVersion: "eci.alibabacloud.com/v1",
		kind: "ImageCacheList",
		metadata: { resourceVersion: "12" },
		items: caches(manifest)
			.filter(
				(cache) =>
					cache.spec.images.length !== 2 ||
					!absentTemplates.includes(cache.spec.images[0]),
			)
			.map((cache, index) => ({
				...cache,
				metadata: {
					...cache.metadata,
					uid: `fixture-${index}`,
					annotations: {
						...cache.metadata.annotations,
						"meta.helm.sh/release-name": scope.release,
						"meta.helm.sh/release-namespace": scope.helmHistoryNamespace,
					},
				},
			})),
	};
}

test("the 98 historical templates keep exact existing specs or cold pull, and only four pair with the new Worker", () => {
	const baselineValues = values(
		oldReleaseTemplates,
		history.slice(0, 4),
		oldWorker,
		1,
	);
	const baseline = render(baselineValues);
	const candidateValues = values(
		[...current, ...history],
		current,
		newWorker,
		2,
	);
	const discovery = render(candidateValues, { inspect: true });
	const baseByName = new Map(
		caches(baseline).map((cache) => [cache.metadata.name, cache.spec]),
	);
	const legacyManifest = render(candidateValues);
	const legacy = caches(legacyManifest);
	const registryReferences = (manifest: string) =>
		new Set(manifest.match(/[a-z0-9][a-z0-9.:/_-]*@sha256:[a-f0-9]{64}/gu));
	const originalReferences = registryReferences(legacyManifest);
	assert(history.every((image) => originalReferences.has(image)));
	assert(!originalReferences.has(oldWorker));
	assert.equal(
		legacy.filter((cache) => !baseByName.has(cache.metadata.name)).length,
		109,
	);
	for (const absent of [[], history.slice(0, 49), history]) {
		const plan = planProductionImageCache({
			scope,
			revision: 172,
			baseline: () => baseline,
			baseValues: baselineValues,
			candidate: discovery,
			supported: true,
			inventory: () => inventory(baseline, absent),
		});
		assert(plan.values);
		const selected = render(candidateValues, plan.values);
		const result = caches(selected);
		assert.deepEqual(
			registryReferences(selected),
			new Set([
				...originalReferences,
				...(absent.length < history.length ? [oldWorker] : []),
			]),
			`Registry scan with ${absent.length} of 98 historical groups absent`,
		);
		const added = result.filter(
			(cache) => !baseByName.has(cache.metadata.name),
		);
		assert.equal(added.length, 11);
		assert.deepEqual(
			added
				.filter((cache) => cache.spec.images.length === 2)
				.map((cache) => cache.spec.images),
			current.map((template) => [template, newWorker]),
		);
		const exact = result.filter((cache) => cache.spec.images[1] === oldWorker);
		assert.equal(exact.length, history.length - absent.length);
		for (const cache of exact)
			assert.deepEqual(cache.spec, baseByName.get(cache.metadata.name));
		assert.deepEqual(
			result
				.filter((cache) => extraImages.includes(cache.spec.images[0]))
				.map((cache) => cache.spec.images),
			extraImages.map((image) => [image]),
		);
		assert.deepEqual(
			result
				.filter((cache) =>
					retainedGroups.some((group) => group[0] === cache.spec.images[0]),
				)
				.map((cache) => cache.spec.images),
			retainedGroups,
		);
		const report = plan.receipt(selected);
		assert.deepEqual(report.history, {
			retained: history.length - absent.length,
			notPrewarmed: absent.length,
		});
		assert.deepEqual(report.manifest, {
			added: 11,
			removed: 11 + absent.length,
			changed: 0,
			unchanged: 143 - absent.length,
		});
		assert(!JSON.stringify(report).includes("registry.example.test"));
	}
});

test("consecutive upgrades use the stored historical selection and deduplicate explicit overlaps", () => {
	const active = [...current];
	const template = history[0]!;
	const baselineValues = values([...active, template], active, oldWorker, 1);
	const baseline = render(baselineValues);
	const firstValues = values([...active, template], active, newWorker, 1);
	const first = planProductionImageCache({
		scope,
		revision: 172,
		baseline: () => baseline,
		baseValues: baselineValues,
		candidate: render(firstValues, { inspect: true }),
		supported: true,
		inventory: () => inventory(baseline),
	});
	assert(first.values);
	const firstRender = render(firstValues, first.values);
	const subsequentWorker = ref("worker", 3);
	const next = values([...active, template], active, subsequentWorker, 1);
	next.imageCaches.retainedGroups = [
		[template, oldWorker],
		...retainedGroups.slice(1),
	];
	const second = planProductionImageCache({
		scope,
		revision: 173,
		baseline: () => firstRender,
		baseValues: {
			...firstValues,
			imageCaches: {
				...firstValues.imageCaches,
				productionPrewarm: first.values,
			},
		},
		candidate: render(next, { inspect: true }),
		supported: true,
		inventory: () => inventory(firstRender),
	});
	assert(second.values);
	assert.deepEqual(second.receipt(render(next, second.values)).history, {
		retained: 1,
		notPrewarmed: 0,
	});
	assert.deepEqual(
		caches(render(next, second.values))
			.filter((cache) => cache.spec.images[0] === template)
			.map((cache) => cache.spec.images),
		[[template, oldWorker]],
	);
	assert.deepEqual(
		caches(render(next, second.values))
			.filter((cache) => cache.spec.images[1] === subsequentWorker)
			.map((cache) => cache.spec.images),
		active.map((template) => [template, subsequentWorker]),
	);
});

test("an explicit old pair carries through upgrades without becoming automatic reuse evidence", () => {
	const [historical] = history;
	assert(historical);
	const templates = [...current, historical];
	const explicitOldPair = [historical, oldWorker];
	let baseValues: ReturnType<typeof values> & {
		imageCaches: { productionPrewarm?: PrewarmValues };
	} = values(templates, current, oldWorker, 1);
	let baseline = render(baseValues);
	for (const revision of [172, 173, 174]) {
		const candidateValues = values(
			templates,
			current,
			ref("worker", revision - 170),
			1,
		);
		candidateValues.imageCaches.retainedGroups = [
			explicitOldPair,
			...retainedGroups.slice(1),
		];
		const plan = planProductionImageCache({
			scope,
			revision,
			baseline: () => baseline,
			baseValues,
			candidate: render(candidateValues, { inspect: true }),
			supported: true,
			inventory: () =>
				inventory(baseline, revision === 172 ? [historical] : []),
		});
		assert(plan.values);
		assert.deepEqual(plan.values.historical, {});
		const selected = render(candidateValues, plan.values);
		assert.deepEqual(
			caches(selected).find((cache) => cache.spec.images[0] === historical)
				?.spec.images,
			explicitOldPair,
		);
		assert.deepEqual(
			plan.receipt(selected).history,
			{ retained: 0, notPrewarmed: 0 },
			`base revision ${revision}`,
		);
		baseValues = {
			...candidateValues,
			imageCaches: {
				...candidateValues.imageCaches,
				productionPrewarm: plan.values,
			},
		};
		baseline = selected;
	}

	const removed = values(templates, current, ref("worker", 5), 1);
	const removedPlan = planProductionImageCache({
		scope,
		revision: 175,
		baseline: () => baseline,
		baseValues,
		candidate: render(removed, { inspect: true }),
		supported: true,
		inventory: () => inventory(baseline),
	});
	assert(removedPlan.values);
	const removedManifest = render(removed, removedPlan.values);
	assert(
		!caches(removedManifest).some((cache) =>
			cache.spec.images.includes(historical),
		),
	);
	assert.deepEqual(removedPlan.receipt(removedManifest).history, {
		retained: 0,
		notPrewarmed: 1,
	});

	const candidateValues = values(templates, current, ref("worker", 5), 1);
	const differentRepository = [historical, ref("other/worker", 1)];
	candidateValues.imageCaches.retainedGroups = [
		differentRepository,
		...retainedGroups.slice(1),
	];
	const plan = planProductionImageCache({
		scope,
		revision: 175,
		baseline: () => baseline,
		baseValues,
		candidate: render(candidateValues, { inspect: true }),
		supported: true,
		inventory: () => inventory(baseline),
	});
	assert(plan.values);
	assert.deepEqual(plan.values.historical, {});
	const selected = render(candidateValues, plan.values);
	assert.deepEqual(
		caches(selected)
			.filter((cache) => cache.spec.images[0] === historical)
			.map((cache) => cache.spec.images),
		[differentRepository],
	);
	assert.deepEqual(plan.receipt(selected).history, {
		retained: 0,
		notPrewarmed: 1,
	});
});

test("inventory failure preserves the exact manifest comparison and reports history unknown", () => {
	const [historical] = history;
	assert(historical);
	const templates = [...current, historical];
	const baseValues = values(templates, current, oldWorker, 1);
	const baseline = render(baseValues);
	const candidateValues = values(templates, current, newWorker, 1);
	const candidate = render(candidateValues, { inspect: true });
	const plan = planProductionImageCache({
		scope,
		revision: 172,
		baseline: () => baseline,
		baseValues,
		candidate,
		supported: true,
		inventory: () => {
			throw new Error("fixture inventory unavailable");
		},
	});
	assert.deepEqual(plan.receipt(render(candidateValues)), {
		baseRevision: 172,
		mode: "unknown",
		history: "unknown",
		manifest: { added: 6, removed: 6, changed: 0, unchanged: 51 },
	});
});

test("unknown evidence, same-name conflicts, strict mode and older charts never select a historical override", () => {
	const active = [...current];
	const template = history[0]!;
	const baseValues = values([...active, template], active, oldWorker, 1);
	const baseline = render(baseValues);
	const candidateValues = values([...active, template], active, newWorker, 1);
	const candidate = render(candidateValues, { inspect: true });
	const read = () => inventory(baseline);
	const input = {
		scope,
		revision: 172,
		baseline: () => baseline,
		baseValues,
		candidate,
		supported: true,
		inventory: read,
	};
	assert.equal(
		planProductionImageCache({
			...input,
			baseline: () => {
				throw new Error("private diagnostic");
			},
		}).mode,
		"unknown",
	);
	const truncated = read();
	truncated.metadata = { ...truncated.metadata, ...{ continue: "next-page" } };
	assert.equal(
		planProductionImageCache({ ...input, inventory: () => truncated }).mode,
		"unknown",
	);
	assert.equal(
		planProductionImageCache({
			...input,
			inventory: () => {
				throw new Error("private diagnostic");
			},
		}).mode,
		"unknown",
	);
	for (const mismatch of ["wrong release", "wrong spec", "deleting"]) {
		const list = read();
		const old = list.items.find((cache) => cache.spec.images[0] === template);
		assert(old);
		if (mismatch === "wrong release")
			old.metadata.annotations["meta.helm.sh/release-name"] = "other-release";
		else if (mismatch === "wrong spec")
			old.spec.images[1] = "registry.example.test/private:latest";
		else old.metadata.deletionTimestamp = "2026-01-02T03:04:05Z";
		const conflict = planProductionImageCache({
			...input,
			inventory: () => list,
		});
		assert.equal(conflict.values, undefined);
		assert.deepEqual(conflict.receipt(candidate), {
			baseRevision: 172,
			mode: "conflict",
			history: "unknown",
			manifest: "unknown",
		});
	}
	const policy = stringify({
		apiVersion: "admissionregistration.k8s.io/v1",
		kind: "ValidatingAdmissionPolicy",
		metadata: { name: `${scope.namespace}-session-image-cache` },
	});
	for (const strict of [
		{ ...input, baseline: () => `${baseline}\n---\n${policy}` },
		{ ...input, candidate: `${candidate}\n---\n${policy}` },
	]) {
		const plan = planProductionImageCache({
			...strict,
			inventory: () => {
				throw new Error("strict path must not use the non-strict inventory");
			},
		});
		assert.equal(plan.mode, "strict");
		assert.equal(plan.values, undefined);
	}
	assert.equal(
		planProductionImageCache({
			...input,
			supported: false,
			candidate: render(candidateValues),
		}).mode,
		"legacy",
	);
});
