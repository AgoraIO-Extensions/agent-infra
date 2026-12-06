import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseAllDocuments, stringify } from "yaml";
import {
	administratorCandidate,
	administratorUpgradeHooks,
	checkAdministratorOwnership,
	requireAdministratorDiff,
	requireAdministratorReadback,
} from "../deploy/ack/production-publication-admin-prepare.ts";

test("the mounted administrator reader isolates startup output and accepts only the original approver", async (t) => {
	const mount = mkdtempSync(join(tmpdir(), "admin-reader-"));
	t.after(() => rmSync(mount, { recursive: true, force: true }));
	const loader = fileURLToPath(
		new URL("./support/production-publication-reader-pod.mjs", import.meta.url),
	);
	const script = readFileSync(
		new URL(
			"../deploy/ack/production-publication-admin-read.ts",
			import.meta.url,
		),
		"utf8",
	);
	const adapter = new URL(
		"../deploy/ack/chart/files/template-publication.mjs",
		import.meta.url,
	);
	const write = (name, content) => writeFileSync(join(mount, name), content);
	const hash = (value) => createHash("sha256").update(value).digest("hex");
	const approver = "original-admin";
	const deploymentRef = "fixture-installation";
	const imageDigest = "sha256:" + "a".repeat(64);
	const registrations = ["claude", "codex", "opencode", "pi"].map(
		(templateId) => ({
			templateId,
			imageDigest,
			modelBinding: {
				driver: "fixture",
				imageDigest,
				imageRepository: "fixture",
				templateId,
				protocol: "fixture",
				...(templateId === "codex" && { transport: "paseo-sdk-pod" }),
			},
			configurationRevision: "22",
		}),
	);
	const configuration = `import { createApiPublicationConfiguration } from ${JSON.stringify(adapter.href)};
		export const automaticTemplatePublication = createApiPublicationConfiguration(${JSON.stringify(join(mount, "publications.json"))});
		export const apiInput = { templates: ${JSON.stringify(registrations)}.map(template => ({
			...template, validationContext: { installationId: ${JSON.stringify(deploymentRef)} },
			loadValidation: async () => ({ schemaVersion: 2 }),
		}))};`;
	write("configuration.mjs", configuration);
	write(
		"model-catalog.mjs",
		'export const standardTemplateReadinessV1 = () => ({ state: "ready", revision: "fixture" });',
	);
	write(
		"deployment.mjs",
		`console.info('{"service":"platform-api","code":"CONNECTION_MANUAL_INSTALLATION_ENABLED"}');
		export const createPlatformApiAssemblyInput = async () => ({
			files: { resolveActor: async userId => ({
				userId, accountStatus: "active", roles: userId === "original-admin" ? ["system_admin"] : [],
			}) },
		});`,
	);
	const items = registrations.map(({ templateId, configurationRevision }) => ({
		templateId,
		deploymentRef,
		imageDigest,
		catalogRevision: configurationRevision,
		publicationId: "old-" + templateId,
		expectedPreviousPublicationId: "prior-" + templateId,
	}));
	const rows = items.map(({ imageDigest, ...item }) => {
		const binding = {
			schemaVersion: 1,
			publicationId: item.publicationId,
			deploymentRef: item.deploymentRef,
			catalogRevision: item.catalogRevision,
			templateId: item.templateId,
			targetImageDigest: imageDigest,
			validationRef: "template-" + "f".repeat(64),
			servicePrincipalRef: "fixture",
			authorizationRevision: "fixture-v1",
			expiresAt: "2099-01-01T00:00:00.000Z",
			expectedPreviousPublicationId: item.expectedPreviousPublicationId,
			operatorIds: [approver, "other-admin"],
		};
		return {
			binding,
			approvedBy: approver,
			requestDigest: hash(JSON.stringify({ binding, approvedBy: approver })),
			status: "prepared",
			catalogId: item.expectedPreviousPublicationId,
			catalogRevision: "20",
		};
	});
	mkdirSync(join(mount, "platform-store/node_modules/postgres"), {
		recursive: true,
	});
	write("platform-store/package.json", "{}");
	write(
		"platform-store/node_modules/postgres/index.js",
		`const assert = require("node:assert/strict");
		const rows = require("../../../rows.json");
		module.exports = () => ({
			begin: (mode, read) => {
				assert.equal(mode, "isolation level repeatable read read only");
				return read(async (sql, ...params) => {
					const query = sql.join("?").trim();
					assert.match(query, /^(set local|select) /);
					const record = rows.find(({ binding }) => binding.publicationId === params[0]);
					if (query.startsWith("select template_id")) return record ? [{ template_id: record.binding.templateId }] : [];
					if (query.startsWith("select count(*)::int as revocations")) return [{ revocations: 0, originalAdministrator: true }];
					if (query.startsWith("select id,status::text from platform.outbox_items")) return [];
					if (query.startsWith("select status,count(*)")) return [];
					return record?.binding.templateId === params[1] ? [record] : [];
				});
			},
			end: async () => {},
		});`,
	);
	const newId = "next-codex";
	const read = (
		operatorIds,
		priorOperatorIds = [approver, "other-admin"],
		forward = false,
	) => {
		const oldBinding = { ...rows[1].binding, operatorIds: priorOperatorIds };
		const originals = rows.with(1, {
			...rows[1],
			binding: oldBinding,
			requestDigest: hash(
				JSON.stringify({ binding: oldBinding, approvedBy: approver }),
			),
		});
		const binding = {
			...oldBinding,
			publicationId: newId,
			operatorIds,
			validationRef:
				"template-" +
				hash(
					JSON.stringify({
						registration: registrations[1],
						validation: "fixture",
					}),
				),
		};
		const persisted = forward
			? [
					...originals,
					{
						...originals[1],
						binding,
						requestDigest: hash(
							JSON.stringify({ binding, approvedBy: approver }),
						),
						workerReady: false,
						activations: 0,
						preparations: 1,
						outbox: 0,
					},
				]
			: originals;
		if (forward)
			for (const row of persisted) {
				row.workerReady ??= row.binding.publicationId !== newId;
				row.activations ??= 0;
				row.preparations ??= 1;
				row.outbox ??= 0;
			}
		write("rows.json", JSON.stringify(persisted));
		const material = {
			issuer: "fixture",
			keyVersion: "fixture",
			keyBase64: Buffer.alloc(32, 1).toString("base64"),
		};
		write(
			"publications.json",
			JSON.stringify({
				schemaVersion: 1,
				publications: [
					...originals.map(({ binding }) => ({ binding, ...material })),
					{ binding, ...material },
				],
			}),
		);
		return spawnSync(
			process.execPath,
			["--import", loader, "--input-type=module-typescript", "-e", script],
			{
				env: {
					...process.env,
					RECOVERY_POD_ROOT: mount,
					PLATFORM_API_CONFIGURATION_MODULE:
						"file:///app/deployment/configuration.mjs",
					PLATFORM_DATABASE_URL: "postgres://fixture.invalid/catalog",
				},
				encoding: "utf8",
				input: JSON.stringify({
					items,
					newId,
					configurationSha256: hash(configuration),
					...(forward && { forward: true }),
				}),
			},
		);
	};
	await t.test(
		"the real adapter fallback emits one JSON receipt despite its startup info",
		() => {
			const approved = read([approver], [approver]);
			assert.equal(approved.status, 0, approved.stderr);
			assert.match(approved.stderr, /CONNECTION_MANUAL_INSTALLATION_ENABLED/u);
			assert.match(
				JSON.parse(approved.stdout).authoritySha256,
				/^[0-9a-f]{64}$/u,
			);
		},
	);
	await t.test(
		"the same deployed reader reads five durable operations without signing a status request",
		() => {
			const result = read([approver], [approver], true);
			assert.equal(result.status, 0, result.stderr);
			const receipt = JSON.parse(result.stdout);
			assert.equal(receipt.originals.length, 4);
			assert.deepEqual(receipt.candidate.counts, {
				pending: 0,
				unknown: 0,
				applied: 0,
				rejected: 0,
			});
			assert.equal(receipt.candidate.catalogId, "prior-codex");
			assert.equal(receipt.candidate.operationId, null);
			assert.equal(receipt.candidate.revocations, 0);
			assert.notEqual(
				receipt.candidate.validationRef,
				receipt.originals[1].validationRef,
			);
			assert.equal(
				receipt.candidate.validationRef,
				receipt.references[1].actual,
			);
			assert.ok(receipt.authorityFileSha256);
		},
	);
	await t.test(
		"the new authority cannot copy a wider operator list from the old binding",
		() => {
			const widened = read([approver, "other-admin"]);
			assert.equal(widened.status, 1);
			assert.equal(widened.stdout, "");
			assert.match(widened.stderr, /ADMIN_PREPARE_API_READBACK_UNAVAILABLE/u);
			const narrowed = read([approver]);
			assert.equal(narrowed.status, 0, narrowed.stderr);
		},
	);
});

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
