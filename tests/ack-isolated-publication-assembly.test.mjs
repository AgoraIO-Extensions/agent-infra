import assert from "node:assert/strict";
import test from "node:test";
import {
	assemblyValues,
	assertAssemblySource,
	assertPublicationSupply,
	validateAssemblyDelta,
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
