import assert from "node:assert/strict";
import test from "node:test";
import { parseAllDocuments, stringify } from "yaml";
import {
	nativeWorkloads,
	verifyNativePreservation,
} from "../deploy/hci/native-preservation.ts";
import { digest, target } from "../deploy/hci/portal.ts";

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
	const appSuite = "fixture-appsuite";
	const version = "9.8.7";
	const appVersion = "fixture-app";
	const existingAnnotations = { "example.invalid/existing": "retained" };
	const renderAnnotations = {
		...existingAnnotations,
		"app.agoralab.co/appsuite": appSuite,
		"app.agoralab.co/cluster": target.cluster,
	};
	const upgradeAnnotations = {
		...renderAnnotations,
		"meta.helm.sh/release-name": target.release,
		"meta.helm.sh/release-namespace": target.namespace,
		"meta.helm.sh/release-version": version,
		"meta.helm.sh/release-appversion": appVersion,
		"meta.helm.sh/release-appVersion": appVersion,
	};
	const historical = nativeWorkloads.map(({ kind, name }) => ({
		apiVersion: "apps/v1",
		kind,
		metadata: {
			name,
			namespace: target.namespace,
			labels: { "app.kubernetes.io/managed-by": "Helm" },
			annotations: existingAnnotations,
		},
		spec: { replicas: 1, template: structuredClone(template) },
	}));
	const nativeIngress = {
		apiVersion: "networking.k8s.io/v1beta1",
		kind: "Ingress",
		metadata: {
			name: `${target.release}-hci-exempt`,
			namespace: target.namespace,
		},
		spec: {
			tls: [{ hosts: ["fixture.invalid"], secretName: "fixture-tls" }],
			rules: [
				{
					host: "fixture.invalid",
					http: {
						paths: [
							{
								path: "/api/v2",
								backend: {
									serviceName: `${target.release}-api`,
									servicePort: 8000,
								},
							},
						],
					},
				},
			],
		},
	};
	const routed = structuredClone(nativeIngress);
	routed.spec.rules[0].http.paths.push(
		...[
			"/.well-known/agent-infra-adapter",
			"/v1/resources/query",
			"/v1/executions",
			"/v1/executions/result",
		].map((path) => ({
			path,
			backend: { serviceName: `${target.release}-adapter`, servicePort: 8080 },
		})),
	);
	const nativeConfig = {
		apiVersion: "v1",
		kind: "ConfigMap",
		metadata: { name: `${target.release}-config`, namespace: target.namespace },
		data: { fake: "fixture-config" },
	};
	const nativeSecret = {
		apiVersion: "v1",
		kind: "Secret",
		metadata: { name: `${target.release}-env`, namespace: target.namespace },
		stringData: { fake: "fixture-secret" },
	};
	const remaining = [nativeIngress, nativeConfig, nativeSecret];
	const remainingTargets = [routed, nativeConfig, nativeSecret];
	const renderOnly = {
		"app.agoralab.co/appsuite": appSuite,
		"app.agoralab.co/cluster": target.cluster,
	};
	const { "example.invalid/existing": _existing, ...visitorOnly } =
		upgradeAnnotations;
	const targets = historical.map((value) => ({
		...structuredClone(value),
		spec: { replicas: 3, template: structuredClone(value.spec.template) },
	}));
	const rendered = targets.map((value) => ({
		...structuredClone(value),
		metadata: { ...value.metadata, annotations: renderAnnotations },
	}));
	const upgraded = targets.map((value) => ({
		...structuredClone(value),
		metadata: { ...value.metadata, annotations: { ...upgradeAnnotations } },
	}));
	const live = targets.map((value, index) => ({
		...structuredClone(value),
		metadata: {
			...value.metadata,
			uid: `native-${index}`,
			resourceVersion: "100",
			generation: 4,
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
			annotations: renderOnly,
			labels: { "app.kubernetes.io/managed-by": "Helm" },
		},
	}));
	const changes = {
		created: added.map((value) => ({
			...value,
			metadata: { ...value.metadata, annotations: visitorOnly },
		})),
		deleted: null,
		updated: [
			...historical.map((value, index) => ({
				from: JSON.stringify(value),
				to: JSON.stringify(upgraded[index]),
			})),
			...remaining.map((value, index) => ({
				from: JSON.stringify(value),
				to: JSON.stringify({
					...remainingTargets[index],
					metadata: { ...value.metadata, annotations: visitorOnly },
				}),
			})),
		],
	};
	const requestDigest = digest({ task: "fixture-task", revision: 23 });
	const input = {
		requestDigest,
		historicalManifest: manifest([...historical, ...remaining]),
		live,
		projection: {
			requestDigest,
			manifests: manifest([
				...rendered,
				...remainingTargets.map((value) => ({
					...value,
					metadata: { ...value.metadata, annotations: renderOnly },
				})),
				...added,
			]),
			updates: JSON.stringify(changes),
			proposed: live.map((value) => ({
				...structuredClone(value),
				metadata: {
					...value.metadata,
					generation: value.kind === "Deployment" ? 5 : 4,
					annotations: { ...upgradeAnnotations },
				},
			})),
			appSuite,
			version,
			appVersion,
		},
	};
	return { input, changes, upgraded, routed, nativeSecret, nativeConfig };
}

test("native preservation validates history, live workload defaults and the admitted complete result", async () => {
	const { input } = fixture();
	assert.match(await verifyNativePreservation(input), /^[0-9a-f]{64}$/u);
	const original = await verifyNativePreservation(input);
	input.live[0].metadata.resourceVersion = "101";
	input.projection.proposed[0].metadata.resourceVersion = "101";
	assert.notEqual(await verifyNativePreservation(input), original);
});

test("the history comparison includes non-workload objects and all Secret fields", async () => {
	const { input, changes } = fixture();
	const change = changes.updated.at(-1);
	assert(change);
	const secret = JSON.parse(change.from);
	for (const stringData of [{ fake: "different-fixture" }, undefined]) {
		change.from = JSON.stringify({ ...secret, stringData });
		await assert.rejects(
			() =>
				verifyNativePreservation({
					...input,
					projection: { ...input.projection, updates: JSON.stringify(changes) },
				}),
			{ message: "HCI_NATIVE_HISTORY_MISMATCH" },
		);
	}
});

test("private target changes cannot hide behind an unchanged approved request", async () => {
	for (const [kind, mutate] of [
		[
			"Secret",
			(entry: ReturnType<typeof fixture>["nativeSecret"]) => {
				entry.stringData.fake = "changed-private-value";
			},
		],
		[
			"ConfigMap",
			(entry: ReturnType<typeof fixture>["nativeConfig"]) => {
				entry.data.fake = "changed-private-config";
			},
		],
		[
			"Ingress",
			(entry: ReturnType<typeof fixture>["routed"]) => {
				entry.spec.rules[0].http.paths[0].path = "/changed-native-route";
			},
		],
		[
			"Ingress",
			(entry: ReturnType<typeof fixture>["routed"]) => {
				entry.spec.rules[0].http.paths[1].backend.servicePort = 8000;
			},
		],
		[
			"Ingress",
			(entry: ReturnType<typeof fixture>["routed"]) => {
				entry.spec.rules[0].http.paths.pop();
			},
		],
		[
			"Ingress",
			(entry: ReturnType<typeof fixture>["routed"]) => {
				entry.spec.tls[0].secretName = "different-fixture-tls";
			},
		],
	] as const) {
		for (const stage of ["rendered", "visitor"] as const) {
			const { input, changes } = fixture();
			if (stage === "rendered") {
				const objects = parseAllDocuments(input.projection.manifests).map(
					(document) => document.toJS(),
				);
				mutate(objects.find((entry) => entry.kind === kind));
				input.projection.manifests = manifest(objects);
			} else {
				const change = changes.updated.find(
					({ to }) => JSON.parse(to).kind === kind,
				);
				assert(change);
				const entry = JSON.parse(change.to);
				mutate(entry);
				change.to = JSON.stringify(entry);
				input.projection.updates = JSON.stringify(changes);
			}
			await assert.rejects(() => verifyNativePreservation(input), {
				message: "HCI_NATIVE_TARGET_DRIFT",
			});
		}
	}
});

test("admitted generation follows the Kubernetes v1.16.14 kind strategy", async () => {
	const { input } = fixture();
	await verifyNativePreservation(input);
	// Reapplying identical Deployment annotations keeps generation unchanged.
	input.live[0].metadata.annotations = {
		...input.projection.proposed[0].metadata.annotations,
	};
	input.projection.proposed[0].metadata.generation = 4;
	await verifyNativePreservation(input);
	for (const [index, generation] of [
		[0, 4],
		[0, 6],
		[1, 5],
	]) {
		const { input } = fixture();
		input.projection.proposed[index].metadata.generation = generation;
		await assert.rejects(() => verifyNativePreservation(input), {
			message: "HCI_NATIVE_PROPOSED_WRITE_DRIFT",
		});
	}
});

test("published dryrun data alone cannot stand in for the admitted proposed write", async () => {
	const { input } = fixture();
	await assert.rejects(
		() => verifyNativePreservation({ ...input, projection: null }),
		{
			message: "HCI_NATIVE_PROPOSED_WRITE_UNAVAILABLE",
		},
	);
});

test("identical private objects from another approved request cannot supply evidence", async () => {
	const { input } = fixture();
	input.projection.requestDigest = digest({ task: "other-task", revision: 23 });
	await assert.rejects(() => verifyNativePreservation(input), {
		message: "HCI_NATIVE_WRITE_SCOPE_MISMATCH",
	});
});

test("matching historical and preview images cannot revert a newer live image", async () => {
	const { input } = fixture();
	input.live[0].spec.template.spec.containers[0].image =
		"example.invalid/native:live-drift";
	await assert.rejects(() => verifyNativePreservation(input), {
		message: "HCI_NATIVE_PROPOSED_WRITE_DRIFT",
	});
});

test("the admitted result must retain the whole template, metadata and capacity", async () => {
	for (const change of [
		(input: ReturnType<typeof fixture>["input"]) => {
			input.projection.proposed[1].spec.template.spec.dnsPolicy = "Default";
		},
		(input: ReturnType<typeof fixture>["input"]) => {
			input.projection.proposed[1].metadata.uid = "replacement";
		},
		(input: ReturnType<typeof fixture>["input"]) => {
			input.projection.proposed[1].metadata.resourceVersion = "99";
		},
		(input: ReturnType<typeof fixture>["input"]) => {
			input.projection.proposed[1].spec.replicas = 1;
		},
		(input: ReturnType<typeof fixture>["input"]) => {
			Object.assign(input.projection.proposed[1].metadata.annotations, {
				"example.invalid/unapproved": "added",
			});
		},
		(input: ReturnType<typeof fixture>["input"]) => {
			input.projection.proposed[1].metadata.annotations[
				"meta.helm.sh/release-appVersion"
			] = "other";
		},
		...[
			{ ownerReferences: [{ uid: "another-owner" }] },
			{ finalizers: ["example.invalid/hold"] },
			{ labels: { "app.kubernetes.io/managed-by": "other" } },
			{ futureField: "changed" },
		].map((metadata) => (input: ReturnType<typeof fixture>["input"]) => {
			Object.assign(input.projection.proposed[1].metadata, metadata);
		}),
	]) {
		const { input } = fixture();
		change(input);
		await assert.rejects(() => verifyNativePreservation(input), {
			message: "HCI_NATIVE_PROPOSED_WRITE_DRIFT",
		});
	}
});

test("the private historical and target inventories must include each live native workload", async () => {
	const { input, changes } = fixture();
	const containsRedis = (value: { kind: string; metadata: { name: string } }) =>
		value.kind === "StatefulSet" &&
		value.metadata.name === `${target.release}-redis`;
	const withoutRedis = (text: string) =>
		manifest(
			parseAllDocuments(text)
				.map((document) => document.toJS())
				.filter((value) => !containsRedis(value)),
		);
	input.historicalManifest = withoutRedis(input.historicalManifest);
	input.projection.manifests = withoutRedis(input.projection.manifests);
	changes.updated = changes.updated.filter(
		({ from }) => !containsRedis(JSON.parse(from)),
	);
	input.projection.updates = JSON.stringify(changes);
	await assert.rejects(() => verifyNativePreservation(input), {
		message: "HCI_NATIVE_WORKLOAD_MISSING",
	});
});

test("the protected preview target must retain live capacity even when history has fewer replicas", async () => {
	const { input, changes, upgraded } = fixture();
	upgraded[2].spec.replicas = 1;
	changes.updated[2].to = JSON.stringify(upgraded[2]);
	await assert.rejects(
		() =>
			verifyNativePreservation({
				...input,
				projection: { ...input.projection, updates: JSON.stringify(changes) },
			}),
		{ message: "HCI_NATIVE_TARGET_DRIFT" },
	);
});

test("the protected target may set only annotations derived from its approved task stage", async () => {
	for (const change of [
		{ "app.agoralab.co/appsuite": "other-appsuite" },
		{ "app.agoralab.co/cluster": "other-cluster" },
		{ "meta.helm.sh/release-name": "other-release" },
		{ "meta.helm.sh/release-namespace": "other-namespace" },
		{ "meta.helm.sh/release-version": "0.2.8" },
		{ "meta.helm.sh/release-appversion": "other-app" },
		{ "meta.helm.sh/release-appVersion": "other-app" },
		{ "example.invalid/unknown": "added" },
	]) {
		const { input, changes, upgraded } = fixture();
		Object.assign(upgraded[0].metadata.annotations, change);
		changes.updated[0].to = JSON.stringify(upgraded[0]);
		input.projection.updates = JSON.stringify(changes);
		await assert.rejects(() => verifyNativePreservation(input), {
			message: "HCI_NATIVE_TARGET_DRIFT",
		});
	}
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
