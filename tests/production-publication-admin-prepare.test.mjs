import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { parseAllDocuments, stringify } from "yaml";
import {
	administratorCandidate,
	administratorUpgradeHooks,
	checkAdministratorOwnership,
	requireAdministratorDiff,
	requireAdministratorReadback,
} from "../deploy/ack/production-publication-admin-prepare.ts";

const ids = ["codex-v22", "claude-v22", "opencode-v22", "pi-v22"];
const proposal = {
	replaceCompletedAdminId: "claude-v22",
	newCodexId: "codex-v22-r2",
};
const bindingId = "prior-codex-v20";
const templates = ["codex", "claude", "opencode", "pi"];
const render = (values) =>
	execFileSync(
		"helm",
		[
			"template",
			"agent-infra",
			new URL("../deploy/ack/chart", import.meta.url).pathname,
			"--namespace",
			"agent-infra",
			"--is-upgrade",
			"--no-hooks",
			"--kube-version",
			"1.36.1",
			"-f",
			"-",
		],
		{
			encoding: "utf8",
			input: JSON.stringify(values),
			maxBuffer: 16 * 1024 * 1024,
		},
	);
const parse = (manifest) =>
	parseAllDocuments(manifest)
		.map((document) => document.toJSON())
		.filter(Boolean);
const settings = () => ({
	publicOrigin: "https://admin.example.test",
	ingress: {
		enabled: true,
		host: "admin.example.test",
		className: "private-nginx",
		tlsSecret: "web-tls",
	},
	configuration: {
		enabled: true,
		api: {
			"configuration.mjs": Buffer.from("export const test = 1;").toString(
				"base64",
			),
			...Object.fromEntries(
				templates.map((templateId) => [
					`template-validation-${templateId}.json`,
					Buffer.from(
						JSON.stringify({
							schemaVersion: 2,
							candidate: {
								templateId,
								imageDigest: `sha256:${"a".repeat(64)}`,
								configurationRevision: "v22",
							},
							adoption: { target: { installationId: "production" } },
						}),
					).toString("base64"),
				]),
			),
		},
		worker: {
			"configuration.mjs": Buffer.from("export const test = 1;").toString(
				"base64",
			),
			"template-publication.mjs": Buffer.from(
				"export const companion = 1;",
			).toString("base64"),
		},
	},
	automaticTemplatePublication: {
		enabled: true,
		origin: "https://control.example.test",
		secretRef: { name: "authority", key: "bindings" },
		publicationIds: Object.fromEntries(
			templates.map((key, index) => [key, ids[index]]),
		),
	},
	publicationAdminIngress: {
		publicationIds: [...ids],
		sourceNetwork: { address: "192.0.2.0", prefixLength: 24 },
	},
});

test("actual Helm output changes exactly the approved Web admin surface", () => {
	const baseline = settings();
	const candidate = administratorCandidate(baseline, proposal);
	assert.deepEqual(baseline.publicationAdminIngress.publicationIds, ids);
	assert.deepEqual(
		candidate.automaticTemplatePublication,
		baseline.automaticTemplatePublication,
	);
	assert.deepEqual(candidate.publicationAdminIngress.publicationIds, [
		"codex-v22",
		"codex-v22-r2",
		"opencode-v22",
		"pi-v22",
	]);
	const before = render(baseline);
	const after = render(candidate);
	const result = requireAdministratorDiff(before, after, proposal);
	assert.deepEqual(
		result.writes.map(({ verb, kind }) => [verb, kind]),
		[
			["create", "ConfigMap"],
			["patch", "Deployment"],
			["patch", "Ingress"],
		],
	);
	assert.deepEqual(
		result.rollbackWrites.map(({ verb, name }) => [verb, name]),
		[
			["patch", "agent-infra-web"],
			["patch", "agent-infra-publication-admin"],
			["delete", result.nextName],
		],
	);
	const oldConfig = (documents) =>
		documents.find(
			(row) =>
				row.kind === "ConfigMap" && row.metadata.name === result.previousName,
		);
	assert.deepEqual(oldConfig(parse(after)), oldConfig(parse(before)));
	assert.match(result.preparePath, /\/codex-v22-r2\/prepare-automatic$/u);

	for (const edit of [
		(docs) => {
			docs.find(
				(o) => o.metadata.name === "agent-infra-api" && o.kind === "Deployment",
			).spec.replicas = 3;
		},
		(docs) => {
			docs.find(
				(o) =>
					o.metadata.name === "agent-infra-publication-admin" &&
					o.kind === "Ingress",
			).spec.rules[0].http.paths[0].pathType = "Prefix";
		},
		(docs) => {
			docs.find(
				(o) =>
					o.metadata.name === "agent-infra-publication-admin" &&
					o.kind === "Ingress",
			).spec.tls[0].secretName = "other";
		},
		(docs) => {
			docs.find(
				(o) =>
					o.metadata.name === "agent-infra-publication-admin" &&
					o.kind === "Ingress",
			).metadata.annotations[
				"nginx.ingress.kubernetes.io/whitelist-source-range"
			] = "0.0.0.0/0";
		},
	]) {
		const docs = parse(after);
		edit(docs);
		assert.throws(
			() =>
				requireAdministratorDiff(
					before,
					docs.map((doc) => stringify(doc)).join("---\n"),
					proposal,
				),
			/ADMIN_PREPARE_WRITE_SCOPE/u,
		);
	}
	assert.throws(
		() =>
			administratorCandidate(baseline, {
				...proposal,
				newCodexId: `${bindingId}/path`,
			}),
		/ADMIN_PREPARE_WRITE_SCOPE/u,
	);
});

test("ownership reassertions need a server projection with identical resourceVersion and fields", () => {
	const labels = { "app.kubernetes.io/managed-by": "Helm" };
	const owner = {
		"meta.helm.sh/release-name": "agent-infra",
		"meta.helm.sh/release-namespace": "agent-infra",
	};
	const declared = {
		apiVersion: "eci.alibabacloud.com/v1",
		kind: "ImageCache",
		metadata: { name: "candidate-cache", namespace: "agent-infra", labels },
		spec: { images: ["example.test/image@sha256:abc"] },
	};
	const live = [
		{
			...declared,
			metadata: {
				...declared.metadata,
				annotations: owner,
				uid: "uid",
				resourceVersion: "11",
				managedFields: [
					{
						manager: "helm",
						operation: "Update",
						apiVersion: declared.apiVersion,
						fieldsV1: {
							"f:metadata": {
								"f:annotations": Object.fromEntries(
									Object.keys(owner).map((key) => [`f:${key}`, {}]),
								),
							},
						},
					},
				],
			},
		},
	];
	const dryRun = (type, ns, name, patch) => {
		assert.equal(type, "imagecaches.eci.alibabacloud.com");
		assert.equal(ns, "agent-infra");
		assert.equal(name, declared.metadata.name);
		assert.deepEqual(JSON.parse(patch), { metadata: { annotations: owner } });
		return structuredClone(live[0]);
	};
	assert.equal(
		checkAdministratorOwnership(stringify(declared), () => live, dryRun)
			.reassertedOwnership,
		1,
	);
	assert.throws(
		() =>
			checkAdministratorOwnership(
				stringify(declared),
				() => live,
				(...args) => {
					const projected = dryRun(...args);
					projected.metadata.managedFields[0].manager = "other";
					return projected;
				},
			),
		/ADMIN_PREPARE_WRITE_SCOPE/u,
	);
	assert.throws(
		() =>
			checkAdministratorOwnership(
				stringify(declared),
				() => live,
				(...args) => {
					const projected = dryRun(...args);
					projected.metadata.resourceVersion = "12";
					return projected;
				},
			),
		/ADMIN_PREPARE_WRITE_SCOPE/u,
	);
});

test("new prepare must match both API replicas and all four frozen records", () => {
	const selected = ["claude-v22", "codex-v22", "opencode-v22", "pi-v22"];
	const ref = (character) => `template-${character.repeat(64)}`;
	const before = {
		references: [
			{ actual: ref("1") },
			{
				actual: ref("2"),
				omittedTransport: ref("0"),
				transport: "paseo-sdk-pod",
			},
			{ actual: ref("3") },
			{ actual: ref("4") },
		],
		otherAuthoritySha256: "a".repeat(64),
		authoritySha256: null,
		candidateExists: false,
		candidate: null,
		originals: selected.map((publicationId, index) => ({
			publicationId,
			status: index === 0 ? "completed" : "prepared",
			workerReady: index === 0,
			bindingSha256: "b".repeat(64),
			requestDigest: "c".repeat(64),
			validationRef: ref(String(index === 1 ? 0 : index + 1)),
			catalogId: index === 0 ? publicationId : `${publicationId}-prior`,
			catalogRevision: index === 0 ? "22" : "20",
			activations: Number(index === 0),
			preparations: 1,
			outbox: Number(index === 0),
		})),
	};
	const after = {
		...structuredClone(before),
		authoritySha256: "f".repeat(64),
		candidateExists: true,
		candidate: {
			...before.originals[1],
			publicationId: proposal.newCodexId,
			validationRef: ref("2"),
		},
	};
	assert.equal(
		requireAdministratorReadback([before, before], 2, selected, proposal)
			.candidate,
		null,
	);
	assert.deepEqual(
		requireAdministratorReadback([after, after], 2, selected, proposal, before)
			.candidate,
		after.candidate,
	);
	assert.equal(
		requireAdministratorReadback([before, after], 2, selected, proposal, before)
			.candidate,
		null,
	);
	assert.throws(
		() => requireAdministratorReadback([after], 2, selected, proposal, before),
		/ADMIN_PREPARE_WRITE_SCOPE/u,
	);
	const drift = structuredClone(after);
	drift.originals[2].catalogRevision = "21";
	assert.throws(
		() =>
			requireAdministratorReadback(
				[drift, drift],
				2,
				selected,
				proposal,
				before,
			),
		/ADMIN_PREPARE_WRITE_SCOPE/u,
	);
	const wrong = structuredClone(after);
	wrong.candidate.validationRef = wrong.references[1].omittedTransport;
	assert.throws(
		() =>
			requireAdministratorReadback(
				[wrong, wrong],
				2,
				selected,
				proposal,
				before,
			),
		/ADMIN_PREPARE_WRITE_SCOPE/u,
	);
});

test("skipping hooks requires the unchanged, known upgrade hook definitions", () => {
	const bucket = {
		apiVersion: "batch/v1",
		kind: "Job",
		metadata: {
			name: "agent-infra-minio-bucket",
			annotations: { "helm.sh/hook": "post-install,post-upgrade" },
		},
		spec: {
			template: {
				spec: { containers: [{ name: "bucket", image: "fixture" }] },
			},
		},
	};
	const adopted = [
		{
			name: bucket.metadata.name,
			events: ["post-install", "post-upgrade"],
			manifest: stringify(bucket),
		},
	];
	assert.deepEqual(
		administratorUpgradeHooks(stringify(bucket), adopted),
		bucket,
	);
	const changed = structuredClone(bucket);
	changed.spec.template.spec.containers[0].image = "different";
	assert.throws(
		() => administratorUpgradeHooks(stringify(changed), adopted),
		/ADMIN_PREPARE_WRITE_SCOPE/u,
	);
	assert.throws(
		() => administratorUpgradeHooks(stringify(bucket), []),
		/ADMIN_PREPARE_WRITE_SCOPE/u,
	);
	const rollback = structuredClone(bucket);
	rollback.metadata.annotations["helm.sh/hook"] = "pre-rollback";
	assert.throws(
		() => administratorUpgradeHooks(stringify(rollback), adopted),
		/ADMIN_PREPARE_WRITE_SCOPE/u,
	);
});
