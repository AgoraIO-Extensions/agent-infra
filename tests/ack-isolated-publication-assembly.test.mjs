import assert from "node:assert/strict";
import test from "node:test";
import {
	applyApprovedPlan,
	assemblyValues,
	assertAssemblySource,
	assertPublicationSupply,
	validateAssemblyDelta,
	verifyBaselineResources,
} from "../deploy/ack/isolated-publication-assembly.ts";

const release = "ack4519-d215";
const origin = "https://localhost:18451";
const source = {
	GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
	GITHUB_EVENT_NAME: "workflow_dispatch",
	GITHUB_REF: "refs/heads/main",
	GITHUB_REF_PROTECTED: "true",
	GITHUB_WORKFLOW_REF:
		"AgoraIO-Extensions/agent-infra/.github/workflows/assemble-ack-4405-publication.yml@refs/heads/main",
	GITHUB_SHA: "a".repeat(40),
};
const original = {
	publicOrigin: origin,
	ingress: { enabled: false },
	worker: { sigCoreSdkTrial: { image: "existing-codex" } },
	images: { api: "frozen-api", runtimeHost: { digest: "old" } },
	migrations: { enabled: true },
	automaticTemplatePublication: { enabled: false },
};

test("the assembly runner accepts only its protected main dispatch", () => {
	assert.doesNotThrow(() => assertAssemblySource(source));
	for (const key of Object.keys(source)) {
		assert.throws(
			() => assertAssemblySource({ ...source, [key]: "other" }),
			/UNTRUSTED_SOURCE/,
		);
	}
});

test("assembly values persist the RuntimeHost fix and preserve the active Codex and application image", () => {
	const values = assemblyValues(original, "codex-recovery");
	assert.deepEqual(values.worker, original.worker);
	assert.equal(values.publicOrigin, origin);
	assert.equal(values.images.api, original.images.api);
	assert.match(values.images.runtimeHost.digest, /^sha256:b9a23f5/);
	assert.equal(values.isolatedPublicationAdminId, "codex-recovery");
	assert.deepEqual(values.automaticTemplatePublication.publicationIds, {});
	assert.equal(
		values.automaticTemplatePublication.bootstrapPrepareIds,
		undefined,
	);
	assert.throws(
		() =>
			assemblyValues(
				{ ...original, publicOrigin: "https://unrelated.test" },
				"codex-recovery",
			),
		/BASELINE/,
	);
	assert.throws(
		() =>
			assemblyValues(
				{
					...original,
					automaticTemplatePublication: {
						enabled: true,
						publicationIds: { codex: "already-selected" },
					},
				},
				"codex-recovery",
			),
		/BASELINE/,
	);
});

test("the assembly rejects changes to existing persistent or cluster-scoped objects", () => {
	const baseline =
		"apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: original, namespace: ack-community-m1-4405}\nspec: {volumeName: original}\n";
	assert.throws(
		() =>
			validateAssemblyDelta(
				baseline,
				baseline.replace("volumeName: original", "volumeName: other"),
			),
		/MANIFEST_DRIFT/,
	);
	assert.throws(() => validateAssemblyDelta(baseline, ""), /MANIFEST_DRIFT/);
	assert.throws(() => validateAssemblyDelta("", baseline), /MANIFEST_DRIFT/);
	assert.throws(
		() =>
			validateAssemblyDelta(
				"",
				"apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: agent-infra-api, namespace: other}\n",
			),
		/MANIFEST_DRIFT/,
	);
});

test("private supply admits exactly one unexpired Codex binding for this installation and purpose", () => {
	const binding = {
		schemaVersion: 1,
		publicationId: "codex-recovery",
		templateId: "codex",
		deploymentRef: "original-installation",
		expiresAt: "2099-01-01T00:00:00Z",
		targetImageDigest:
			"sha256:fabcbe519716b1a825a3b1c3d7612c5b8a67913abee0959f02151448937deef3",
		expectedPreviousPublicationId: null,
		servicePrincipalRef: "ack4405-codex-publisher",
		operatorIds: ["fixture-admin"],
	};
	const row = {
		binding,
		issuer: "ack4405-publication",
		keyBase64: Buffer.alloc(32, 42).toString("base64"),
	};
	const material = { schemaVersion: 1, publications: [row] };
	assert.deepEqual(
		assertPublicationSupply(material, binding.deploymentRef),
		binding,
	);
	assert.throws(
		() => assertPublicationSupply(undefined, binding.deploymentRef),
		/SUPPLY_MISSING/,
	);
	assert.throws(
		() => assertPublicationSupply(material, release),
		/SUPPLY_INVALID/,
	);
	for (const changes of [
		{ templateId: "pi" },
		{ targetImageDigest: "sha256:" + "0".repeat(64) },
		{ operatorIds: [] },
		{ servicePrincipalRef: "production-publisher" },
	]) {
		const wrong = {
			...material,
			publications: [{ ...row, binding: { ...binding, ...changes } }],
		};
		assert.throws(
			() => assertPublicationSupply(wrong, binding.deploymentRef),
			/SUPPLY_INVALID/,
		);
	}
	const expired = {
		...material,
		publications: [
			{ ...row, binding: { ...binding, expiresAt: "2000-01-01T00:00:00Z" } },
		],
	};
	assert.throws(
		() => assertPublicationSupply(expired, binding.deploymentRef),
		/SUPPLY_EXPIRED/,
	);
});

test("a proposed rollout cannot pause the original Worker or change its replicas or identity", () => {
	const before = {
		apiVersion: "apps/v1",
		kind: "Deployment",
		metadata: { name: "agent-infra-worker" },
		spec: {
			replicas: 1,
			template: {
				spec: {
					serviceAccountName: "agent-infra-worker",
					containers: [{ name: "platform-worker", image: "original" }],
				},
			},
		},
	};
	for (const mutate of [
		(resource) => {
			resource.spec.paused = true;
		},
		(resource) => {
			resource.spec.replicas = 2;
		},
		(resource) => {
			resource.spec.template.spec.serviceAccountName = "other";
		},
	]) {
		const after = structuredClone(before);
		mutate(after);
		assert.throws(
			() =>
				validateAssemblyDelta(JSON.stringify(before), JSON.stringify(after)),
			/MANIFEST_DRIFT/,
		);
	}
});

const runtimeDigest =
	"sha256:b9a23f5d9fc8c386f399da598f55183e867d4a4df39a68f3bc747674063a6183";
const namespace = "ack-community-m1-4405";
const fixtureManifest = [
	{
		apiVersion: "apps/v1",
		kind: "Deployment",
		metadata: { name: "agent-infra-worker" },
		spec: {
			replicas: 1,
			template: {
				spec: {
					containers: [
						{
							name: "platform-worker",
							image: "fixture",
							env: [
								{
									name: "AGENT_INFRA_RUNTIME_IMAGE_DIGEST",
									value: "r29-original",
								},
							],
						},
					],
				},
			},
		},
	},
	{
		apiVersion: "v1",
		kind: "Service",
		metadata: { name: "agent-infra-web" },
		spec: {
			ports: [{ name: "http", port: 8080, targetPort: "http" }],
			selector: { app: "web" },
		},
	},
];
const manifest = fixtureManifest
	.map((doc) => JSON.stringify(doc))
	.join("\n---\n");
function installedFixture() {
	const objects = structuredClone(fixtureManifest);
	for (const [index, object] of objects.entries()) {
		Object.assign(object.metadata, {
			namespace,
			uid: "fixture-" + index,
			resourceVersion: "3",
			annotations: {
				"meta.helm.sh/release-name": release,
				"meta.helm.sh/release-namespace": namespace,
			},
		});
	}
	objects[0].spec.template.spec.containers[0].env[0].value = runtimeDigest;
	objects[0].spec.strategy = {
		type: "RollingUpdate",
		rollingUpdate: { maxSurge: "25%", maxUnavailable: "25%" },
	};
	Object.assign(objects[1].spec, {
		clusterIP: "10.0.1.4",
		clusterIPs: ["10.0.1.4"],
		type: "ClusterIP",
		ipFamilies: ["IPv4"],
		ipFamilyPolicy: "SingleStack",
		sessionAffinity: "None",
		internalTrafficPolicy: "Cluster",
	});
	objects[1].spec.ports[0].protocol = "TCP";
	return objects;
}

test("the assembly apply gate stops before Helm if a live baseline object goes missing, pauses or drifts", () => {
	const snapshot = (objects) =>
		JSON.stringify(
			verifyBaselineResources(manifest, (names) => {
				assert.deepEqual(names, [
					"Deployment/agent-infra-worker",
					"Service/agent-infra-web",
				]);
				return objects;
			}).map(({ metadata }) => [metadata.uid, metadata.resourceVersion]),
		);
	const before = snapshot(installedFixture());
	let upgrades = 0;
	const write = () => {
		upgrades++;
	};
	for (const mutate of [
		(objects) => {
			objects[0].spec.paused = true;
		},
		(objects) => {
			objects[0].spec.template.spec.hostNetwork = true;
		},
		(objects) => {
			objects.pop();
		},
		(objects) => {
			objects[1].metadata.deletionTimestamp = "2026-12-04T00:00:00Z";
		},
		(objects) => {
			objects[1].spec.selector.app = "other";
		},
		(objects) => {
			Object.assign(objects[1].spec, {
				clusterIP: "None",
				clusterIPs: ["None"],
			});
		},
		(objects) => {
			objects[1].metadata.resourceVersion = "4";
		},
	]) {
		const live = installedFixture();
		mutate(live);
		assert.throws(
			() =>
				applyApprovedPlan(
					"plan",
					"plan",
					before,
					() => {},
					() => snapshot(live),
					write,
				),
			/BASELINE_OBJECT_(MISSING|DRIFT)|PLAN_DRIFT/,
		);
	}
	assert.equal(upgrades, 0);
	applyApprovedPlan(
		"plan",
		"plan",
		before,
		() => {},
		() => snapshot(installedFixture()),
		write,
	);
	assert.equal(upgrades, 1);
});

test("a Service declared headless preserves its explicit ClusterIP binding", () => {
	const declared = structuredClone(fixtureManifest);
	const live = installedFixture();
	declared[1].spec.clusterIP = "None";
	Object.assign(live[1].spec, { clusterIP: "None", clusterIPs: ["None"] });
	const headlessManifest = declared
		.map((doc) => JSON.stringify(doc))
		.join("\n---\n");
	assert.doesNotThrow(() =>
		verifyBaselineResources(headlessManifest, () => live),
	);
	assert.throws(
		() => verifyBaselineResources(headlessManifest, installedFixture),
		/BASELINE_OBJECT_DRIFT/,
	);
});
