import assert from "node:assert/strict";
import test from "node:test";
import { stringify } from "yaml";
import {
	nativeWorkloads,
	verifyNativePreservation,
} from "../deploy/hci/native-preservation.ts";
import { target } from "../deploy/hci/portal.ts";

function manifest(values: unknown[]) {
	return values.map((value) => stringify(value)).join("---\n");
}

function fixture() {
	const template = {
		metadata: { annotations: { "checksum/config": "fixture-config" } },
		spec: {
			containers: [
				{ name: "native", image: "example.invalid/native:unchanged" },
			],
		},
	};
	const historical = nativeWorkloads.map(({ kind, name }) => ({
		apiVersion: "apps/v1",
		kind,
		metadata: { name, namespace: target.namespace },
		spec: { replicas: 1, template: structuredClone(template) },
	}));
	const nativeSecret = {
		apiVersion: "v1",
		kind: "Secret",
		metadata: { name: `${target.release}-env`, namespace: target.namespace },
		stringData: { fake: "fixture-secret" },
	};
	const targets = historical.map((value) => ({
		...structuredClone(value),
		spec: { replicas: 3, template: structuredClone(value.spec.template) },
	}));
	const live = targets.map((value, index) => ({
		...structuredClone(value),
		metadata: {
			...value.metadata,
			uid: `native-${index}`,
			resourceVersion: "100",
		},
		spec: {
			...value.spec,
			template: {
				...structuredClone(value.spec.template),
				spec: {
					...structuredClone(value.spec.template.spec),
					dnsPolicy: "ClusterFirst",
				},
			},
		},
	}));
	const added = ["Deployment", "Service"].map((kind) => ({
		apiVersion: kind === "Deployment" ? "apps/v1" : "v1",
		kind,
		metadata: {
			name: `${target.release}-adapter`,
			namespace: target.namespace,
		},
	}));
	const changes = {
		created: added,
		deleted: null,
		updated: [
			...historical.map((value, index) => ({
				from: JSON.stringify(value),
				to: JSON.stringify(targets[index]),
			})),
			{ from: JSON.stringify(nativeSecret), to: JSON.stringify(nativeSecret) },
		],
	};
	const input = {
		historicalManifest: manifest([...historical, nativeSecret]),
		manifests: manifest([...targets, nativeSecret, ...added]),
		updates: JSON.stringify(changes),
		live,
		proposed: structuredClone(live),
	};
	return { input, changes, targets };
}

test("native preservation validates history, live workload defaults and the admitted complete result", async () => {
	const { input } = fixture();
	assert.match(await verifyNativePreservation(input), /^[0-9a-f]{64}$/u);
	const original = await verifyNativePreservation(input);
	input.live[0].metadata.resourceVersion = "101";
	input.proposed[0].metadata.resourceVersion = "101";
	assert.notEqual(await verifyNativePreservation(input), original);
});

test("the history comparison includes non-workload objects and all Secret fields", async () => {
	const { input, changes } = fixture();
	const change = changes.updated.at(-1);
	assert(change);
	const secret = JSON.parse(change.from);
	secret.stringData.fake = "different-fixture";
	change.from = JSON.stringify(secret);
	await assert.rejects(
		() =>
			verifyNativePreservation({ ...input, updates: JSON.stringify(changes) }),
		{ message: "HCI_NATIVE_HISTORY_MISMATCH" },
	);
});

test("published dryrun data alone cannot stand in for the admitted proposed write", async () => {
	const { input } = fixture();
	await assert.rejects(
		() => verifyNativePreservation({ ...input, proposed: null }),
		{
			message: "HCI_NATIVE_PROPOSED_WRITE_UNAVAILABLE",
		},
	);
});

test("matching historical and preview images cannot revert a newer live image", async () => {
	const { input } = fixture();
	input.live[0].spec.template.spec.containers[0].image =
		"example.invalid/native:live-drift";
	await assert.rejects(() => verifyNativePreservation(input), {
		message: "HCI_NATIVE_PROPOSED_WRITE_DRIFT",
	});
});

test("the admitted result must retain the whole template, UID, resourceVersion and capacity", async () => {
	for (const change of [
		(input: ReturnType<typeof fixture>["input"]) => {
			input.proposed[1].spec.template.spec.dnsPolicy = "Default";
		},
		(input: ReturnType<typeof fixture>["input"]) => {
			input.proposed[1].metadata.uid = "replacement";
		},
		(input: ReturnType<typeof fixture>["input"]) => {
			input.proposed[1].metadata.resourceVersion = "99";
		},
		(input: ReturnType<typeof fixture>["input"]) => {
			input.proposed[1].spec.replicas = 1;
		},
	]) {
		const { input } = fixture();
		change(input);
		await assert.rejects(() => verifyNativePreservation(input), {
			message: "HCI_NATIVE_PROPOSED_WRITE_DRIFT",
		});
	}
});

test("the Portal target must retain live capacity even when history has fewer replicas", async () => {
	const { input, changes, targets } = fixture();
	targets[2].spec.replicas = 1;
	changes.updated[2].to = JSON.stringify(targets[2]);
	await assert.rejects(
		() =>
			verifyNativePreservation({ ...input, updates: JSON.stringify(changes) }),
		{ message: "HCI_NATIVE_TARGET_DRIFT" },
	);
});

test("duplicate historical YAML fields are rejected without an ambiguity exception", async () => {
	const { input } = fixture();
	const dup = input.historicalManifest.replace(
		"replicas: 1",
		"replicas: 1\n  replicas: 1",
	);
	await assert.rejects(
		() => verifyNativePreservation({ ...input, historicalManifest: dup }),
		{
			message: "HCI_NATIVE_MANIFEST_INVALID",
		},
	);
});
