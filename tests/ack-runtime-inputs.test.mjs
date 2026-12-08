import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import {
	cp,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { parse, parseAllDocuments } from "yaml";
import { prepareBootstrapInputs } from "../deploy/ack/bootstrap-inputs.ts";
import { bootstrapLogin } from "../deploy/ack/bootstrap-login.ts";
import { configurationMount } from "../deploy/ack/configuration-source-preflight.ts";
import {
	assertMaintenanceSource,
	renderRecoveryPreparation,
	verifyRecoveryPreparationRun,
} from "../deploy/ack/isolated-maintenance.ts";
import {
	originalCodexRecoveryStatus,
	recoverOriginalCodex,
} from "../deploy/ack/isolated-recovery-adoption.ts";
import {
	candidateReceiptName,
	recoveryAdoptionAttemptKey,
	recoveryAdoptionPreparationKey,
	recoveryPublication,
} from "../deploy/ack/isolated-recovery-candidate.ts";
import { planOriginalRecoveryUpgrade } from "../deploy/ack/isolated-recovery-helm-plan.ts";
import { publishRuntimeInputs } from "../deploy/ack/runtime-inputs.ts";
import { prepareReserveInput } from "../deploy/ack/session-reserve-inputs.ts";
import { templatePreflightValidationReceipt } from "../deploy/ack/template-validation.mjs";
import { checkWorkloadCapacity } from "../deploy/ack/workload-capacity.ts";
import {
	adoptTemplateValidationV2,
	standardTemplateReadinessV1,
} from "../packages/model-catalog/dist/index.mjs";
import {
	sessionSandboxResourceCostsV1,
	workloadResourceConfigurationHashV1,
} from "../packages/platform-core/src/workload-resource-configuration.ts";

import { runRecoveryPlanCli } from "./support/ack-recovery-plan-cli.mjs";

const source = "a".repeat(40);
const codexRepository =
	"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex";
const owner = "11111111-1111-4111-8111-111111111111";
const clusterUid = "22222222-2222-4222-8222-222222222222";
const ownerLabel = "agent-infra.agora.io/bootstrap-id";
const namespace = "ack-test";
const validationTarget = {
	sourceCommit: source,
	clusterUid,
	namespace,
	namespaceUid: "namespace-uid",
	installationId: owner,
};
const resources = {
	requests: { cpu: "100m", memory: "128Mi" },
	limits: { cpu: "1", memory: "2Gi" },
};

async function fixture(
	t,
	apiReplicas = 1,
	codexTrial = false,
	namespace = codexTrial ? "ack-community-m1-4403" : validationTarget.namespace,
	pinnedSource = source,
) {
	const source = pinnedSource;
	const directory = await mkdtemp(join(tmpdir(), "ack-runtime-inputs-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const save = async (path, value) => {
		await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
		await writeFile(
			path,
			typeof value === "string" ? value : `${JSON.stringify(value)}\n`,
			{ mode: 0o600 },
		);
		return path;
	};
	const files = Object.fromEntries(
		["bootstrap", "templates", "capacity", "requests"].map((name) => [
			name,
			join(directory, `${name}.json`),
		]),
	);
	if (codexTrial)
		files.trustedTrialTarget = await save(
			join(directory, "operator-target.json"),
			{ ...validationTarget, namespace, sourceCommit: source },
		);
	const definitions = codexTrial
		? [["codex", "codex"]]
		: [
				["codex", "codex"],
				["claude", "claude"],
				["opencode", "acp"],
				["pi", "pi"],
			];
	const templates = [];
	const requests = [];
	const now = Date.now();
	for (const [index, [templateId, driver]] of definitions.entries()) {
		const imageDigest = `sha256:${String(index + 1).repeat(64)}`;
		const validation = {
			schemaVersion: 1,
			templateId,
			sourceCommit: source,
			imageDigest,
			driver,
			configurationRevision: `revision-${templateId}`,
			modelId: `model-${templateId}`,
			status: "passed",
			evidenceKind: "real-runtime-model",
			executionId: `execution-${templateId}`,
			validatedAt: now - 1_000,
			validUntil: now + 600_000,
		};
		const measured = {
			...validation,
			validationTarget: {
				...validationTarget,
				namespace,
				sourceCommit: source,
			},
			scope: "isolated-template-real-model",
			terminalStatus: "completed",
			modelFactSource: "protected-driver-journal",
			modelOperationCount: 1,
		};
		const output = join(directory, "measurements", templateId);
		const validationFile = await save(
			join(output, "candidate.json"),
			validation,
		);
		const preflightFile = await save(
			join(output, "validation.json"),
			templatePreflightValidationReceipt(measured),
		);
		await save(join(output, "runtime-capacity.receipt.json"), {
			schemaVersion: 1,
			scope: "ack-runtime-capacity",
			sourceCommit: source,
			imageDigest,
			observedResources: resources,
			maximumConcurrentExecutions: 1,
			terminalStatus: "completed",
			replyMatched: true,
			modelOperationCount: 1,
			submittedAt: now - 2_000,
			completedAt: now - 1_000,
		});
		templates.push({
			templateId,
			driver,
			imageDigest,
			configurationRevision: validation.configurationRevision,
			modelId: validation.modelId,
			validationFile,
			preflightFile,
		});
		requests.push({
			bodyFile: await save(join(directory, "requests", `${templateId}.json`), {
				source: { kind: "standard", templateId },
			}),
		});
	}
	const profilesFile = join(directory, "worker", "capacity.json");
	const capacity = {
		schemaVersion: 1,
		sourceSha: source,
		profilesFile,
		resourceProfileRef: "bounded-runtime",
		resources,
		workerSecretRef: { name: "worker-config", key: "capacity.json" },
		evidence: [],
	};
	await save(profilesFile, {
		schemaVersion: 1,
		sourceSha: source,
		profiles: [],
	});
	await save(files.capacity, capacity);
	await save(files.templates, {
		schemaVersion: 1,
		sourceSha: source,
		minValidityMs: 60_000,
		templates,
	});
	const httpCalls = [];
	const httpState = {
		rolledOut: false,
		failure: null,
		onSessionVerification: () => {},
	};
	const server = createServer(async (request, response) => {
		httpCalls.push({
			method: request.method,
			url: request.url,
			rolledOut: httpState.rolledOut,
		});
		assert.equal(request.method, "GET");
		assert.match(
			request.headers.cookie,
			/^__Host-platform-session=(?:A{43}|B{43})$/u,
		);
		if (httpState.rolledOut) httpState.onSessionVerification();
		assert.equal(request.url, "/api/v1/session");
		if (httpState.rolledOut && httpState.failure === "session") {
			response.writeHead(503).end();
			return;
		}
		const digit = request.headers.cookie?.includes("B".repeat(43)) ? "2" : "1";
		response.writeHead(200, { "Content-Type": "application/json" }).end(
			JSON.stringify({
				schemaVersion: 1,
				user: {
					userId: `${digit.repeat(8)}-${digit.repeat(4)}-${digit.repeat(4)}-${digit.repeat(4)}-${digit.repeat(12)}`,
				},
			}),
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	await save(files.requests, { schemaVersion: 1, origin, requests });
	const subjects = [];
	for (const name of ["owner", "other"])
		subjects.push({
			name,
			oidcStorageStateFile: await save(join(directory, name + ".input.json"), {
				cookies: [
					{
						name: "__Host-platform-session",
						value: (name === "owner" ? "A" : "B").repeat(43),
						domain: "127.0.0.1",
						path: "/",
						secure: false,
						httpOnly: true,
						sameSite: "Lax",
						expires: -1,
					},
				],
				origins: [],
			}),
			storageStateFile: join(directory, `${name}.state`),
		});
	const identityTarget = await save(
		join(directory, "deployment-identities.json"),
		{ subjects: {} },
	);
	const loginConfig = {
		schemaVersion: 1,
		origin,
		identityFile: join(directory, "identity-candidate.json"),
		subjects,
		blueprints: [],
		identitySecretRef: {
			name: "api-config",
			key: "deployment-identities.json",
		},
	};
	files.login = await save(join(directory, "login.json"), loginConfig);
	await bootstrapLogin(files.login, source, origin);
	const objects = [];
	for (const component of ["api", "worker"]) {
		const inputs = {
			"configuration.mjs": await save(
				join(directory, component, "configuration.mjs"),
				"export const input = {};",
			),
			"private-input": await save(
				join(directory, component, "private-input"),
				"private-config-sentinel",
			),
		};
		for (const [templateId] of definitions) {
			const key = `template-validation-${templateId}.json`;
			inputs[key] = await save(join(directory, component, key), {
				status: "not-yet-measured",
			});
		}
		if (component === "worker") inputs["capacity.json"] = profilesFile;
		if (component === "api")
			inputs["deployment-identities.json"] = identityTarget;
		objects.push({
			kind: "Secret",
			name: `${component}-config`,
			files: inputs,
		});
	}
	const bootstrap = {
		schemaVersion: 1,
		installationId: owner,
		clusterUid,
		namespace,
		objects,
	};
	await save(files.bootstrap, bootstrap);
	const deployments = ["api", "worker"].map((component) => ({
		apiVersion: "apps/v1",
		kind: "Deployment",
		metadata: { name: `agent-infra-${component}`, namespace },
		spec: {
			replicas: component === "api" ? apiReplicas : 1,
			template: {
				metadata: {},
				spec: {
					containers: [
						{
							name: `platform-${component}`,
							env: [
								{
									name:
										component === "api"
											? "PLATFORM_API_CONFIGURATION_MODULE"
											: "PLATFORM_WORKER_DEPLOYMENT_MODULE",
									value:
										component === "api"
											? "file:///app/deployment/configuration.mjs"
											: "file:///app/dist/deployment.mjs",
								},
							],
							volumeMounts: [
								{
									name: "configuration",
									readOnly: true,
									mountPath:
										component === "api"
											? "/app/deployment"
											: "/app/dist/configuration.mjs",
									...(component === "worker"
										? { subPath: "configuration.mjs" }
										: {}),
								},
							],
						},
					],
					volumes: [
						{
							name: "configuration",
							secret: { secretName: `${component}-config` },
						},
					],
				},
			},
		},
	}));
	const rendered = deployments.map((d) => JSON.stringify(d)).join("\n---\n");
	const cluster = new Map([
		["namespace/kube-system", { metadata: { uid: clusterUid } }],
		[
			`namespace/${namespace}`,
			{ metadata: { uid: "namespace-uid", labels: { [ownerLabel]: owner } } },
		],
	]);
	for (const object of [
		...(await prepareBootstrapInputs(bootstrap, rendered)),
		...deployments,
	]) {
		const item = structuredClone(object);
		Object.assign(item.metadata, {
			uid: `${item.metadata.name}-uid`,
			resourceVersion: "1",
			generation: 1,
		});
		if (item.kind === "Deployment")
			item.status = {
				observedGeneration: 1,
				replicas: item.spec.replicas,
				updatedReplicas: item.spec.replicas,
				availableReplicas: item.spec.replicas,
				readyReplicas: item.spec.replicas,
			};
		cluster.set(`${item.kind.toLowerCase()}/${item.metadata.name}`, item);
	}
	const mutations = [];
	let beforeCall = () => {};
	let afterReplace = () => {};
	const kubectl = (args, input) => {
		beforeCall(args);
		if ((codexTrial || httpState.acsPlacement) && args.includes("pods")) {
			const component = args.includes(
				"app.kubernetes.io/name=agent-infra,app.kubernetes.io/component=platform-api",
			)
				? "api"
				: "worker";
			const deployment = cluster.get(`deployment/agent-infra-${component}`);
			const podName = `test-pod-${component}`;
			const rs = {
				metadata: {
					name: component,
					uid: component,
					ownerReferences: [
						{
							controller: true,
							kind: "Deployment",
							uid: deployment.metadata.uid,
						},
					],
				},
			};
			const pod = {
				metadata: {
					name: podName,
					uid: podName,
					namespace,
					annotations: deployment.spec.template.metadata.annotations,
					ownerReferences: [
						{
							name: component,
							uid: component,
							kind: "ReplicaSet",
							controller: true,
						},
					],
				},
				spec: {
					volumes: [
						{ name: "config", secret: { secretName: `${component}-config` } },
					],
					containers: [
						{
							name: `platform-${component}`,
							image: deployment.spec.template.spec.containers[0].image,
							env: deployment.spec.template.spec.containers[0].env,
							volumeMounts: [
								{
									name: "config",
									readOnly: true,
									mountPath: join(directory, "pods", component),
								},
							],
						},
					],
				},
				status: {
					containerStatuses: [
						{
							name: `platform-${component}`,
							ready: true,
							imageID: deployment.spec.template.spec.containers[0].image,
						},
					],
				},
			};
			cluster.set(`replicaset/${component}`, rs);
			cluster.set(`pod/${podName}`, pod);
			return JSON.stringify({ items: [pod] });
		}
		if ((codexTrial || httpState.acsPlacement) && args.includes("exec")) {
			const component = args.at(-2);
			const configDir = join(directory, "pods", component);
			mkdirSync(configDir, { recursive: true });
			const recordFile = join(configDir, "template-validation-codex.json");
			const validation = JSON.parse(
				Buffer.from(
					cluster.get(`secret/${component}-config`).data[
						"template-validation-codex.json"
					],
					"base64",
				),
			);
			writeFileSync(recordFile, JSON.stringify(validation));
			const bindings = (httpState.consumerTemplateIds ?? ["codex"]).map(
				(templateId) => ({
					templateId,
					driver: templateId === "opencode" ? "acp" : templateId,
					protocol:
						templateId === "codex"
							? "openai-responses-v1"
							: "anthropic-messages-v1",
					imageDigest: templates[0].imageDigest,
					...((namespace === "ack-community-m1-4405" ||
						httpState.acsPlacement) && {
						transport:
							httpState.consumerFailure === component + "-native"
								? undefined
								: "paseo-sdk-pod",
						imageRepository:
							httpState.consumerFailure === component + "-repository"
								? "registry.example/wrong"
								: codexRepository,
					}),
				}),
			);
			if (component === "worker")
				bindings.unshift(
					...(httpState.retainedWorkerDigests ?? []).map((imageDigest) => ({
						templateId: "codex",
						driver: "codex",
						protocol: "openai-responses-v1",
						imageDigest,
						...(httpState.consumerFailure === "retained-transport" && {
							transport: "paseo-sdk-pod",
						}),
					})),
				);
			const validations = {};
			for (const binding of bindings) {
				const key = `template-validation-${binding.templateId}.json`;
				const encoded = cluster.get(`secret/${component}-config`).data[key];
				if (encoded) {
					validations[binding.templateId] =
						httpState.consumerValidationOverrides?.[component]?.[
							binding.templateId
						] ?? JSON.parse(Buffer.from(encoded, "base64"));
					writeFileSync(
						join(configDir, key),
						JSON.stringify(validations[binding.templateId]),
					);
				}
			}
			const workerProfiles = JSON.parse(
				Buffer.from(
					cluster.get("secret/worker-config").data["capacity.json"],
					"base64",
				),
			).profiles;
			if (httpState.consumerFailure === "profile-hash")
				workerProfiles[0].resourceConfigurationHash = "f".repeat(64);
			const exports =
				component === "api"
					? `const validations=${JSON.stringify(validations)};export const apiInput={templates:${JSON.stringify(bindings)}.map(binding=>({...binding,imageReference:${JSON.stringify((httpState.consumerFailure === "api-reference" ? "registry.example/wrong" : codexRepository) + "@" + templates[0].imageDigest)},modelBinding:binding,configurationRevision:"revision-"+binding.templateId,validationContext:${JSON.stringify(validation.adoption?.target)},loadValidation:async()=>validations[binding.templateId]}))};`
					: `export const workloadInput=${JSON.stringify({ policy: { namespace, resources: capacity.resources, resourceProfileRef: capacity.resourceProfileRef, codexSessionExecutor: capacity.codexSessionExecutor, workspaceSnapshotEgress: httpState.consumerFailure === "workspaceSnapshotEgress" ? { unexpected: true } : capacity.workspaceSnapshotEgress, storageSize: httpState.consumerFailure === "storageSize" ? "40Gi" : capacity.storageSize, storageClassName: httpState.consumerFailure === "storageClassName" ? "wrong-storage" : capacity.storageClassName }, templateModelBindings: bindings, executionCapacityProfiles: httpState.consumerFailure === "capacity" ? [] : workerProfiles })};`;
			writeFileSync(
				join(configDir, "configuration.mjs"),
				httpState.consumerFailure === "empty" ||
					httpState.consumerFailure === `${component}-missing`
					? "export {};"
					: exports,
			);
			const expected = JSON.parse(args.at(-1));
			if (
				component === "worker" &&
				httpState.consumerFailure === "active-profile"
			)
				expected.profile = expected.profiles[0];
			return execFileSync(
				process.execPath,
				["--input-type=module", "-", component, JSON.stringify(expected)],
				{
					input,
					encoding: "utf8",
					cwd: join(import.meta.dirname, "../packages/model-catalog"),
					env: {
						...process.env,
						...(component === "api" &&
							httpState.consumerFailure === "retired-api-trial" && {
								PLATFORM_SIG_CORE_NEW_SESSIONS_NAMESPACE:
									"ack-community-m1-4405",
							}),
						...((codexTrial ||
							httpState.consumerFailure === "retired-trial") && {
							AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE:
								httpState.consumerFailure === "worker-env"
									? ""
									: codexRepository + "@" + templates[0].imageDigest,
						}),
						...(httpState.acsPlacement && {
							AGENT_INFRA_SESSION_RUNTIME_PLACEMENT: JSON.stringify(
								httpState.acsPlacement,
							),
						}),
						...(httpState.acsPlacement && {
							AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT: JSON.stringify({
								architecture: "amd64",
								legacyUnplaced: "retain-until-lifecycle",
								compute:
									httpState.consumerFailure === "agent-pod-compute"
										? "acs"
										: "eci",
							}),
						}),
						PLATFORM_WORKER_NAMESPACE: namespace,
						PLATFORM_API_CONFIGURATION_MODULE: `file://${configDir}/configuration.mjs`,
						PLATFORM_WORKER_DEPLOYMENT_MODULE: `file://${configDir}/deployment.mjs`,
					},
					stdio: ["pipe", "pipe", "pipe"],
				},
			);
		}
		const verb = args.find((v) =>
			["get", "replace", "patch", "rollout"].includes(v),
		);
		const index = args.indexOf(verb);
		if (verb === "get")
			return JSON.stringify(
				cluster.get(`${args[index + 1]}/${args[index + 2]}`),
			);
		if (verb === "replace") {
			const object = JSON.parse(input);
			const key = `secret/${object.metadata.name}`;
			const current = cluster.get(key);
			assert.equal(object.metadata.uid, current.metadata.uid);
			assert.equal(
				object.metadata.resourceVersion,
				current.metadata.resourceVersion,
			);
			object.metadata.resourceVersion = String(
				Number(current.metadata.resourceVersion) + 1,
			);
			cluster.set(key, object);
			mutations.push(`replace:${object.metadata.name}`);
			afterReplace(object);
			return JSON.stringify(object);
		}
		if (verb === "patch") {
			const name = args[index + 2];
			const patch = JSON.parse(args[args.indexOf("-p") + 1]);
			const current = cluster.get(`deployment/${name}`);
			assert.equal(patch.metadata.uid, current.metadata.uid);
			assert.equal(
				patch.metadata.resourceVersion,
				current.metadata.resourceVersion,
			);
			current.spec.template.metadata.annotations = {
				...current.spec.template.metadata.annotations,
				...patch.spec.template.metadata.annotations,
			};
			current.metadata.resourceVersion = String(
				Number(current.metadata.resourceVersion) + 1,
			);
			current.metadata.generation += 1;
			current.status.observedGeneration = current.metadata.generation;
			mutations.push(`patch:${name}`);
			return JSON.stringify(current);
		}
		if (verb === "rollout") {
			httpState.rolledOut = true;
			return "success";
		}
		throw Error("unexpected kubectl operation");
	};
	return {
		files,
		rendered,
		capacity,
		cluster,
		mutations,
		templates,
		bootstrap,
		save,
		kubectl,
		httpCalls,
		httpState,
		loginConfig,
		beforeCall(fn) {
			beforeCall = fn;
		},
		afterReplace(fn) {
			afterReplace = fn;
		},
	};
}

test("trial publication adopts only the qualified Codex on both consumers", async (t) => {
	const f = await fixture(t, 1, true);
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl),
	);
	const files = { ...f.files, codexTrial: true };
	assert.equal(
		(await publishRuntimeInputs(files, f.rendered, source, f.kubectl))
			.templateCount,
		1,
	);
	assert.equal(
		(await publishRuntimeInputs(files, f.rendered, source, f.kubectl, true))
			.templateCount,
		1,
	);
	for (const name of ["api-config", "worker-config"]) {
		const data = f.cluster.get(`secret/${name}`).data;
		assert.deepEqual(
			Object.keys(data).filter((k) => k.startsWith("template-validation-")),
			["template-validation-codex.json"],
		);
		const record = JSON.parse(
			Buffer.from(data["template-validation-codex.json"], "base64"),
		);
		assert.equal(record.adoption.target.namespace, "ack-community-m1-4403");
	}
});

for (const outcome of ["success", "session-fails-after-rollout"]) {
	test(`external-service trial publishes and rechecks one real owner: ${outcome}`, async (t) => {
		const f = await fixture(t, 1, true, "agent-infra-ext4425");
		const other = f.loginConfig.subjects.pop();
		await rm(other.oidcStorageStateFile);
		await rm(other.storageStateFile);
		await f.save(f.files.login, f.loginConfig);
		const target = JSON.parse(await readFile(f.files.trustedTrialTarget));
		await bootstrapLogin(f.files.login, source, f.loginConfig.origin, target);
		f.httpCalls.length = 0;
		if (outcome === "session-fails-after-rollout")
			f.httpState.failure = "session";
		const publish = () =>
			publishRuntimeInputs(
				{ ...f.files, externalServiceTrial: true },
				f.rendered,
				source,
				f.kubectl,
				true,
			);
		if (outcome === "success") {
			const result = await publish();
			assert.equal(result.status, "passed");
			assert.equal(result.loginVerified, true);
			assert.equal(result.businessVerified, false);
			const bytes =
				f.cluster.get("secret/api-config").data["deployment-identities.json"];
			assert.deepEqual(
				Object.keys(JSON.parse(Buffer.from(bytes, "base64")).subjects),
				["owner"],
			);
		} else {
			await assert.rejects(publish(), (error) => {
				assert.equal(error.receipt.phase, "login");
				assert.equal(error.receipt.loginVerified, false);
				assert.equal(error.receipt.recoveryRequired, true);
				return true;
			});
		}
		assert(f.httpCalls.some((call) => call.rolledOut));
	});
}

test("external-service trial adopts qualified Codex only in its own installation", async (t) => {
	const f = await fixture(t, 1, true, "agent-infra-ext4425");
	f.httpState.consumerTemplateIds = ["pi", "opencode", "codex", "claude"];
	f.capacity.resources = {
		requests: { ...resources.requests, "ephemeral-storage": "256Mi" },
		limits: { ...resources.limits, "ephemeral-storage": "1Gi" },
	};
	await f.save(f.files.capacity, f.capacity);
	const measurementFile = join(
		dirname(f.templates[0].validationFile),
		"runtime-capacity.receipt.json",
	);
	const measurement = JSON.parse(await readFile(measurementFile));
	measurement.observedResources = f.capacity.resources;
	await f.save(measurementFile, measurement);
	for (const object of f.bootstrap.objects.filter(
		(object) => object.kind === "Secret",
	)) {
		for (const template of ["claude", "opencode", "pi"]) {
			const key = `template-validation-${template}.json`;
			object.files[key] = await f.save(
				join(dirname(f.files.bootstrap), key),
				"{}\n",
			);
			f.cluster.get(`secret/${object.name}`).data[key] =
				Buffer.from("{}\n").toString("base64");
		}
	}
	await f.save(f.files.bootstrap, f.bootstrap);
	const files = { ...f.files, externalServiceTrial: true };
	const result = await publishRuntimeInputs(
		files,
		f.rendered,
		source,
		f.kubectl,
		true,
	);
	assert.equal(result.status, "passed");
	assert.equal(result.templateCount, 1);
	for (const name of ["api-config", "worker-config"]) {
		const data = f.cluster.get(`secret/${name}`).data;
		for (const template of ["claude", "opencode", "pi"])
			assert.equal(
				Buffer.from(
					data[`template-validation-${template}.json`],
					"base64",
				).toString(),
				"{}\n",
			);
		const record = JSON.parse(
			Buffer.from(data["template-validation-codex.json"], "base64"),
		);
		assert.equal(record.adoption.target.namespace, "agent-infra-ext4425");
		assert.equal(
			record.adoption.target.namespaceUid,
			validationTarget.namespaceUid,
		);
	}
	const checkMounted = (actualResources) =>
		checkWorkloadCapacity(
			f.files.capacity,
			f.files.requests,
			f.files.templates,
			source,
			(ref) => {
				const bytes = Buffer.from(
					f.cluster.get(`secret/${ref.name}`).data[ref.key],
					"base64",
				);
				return {
					...f.capacity,
					resources: actualResources,
					templateModelBindings: f.templates,
					bytes,
					profiles: JSON.parse(bytes).profiles,
					secretRef: ref,
				};
			},
		);
	assert.equal(
		(await checkMounted(f.capacity.resources)).mountedInputVerified,
		true,
	);
	await assert.rejects(
		checkMounted({
			...f.capacity.resources,
			limits: { ...f.capacity.resources.limits, "ephemeral-storage": "1025Mi" },
		}),
		/CAPACITY_WORKER_POLICY_DRIFT/u,
	);
});

for (const ids of [["codex", "unknown"], ["codex", "codex"], ["claude"]])
	test(`external-service readback rejects invalid loaded bindings ${ids.join(",")}`, async (t) => {
		const f = await fixture(t, 1, true, "agent-infra-ext4425");
		f.httpState.consumerTemplateIds = ids;
		await assert.rejects(
			publishRuntimeInputs(
				{ ...f.files, externalServiceTrial: true },
				f.rendered,
				source,
				f.kubectl,
				true,
			),
			(error) => {
				assert.equal(
					error.receipt.failureCode,
					"RUNTIME_INPUT_TRIAL_CONSUMER_INVALID",
				);
				assert.equal(error.receipt.mutationStatus, "applied");
				return true;
			},
		);
	});

for (const component of ["api", "worker"])
	test(`external-service ${component} readback rejects an unselected actual qualification`, async (t) => {
		const f = await fixture(t, 1, true, "agent-infra-ext4425");
		f.httpState.consumerTemplateIds = ["codex", "pi"];
		for (const object of f.bootstrap.objects) {
			const key = "template-validation-pi.json";
			object.files[key] = await f.save(
				join(dirname(f.files.bootstrap), key),
				"{}\n",
			);
			f.cluster.get(`secret/${object.name}`).data[key] =
				Buffer.from("{}\n").toString("base64");
		}
		await f.save(f.files.bootstrap, f.bootstrap);
		f.httpState.consumerValidationOverrides = {
			[component]: { pi: { status: "passed" } },
		};
		await assert.rejects(
			publishRuntimeInputs(
				{ ...f.files, externalServiceTrial: true },
				f.rendered,
				source,
				f.kubectl,
				true,
			),
			(error) => {
				assert.equal(
					error.receipt.failureCode,
					"RUNTIME_INPUT_TRIAL_CONSUMER_INVALID",
				);
				assert.equal(error.receipt.mutationStatus, "applied");
				return true;
			},
		);
	});

test("community readback retains its single loaded template constraint", async (t) => {
	const f = await fixture(t, 1, true);
	f.httpState.consumerTemplateIds = ["codex", "pi"];
	await assert.rejects(
		publishRuntimeInputs(
			{ ...f.files, codexTrial: true },
			f.rendered,
			source,
			f.kubectl,
			true,
		),
		/RUNTIME_INPUT_TRIAL_CONSUMER_INVALID/u,
	);
});

for (const target of ["ack-community-m1-4403", "agent-infra", "another-trial"])
	test(`external-service trial refuses namespace ${target} before writing`, async (t) => {
		const f = await fixture(t, 1, true, target);
		await assert.rejects(
			publishRuntimeInputs(
				{ ...f.files, externalServiceTrial: true },
				f.rendered,
				source,
				f.kubectl,
				true,
			),
			/RUNTIME_INPUT_TRIAL_TARGET_INVALID/u,
		);
		assert.deepEqual(f.mutations, []);
	});

test("community and default publication cannot select the external-service scope implicitly", async (t) => {
	const f = await fixture(t, 1, true, "agent-infra-ext4425");
	for (const flags of [
		{},
		{ codexTrial: true },
		{ codexTrial: true, externalServiceTrial: true },
	]) {
		await assert.rejects(
			publishRuntimeInputs(
				{ ...f.files, ...flags },
				f.rendered,
				source,
				f.kubectl,
				true,
			),
		);
		assert.deepEqual(f.mutations, []);
	}
});

for (const field of [
	"sourceCommit",
	"clusterUid",
	"namespaceUid",
	"installationId",
])
	test(`external-service trial rejects trusted target drift in ${field}`, async (t) => {
		const f = await fixture(t, 1, true, "agent-infra-ext4425");
		const target = JSON.parse(await readFile(f.files.trustedTrialTarget));
		target[field] =
			field === "sourceCommit" ? "b".repeat(40) : "different-identity";
		await f.save(f.files.trustedTrialTarget, target);
		await assert.rejects(
			publishRuntimeInputs(
				{ ...f.files, externalServiceTrial: true },
				f.rendered,
				source,
				f.kubectl,
				true,
			),
			/RUNTIME_INPUT_TRIAL_TARGET_INVALID/u,
		);
		assert.deepEqual(f.mutations, []);
	});

for (const value of [
	"null",
	'{"status":"passed"}',
	'{"schemaVersion":2}',
	"[]",
	"{}x",
])
	test(`external-service trial rejects unselected validation ${value}`, async (t) => {
		const f = await fixture(t, 1, true, "agent-infra-ext4425");
		f.cluster.get("secret/worker-config").data["template-validation-pi.json"] =
			Buffer.from(value).toString("base64");
		await assert.rejects(
			publishRuntimeInputs(
				{ ...f.files, externalServiceTrial: true },
				f.rendered,
				source,
				f.kubectl,
				true,
			),
		);
		assert.deepEqual(f.mutations, []);
	});

test("external-service trial keeps freshness and independent target requirements", async (t) => {
	const f = await fixture(t, 1, true, "agent-infra-ext4425");
	const { trustedTrialTarget: _target, ...files } = f.files;
	await assert.rejects(
		publishRuntimeInputs(
			{ ...files, externalServiceTrial: true },
			f.rendered,
			source,
			f.kubectl,
			true,
		),
		/RUNTIME_INPUT_TRIAL_TARGET_INVALID/u,
	);
	const expected = f.templates[0];
	const validation = JSON.parse(await readFile(expected.validationFile));
	validation.validatedAt = Date.now() - 120_000;
	validation.validUntil = Date.now() - 60_000;
	await f.save(expected.validationFile, validation);
	await assert.rejects(
		publishRuntimeInputs(
			{ ...f.files, externalServiceTrial: true },
			f.rendered,
			source,
			f.kubectl,
			true,
		),
	);
	assert.deepEqual(f.mutations, []);
});

for (const failure of [
	"empty",
	"api-missing",
	"worker-missing",
	"capacity",
	"profile-hash",
	"workspaceSnapshotEgress",
	"storageSize",
	"storageClassName",
]) {
	test(`trial apply reports verified writes when consumer fails: ${failure}`, async (t) => {
		const f = await fixture(t, 1, true);
		await executorMeasurements(f);
		f.httpState.consumerFailure = failure;
		await assert.rejects(
			publishRuntimeInputs(
				{ ...f.files, codexTrial: true },
				f.rendered,
				source,
				f.kubectl,
				true,
			),
			(error) => {
				assert.equal(
					error.receipt.failureCode,
					"RUNTIME_INPUT_TRIAL_CONSUMER_INVALID",
				);
				assert.equal(error.receipt.mutationStatus, "applied");
				assert.equal(error.receipt.recoveryRequired, true);
				assert.deepEqual(
					error.receipt.objects.map((o) => [o.name, o.state]),
					[
						["worker-config", "verified"],
						["api-config", "verified"],
						["agent-infra-api", "verified"],
						["agent-infra-worker", "verified"],
					],
				);
				return true;
			},
		);
	});
}

for (const key of ["clusterUid", "namespaceUid", "installationId"]) {
	test(`self-consistent same-name trial cannot publish outside trusted ${key}`, async (t) => {
		const f = await fixture(t, 1, true);
		const approved = JSON.parse(await readFile(f.files.trustedTrialTarget));
		approved[key] = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		await f.save(f.files.trustedTrialTarget, approved);
		await assert.rejects(
			publishRuntimeInputs(
				{ ...f.files, codexTrial: true },
				f.rendered,
				source,
				f.kubectl,
				true,
			),
			/RUNTIME_INPUT_TRIAL_TARGET_INVALID/,
		);
		assert.deepEqual(f.mutations, []);
	});
}

for (const changedKey of ["resourceProfileRef", "resourceConfigurationHash"]) {
	test(`trial rejects second same-image profile with different ${changedKey} before writing`, async (t) => {
		const f = await fixture(t, 1, true);
		const t0 = f.templates[0];
		const measurement = await readFile(
			join(dirname(t0.validationFile), "runtime-capacity.receipt.json"),
		);
		const profile = {
			schemaVersion: 1,
			imageDigest: t0.imageDigest,
			resourceProfileRef: f.capacity.resourceProfileRef,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(
				f.capacity,
			),
			maximumConcurrentExecutions: 1,
			conformanceEvidenceHash: createHash("sha256")
				.update(measurement)
				.digest("hex"),
		};
		f.capacity.candidateProfilesFile = await f.save(
			join(dirname(f.files.capacity), "proposed-profiles.json"),
			{
				schemaVersion: 1,
				profiles: [
					{
						...profile,
						[changedKey]:
							changedKey === "resourceProfileRef" ? "other" : "b".repeat(64),
					},
				],
			},
		);
		await f.save(f.files.capacity, f.capacity);
		await assert.rejects(
			publishRuntimeInputs(
				{ ...f.files, codexTrial: true },
				f.rendered,
				source,
				f.kubectl,
				true,
			),
			/RUNTIME_INPUT_TRIAL_CAPACITY_INVALID/,
		);
		assert.deepEqual(f.mutations, []);
	});
}

test("trial publication rejects a different namespace and an unselected mounted template", async (t) => {
	const foreign = await fixture(t, 1, true);
	const bootstrap = { ...foreign.bootstrap, namespace: "another-trial" };
	await foreign.save(foreign.files.bootstrap, bootstrap);
	await assert.rejects(
		publishRuntimeInputs(
			{ ...foreign.files, codexTrial: true },
			foreign.rendered,
			source,
			foreign.kubectl,
			true,
		),
		/RUNTIME_INPUT_TRIAL_TARGET_INVALID/,
	);
	assert.equal(foreign.mutations.length, 0);
	const f = await fixture(t, 1, true);
	f.cluster.get("secret/worker-config").data["template-validation-pi.json"] =
		"e30=";
	await assert.rejects(
		publishRuntimeInputs(
			{ ...f.files, codexTrial: true },
			f.rendered,
			source,
			f.kubectl,
			true,
		),
	);
	assert.equal(f.mutations.length, 0);
});

test("fresh measured outputs reach both consumers and pass the capacity gate; reruns do not rewrite or restart", async (t) => {
	const f = await fixture(t);
	const before = JSON.parse(
		Buffer.from(
			f.cluster.get("secret/api-config").data["template-validation-codex.json"],
			"base64",
		),
	);
	assert.equal(before.status, "not-yet-measured");
	const plan = await publishRuntimeInputs(
		f.files,
		f.rendered,
		source,
		f.kubectl,
	);
	assert.equal(plan.templateCount, 4);
	assert.equal(plan.changedSecretCount, 2);
	assert.equal(f.mutations.length, 0);
	const result = await publishRuntimeInputs(
		f.files,
		f.rendered,
		source,
		f.kubectl,
		true,
	);
	assert.equal(result.templateCount, 4);
	assert.equal(result.rolloutCount, 2);
	assert(
		f.mutations.findIndex((e) => e.startsWith("patch:")) >
			f.mutations.findLastIndex((e) => e.startsWith("replace:")),
	);
	for (const name of ["api-config", "worker-config"]) {
		const data = f.cluster.get(`secret/${name}`).data;
		assert.equal(
			Buffer.from(data["private-input"], "base64").toString(),
			"private-config-sentinel",
		);
		for (const expected of f.templates) {
			const bytes = Buffer.from(
				data[`template-validation-${expected.templateId}.json`],
				"base64",
			);
			const record = JSON.parse(bytes);
			assert.equal(record.schemaVersion, 2);
			assert.equal(record.kind, "adopted-template-validation");
			assert.deepEqual(
				record.candidate,
				JSON.parse(await readFile(expected.validationFile)),
			);
			assert.deepEqual(record.adoption.target, validationTarget);
			assert.deepEqual(
				bytes,
				await readFile(
					f.bootstrap.objects.find((o) => o.name === name).files[
						`template-validation-${expected.templateId}.json`
					],
				),
			);
			assert.equal(
				data[`template-validation-${expected.templateId}.json`],
				f.cluster.get("secret/api-config").data[
					`template-validation-${expected.templateId}.json`
				],
			);
		}
	}
	const readWorker = (secretRef) => {
		const bytes = Buffer.from(
			f.cluster.get(`secret/${secretRef.name}`).data[secretRef.key],
			"base64",
		);
		return {
			...f.capacity,
			templateModelBindings: f.templates,
			bytes,
			profiles: JSON.parse(bytes).profiles,
			secretRef,
		};
	};
	assert.equal(
		(
			await checkWorkloadCapacity(
				f.files.capacity,
				f.files.requests,
				f.files.templates,
				source,
				readWorker,
			)
		).imageCount,
		4,
	);
	const mutationCount = f.mutations.length;
	const repeated = await publishRuntimeInputs(
		f.files,
		f.rendered,
		source,
		f.kubectl,
		true,
	);
	assert.equal(repeated.changedSecretCount, 0);
	assert.equal(repeated.rolloutCount, 0);
	assert.equal(repeated.mutationStatus, "not-applied");
	assert.equal(repeated.loginVerified, true);
	assert.equal(f.mutations.length, mutationCount);
});

test("executor policy rejects legacy single-container measurements before any publication", async (t) => {
	const f = await fixture(t);
	f.capacity.storageSize = "20Gi";
	f.capacity.codexSessionExecutor = {
		resources: {
			requests: { cpu: "250m", memory: "256Mi" },
			limits: { cpu: "1", memory: "512Mi" },
		},
		tmpSizeLimit: "128Mi",
		placement: { architecture: "amd64" },
	};
	await f.save(f.files.capacity, f.capacity);
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl),
		/RUNTIME_INPUTS_INVALID/,
	);
	assert.equal(f.mutations.length, 0);
});

test("native publication rejects SDK transport evidence before any write", async (t) => {
	const f = await fixture(t);
	const codex = f.templates.find((entry) => entry.templateId === "codex");
	const file = join(
		dirname(codex.validationFile),
		"runtime-capacity.receipt.json",
	);
	const measured = JSON.parse(await readFile(file));
	await f.save(file, { ...measured, transport: "paseo-sdk" });
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl),
		/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
	);
	assert.equal(f.mutations.length, 0);
});

async function executorMeasurements(f) {
	Object.assign(f.capacity, {
		resources: {
			requests: { ...resources.requests, "ephemeral-storage": "256Mi" },
			limits: { ...resources.limits, "ephemeral-storage": "1Gi" },
		},
		storageSize: "20Gi",
		storageClassName: "test-storage",
		codexSessionExecutor: {
			resources: {
				requests: { cpu: "250m", memory: "256Mi" },
				limits: { cpu: "1", memory: "512Mi" },
			},
			tmpSizeLimit: "128Mi",
		},
	});
	const resourceConfigurationHash = workloadResourceConfigurationHashV1(
		f.capacity,
	);
	for (const expected of f.templates) {
		const file = join(
			dirname(expected.validationFile),
			"runtime-capacity.receipt.json",
		);
		const measured = JSON.parse(await readFile(file));
		await f.save(file, {
			...measured,
			observedResources: f.capacity.resources,
			resourceConfigurationHash,
			codexSessionExecutor: f.capacity.codexSessionExecutor,
			storageSize: f.capacity.storageSize,
			...(expected.templateId === "codex"
				? { storageClassName: f.capacity.storageClassName }
				: {}),
			resourceCosts: sessionSandboxResourceCostsV1({
				...f.capacity,
				codexSessionExecutor:
					expected.templateId === "codex"
						? f.capacity.codexSessionExecutor
						: undefined,
			}),
			...(expected.templateId === "codex"
				? {
						observedExecutorResources:
							f.capacity.codexSessionExecutor.resources,
						observedInitResources: f.capacity.codexSessionExecutor.resources,
					}
				: {}),
		});
	}
	await f.save(f.files.capacity, f.capacity);
	return resourceConfigurationHash;
}

test("executor measurements publish canonical capacity and verify the full mounted Worker policy", async (t) => {
	const f = await fixture(t);
	const resourceConfigurationHash = await executorMeasurements(f);
	const result = await publishRuntimeInputs(
		f.files,
		f.rendered,
		source,
		f.kubectl,
		true,
	);
	assert.equal(result.status, "passed");
	const readWorker = (secretRef) => {
		const bytes = Buffer.from(
			f.cluster.get(`secret/${secretRef.name}`).data[secretRef.key],
			"base64",
		);
		const profiles = JSON.parse(bytes).profiles;
		assert.equal(profiles.length, 4);
		assert(
			profiles.every(
				(profile) =>
					profile.resourceConfigurationHash === resourceConfigurationHash,
			),
		);
		return {
			...f.capacity,
			templateModelBindings: f.templates,
			bytes,
			profiles,
			secretRef,
		};
	};
	const checked = await checkWorkloadCapacity(
		f.files.capacity,
		f.files.requests,
		f.files.templates,
		source,
		readWorker,
	);
	assert.equal(checked.resourceConfigurationHash, resourceConfigurationHash);
	assert.equal(checked.imageCount, 4);
	for (const limits of [
		resources.limits,
		{ ...f.capacity.resources.limits, "ephemeral-storage": "1025Mi" },
		{ ...f.capacity.resources.limits, gpu: "1" },
	]) {
		const changed = { ...f.capacity.resources, limits };
		assert.equal(
			workloadResourceConfigurationHashV1({
				...f.capacity,
				resources: changed,
			}),
			resourceConfigurationHash,
		);
		await assert.rejects(
			checkWorkloadCapacity(
				f.files.capacity,
				f.files.requests,
				f.files.templates,
				source,
				(ref) => ({ ...readWorker(ref), resources: changed }),
			),
			/CAPACITY_WORKER_POLICY_DRIFT/u,
		);
	}
	assert.equal(
		(
			await checkWorkloadCapacity(
				f.files.capacity,
				f.files.requests,
				f.files.templates,
				source,
				(ref) => ({
					...readWorker(ref),
					resources: {
						requests: {
							...f.capacity.resources.requests,
							"ephemeral-storage": "0.25Gi",
						},
						limits: {
							...f.capacity.resources.limits,
							"ephemeral-storage": "1024Mi",
						},
					},
				}),
			)
		).mountedInputVerified,
		true,
	);
	for (const [key, value] of [
		["codexSessionExecutor", undefined],
		[
			"codexSessionExecutor",
			{ ...f.capacity.codexSessionExecutor, tmpSizeLimit: "256Mi" },
		],
		["workspaceSnapshotEgress", { changed: true }],
		["storageSize", "40Gi"],
		["storageClassName", "other-storage"],
	])
		await assert.rejects(
			checkWorkloadCapacity(
				f.files.capacity,
				f.files.requests,
				f.files.templates,
				source,
				(ref) => ({ ...readWorker(ref), [key]: value }),
			),
			/CAPACITY_WORKER_.*DRIFT/,
		);
});

for (const templateId of ["codex", "claude", "opencode", "pi"])
	test(`runtime-inputs rejects ${templateId} ephemeral drift before publishing`, async (t) => {
		const f = await fixture(t);
		const approvedHash = await executorMeasurements(f);
		const expected = f.templates.find(
			(entry) => entry.templateId === templateId,
		);
		const file = join(
			dirname(expected.validationFile),
			"runtime-capacity.receipt.json",
		);
		const measured = JSON.parse(await readFile(file));
		measured.observedResources.limits["ephemeral-storage"] = "1025Mi";
		assert.equal(measured.resourceConfigurationHash, approvedHash);
		await f.save(file, measured);
		await assert.rejects(
			publishRuntimeInputs(f.files, f.rendered, source, f.kubectl),
			/RUNTIME_INPUTS_INVALID/u,
		);
		assert.equal(f.mutations.length, 0);
	});

test("first executor adoption keeps historical costs with cold allocation and rejects mixed warm profiles", async (t) => {
	const f = await fixture(t);
	const resourceConfigurationHash = await executorMeasurements(f);
	await publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true);
	const costs = sessionSandboxResourceCostsV1(f.capacity);
	const historicalCost = {
		resourceConfigurationHash: "e".repeat(64),
		resources: sessionSandboxResourceCostsV1({
			resources,
			storageSize: "20Gi",
		}),
	};
	const input = {
		schemaVersion: 1,
		sourceSha: source,
		enabled: true,
		revision: 2,
		namespace,
		totalBudget: {
			cpuMillis: 4000,
			memoryBytes: 8 * 1024 ** 3,
			storageBytes: 40 * 1024 ** 3,
		},
		resourceCosts: [
			historicalCost,
			{ resourceConfigurationHash, resources: costs },
		],
		maximumReserves: 1,
		maximumConcurrentCreates: 1,
		ttlMs: 1000,
		cooldownMs: 1000,
		failureBackoffMs: 1000,
		profiles: [],
	};
	const actual = {
		sourceSha: source,
		configuration: structuredClone({
			...input,
			revision: 1,
			resourceCosts: [historicalCost],
		}),
		policy: {
			namespace,
			resourceProfileRef: f.capacity.resourceProfileRef,
			resources,
			storageSize: "20Gi",
		},
		resourceCosts: historicalCost.resources,
	};
	const original = structuredClone(actual);
	const environment = {
		ACK_NAMESPACE: namespace,
		ACK_SESSION_RESERVES_FILE: "candidate-reserves",
		ACK_BOOTSTRAP_INPUTS_FILE: "bootstrap-reserves",
		ACK_WORKLOAD_CAPACITY_FILE: f.files.capacity,
		ACK_TEMPLATE_VALIDATIONS_FILE: f.files.templates,
	};
	const options = {
		readJson: async (file) =>
			file === "candidate-reserves"
				? input
				: file === "bootstrap-reserves"
					? {
							namespace,
							objects: ["worker", "api"].map((component) => ({
								kind: "Secret",
								name: `test-${component}-configuration`,
								files: {},
							})),
						}
					: JSON.parse(await readFile(file)),
		readWorker: () => actual,
	};
	const cold = await prepareReserveInput(environment, source, options);
	assert.equal(cold.receipt.enabled, true);
	assert.equal(cold.receipt.revision, 2);
	assert.deepEqual(input.resourceCosts, [
		historicalCost,
		{ resourceConfigurationHash, resources: costs },
	]);
	assert.deepEqual(actual, original);
	input.profiles.push({
		agentId: "fixture-agent",
		templateId: "codex",
		imageDigest: f.templates[0].imageDigest,
		resourceConfigurationHash,
		resources: costs,
		storageConfigurationVersion: "v1",
		networkPolicyVersion: "v1",
		signingConfigurationVersion: "v1",
		transportConfigurationVersion: "v1",
		connectionConfigurationVersion: "v1",
		minimum: 1,
		maximum: 1,
	});
	await assert.rejects(
		prepareReserveInput(environment, source, options),
		/CAPSULE_RESERVE_RESOURCE_HASH_MISMATCH/u,
	);
	assert.deepEqual(actual, original);
});

async function refreshMeasurements(f, { sourceSha = source, codexImage } = {}) {
	const templates = [];
	for (const expected of f.templates) {
		const old = JSON.parse(await readFile(expected.validationFile));
		const imageDigest =
			expected.templateId === "codex" && codexImage
				? codexImage
				: expected.imageDigest;
		const validation = {
			...old,
			sourceCommit: sourceSha,
			imageDigest,
			executionId: `refreshed-${old.executionId}`,
			validatedAt: old.validatedAt + 1,
		};
		const output = join(
			dirname(f.files.templates),
			"refreshed",
			expected.templateId,
		);
		const validationFile = await f.save(
			join(output, "candidate.json"),
			validation,
		);
		const preflightFile = await f.save(
			join(output, "validation.json"),
			templatePreflightValidationReceipt({
				...validation,
				validationTarget: {
					...validationTarget,
					namespace: f.bootstrap.namespace,
					sourceCommit: sourceSha,
				},
				scope: "isolated-template-real-model",
				terminalStatus: "completed",
				modelFactSource: "protected-driver-journal",
				modelOperationCount: 1,
			}),
		);
		const previous = JSON.parse(
			await readFile(
				join(dirname(expected.validationFile), "runtime-capacity.receipt.json"),
			),
		);
		await f.save(join(output, "runtime-capacity.receipt.json"), {
			...previous,
			sourceCommit: sourceSha,
			imageDigest,
			submittedAt: previous.submittedAt + 1,
			completedAt: validation.validatedAt,
		});
		templates.push({ ...expected, imageDigest, validationFile, preflightFile });
	}
	await f.save(f.files.templates, {
		schemaVersion: 1,
		sourceSha,
		minValidityMs: 60_000,
		templates,
	});
	return templates;
}

test("only actual apply adopts; all consumers retain the exact adopted bytes after the candidate TTL", async (t) => {
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	const f = await fixture(t);
	await publishRuntimeInputs(f.files, f.rendered, source, f.kubectl);
	for (const name of ["api-config", "worker-config"])
		assert.equal(
			JSON.parse(
				Buffer.from(
					f.cluster.get(`secret/${name}`).data[
						"template-validation-codex.json"
					],
					"base64",
				),
			).status,
			"not-yet-measured",
		);
	assert(
		!(await readdir(dirname(f.files.templates))).some((n) =>
			n.startsWith(".template-adoption-"),
		),
	);
	await publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true);
	const adoptedBytes = Object.fromEntries(
		f.templates.map((expected) => [
			expected.templateId,
			f.cluster.get("secret/api-config").data[
				`template-validation-${expected.templateId}.json`
			],
		]),
	);
	now += 3_600_001;
	for (const expected of f.templates) {
		const record = JSON.parse(
			Buffer.from(adoptedBytes[expected.templateId], "base64"),
		);
		assert.equal(
			standardTemplateReadinessV1({
				templateId: expected.templateId,
				imageDigest: expected.imageDigest,
				binding: {
					templateId: expected.templateId,
					imageDigest: expected.imageDigest,
					driver: expected.driver,
					protocol:
						expected.templateId === "codex"
							? "openai-responses-v1"
							: "anthropic-messages-v1",
				},
				configurationRevision: expected.configurationRevision,
				validationContext: validationTarget,
				validation: record,
				now,
			}).state,
			"ready",
		);
	}
	await bootstrapLogin(f.files.login, source, f.loginConfig.origin);
	await publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true);
	for (const name of ["api-config", "worker-config"])
		for (const expected of f.templates)
			assert.equal(
				f.cluster.get(`secret/${name}`).data[
					`template-validation-${expected.templateId}.json`
				],
				adoptedBytes[expected.templateId],
			);
});

test("an expired candidate cannot be adopted and expiry at the first write boundary mutates no Secret", async (t) => {
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	const f = await fixture(t);
	let reads = 0;
	f.beforeCall((args) => {
		if (
			args.includes("get") &&
			args.includes("secret") &&
			args.includes("api-config") &&
			++reads === 2
		)
			now += 3_600_001;
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/RUNTIME_INPUT_TEMPLATE_VALIDATION_FAILED/,
	);
	assert.equal(f.mutations.length, 0);
	f.beforeCall(() => {});
	await bootstrapLogin(f.files.login, source, f.loginConfig.origin);
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/RUNTIME_INPUT_TEMPLATE_VALIDATION_FAILED/,
	);
	assert.equal(f.mutations.length, 0);
});

test("partial or unknown publication is not completed with a new adoption time after expiry", async (t) => {
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	const f = await fixture(t);
	f.afterReplace(() => {
		throw Error("synthetic unknown response after original replace");
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
	);
	assert.equal(f.mutations.length, 1);
	const bytes = f.cluster.get("secret/worker-config").data[
		"template-validation-codex.json"
	];
	assert.equal(JSON.parse(Buffer.from(bytes, "base64")).schemaVersion, 2);
	now += 3_600_001;
	f.afterReplace(() => {});
	await bootstrapLogin(f.files.login, source, f.loginConfig.origin);
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/RUNTIME_INPUT_TEMPLATE_VALIDATION_FAILED/,
	);
	assert.equal(f.mutations.length, 1);
	assert.equal(
		f.cluster.get("secret/worker-config").data[
			"template-validation-codex.json"
		],
		bytes,
	);
	assert.equal(
		JSON.parse(
			Buffer.from(
				f.cluster.get("secret/api-config").data[
					"template-validation-codex.json"
				],
				"base64",
			),
		).status,
		"not-yet-measured",
	);
});

test("directory adoption is not published before the Worker receives its matching evidence", async (t) => {
	const f = await fixture(t);
	f.afterReplace(() => {
		throw Error("synthetic response lost at the first consumer write");
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
	);
	assert.deepEqual(f.mutations, ["replace:worker-config"]);
	assert.equal(
		JSON.parse(
			Buffer.from(
				f.cluster.get("secret/worker-config").data[
					"template-validation-codex.json"
				],
				"base64",
			),
		).schemaVersion,
		2,
	);
	assert.equal(
		JSON.parse(
			Buffer.from(
				f.cluster.get("secret/api-config").data[
					"template-validation-codex.json"
				],
				"base64",
			),
		).status,
		"not-yet-measured",
	);
});

for (const failurePoint of [
	"after-both-secret-writes",
	"first-consumer-patch",
	"worker-rollout",
]) {
	test(`an incomplete publication cannot finish after expiry (${failurePoint})`, async (t) => {
		let now = Date.now();
		t.mock.method(Date, "now", () => now);
		const f = await fixture(t);
		if (failurePoint === "after-both-secret-writes")
			f.afterReplace((object) => {
				if (object.metadata.name === "api-config")
					throw Error("synthetic response lost after both Secret writes");
			});
		else
			f.beforeCall((args) => {
				if (failurePoint === "first-consumer-patch" && args.includes("patch"))
					throw Error("synthetic failure at the first consumer patch");
				if (
					failurePoint === "worker-rollout" &&
					args.includes("rollout") &&
					args.includes("deployment/agent-infra-worker")
				) {
					const worker = f.cluster.get("deployment/agent-infra-worker");
					worker.status.readyReplicas = 0;
					worker.status.availableReplicas = 0;
					throw Error("synthetic incomplete Worker rollout");
				}
			});
		await assert.rejects(
			publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		);
		assert.deepEqual(f.mutations.slice(0, 2), [
			"replace:worker-config",
			"replace:api-config",
		]);
		const before = [...f.mutations];
		const records = ["api-config", "worker-config"].map((name) =>
			structuredClone(f.cluster.get(`secret/${name}`).data),
		);
		now += 3_600_001;
		f.beforeCall(() => {});
		f.afterReplace(() => {});
		await bootstrapLogin(f.files.login, source, f.loginConfig.origin);
		await assert.rejects(
			publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
			/RUNTIME_INPUT_TEMPLATE_VALIDATION_FAILED/,
		);
		assert.deepEqual(f.mutations, before);
		assert.deepEqual(
			["api-config", "worker-config"].map(
				(name) => f.cluster.get(`secret/${name}`).data,
			),
			records,
		);
	});
}

test("a still-fresh original attempt resumes with its frozen bytes rather than minting another adoption", async (t) => {
	const f = await fixture(t);
	f.afterReplace(() => {
		throw Error("synthetic response lost after the first replace");
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
	);
	const original = f.cluster.get("secret/worker-config").data[
		"template-validation-codex.json"
	];
	f.afterReplace(() => {});
	await publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true);
	assert.equal(
		f.cluster.get("secret/api-config").data["template-validation-codex.json"],
		original,
	);
	assert.equal(
		f.cluster.get("secret/worker-config").data[
			"template-validation-codex.json"
		],
		original,
	);
});

test("target provenance drift, source input bytes drift and a deleting namespace cannot authorize adoption", async (t) => {
	const f = await fixture(t);
	const expected = f.templates[0];
	const originalPreflight = await readFile(expected.preflightFile);
	const preflight = JSON.parse(originalPreflight);
	preflight.validationTarget.namespaceUid = "foreign-namespace";
	await f.save(expected.preflightFile, preflight);
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
	);
	assert.equal(f.mutations.length, 0);
	await writeFile(expected.preflightFile, originalPreflight, { mode: 0o600 });
	const originalCandidate = await readFile(expected.validationFile);
	let changed = false;
	f.beforeCall((args) => {
		if (!changed && args.includes("get") && args.includes("secret")) {
			changed = true;
			// The exact input changes after its preflight was read; the payload remains equal.
			writeFileSync(
				expected.validationFile,
				JSON.stringify(JSON.parse(originalCandidate), null, 4),
				{ mode: 0o600 },
			);
		}
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/RUNTIME_INPUT_LOCAL_DRIFT/,
	);
	assert.equal(f.mutations.length, 0);
	f.beforeCall(() => {});
	await writeFile(expected.validationFile, originalCandidate, { mode: 0o600 });
	f.cluster.get(`namespace/${namespace}`).metadata.deletionTimestamp =
		"2026-11-11T00:00:00Z";
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/RUNTIME_INPUT_NAMESPACE_OWNER_INVALID/,
	);
	assert.equal(f.mutations.length, 0);
});

test("the formal adoption attempt is never written into a Git worktree", async (t) => {
	const f = await fixture(t);
	const controlDirectory = join(dirname(f.files.templates), "git-controls");
	await mkdir(controlDirectory, { mode: 0o700 });
	execFileSync("git", ["init", "-q", controlDirectory]);
	const original = JSON.parse(await readFile(f.files.templates));
	f.files.templates = await f.save(
		join(controlDirectory, "templates.json"),
		original,
	);
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/RUNTIME_INPUT_FILE_INSIDE_WORKTREE/,
	);
	assert.equal(f.mutations.length, 0);
	assert(
		!(await readdir(controlDirectory)).some((name) =>
			name.startsWith(".template-adoption-"),
		),
	);
});

for (const trial of [false, true])
	test(`refresh preserves approved capacity bytes and evidence (trial=${trial})`, async (t) => {
		const f = await fixture(t, 1, trial);
		f.files.codexTrial = trial;
		await publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true);
		const approved = await readFile(f.capacity.profilesFile);
		const capacityBefore = await readFile(f.files.capacity);
		const templates = await refreshMeasurements(f);
		const result = await publishRuntimeInputs(
			f.files,
			f.rendered,
			source,
			f.kubectl,
			true,
		);
		assert.equal(result.status, "passed");
		assert.deepEqual(await readFile(f.capacity.profilesFile), approved);
		assert.deepEqual(await readFile(f.files.capacity), capacityBefore);
		assert.deepEqual(
			Buffer.from(
				f.cluster.get("secret/worker-config").data["capacity.json"],
				"base64",
			),
			approved,
		);
		for (const template of templates) {
			for (const component of ["api", "worker"]) {
				const bytes = f.cluster.get(`secret/${component}-config`).data[
					`template-validation-${template.templateId}.json`
				];
				const record = JSON.parse(Buffer.from(bytes, "base64"));
				assert.equal(record.schemaVersion, 2);
				assert.deepEqual(
					record.candidate,
					JSON.parse(await readFile(template.validationFile)),
				);
				assert.equal(
					bytes,
					f.cluster.get("secret/api-config").data[
						`template-validation-${template.templateId}.json`
					],
				);
			}
		}
	});

test("a new template image receives a new capacity approval without replacing other approvals", async (t) => {
	const f = await fixture(t);
	await publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true);
	const approved = JSON.parse(await readFile(f.capacity.profilesFile)).profiles;
	const codexImage = `sha256:${"b".repeat(64)}`;
	const templates = await refreshMeasurements(f, { codexImage });
	await publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true);
	const profiles = JSON.parse(await readFile(f.capacity.profilesFile)).profiles;
	assert.equal(profiles.length, 5);
	for (const profile of approved)
		assert(profiles.some((p) => JSON.stringify(p) === JSON.stringify(profile)));
	const file = join(
		dirname(templates[0].validationFile),
		"runtime-capacity.receipt.json",
	);
	assert.equal(
		profiles.find((p) => p.imageDigest === codexImage).conformanceEvidenceHash,
		createHash("sha256")
			.update(await readFile(file))
			.digest("hex"),
	);
});

for (const scenario of [
	"missing-reference",
	"missing-file",
	"changed-bytes",
	"wrong-source",
	"wrong-resources",
	"unmeasured",
	"new-source",
	"fresh-expired",
	"fresh-resources",
	"fresh-failed",
	"fresh-source",
]) {
	test(`template refresh rejects ${scenario} evidence before writes`, async (t) => {
		const f = await fixture(t);
		await publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true);
		const sourceSha = scenario === "new-source" ? "b".repeat(40) : source;
		const templates = await refreshMeasurements(f, { sourceSha });
		const capacity = JSON.parse(await readFile(f.files.capacity));
		const original = capacity.evidence[0].file;
		if (scenario === "missing-reference") {
			capacity.evidence.shift();
			await f.save(f.files.capacity, capacity);
		} else if (scenario === "missing-file") {
			await rm(original);
		} else if (scenario === "changed-bytes") {
			await writeFile(original, `${await readFile(original, "utf8")} `);
		} else if (
			["wrong-source", "wrong-resources", "unmeasured"].includes(scenario)
		) {
			const measured = JSON.parse(await readFile(original));
			if (scenario === "wrong-source") measured.sourceCommit = "b".repeat(40);
			if (scenario === "wrong-resources")
				measured.observedResources.limits.cpu = "2";
			if (scenario === "unmeasured") measured.modelOperationCount = 0;
			await f.save(original, measured);
			const profiles = JSON.parse(await readFile(f.capacity.profilesFile));
			profiles.profiles[0].conformanceEvidenceHash = createHash("sha256")
				.update(await readFile(original))
				.digest("hex");
			await f.save(f.capacity.profilesFile, profiles);
			f.cluster.get("secret/worker-config").data["capacity.json"] = (
				await readFile(f.capacity.profilesFile)
			).toString("base64");
		} else if (scenario === "new-source") {
			await f.save(f.files.capacity, { ...capacity, sourceSha });
			await bootstrapLogin(f.files.login, sourceSha, f.loginConfig.origin);
		} else if (scenario === "fresh-expired") {
			const validation = JSON.parse(
				await readFile(templates[0].validationFile),
			);
			await f.save(templates[0].validationFile, {
				...validation,
				validUntil: Date.now() - 1,
			});
		} else {
			const file = join(
				dirname(templates[0].validationFile),
				"runtime-capacity.receipt.json",
			);
			const measured = JSON.parse(await readFile(file));
			if (scenario === "fresh-resources")
				measured.observedResources.limits.cpu = "2";
			if (scenario === "fresh-failed") measured.terminalStatus = "failed";
			if (scenario === "fresh-source") measured.sourceCommit = "b".repeat(40);
			await f.save(file, measured);
		}
		const before = await Promise.all(
			[
				f.capacity.profilesFile,
				f.files.capacity,
				...f.bootstrap.objects.flatMap((o) => Object.values(o.files)),
			].map((p) => readFile(p)),
		);
		const mutationCount = f.mutations.length;
		await assert.rejects(
			publishRuntimeInputs(f.files, f.rendered, sourceSha, f.kubectl, true),
		);
		assert.equal(f.mutations.length, mutationCount);
		assert.deepEqual(
			await Promise.all(
				[
					f.capacity.profilesFile,
					f.files.capacity,
					...f.bootstrap.objects.flatMap((o) => Object.values(o.files)),
				].map((p) => readFile(p)),
			),
			before,
		);
	});
}

test("runtime-inputs with reserves uses its configured executor and namespace before applying", async (t) => {
	const f = await fixture(t);
	f.files.reserves = await f.save(join(f.files.bootstrap, "../reserves.json"), {
		schemaVersion: 1,
		sourceSha: source,
		namespace,
		enabled: false,
		revision: 1,
		totalBudget: { cpuMillis: 0, memoryBytes: 0, storageBytes: 0 },
		resourceCosts: [],
		profiles: [],
		maximumReserves: 0,
		maximumConcurrentCreates: 0,
		ttlMs: 1000,
		cooldownMs: 1000,
		failureBackoffMs: 1000,
	});
	const deployment = f.cluster.get("deployment/agent-infra-worker");
	const pod = {
		metadata: {
			name: "worker-pod",
			uid: "pod-uid",
			namespace,
			ownerReferences: [
				{
					kind: "ReplicaSet",
					name: "worker-rs",
					uid: "rs-uid",
					controller: true,
				},
			],
		},
		spec: structuredClone(deployment.spec.template.spec),
	};
	pod.spec.containers[0].volumeMounts.push({
		name: "configuration",
		readOnly: true,
		mountPath: "/var/run/agent-infra/deployment",
	});
	f.cluster.set("replicaset/worker-rs", {
		metadata: {
			uid: "rs-uid",
			ownerReferences: [
				{ kind: "Deployment", controller: true, uid: deployment.metadata.uid },
			],
		},
	});
	let executions = 0;
	const kubectl = (args, input) => {
		if (!args.includes("namespace"))
			assert.deepEqual(args.slice(0, 2), ["-n", namespace]);
		if (args.includes("pods")) return JSON.stringify({ items: [pod] });
		if (args.includes("exec")) {
			executions++;
			return JSON.stringify({
				sourceSha: source,
				configuration: null,
				configurationHash: null,
				policy: { namespace, resources },
				resourceCosts: {},
			});
		}
		return f.kubectl(args, input);
	};
	const plan = await publishRuntimeInputs(f.files, f.rendered, source, kubectl);
	assert.equal(plan.status, "passed");
	assert.equal(executions, 1);
	assert.deepEqual(f.mutations, []);
	const applied = await publishRuntimeInputs(
		f.files,
		f.rendered,
		source,
		kubectl,
		true,
	);
	assert.equal(applied.status, "passed");
	assert.equal(applied.loginVerified, true);
	assert.equal(executions, 2);
	assert.equal(
		JSON.parse(
			Buffer.from(
				f.cluster.get("secret/worker-config").data["session-reserves.json"],
				"base64",
			),
		).enabled,
		false,
	);
	assert.equal(
		f.cluster.get("secret/api-config").data["session-reserves.json"],
		f.cluster.get("secret/worker-config").data["session-reserves.json"],
	);
});

for (const separateCandidate of [false, true])
	test(`publishing standard measurements preserves custom capacity (separate candidate=${separateCandidate})`, async (t) => {
		const f = await fixture(t);
		const imageDigest = `sha256:${"e".repeat(64)}`;
		const receiptFile = join(
			f.capacity.profilesFile,
			"..",
			"custom-measurement.json",
		);
		const now = Date.now();
		await f.save(receiptFile, {
			schemaVersion: 1,
			scope: "isolated-custom-runtime-capacity",
			imageDigest,
			maximumConcurrentExecutions: 1,
			terminalStatus: "completed",
			replyMatched: true,
			submittedAt: now - 2_000,
			completedAt: now - 1_000,
			observedResources: resources,
			modelFacts: [{ kind: "model", phase: "completed" }],
		});
		const hash = (value) => createHash("sha256").update(value).digest("hex");
		const profile = {
			schemaVersion: 1,
			imageDigest,
			resourceProfileRef: f.capacity.resourceProfileRef,
			resourceConfigurationHash: hash(
				JSON.stringify({
					resourceProfileRef: f.capacity.resourceProfileRef,
					...resources,
				}),
			),
			maximumConcurrentExecutions: 1,
			conformanceEvidenceHash: hash(await readFile(receiptFile)),
		};
		const baselineFile = f.capacity.profilesFile;
		const candidateFile = separateCandidate
			? join(dirname(baselineFile), "candidate.json")
			: baselineFile;
		if (separateCandidate) f.capacity.candidateProfilesFile = candidateFile;
		await f.save(candidateFile, {
			schemaVersion: 1,
			profiles: [profile],
		});
		if (!separateCandidate)
			f.cluster.get("secret/worker-config").data["capacity.json"] = (
				await readFile(baselineFile)
			).toString("base64");
		f.capacity.evidence.push({ imageDigest, file: receiptFile });
		await f.save(f.files.capacity, f.capacity);
		const requests = JSON.parse(await readFile(f.files.requests));
		requests.requests.push({
			bodyFile: await f.save(join(receiptFile, "..", "custom-request.json"), {
				source: {
					kind: "custom",
					interactionMode: "platform-adapter",
					imageReference: `registry.example.test/custom@${imageDigest}`,
				},
			}),
		});
		await f.save(f.files.requests, requests);
		await publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true);
		const after = JSON.parse(await readFile(f.capacity.profilesFile));
		assert.equal(after.profiles.length, 5);
		assert.deepEqual(
			await readFile(candidateFile),
			await readFile(baselineFile),
		);
		assert.deepEqual(
			Buffer.from(
				f.cluster.get("secret/worker-config").data["capacity.json"],
				"base64",
			),
			await readFile(baselineFile),
		);
		assert.deepEqual(
			after.profiles.find((p) => p.imageDigest === imageDigest),
			profile,
		);
		const capacity = JSON.parse(await readFile(f.files.capacity));
		assert.equal(
			capacity.evidence.find((e) => e.imageDigest === imageDigest).file,
			receiptFile,
		);
	});

for (const scenario of [
	"owner",
	"namespace-owner",
	"unrelated-key",
	"cluster",
	"consumer-mount",
	"undeclared-template-key",
	"capacity-target-key",
	"candidate-control-file-alias",
	"candidate-bound-key-alias",
	"measured-resources",
	"unmeasured-capacity",
]) {
	test(`runtime input publication rejects ${scenario} before any write`, async (t) => {
		const f = await fixture(t);
		if (scenario === "owner")
			f.cluster.get("secret/worker-config").metadata.labels[ownerLabel] =
				"another-installation";
		if (scenario === "namespace-owner")
			f.cluster.get(`namespace/${namespace}`).metadata.labels[ownerLabel] =
				"another-installation";
		if (scenario === "unrelated-key")
			f.cluster.get("secret/worker-config").data["private-input"] = "changed";
		if (scenario === "cluster")
			f.cluster.get("namespace/kube-system").metadata.uid = "another-cluster";
		if (scenario === "consumer-mount")
			f.cluster.get(
				"deployment/agent-infra-worker",
			).spec.template.spec.volumes[0].secret.secretName = "another-secret";
		if (scenario === "undeclared-template-key") {
			delete f.bootstrap.objects[0].files["template-validation-pi.json"];
			await f.save(f.files.bootstrap, f.bootstrap);
		}
		if (scenario === "capacity-target-key") {
			f.capacity.workerSecretRef.key = "private-input";
			await f.save(f.files.capacity, f.capacity);
		}
		if (scenario === "candidate-control-file-alias") {
			f.capacity.candidateProfilesFile = f.files.capacity;
			await f.save(f.files.capacity, { ...f.capacity, profiles: [] });
		}
		if (scenario === "candidate-bound-key-alias") {
			const other = await f.save(
				join(dirname(f.capacity.profilesFile), "other.json"),
				{ schemaVersion: 1, profiles: [] },
			);
			f.bootstrap.objects.find((o) => o.name === "worker-config").files[
				"other.json"
			] = other;
			f.cluster.get("secret/worker-config").data["other.json"] = (
				await readFile(other)
			).toString("base64");
			f.capacity.candidateProfilesFile = other;
			await f.save(f.files.capacity, f.capacity);
			await f.save(f.files.bootstrap, f.bootstrap);
		}
		if (scenario.startsWith("measured") || scenario === "unmeasured-capacity") {
			const path = join(
				f.templates[0].validationFile,
				"..",
				"runtime-capacity.receipt.json",
			);
			const receipt = JSON.parse(await readFile(path));
			if (scenario === "measured-resources")
				receipt.observedResources.limits.memory = "4Gi";
			else receipt.maximumConcurrentExecutions = 100;
			await f.save(path, receipt);
		}
		await assert.rejects(
			publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		);
		assert.equal(f.mutations.length, 0);
	});
}

test("resourceVersion drift cannot overwrite a concurrently changed configuration", async (t) => {
	const f = await fixture(t);
	let apiReads = 0;
	f.beforeCall((args) => {
		if (args.includes("get") && args.includes("api-config") && ++apiReads === 2)
			f.cluster.get("secret/api-config").metadata.resourceVersion =
				"concurrent-version";
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/SECRET_VERSION_DRIFT/,
	);
	assert.equal(f.mutations.length, 0);
});

test("a missing configuration Secret fails closed before any write", async (t) => {
	const f = await fixture(t);
	f.cluster.delete("secret/api-config");
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/RUNTIME_INPUT_SECRET_MISSING/,
	);
	assert.equal(f.mutations.length, 0);
});

test("a configuration Secret UID replacement fails closed before replacement", async (t) => {
	const f = await fixture(t);
	let apiReads = 0;
	f.beforeCall((args) => {
		if (
			args.includes("get") &&
			args.includes("secret") &&
			args.includes("api-config") &&
			++apiReads === 2
		)
			f.cluster.get("secret/api-config").metadata.uid =
				"replacement-secret-uid";
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		(error) => {
			assert.equal(
				error.receipt.failureCode,
				"RUNTIME_INPUT_SECRET_VERSION_DRIFT",
			);
			assert.equal(error.receipt.mutationStatus, "not-applied");
			assert.equal(error.receipt.recoveryRequired, false);
			return true;
		},
	);
	assert.equal(f.mutations.length, 0);
});

test("apply without login inputs fails before cluster access", async (t) => {
	const f = await fixture(t);
	delete f.files.login;
	let reads = 0;
	f.beforeCall(() => {
		reads++;
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/RUNTIME_INPUT_LOGIN_REQUIRED/,
	);
	assert.equal(reads, 0);
	assert.equal(f.mutations.length, 0);
});

test("a frozen uppercase upstream error is redacted instead of treated as a protocol code", async (t) => {
	const f = await fixture(t);
	f.beforeCall(() => {
		throw Object.freeze(new Error("UPPERCASE_PRIVATE_CREDENTIAL"));
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		(error) => {
			assert.equal(error.receipt.failureCode, "RUNTIME_INPUTS_INVALID");
			assert.equal(error.receipt.mutationStatus, "not-applied");
			assert(!JSON.stringify(error).includes("UPPERCASE_PRIVATE_CREDENTIAL"));
			return true;
		},
	);
});

test("an unavailable Secret read is not reported as a missing Secret", async (t) => {
	const f = await fixture(t);
	f.beforeCall((args) => {
		if (args.includes("secret")) throw new Error("PRIVATE_KUBECTL_DIAGNOSTIC");
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/RUNTIME_INPUT_SECRET_UNAVAILABLE/,
	);
	assert.equal(f.mutations.length, 0);
});

test("a rejected first replace is an attempted mutation with recovery needed", async (t) => {
	const f = await fixture(t);
	f.beforeCall((args) => {
		if (args.includes("replace")) throw new Error("upstream failed");
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		(error) => {
			assert.equal(error.receipt.mutationStatus, "attempted");
			assert.equal(error.receipt.phase, "secret-write");
			assert.equal(error.receipt.recoveryRequired, true);
			return true;
		},
	);
	assert.equal(f.mutations.length, 0);
});

test("a missing Secret immediately before rollout prevents all Deployment patches", async (t) => {
	const f = await fixture(t);
	let apiReads = 0;
	f.beforeCall((args) => {
		if (
			args.includes("get") &&
			args.includes("deployment") &&
			args.includes("agent-infra-api") &&
			++apiReads === 2
		)
			f.cluster.delete("secret/api-config");
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/RUNTIME_INPUT_SECRET_MISSING/,
	);
	assert(!f.mutations.some((m) => m.startsWith("patch:")));
});

test("a Secret replacement during OIDC session verification invalidates publication", async (t) => {
	const f = await fixture(t);
	f.httpState.onSessionVerification = () => {
		f.cluster.get("secret/api-config").metadata.uid = "changed-during-login";
	};
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/RUNTIME_INPUT_SECRET_CHANGED_DURING_ROLLOUT/,
	);
});

test("a Secret UID change after replace is not reported as a successful rollout", async (t) => {
	const f = await fixture(t);
	f.afterReplace((object) => {
		object.metadata.uid = "replacement-secret-uid";
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/SECRET_READBACK_FAILED/,
	);
	assert(f.mutations.every((value) => value.startsWith("replace:")));
	assert(!f.mutations.some((value) => value.startsWith("patch:")));
});

test("runtime-inputs CLI emits only a bounded failure receipt", () => {
	const result = spawnSync(
		process.execPath,
		["--experimental-strip-types", "deploy/ack/runtime-inputs.ts", "invalid"],
		{ encoding: "utf8" },
	);
	assert.notEqual(result.status, 0);
	assert.equal(result.stderr.trim(), "ACK_RUNTIME_INPUTS_INVALID");
	assert.deepEqual(JSON.parse(result.stdout), {
		schemaVersion: 1,
		kind: "ack-runtime-inputs",
		status: "failed",
		failureCode: "RUNTIME_INPUTS_INVALID",
		phase: "preflight",
		mutationStatus: "not-applied",
		recoveryRequired: false,
		loginVerified: false,
		businessVerified: false,
	});
});

test("the runtime-inputs shell keeps a failed attempt when a later run succeeds", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "ack-runtime-receipts-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const script = await readFile(
		new URL("../deploy/ack/redeploy.sh", import.meta.url),
		"utf8",
	);
	const command = script.slice(
		script.indexOf("runtime_inputs() {"),
		script.indexOf("template_preflight() {"),
	);
	const receipts = [];
	for (const success of [false, true]) {
		const receipt = {
			schemaVersion: 1,
			kind: "ack-runtime-inputs",
			status: success ? "passed" : "failed",
			mutationStatus: success ? "not-applied" : "attempted",
			loginVerified: success,
		};
		receipts.push(receipt);
		const result = spawnSync(
			"bash",
			[
				"-c",
				`
set -euo pipefail
umask 077
require_source_tuple() { :; }
require_file() { :; }
prepare_evidence() { :; }
image_cache_gate() { :; }
activate_cache_admission() { :; }
render_manifest() { :; }
validate_workload_capacity() { :; }
die() { exit 2; }
node() { printf '%s\\n' "$MOCK_RECEIPT"; return "$MOCK_EXIT"; }
repo_root=/synthetic
evidence_dir=$ACK_EVIDENCE_DIR
${command}
runtime_inputs
`,
			],
			{
				encoding: "utf8",
				env: {
					...process.env,
					BASH_ENV: "/dev/null",
					ACK_EVIDENCE_DIR: directory,
					ACK_BOOTSTRAP_INPUTS_FILE: "/synthetic/bootstrap",
					ACK_LOGIN_BOOTSTRAP_FILE: "/synthetic/login",
					ACK_TEMPLATE_VALIDATIONS_FILE: "/synthetic/templates",
					ACK_WORKLOAD_CAPACITY_FILE: "/synthetic/capacity",
					ACK_AGENT_REQUESTS_FILE: "/synthetic/requests",
					MOCK_RECEIPT: JSON.stringify(receipt),
					MOCK_EXIT: success ? "0" : "1",
				},
			},
		);
		assert.equal(result.status, success ? 0 : 2, result.stderr);
	}
	const attempts = (await readdir(directory)).filter(
		(name) =>
			name.startsWith("runtime-inputs.") && name !== "runtime-inputs.json",
	);
	assert.equal(attempts.length, 2);
	const actual = await Promise.all(
		attempts.map(async (name) =>
			JSON.parse(await readFile(join(directory, name))),
		),
	);
	for (const receipt of receipts)
		assert(actual.some((r) => JSON.stringify(r) === JSON.stringify(receipt)));
	assert.deepEqual(
		JSON.parse(await readFile(join(directory, "runtime-inputs.json"))),
		receipts[1],
	);
});

test("all rejects missing login inputs before any cluster mutation", async () => {
	const script = await readFile(
		new URL("../deploy/ack/redeploy.sh", import.meta.url),
		"utf8",
	);
	const dispatch = script.slice(script.indexOf("\ncommand="));
	const result = spawnSync(
		"bash",
		[
			"-c",
			`
set -euo pipefail
require_source_tuple() { :; }
require_file() { [[ -n "$2" ]]; }
bootstrap_database() { echo mutation; }
${dispatch}
`,
			"test",
			"all",
		],
		{
			encoding: "utf8",
			env: {
				...process.env,
				BASH_ENV: "/dev/null",
				ACK_BOOTSTRAP_INPUTS_FILE: "/synthetic/bootstrap",
				ACK_WORKLOAD_CAPACITY_FILE: "/synthetic/capacity",
				ACK_LOGIN_BOOTSTRAP_FILE: "",
			},
		},
	);
	assert.notEqual(result.status, 0);
	assert.equal(result.stdout, "");
});

test("namespace replacement invalidates the plan before the first Secret write", async (t) => {
	const f = await fixture(t);
	let namespaceReads = 0;
	f.beforeCall((args) => {
		if (
			args.includes("get") &&
			args.includes("namespace") &&
			args.includes(namespace) &&
			++namespaceReads === 2
		)
			f.cluster.get(`namespace/${namespace}`).metadata.uid =
				"replacement-namespace";
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/NAMESPACE_DRIFT/,
	);
	assert.equal(f.mutations.length, 0);
});

test("an interrupted rollout resumes without replacing verified Secrets again", async (t) => {
	const f = await fixture(t);
	f.beforeCall((args) => {
		if (args.includes("rollout")) throw Error("rollout interrupted");
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/RUNTIME_INPUTS_INVALID/,
	);
	assert.equal(f.mutations.filter((m) => m.startsWith("replace:")).length, 2);
	f.beforeCall(() => {});
	const resumed = await publishRuntimeInputs(
		f.files,
		f.rendered,
		source,
		f.kubectl,
		true,
	);
	assert.equal(resumed.changedSecretCount, 0);
	assert.equal(resumed.rolloutCount, 1);
	assert.equal(f.mutations.filter((m) => m.startsWith("replace:")).length, 2);
});

test("a concurrent Secret edit during rollout cannot be reported as published inputs", async (t) => {
	const f = await fixture(t);
	f.beforeCall((args) => {
		if (
			args.includes("rollout") &&
			args.includes("deployment/agent-infra-worker")
		)
			f.cluster.get("secret/api-config").metadata.resourceVersion =
				"concurrent-change";
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/SECRET_CHANGED_DURING_ROLLOUT/,
	);
});

test("a Secret delete and recreate during rollout cannot be reported as published inputs", async (t) => {
	const f = await fixture(t);
	f.beforeCall((args) => {
		if (
			args.includes("rollout") &&
			args.includes("deployment/agent-infra-api")
		) {
			const current = f.cluster.get("secret/api-config");
			f.cluster.delete("secret/api-config");
			f.cluster.set("secret/api-config", {
				...structuredClone(current),
				metadata: {
					...current.metadata,
					uid: "recreated-secret-uid",
					resourceVersion: "99",
				},
			});
		}
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/SECRET_CHANGED_DURING_ROLLOUT/,
	);
});

for (const scenario of ["correct", "wrongTarget", "session"]) {
	test(`publication requires post-rollout session verification (${scenario})`, async (t) => {
		const f = await fixture(t);
		const beforeCandidate = await readFile(f.loginConfig.identityFile);
		const beforeStates = await Promise.all(
			f.loginConfig.subjects.map((s) => readFile(s.storageStateFile)),
		);
		if (scenario === "wrongTarget") {
			f.loginConfig.identitySecretRef.name = "worker-config";
			await f.save(f.files.login, f.loginConfig);
			await assert.rejects(
				publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
				/IDENTITY_TARGET_INVALID/,
			);
			assert.equal(f.mutations.length, 0);
		} else if (scenario !== "correct") {
			f.httpState.failure = scenario;
			await assert.rejects(
				publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
				(error) => {
					assert.equal(error.receipt.phase, "login");
					assert.equal(error.receipt.recoveryRequired, true);
					assert.equal(error.receipt.loginVerified, false);
					assert.equal(error.receipt.failureCode, "LOGIN_SESSION_READ_FAILED");
					return true;
				},
			);
		} else {
			const result = await publishRuntimeInputs(
				f.files,
				f.rendered,
				source,
				f.kubectl,
				true,
			);
			assert.equal(result.mutationStatus, "applied");
			assert.equal(result.loginVerified, true);
			const afterRollout = f.httpCalls.filter((c) => c.rolledOut);
			assert.equal(afterRollout.filter((c) => c.method !== "GET").length, 0);
			assert.equal(
				afterRollout.filter((c) => c.url === "/api/v1/session").length,
				6,
			);
			assert.deepEqual(
				Buffer.from(
					f.cluster.get("secret/api-config").data["deployment-identities.json"],
					"base64",
				),
				beforeCandidate,
			);
			assert.equal(
				f.cluster.get("secret/worker-config").data[
					"deployment-identities.json"
				],
				undefined,
			);
		}
		assert.deepEqual(
			await readFile(f.loginConfig.identityFile),
			beforeCandidate,
		);
		assert.deepEqual(
			await Promise.all(
				f.loginConfig.subjects.map((s) => readFile(s.storageStateFile)),
			),
			beforeStates,
		);
	});
}

test("failed Secret readback prevents consumer rollout and local input promotion", async (t) => {
	const f = await fixture(t);
	f.afterReplace((object) => {
		object.data["template-validation-codex.json"] = "incorrect";
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/SECRET_READBACK_FAILED/,
	);
	assert(f.mutations.every((value) => value.startsWith("replace:")));
	const local = JSON.parse(
		await readFile(
			f.bootstrap.objects[0].files["template-validation-codex.json"],
		),
	);
	assert.equal(local.status, "not-yet-measured");
});

for (const fresh of [false, true]) {
	for (const failPublication of fresh ? [false, true] : [false]) {
		test(`all ${fresh ? "publishes fresh receipts before provisioning" : "rejects supplied receipts without preflight jobs"} (failure=${failPublication})`, async () => {
			const script = await readFile(
				new URL("../deploy/ack/redeploy.sh", import.meta.url),
				"utf8",
			);
			const dispatch = script.slice(script.indexOf("\ncommand="));
			// Run the real dispatch with observable external-stage boundaries.
			const result = spawnSync(
				"bash",
				[
					"-c",
					`
set -euo pipefail
require_source_tuple() { echo source; }
require_file() { [[ -n "$2" ]] || { echo "$1 is required" >&2; exit 2; }; }
prepare_evidence() { :; }
render_manifest() { :; }
configuration_source_preflight() { echo config-preflight; }
bootstrap_database() { echo database; }
preflight_agent_requests() { echo request-preflight; }
reserve_plan_preflight() { :; }
image_cache_gate() { :; }
bootstrap_inputs() { echo bootstrap; }
deploy() { echo deploy; }
template_preflight() { echo preflight; }
runtime_inputs() { echo publish; ${failPublication ? "return 1" : "return 0"}; }
bootstrap_credential() { echo credential; }
bootstrap_login() { echo login; }
node() { echo check-bindings; }
provision() { echo provision; }
validate() { echo validate; }
repo_root=/synthetic
source_sha=synthetic
${dispatch}
`,
					"workflow-test",
					"all",
				],
				{
					encoding: "utf8",
					env: {
						...process.env,
						BASH_ENV: "/dev/null",
						ACK_TEMPLATE_PREFLIGHT_JOBS_FILE: fresh ? "/synthetic/jobs" : "",
						ACK_TEMPLATE_VALIDATIONS_FILE: "/synthetic/receipts",
						ACK_BOOTSTRAP_INPUTS_FILE: "/synthetic/bootstrap",
						ACK_WORKLOAD_CAPACITY_FILE: "/synthetic/capacity",
						ACK_AGENT_REQUESTS_FILE: "/synthetic/requests",
						ACK_CREDENTIAL_BOOTSTRAP_FILE: "",
						ACK_LOGIN_BOOTSTRAP_FILE: "/synthetic/login",
					},
				},
			);
			if (!fresh) {
				assert.equal(result.status, 2, result.stderr);
				assert.match(
					result.stderr,
					/ACK_TEMPLATE_PREFLIGHT_JOBS_FILE is required/,
				);
				assert.equal(result.stdout, "");
				return;
			}
			assert.equal(result.status, failPublication ? 1 : 0, result.stderr);
			const stages = result.stdout.trim().split("\n");
			assert(stages.includes("publish"));
			assert(stages.indexOf("config-preflight") < stages.indexOf("bootstrap"));
			assert(stages.indexOf("login") < stages.indexOf("publish"));
			assert.equal(stages.includes("preflight"), fresh);
			assert(stages.indexOf("preflight") < stages.indexOf("publish"));
			if (failPublication) {
				assert(!stages.includes("check-bindings"));
				assert(!stages.includes("provision"));
				assert(!stages.includes("validate"));
			} else {
				assert(stages.indexOf("deploy") < stages.indexOf("publish"));
				assert(stages.indexOf("publish") < stages.indexOf("provision"));
				assert(stages.includes("validate"));
			}
		});
	}
}

test("two-replica API runtime inputs reach readiness while Worker remains single-replica", async (t) => {
	const f = await fixture(t, 2);
	const result = await publishRuntimeInputs(
		f.files,
		f.rendered,
		source,
		f.kubectl,
		true,
	);
	assert.equal(result.status, "passed");
	assert.equal(result.loginVerified, true);
	assert.equal(f.cluster.get("deployment/agent-infra-api").spec.replicas, 2);
	assert.equal(f.cluster.get("deployment/agent-infra-worker").spec.replicas, 1);
});

for (const scenario of ["before-write", "after-rollout", "during-login"]) {
	test(`API replica drift is rejected ${scenario}`, async (t) => {
		const f = await fixture(t, 2);
		const api = f.cluster.get("deployment/agent-infra-api");
		if (scenario === "before-write") api.spec.replicas = 3;
		if (scenario === "after-rollout")
			f.beforeCall((args) => {
				if (args.includes("rollout")) api.spec.replicas = 3;
			});
		if (scenario === "during-login")
			f.httpState.onSessionVerification = () => {
				api.spec.replicas = 3;
			};
		await assert.rejects(
			publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
			/RUNTIME_INPUT_(REPLICA_DRIFT|CONSUMER_ROLLOUT_FAILED)/,
		);
		if (scenario === "before-write") assert.equal(f.mutations.length, 0);
	});
}

for (const scenario of ["missing-login", "invalid-templates"]) {
	test(`CLI apply preserves not-applied preflight receipt for ${scenario} without starting watch`, async (t) => {
		const f = await fixture(t, 2);
		if (scenario === "invalid-templates") await f.save(f.files.templates, {});
		const manifest = await f.save(
			join(f.files.bootstrap, "../rendered.json"),
			f.rendered,
		);
		const bin = join(f.files.bootstrap, "../bin");
		await mkdir(bin);
		const marker = join(bin, "called");
		await writeFile(
			join(bin, "kubectl"),
			`#!/bin/sh\ntouch '${marker}'\nexit 1\n`,
			{ mode: 0o700 },
		);
		const result = spawnSync(
			process.execPath,
			[
				"deploy/ack/runtime-inputs.ts",
				"apply",
				f.files.bootstrap,
				f.files.templates,
				f.files.capacity,
				f.files.requests,
				manifest,
			],
			{
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH}`,
					ACK_SOURCE_SHA: source,
					ACK_NAMESPACE: namespace,
					ACK_KUBECONFIG: join(bin, "kubeconfig"),
					ACK_LOGIN_BOOTSTRAP_FILE:
						scenario === "missing-login" ? "" : f.files.login,
				},
			},
		);
		assert.equal(result.status, 1);
		const receipt = JSON.parse(result.stdout);
		assert.equal(receipt.phase, "preflight");
		assert.equal(receipt.mutationStatus, "not-applied");
		assert.equal(receipt.recoveryRequired, false);
		await assert.rejects(readFile(marker), { code: "ENOENT" });
	});
}

for (const failure of [
	"none",
	"plan",
	"initial-login",
	"initial-publication",
	"binding",
	"reserve-login",
	"reserve-publication",
	"readiness",
]) {
	test(`fresh all preserves publication and reserve ordering (${failure})`, async () => {
		const source = await readFile(
			new URL("../deploy/ack/redeploy.sh", import.meta.url),
			"utf8",
		);
		const dispatch = source.slice(source.indexOf("\ncommand="));
		const result = spawnSync(
			"bash",
			[
				"-c",
				`
set -euo pipefail
require_source_tuple() { :; }
require_file() { [[ -n "$2" ]]; }
prepare_evidence() { :; }
render_manifest() { :; }
configuration_source_preflight() { :; }
preflight_agent_requests() { :; }
reserve_plan_preflight() { echo plan; ${failure === "plan" ? "return 1" : ":"}; }
bootstrap_database() { echo database; }
image_cache_gate() { :; }
bootstrap_inputs() { echo bootstrap; }
deploy() { echo deploy; }
template_preflight() { echo templates; }
now=0
login_at=-600001
logins=0
custom_preflight() { now=$((now+600001)); echo custom; }
bootstrap_login() { logins=$((logins+1)); echo login-$logins; ${failure === "initial-login" ? '[[ "$logins" != 1 ]] || return 1' : failure === "reserve-login" ? '[[ "$logins" != 2 ]] || return 1' : ":"}; login_at=$now; }
publications=0
runtime_inputs() { [[ $((now-login_at)) -lt 600000 ]] || return 1; publications=$((publications+1)); echo publish-$publications; ${failure === "initial-publication" ? '[[ "$publications" != 1 ]]' : failure === "reserve-publication" ? '[[ "$publications" != 2 ]]' : ":"}; }
bootstrap_credential() { [[ "$publications" == 1 ]]; echo credential; }
node() { :; }
provision() { [[ "$publications" == 1 ]]; now=$((now+600001)); echo provision; }
bind_session_reserves() { echo bind; ${failure === "binding" ? "return 1" : ":"}; }
wait_session_reserves() { [[ "$publications" == 2 ]] || return 1; echo ready; ${failure === "readiness" ? "return 1" : ":"}; }
validate() { echo validate; }
repo_root=/fixture
source_sha=fixture
${dispatch}
`,
				"test",
				"all",
			],
			{
				encoding: "utf8",
				env: {
					PATH: process.env.PATH,
					BASH_ENV: "/dev/null",
					ACK_BOOTSTRAP_INPUTS_FILE: "/fixture/bootstrap",
					ACK_WORKLOAD_CAPACITY_FILE: "/fixture/capacity",
					ACK_LOGIN_BOOTSTRAP_FILE: "/fixture/login",
					ACK_CREDENTIAL_BOOTSTRAP_FILE: "/fixture/credential",
					ACK_TEMPLATE_PREFLIGHT_JOBS_FILE: "/fixture/jobs",
					ACK_CUSTOM_CAPACITY_JOB_FILE: "/fixture/custom",
					ACK_SESSION_RESERVE_PLAN_FILE: "/fixture/plan",
				},
			},
		);
		const stages = result.stdout.trim().split("\n");
		assert.equal(result.status, failure === "none" ? 0 : 1, result.stderr);
		if (failure === "none")
			assert.deepEqual(stages, [
				"plan",
				"database",
				"bootstrap",
				"database",
				"deploy",
				"templates",
				"custom",
				"login-1",
				"publish-1",
				"credential",
				"provision",
				"bind",
				"login-2",
				"publish-2",
				"ready",
				"validate",
			]);
		else assert(!stages.includes("validate"));
		if (failure === "plan") assert(!stages.includes("bootstrap"));
		if (failure === "initial-login") assert(!stages.includes("publish-1"));
		if (failure === "initial-publication")
			assert(!stages.includes("credential") && !stages.includes("provision"));
		if (failure === "binding")
			assert(stages.includes("publish-1") && !stages.includes("publish-2"));
		if (failure === "reserve-login")
			assert(stages.includes("bind") && !stages.includes("publish-2"));
		if (failure === "reserve-publication") assert(!stages.includes("ready"));
	});
}

test("a candidate cannot replace an already approved capacity profile", async (t) => {
	const f = await fixture(t);
	await publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true);
	const baseline = await readFile(f.capacity.profilesFile);
	const candidate = JSON.parse(baseline);
	candidate.profiles[0].conformanceEvidenceHash = "f".repeat(64);
	const file = await f.save(
		join(dirname(f.capacity.profilesFile), "conflicting-candidate.json"),
		candidate,
	);
	const input = JSON.parse(await readFile(f.files.capacity));
	input.candidateProfilesFile = file;
	await f.save(f.files.capacity, input);
	const mutations = f.mutations.length;
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/,
	);
	assert.equal(f.mutations.length, mutations);
	assert.deepEqual(await readFile(f.capacity.profilesFile), baseline);
});

const retainedDigest = `sha256:${"9".repeat(64)}`;
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const retainedOwner = "33333333-3333-4333-8333-333333333333";
// template-model-preflight names every executor-run object after its owner UUID.
const retainedLedger = (
	name = `sandbox-preflight-${retainedOwner}`,
	state = () => "deleted",
) =>
	[
		"Secret",
		"ServiceAccount",
		"NetworkPolicy",
		"PersistentVolumeClaim",
		"Pod",
	].map((kind) => ({
		kind,
		name,
		uid: `${kind.toLowerCase()}-uid`,
		state: state(kind),
	}));

/** A retained-image run reuses the normal template-preflight output shape. */
async function retainedMeasurement(
	f,
	{
		receipt: receiptChanges = {},
		validation: validationChanges = {},
		target: targetChanges = {},
		owned: ownedChanges = {},
		directoryName = "codex-retained",
	} = {},
) {
	const codex = f.templates.find((entry) => entry.templateId === "codex");
	const measured = JSON.parse(
		await readFile(
			join(dirname(codex.validationFile), "runtime-capacity.receipt.json"),
		),
	);
	const directory = join(dirname(f.files.capacity), "retained", directoryName);
	const receipt = {
		...measured,
		imageDigest: retainedDigest,
		...receiptChanges,
	};
	const receiptFile = await f.save(
		join(directory, "runtime-capacity.receipt.json"),
		receipt,
	);
	await f.save(join(directory, "template-model-validation.receipt.json"), {
		...templatePreflightValidationReceipt({
			schemaVersion: 1,
			scope: "isolated-template-real-model",
			templateId: "codex",
			sourceCommit: source,
			imageDigest: retainedDigest,
			configurationRevision: "revision-codex",
			modelId: "model-codex",
			terminalStatus: "completed",
			modelFactSource: "protected-driver-journal",
			modelOperationCount: measured.modelOperationCount,
			validatedAt: measured.completedAt,
			executionId: "execution-retained",
			validationTarget: { ...validationTarget, ...targetChanges },
		}),
		...validationChanges,
	});
	await f.save(join(directory, "owned-resource-identities.json"), {
		schemaVersion: 1,
		kind: "ack-template-owned-resources",
		templateId: "codex",
		sourceCommit: source,
		imageDigest: retainedDigest,
		namespace,
		owner: retainedOwner,
		resources: retainedLedger(),
		...ownedChanges,
	});
	f.capacity.retainedTemplateMeasurements = [
		{
			templateId: "codex",
			imageDigest: retainedDigest,
			measurementDirectory: directory,
		},
	];
	await f.save(f.files.capacity, f.capacity);
	return {
		directory,
		receipt,
		receiptFile,
		bytes: await readFile(receiptFile),
	};
}

async function externalRetainedTrial(t) {
	const f = await fixture(t, 1, true, "agent-infra-ext4425");
	const resourceConfigurationHash = await executorMeasurements(f);
	const retained = await retainedMeasurement(f, {
		target: { namespace: f.bootstrap.namespace },
		owned: { namespace: f.bootstrap.namespace },
	});
	const retainedProfile = {
		schemaVersion: 1,
		imageDigest: retainedDigest,
		resourceProfileRef: f.capacity.resourceProfileRef,
		resourceConfigurationHash,
		maximumConcurrentExecutions: 1,
		conformanceEvidenceHash: sha256(retained.bytes),
	};
	// The existing retained approval stays first; it is not the active image.
	await f.save(f.capacity.profilesFile, {
		schemaVersion: 1,
		sourceSha: source,
		profiles: [retainedProfile],
	});
	f.cluster.get("secret/worker-config").data["capacity.json"] = (
		await readFile(f.capacity.profilesFile)
	).toString("base64");
	f.capacity.evidence = [
		{ imageDigest: retainedDigest, file: retained.receiptFile },
	];
	await f.save(f.files.capacity, f.capacity);
	f.httpState.consumerTemplateIds = ["pi", "codex", "claude", "opencode"];
	f.httpState.retainedWorkerDigests = [retainedDigest];
	for (const object of f.bootstrap.objects.filter(
		(object) => object.kind === "Secret",
	)) {
		for (const template of ["claude", "opencode", "pi"]) {
			const key = `template-validation-${template}.json`;
			object.files[key] = await f.save(
				join(dirname(f.files.bootstrap), key),
				"{}\n",
			);
			f.cluster.get(`secret/${object.name}`).data[key] =
				Buffer.from("{}\n").toString("base64");
		}
	}
	await f.save(f.files.bootstrap, f.bootstrap);
	return { f, resourceConfigurationHash, retainedProfile };
}

test("external-service trial verifies active Codex beside its retained pair and full profiles", async (t) => {
	const { f, resourceConfigurationHash, retainedProfile } =
		await externalRetainedTrial(t);
	const result = await publishRuntimeInputs(
		{ ...f.files, externalServiceTrial: true },
		f.rendered,
		source,
		f.kubectl,
		true,
	);
	assert.equal(result.status, "passed");
	const profiles = JSON.parse(
		Buffer.from(
			f.cluster.get("secret/worker-config").data["capacity.json"],
			"base64",
		),
	).profiles;
	assert.equal(profiles.length, 2);
	assert.deepEqual(profiles[0], retainedProfile);
	assert.equal(profiles[1].imageDigest, f.templates[0].imageDigest);
	assert.equal(
		profiles[1].resourceConfigurationHash,
		resourceConfigurationHash,
	);
	assert.equal(
		f.httpCalls.some((call) => call.rolledOut),
		true,
	);
});

for (const digests of [
	[],
	[retainedDigest, retainedDigest],
	[`sha256:${"8".repeat(64)}`],
])
	test(`external retained readback rejects missing, duplicate or undeclared Worker pairs ${digests.join(",")}`, async (t) => {
		const { f } = await externalRetainedTrial(t);
		f.httpState.retainedWorkerDigests = digests;
		await assert.rejects(
			publishRuntimeInputs(
				{ ...f.files, externalServiceTrial: true },
				f.rendered,
				source,
				f.kubectl,
				true,
			),
			(error) => {
				assert.equal(
					error.receipt.failureCode,
					"RUNTIME_INPUT_TRIAL_CONSUMER_INVALID",
				);
				assert.equal(error.receipt.phase, "verification");
				return true;
			},
		);
	});

for (const failure of ["profile-hash", "active-profile"])
	test(`external retained readback rejects ${failure} without hiding the legacy profile`, async (t) => {
		const { f } = await externalRetainedTrial(t);
		f.httpState.consumerFailure = failure;
		await assert.rejects(
			publishRuntimeInputs(
				{ ...f.files, externalServiceTrial: true },
				f.rendered,
				source,
				f.kubectl,
				true,
			),
			(error) => {
				assert.equal(
					error.receipt.failureCode,
					"RUNTIME_INPUT_TRIAL_CONSUMER_INVALID",
				);
				assert.equal(error.receipt.phase, "verification");
				return true;
			},
		);
	});

for (const invalid of ["source", "cleanup"])
	test(`external retained input rejects invalid ${invalid} before mutation`, async (t) => {
		const { f } = await externalRetainedTrial(t);
		const directory =
			f.capacity.retainedTemplateMeasurements[0].measurementDirectory;
		const file = join(
			directory,
			invalid === "source"
				? "runtime-capacity.receipt.json"
				: "owned-resource-identities.json",
		);
		const document = JSON.parse(await readFile(file));
		if (invalid === "source") document.sourceCommit = "b".repeat(40);
		else document.resources.pop();
		await f.save(file, document);
		await assert.rejects(
			publishRuntimeInputs(
				{ ...f.files, externalServiceTrial: true },
				f.rendered,
				source,
				f.kubectl,
				true,
			),
			(error) => {
				assert.equal(
					error.receipt.failureCode,
					"RUNTIME_INPUT_CAPACITY_TUPLE_INVALID",
				);
				assert.equal(error.receipt.mutationStatus, "not-applied");
				return true;
			},
		);
		assert.deepEqual(f.mutations, []);
	});

test("community trial still rejects retained measurements before mutation", async (t) => {
	const f = await fixture(t, 1, true);
	await executorMeasurements(f);
	await retainedMeasurement(f, {
		target: { namespace: f.bootstrap.namespace },
		owned: { namespace: f.bootstrap.namespace },
	});
	await assert.rejects(
		publishRuntimeInputs(
			{ ...f.files, codexTrial: true },
			f.rendered,
			source,
			f.kubectl,
			true,
		),
		/RUNTIME_INPUT_TRIAL_CAPACITY_INVALID/u,
	);
	assert.deepEqual(f.mutations, []);
});

test("a retained template image publishes its own full-key capacity beside the current templates", async (t) => {
	const f = await fixture(t);
	const resourceConfigurationHash = await executorMeasurements(f);
	const retained = await retainedMeasurement(f);
	await publishRuntimeInputs(f.files, f.rendered, source, f.kubectl);
	assert.equal(f.mutations.length, 0, "plan mode writes nothing");
	const result = await publishRuntimeInputs(
		f.files,
		f.rendered,
		source,
		f.kubectl,
		true,
	);
	assert.equal(result.status, "passed");
	const published = JSON.parse(
		Buffer.from(
			f.cluster.get("secret/worker-config").data["capacity.json"],
			"base64",
		),
	).profiles;
	assert.equal(published.length, 5);
	assert.deepEqual(
		published.filter((entry) => entry.imageDigest === retainedDigest),
		[
			{
				schemaVersion: 1,
				imageDigest: retainedDigest,
				resourceProfileRef: f.capacity.resourceProfileRef,
				resourceConfigurationHash,
				maximumConcurrentExecutions: 1,
				conformanceEvidenceHash: sha256(retained.bytes),
			},
		],
	);
	assert.deepEqual(
		JSON.parse(await readFile(f.capacity.profilesFile)).profiles,
		published,
	);
	const capacity = JSON.parse(await readFile(f.files.capacity));
	assert.deepEqual(
		capacity.retainedTemplateMeasurements,
		f.capacity.retainedTemplateMeasurements,
	);
	assert.deepEqual(
		capacity.evidence.filter((entry) => entry.imageDigest === retainedDigest),
		[{ imageDigest: retainedDigest, file: retained.receiptFile }],
	);
	const readWorker = (secretRef) => {
		const bytes = Buffer.from(
			f.cluster.get(`secret/${secretRef.name}`).data[secretRef.key],
			"base64",
		);
		return {
			...capacity,
			templateModelBindings: [
				...f.templates,
				...capacity.retainedTemplateMeasurements.map((binding) => ({
					...binding,
					driver: "codex",
					protocol: "openai-responses-v1",
				})),
			],
			bytes,
			profiles: JSON.parse(bytes).profiles,
			secretRef,
		};
	};
	const checked = await checkWorkloadCapacity(
		f.files.capacity,
		f.files.requests,
		f.files.templates,
		source,
		readWorker,
	);
	assert.equal(checked.imageCount, 4);
	assert.equal(checked.retainedImageCount, 1);
	const mutations = f.mutations.length;
	const repeated = await publishRuntimeInputs(
		f.files,
		f.rendered,
		source,
		f.kubectl,
		true,
	);
	assert.equal(repeated.changedSecretCount, 0);
	assert.equal(repeated.rolloutCount, 0);
	assert.equal(f.mutations.length, mutations);
});

test("a retained Codex SDK image publishes with its SDK cleanup ledger and global Native policy", async (t) => {
	const f = await fixture(t);
	await executorMeasurements(f);
	const half = {
		requests: { cpu: "50m", memory: "64Mi", "ephemeral-storage": "128Mi" },
		limits: { cpu: "500m", memory: "1Gi", "ephemeral-storage": "512Mi" },
	};
	await retainedMeasurement(f, {
		receipt: {
			transport: "paseo-sdk-pod",
			observedExecutorResources: undefined,
			observedInitResources: undefined,
			observedContainerResources: [
				{ name: "runtime", resources: half },
				{ name: "pi-paseo", resources: half },
			],
			resourceCosts: sessionSandboxResourceCostsV1({
				resources: f.capacity.resources,
				storageSize: f.capacity.storageSize,
			}),
		},
		validation: {
			schemaVersion: 3,
			transport: "paseo-sdk-pod",
			transportEvidence: "original-codex-driver-session",
		},
		owned: {
			resources: retainedLedger(
				`ack-preflight-codex-${retainedOwner.slice(0, 8)}`,
			),
		},
	});
	f.capacity.retainedTemplateMeasurements[0].transport = "paseo-sdk-pod";
	await f.save(f.files.capacity, f.capacity);
	const result = await publishRuntimeInputs(
		f.files,
		f.rendered,
		source,
		f.kubectl,
		true,
	);
	assert.equal(result.status, "passed");
	const profiles = JSON.parse(await readFile(f.capacity.profilesFile)).profiles;
	assert.equal(
		profiles.filter((entry) => entry.imageDigest === retainedDigest).length,
		1,
	);
	assert.deepEqual(f.capacity.codexSessionExecutor.resources.requests, {
		cpu: "250m",
		memory: "256Mi",
	});
});

test("a successor plan validates immutable mounted Secrets and mints final bytes without any write", async (t) => {
	const f = await fixture(t);
	const resourceConfigurationHash = await executorMeasurements(f);
	const retained = await retainedMeasurement(f);
	await assert.rejects(
		publishRuntimeInputs(
			f.files,
			f.rendered,
			source,
			f.kubectl,
			false,
			undefined,
			{ successor: true },
		),
		/RUNTIME_INPUT_SECRET_OWNER_INVALID/,
		"a mutable Secret keeps the in-place publisher",
	);
	for (const name of ["api-config", "worker-config"])
		f.cluster.get(`secret/${name}`).immutable = true;
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl),
		/RUNTIME_INPUT_SECRET_OWNER_INVALID/,
		"the in-place publisher never targets an immutable Secret",
	);
	await assert.rejects(
		publishRuntimeInputs(
			f.files,
			f.rendered,
			source,
			f.kubectl,
			true,
			undefined,
			{ successor: true },
		),
		/RUNTIME_INPUT_LOGIN_REQUIRED|RUNTIME_INPUTS_INVALID/,
	);
	const before = Object.fromEntries(
		["api-config", "worker-config"].map((name) => [
			name,
			structuredClone(f.cluster.get(`secret/${name}`)),
		]),
	);
	const result = await publishRuntimeInputs(
		f.files,
		f.rendered,
		source,
		f.kubectl,
		false,
		undefined,
		{ successor: true },
	);
	assert.equal(result.mode, "successor-plan");
	assert.equal(
		f.mutations.length,
		0,
		"a successor plan writes no Secret or Deployment",
	);
	for (const name of Object.keys(before))
		assert.deepEqual(f.cluster.get(`secret/${name}`), before[name]);
	const { successor } = result;
	assert.equal(successor.kind, "ack-runtime-input-successors");
	assert.equal(successor.installationId, owner);
	const worker = successor.secrets.find(
		(entry) => entry.name === "worker-config",
	);
	assert.deepEqual(worker.components, ["worker"]);
	assert.equal(worker.uid, before["worker-config"].metadata.uid);
	assert.equal(
		worker.resourceVersion,
		before["worker-config"].metadata.resourceVersion,
	);
	assert(worker.changedKeys.includes("capacity.json"));
	assert.deepEqual(
		Object.keys(worker.data).sort(),
		Object.keys(before["worker-config"].data).sort(),
	);
	const profiles = JSON.parse(
		Buffer.from(worker.data["capacity.json"], "base64"),
	).profiles;
	assert.deepEqual(
		profiles.filter((entry) => entry.imageDigest === retainedDigest),
		[
			{
				schemaVersion: 1,
				imageDigest: retainedDigest,
				resourceProfileRef: f.capacity.resourceProfileRef,
				resourceConfigurationHash,
				maximumConcurrentExecutions: 1,
				conformanceEvidenceHash: sha256(retained.bytes),
			},
		],
	);
	assert.equal(
		worker.revision,
		sha256(
			JSON.stringify(
				Object.entries(worker.data).sort(([a], [b]) => a.localeCompare(b)),
			),
		),
	);
	// Template evidence is adopted once; every successor carries the same adopted bytes.
	for (const templateId of ["codex", "claude", "opencode", "pi"]) {
		const key = `template-validation-${templateId}.json`;
		const values = successor.secrets.map((entry) => entry.data[key]);
		assert.equal(new Set(values).size, 1);
		assert.equal(JSON.parse(Buffer.from(values[0], "base64")).schemaVersion, 2);
	}
	const again = await publishRuntimeInputs(
		f.files,
		f.rendered,
		source,
		f.kubectl,
		false,
		undefined,
		{ successor: true },
	);
	assert.deepEqual(
		again.successor,
		successor,
		"a rerun reuses the frozen adoption bytes",
	);
	assert.equal(f.mutations.length, 0);
});

for (const withModule of [false, true])
	test(`a budget-only reserve revision keeps retained adoptions in a successor plan after candidate expiry (module literal=${withModule})`, async (t) => {
		const f = await fixture(t);
		const policy = {
			schemaVersion: 1,
			sourceSha: source,
			namespace,
			enabled: true,
			revision: 4,
			totalBudget: {
				cpuMillis: 8000,
				memoryBytes: 17179869184,
				storageBytes: 343597383680,
			},
			resourceCosts: [
				{
					resourceConfigurationHash: "c".repeat(64),
					resources: {
						cpuMillis: 2000,
						memoryBytes: 3221225472,
						storageBytes: 21474836480,
					},
				},
			],
			profiles: [],
			maximumReserves: 1,
			maximumConcurrentCreates: 1,
			ttlMs: 900000,
			cooldownMs: 120000,
			failureBackoffMs: 30000,
		};
		f.files.reserves = await f.save(
			join(f.files.bootstrap, "../reserves-r4.json"),
			policy,
		);
		const literal = ({ sourceSha: _source, ...value }) =>
			`export const sessionSandboxReserves=${JSON.stringify(value)};`;
		const bootstrap = JSON.parse(await readFile(f.files.bootstrap));
		const moduleFile = bootstrap.objects.find((o) => o.name === "worker-config")
			.files["configuration.mjs"];
		const originalModule = await readFile(moduleFile, "utf8");
		if (withModule) {
			await writeFile(moduleFile, `${originalModule}${literal(policy)}\n`);
			f.cluster.get("secret/worker-config").data["configuration.mjs"] = (
				await readFile(moduleFile)
			).toString("base64");
		}
		const deployment = f.cluster.get("deployment/agent-infra-worker");
		const pod = {
			metadata: {
				name: "worker-pod",
				uid: "pod-uid",
				namespace,
				ownerReferences: [
					{
						kind: "ReplicaSet",
						name: "worker-rs",
						uid: "rs-uid",
						controller: true,
					},
				],
			},
			spec: structuredClone(deployment.spec.template.spec),
		};
		pod.spec.containers[0].volumeMounts.push({
			name: "configuration",
			readOnly: true,
			mountPath: "/var/run/agent-infra/deployment",
		});
		f.cluster.set("replicaset/worker-rs", {
			metadata: {
				uid: "rs-uid",
				ownerReferences: [
					{
						kind: "Deployment",
						controller: true,
						uid: deployment.metadata.uid,
					},
				],
			},
		});
		let mountedPolicy = null;
		const kubectl = (args, input) => {
			if (args.includes("pods")) return JSON.stringify({ items: [pod] });
			if (args.includes("exec")) {
				const { sourceSha: _source, ...configuration } = mountedPolicy ?? {};
				return JSON.stringify({
					sourceSha: source,
					configuration: mountedPolicy ? configuration : null,
					configurationHash: null,
					policy: { namespace, resources },
					resourceCosts: {},
				});
			}
			return f.kubectl(args, input);
		};
		assert.equal(
			(await publishRuntimeInputs(f.files, f.rendered, source, kubectl, true))
				.status,
			"passed",
		);
		mountedPolicy = policy;
		for (const name of ["api-config", "worker-config"])
			f.cluster.get(`secret/${name}`).immutable = true;
		const before = Object.fromEntries(
			["api-config", "worker-config"].map((name) => [
				name,
				structuredClone(f.cluster.get(`secret/${name}`).data),
			]),
		);
		// Every original candidate is now past validUntil; only the retained adoptions stay valid.
		t.mock.timers.enable({
			apis: ["Date"],
			now: Date.now() + 24 * 60 * 60 * 1000,
		});
		const next = {
			...policy,
			revision: 5,
			totalBudget: { ...policy.totalBudget, storageBytes: 515396075520 },
		};
		const plan = async (value) => {
			// The successor plan writes nothing and does not refresh the login identity.
			f.files.login = undefined;
			f.files.reserves = await f.save(
				join(
					f.files.bootstrap,
					`../reserves-candidate-${randomUUIDForTest()}.json`,
				),
				value,
			);
			return publishRuntimeInputs(
				f.files,
				f.rendered,
				source,
				kubectl,
				false,
				undefined,
				{ successor: true },
			);
		};
		const result = await plan(next);
		assert.equal(result.mode, "successor-plan");
		for (const entry of result.successor.secrets) {
			const moduleChanged = withModule && entry.name === "worker-config";
			assert.deepEqual(
				entry.changedKeys,
				moduleChanged
					? ["configuration.mjs", "session-reserves.json"]
					: ["session-reserves.json"],
			);
			if (moduleChanged)
				assert.equal(
					Buffer.from(entry.data["configuration.mjs"], "base64").toString(),
					`${originalModule}${literal(next)}\n`,
					"only the reserve literal moves to the next revision",
				);
			for (const key of Object.keys(before[entry.name]))
				if (
					key !== "session-reserves.json" &&
					!(moduleChanged && key === "configuration.mjs")
				)
					assert.equal(entry.data[key], before[entry.name][key], key);
			assert.equal(
				JSON.parse(Buffer.from(entry.data["session-reserves.json"], "base64"))
					.revision,
				5,
			);
		}
		for (const name of Object.keys(before))
			assert.deepEqual(f.cluster.get(`secret/${name}`).data, before[name]);
		for (const changed of [
			{ ...next, totalBudget: { ...next.totalBudget, cpuMillis: 7999 } },
			{ ...next, totalBudget: policy.totalBudget },
			{ ...next, revision: 6 },
			{ ...next, maximumReserves: 2 },
			{
				...next,
				resourceCosts: [
					{
						...policy.resourceCosts[0],
						resources: {
							...policy.resourceCosts[0].resources,
							cpuMillis: 1000,
						},
					},
				],
			},
		])
			await assert.rejects(
				plan(changed),
				/RUNTIME_INPUT_TEMPLATE_VALIDATION_FAILED/u,
			);
	});

let testFileCounter = 0;
function randomUUIDForTest() {
	return `${process.pid}-${++testFileCounter}`;
}

test("retained template measurements fail closed before any Secret write", async (t) => {
	for (const [name, options, code] of [
		[
			"validation for another template",
			{ validation: { templateId: "claude" } },
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
		[
			"receipt from another source",
			{ receipt: { sourceCommit: "b".repeat(40) } },
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
		[
			"receipt for another image",
			{ receipt: { imageDigest: `sha256:${"8".repeat(64)}` } },
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
		[
			"validation from another run",
			{ validation: { validatedAt: 1 } },
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
		[
			"validation without a target",
			{ validation: { schemaVersion: 1, validationTarget: undefined } },
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
		[
			"another namespace",
			{ target: { namespace: "other-namespace" } },
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
		[
			"a target naming another template",
			{
				validation: {
					validationTarget: { ...validationTarget, templateId: "claude" },
				},
			},
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
		[
			"a target naming another image",
			{
				validation: {
					validationTarget: {
						...validationTarget,
						imageDigest: `sha256:${"8".repeat(64)}`,
					},
				},
			},
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
		[
			"a target without its namespace UID",
			{
				validation: {
					validationTarget: { ...validationTarget, namespaceUid: undefined },
				},
			},
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
		[
			"another cluster",
			{ target: { clusterUid: "other-cluster-uid" } },
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
		[
			"another installation",
			{ target: { installationId: "other-installation" } },
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
		[
			"a replaced namespace",
			{ target: { namespaceUid: "other-namespace-uid" } },
			/RUNTIME_INPUT_CAPACITY_TARGET_INVALID/u,
		],
		[
			"a legacy resource hash",
			{ receipt: { resourceConfigurationHash: "f".repeat(64) } },
			/RUNTIME_INPUTS_INVALID/u,
		],
		[
			"a missing executor layout",
			{ receipt: { observedExecutorResources: undefined } },
			/RUNTIME_INPUTS_INVALID/u,
		],
		[
			"an unverified temporary object cleanup",
			{
				owned: {
					resources: retainedLedger(undefined, (kind) =>
						kind === "Pod" ? "cleanup-unverified" : "deleted",
					),
				},
			},
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
		[
			"a cleanup ledger from another template run",
			{
				owned: {
					resources: retainedLedger(
						`ack-preflight-claude-${retainedOwner.slice(0, 8)}`,
					),
				},
			},
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
		[
			"a cleanup ledger that names another template",
			{ owned: { templateId: "claude" } },
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
		[
			"a cleanup ledger without a templateId",
			{ owned: { templateId: undefined } },
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
		[
			"a cleanup ledger from another owner",
			{ owned: { owner: "44444444-4444-4444-8444-444444444444" } },
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
		[
			"a cleanup ledger for another image",
			{ owned: { imageDigest: `sha256:${"8".repeat(64)}` } },
			/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u,
		],
	])
		await t.test(name, async (t) => {
			const f = await fixture(t);
			await executorMeasurements(f);
			await retainedMeasurement(f, options);
			await assert.rejects(
				publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
				code,
			);
			assert.equal(f.mutations.length, 0);
		});
	await t.test("a current template image", async (t) => {
		const f = await fixture(t);
		await executorMeasurements(f);
		await retainedMeasurement(f);
		f.capacity.retainedTemplateMeasurements[0].imageDigest =
			f.templates[0].imageDigest;
		await f.save(f.files.capacity, f.capacity);
		await assert.rejects(
			publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
			/RUNTIME_INPUTS_INVALID/u,
		);
		assert.equal(f.mutations.length, 0);
	});
});

test("an approved retained profile keeps its original evidence and is never replaced", async (t) => {
	const f = await fixture(t);
	await executorMeasurements(f);
	const first = await retainedMeasurement(f);
	await publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true);
	const approved = await readFile(f.capacity.profilesFile);
	f.capacity = JSON.parse(await readFile(f.files.capacity));
	await retainedMeasurement(f, {
		receipt: { submittedAt: first.receipt.submittedAt - 1 },
		directoryName: "codex-retained-later",
	});
	const mutations = f.mutations.length;
	const repeated = await publishRuntimeInputs(
		f.files,
		f.rendered,
		source,
		f.kubectl,
		true,
	);
	assert.equal(repeated.changedSecretCount, 0);
	assert.equal(f.mutations.length, mutations);
	assert.deepEqual(await readFile(f.capacity.profilesFile), approved);
	assert.deepEqual(
		JSON.parse(await readFile(f.files.capacity)).evidence.find(
			(entry) => entry.imageDigest === retainedDigest,
		),
		{ imageDigest: retainedDigest, file: first.receiptFile },
	);
	await writeFile(first.receiptFile, JSON.stringify(first.receipt, null, 2), {
		mode: 0o600,
	});
	await assert.rejects(
		publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
		/RUNTIME_INPUTS_INVALID/u,
	);
	assert.equal(f.mutations.length, mutations);
	assert.deepEqual(await readFile(f.capacity.profilesFile), approved);
});

const legacyDigest = `sha256:${"7".repeat(64)}`;
const legacyOwner = "55555555-5555-4555-8555-555555555555";
const legacyUid = (kind) => `${kind.toLowerCase()}-legacy-uid`;
const capacityUidHashes = [
	["serviceAccountUidSha256", "ServiceAccount"],
	["networkPolicyUidSha256", "NetworkPolicy"],
	["pvcUidSha256", "PersistentVolumeClaim"],
];

/**
 * template-model-preflight wrote the owned-resource ledger without templateId before #4134.
 * The run's other outputs are the current ones: the Pod startup receipt names the template
 * and hashes the Pod UID, and the capacity receipt hashes the network and storage UIDs.
 */
async function legacyRetainedMeasurement(
	f,
	{
		receipt: receiptChanges = {},
		startup: startupChanges = {},
		owned: ownedChanges = {},
		name = `ack-preflight-claude-${legacyOwner.slice(0, 8)}`,
		uid = legacyUid,
		state = () => "deleted",
	} = {},
) {
	const claude = f.templates.find((entry) => entry.templateId === "claude");
	const measured = JSON.parse(
		await readFile(
			join(dirname(claude.validationFile), "runtime-capacity.receipt.json"),
		),
	);
	const directory = join(
		dirname(f.files.capacity),
		"retained",
		"claude-legacy",
	);
	const receiptFile = await f.save(
		join(directory, "runtime-capacity.receipt.json"),
		{
			...measured,
			imageDigest: legacyDigest,
			...Object.fromEntries(
				capacityUidHashes.map(([field, kind]) => [
					field,
					sha256(legacyUid(kind)),
				]),
			),
			networkPolicySpecSha256: sha256("network-policy-spec"),
			networkDataplaneVerified: false,
			storageClassName: f.capacity.storageClassName,
			...receiptChanges,
		},
	);
	await f.save(
		join(directory, "template-model-validation.receipt.json"),
		templatePreflightValidationReceipt({
			schemaVersion: 1,
			scope: "isolated-template-real-model",
			templateId: "claude",
			sourceCommit: source,
			imageDigest: legacyDigest,
			configurationRevision: "revision-claude",
			modelId: "model-claude",
			terminalStatus: "completed",
			modelFactSource: "protected-driver-journal",
			modelOperationCount: measured.modelOperationCount,
			validatedAt: measured.completedAt,
			executionId: "execution-claude-legacy",
			validationTarget,
		}),
	);
	if (startupChanges !== null)
		await f.save(join(directory, "pod-startup.receipt.json"), {
			schemaVersion: 1,
			kind: "ack-template-pod-startup",
			sourceCommit: source,
			templateId: "claude",
			imageDigest: legacyDigest,
			podUidSha256: sha256(legacyUid("Pod")),
			timingReadback: "unknown",
			eventRead: "unavailable",
			events: [],
			...startupChanges,
		});
	// Same field order as that producer; there is no templateId field at all.
	await f.save(join(directory, "owned-resource-identities.json"), {
		schemaVersion: 1,
		kind: "ack-template-owned-resources",
		sourceCommit: source,
		imageDigest: legacyDigest,
		namespace,
		owner: legacyOwner,
		resources: [
			"Secret",
			"ServiceAccount",
			"NetworkPolicy",
			"PersistentVolumeClaim",
			"Pod",
		].map((kind) => ({ kind, name, uid: uid(kind), state: state(kind) })),
		...ownedChanges,
	});
	f.capacity.retainedTemplateMeasurements = [
		...(f.capacity.retainedTemplateMeasurements ?? []),
		{
			templateId: "claude",
			imageDigest: legacyDigest,
			measurementDirectory: directory,
		},
	];
	await f.save(f.files.capacity, f.capacity);
	return { receiptFile, bytes: await readFile(receiptFile) };
}

test("a legacy owned-resource ledger without templateId is adopted through its own run receipts", async (t) => {
	await t.test(
		"beside a current-format retained ledger, through the mounted capacity gate",
		async (t) => {
			const f = await fixture(t);
			const resourceConfigurationHash = await executorMeasurements(f);
			const current = await retainedMeasurement(f);
			const legacy = await legacyRetainedMeasurement(f);
			await publishRuntimeInputs(f.files, f.rendered, source, f.kubectl);
			assert.equal(f.mutations.length, 0, "plan mode writes nothing");
			const result = await publishRuntimeInputs(
				f.files,
				f.rendered,
				source,
				f.kubectl,
				true,
			);
			assert.equal(result.status, "passed");
			const published = JSON.parse(
				Buffer.from(
					f.cluster.get("secret/worker-config").data["capacity.json"],
					"base64",
				),
			).profiles;
			assert.equal(published.length, 6);
			for (const [imageDigest, retained] of [
				[retainedDigest, current],
				[legacyDigest, legacy],
			])
				assert.deepEqual(
					published.filter((entry) => entry.imageDigest === imageDigest),
					[
						{
							schemaVersion: 1,
							imageDigest,
							resourceProfileRef: f.capacity.resourceProfileRef,
							resourceConfigurationHash,
							maximumConcurrentExecutions: 1,
							conformanceEvidenceHash: sha256(retained.bytes),
						},
					],
				);
			const capacity = JSON.parse(await readFile(f.files.capacity));
			assert.deepEqual(
				capacity.evidence.filter((entry) => entry.imageDigest === legacyDigest),
				[{ imageDigest: legacyDigest, file: legacy.receiptFile }],
			);
			const checked = await checkWorkloadCapacity(
				f.files.capacity,
				f.files.requests,
				f.files.templates,
				source,
				(secretRef) => {
					const bytes = Buffer.from(
						f.cluster.get(`secret/${secretRef.name}`).data[secretRef.key],
						"base64",
					);
					return {
						...capacity,
						templateModelBindings: [
							...f.templates,
							...capacity.retainedTemplateMeasurements.map(
								({ templateId, imageDigest }) => {
									const published = f.templates.find(
										(template) => template.templateId === templateId,
									);
									assert(published);
									return {
										templateId,
										imageDigest,
										driver: published.driver,
										protocol:
											templateId === "codex"
												? "openai-responses-v1"
												: "anthropic-messages-v1",
									};
								},
							),
						],
						bytes,
						profiles: JSON.parse(bytes).profiles,
						secretRef,
					};
				},
			);
			assert.equal(checked.retainedImageCount, 2);
		},
	);
	await t.test(
		"in a successor plan for immutable Secrets, without any write",
		async (t) => {
			const f = await fixture(t);
			await executorMeasurements(f);
			const legacy = await legacyRetainedMeasurement(f);
			for (const name of ["api-config", "worker-config"])
				f.cluster.get(`secret/${name}`).immutable = true;
			const result = await publishRuntimeInputs(
				f.files,
				f.rendered,
				source,
				f.kubectl,
				false,
				undefined,
				{ successor: true },
			);
			assert.equal(result.mode, "successor-plan");
			assert.equal(f.mutations.length, 0);
			const worker = result.successor.secrets.find(
				(entry) => entry.name === "worker-config",
			);
			assert.deepEqual(
				JSON.parse(Buffer.from(worker.data["capacity.json"], "base64"))
					.profiles.filter((entry) => entry.imageDigest === legacyDigest)
					.map((entry) => entry.conformanceEvidenceHash),
				[sha256(legacy.bytes)],
			);
		},
	);
	await t.test(
		"a current-format ledger naming the template still needs no startup receipt",
		async (t) => {
			const f = await fixture(t);
			await executorMeasurements(f);
			await legacyRetainedMeasurement(f, {
				owned: { templateId: "claude" },
				startup: null,
			});
			const result = await publishRuntimeInputs(
				f.files,
				f.rendered,
				source,
				f.kubectl,
				true,
			);
			assert.equal(result.status, "passed");
		},
	);
});

test("a legacy owned-resource ledger fails closed unless its own run binds every claim", async (t) => {
	const tuple = /RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/u;
	const otherRun = (target) => (kind) =>
		kind === target ? "other-run-uid" : legacyUid(kind);
	const opencodeName = `ack-preflight-opencode-${legacyOwner.slice(0, 8)}`;
	for (const [name, options, code] of [
		["an explicit other templateId", { owned: { templateId: "codex" } }, tuple],
		["an explicit null templateId", { owned: { templateId: null } }, tuple],
		["an extra ledger field", { owned: { note: "legacy" } }, tuple],
		["another source", { owned: { sourceCommit: "b".repeat(40) } }, tuple],
		[
			"another image",
			{ owned: { imageDigest: `sha256:${"8".repeat(64)}` } },
			tuple,
		],
		["another namespace", { owned: { namespace: "other-namespace" } }, tuple],
		[
			"another owner",
			{ owned: { owner: "44444444-4444-4444-8444-444444444444" } },
			tuple,
		],
		["object names of another template", { name: opencodeName }, tuple],
		["a Pod UID from another run", { uid: otherRun("Pod") }, tuple],
		[
			"a ServiceAccount UID from another run",
			{ uid: otherRun("ServiceAccount") },
			tuple,
		],
		[
			"a NetworkPolicy UID from another run",
			{ uid: otherRun("NetworkPolicy") },
			tuple,
		],
		[
			"a PVC UID from another run",
			{ uid: otherRun("PersistentVolumeClaim") },
			tuple,
		],
		[
			"an unverified cleanup",
			{
				state: (kind) => (kind === "Secret" ? "cleanup-unverified" : "deleted"),
			},
			tuple,
		],
		[
			"a second Pod in place of the Secret",
			{
				owned: {
					resources: [
						"Pod",
						"ServiceAccount",
						"NetworkPolicy",
						"PersistentVolumeClaim",
						"Pod",
					].map((kind) => ({
						kind,
						name: `ack-preflight-claude-${legacyOwner.slice(0, 8)}`,
						uid: legacyUid(kind),
						state: "deleted",
					})),
				},
			},
			tuple,
		],
		[
			"a startup receipt for another template",
			{ startup: { templateId: "opencode" } },
			tuple,
		],
		[
			"a startup receipt from another source",
			{ startup: { sourceCommit: "b".repeat(40) } },
			tuple,
		],
		[
			"a startup receipt for another image",
			{ startup: { imageDigest: `sha256:${"8".repeat(64)}` } },
			tuple,
		],
		[
			"a startup receipt of another kind",
			{ startup: { kind: "ack-template-preflight-failure" } },
			tuple,
		],
		[
			"a capacity receipt without UID hashes",
			{
				receipt: Object.fromEntries(
					capacityUidHashes.map(([field]) => [field, undefined]),
				),
			},
			tuple,
		],
		[
			"a sample from another template's run",
			{ name: opencodeName, startup: { templateId: "opencode" } },
			tuple,
		],
		["a missing startup receipt", { startup: null }, /RUNTIME_INPUTS_INVALID/u],
	])
		await t.test(name, async (t) => {
			const f = await fixture(t);
			await executorMeasurements(f);
			await legacyRetainedMeasurement(f, options);
			await assert.rejects(
				publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
				code,
			);
			assert.equal(f.mutations.length, 0);
		});
	await t.test(
		"a legacy-shaped executor ledger, whose names carry no template",
		async (t) => {
			const f = await fixture(t);
			await executorMeasurements(f);
			const retained = await retainedMeasurement(f, {
				owned: { templateId: undefined },
				receipt: Object.fromEntries(
					capacityUidHashes.map(([field, kind]) => [
						field,
						sha256(`${kind.toLowerCase()}-uid`),
					]),
				),
			});
			await f.save(join(retained.directory, "pod-startup.receipt.json"), {
				schemaVersion: 1,
				kind: "ack-template-pod-startup",
				sourceCommit: source,
				templateId: "codex",
				imageDigest: retainedDigest,
				podUidSha256: sha256("pod-uid"),
			});
			await assert.rejects(
				publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true),
				tuple,
			);
			assert.equal(f.mutations.length, 0);
		},
	);
});

/**
 * Publishes once with fresh candidates, then mounts the same Secrets as immutable and moves the clock a
 * day ahead: every original candidate has expired and only the adopted records are still valid.
 */
async function adoptedThenExpired(t) {
	const f = await fixture(t);
	const resourceConfigurationHash = await executorMeasurements(f);
	await publishRuntimeInputs(f.files, f.rendered, source, f.kubectl, true);
	for (const name of ["api-config", "worker-config"])
		f.cluster.get(`secret/${name}`).immutable = true;
	f.capacity = JSON.parse(await readFile(f.files.capacity));
	// The successor plan writes nothing and does not refresh the login identity.
	f.files.login = undefined;
	t.mock.timers.enable({
		apis: ["Date"],
		now: Date.now() + 24 * 60 * 60 * 1000,
	});
	return { f, resourceConfigurationHash };
}

const successorPlan = (f) =>
	publishRuntimeInputs(
		f.files,
		f.rendered,
		source,
		f.kubectl,
		false,
		undefined,
		{
			successor: true,
		},
	);
const jsonText = (value) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const publishedProfiles = (f) =>
	JSON.parse(
		Buffer.from(
			f.cluster.get("secret/worker-config").data["capacity.json"],
			"base64",
		),
	);

/** Changes one mounted key as a completed publication would: local input, live Secret and rollout hash. */
async function republish(f, secretName, key, bytes) {
	const bootstrap = JSON.parse(await readFile(f.files.bootstrap));
	await writeFile(
		bootstrap.objects.find((object) => object.name === secretName).files[key],
		bytes,
	);
	const secret = f.cluster.get(`secret/${secretName}`);
	secret.data = {
		...secret.data,
		[key]: Buffer.from(bytes).toString("base64"),
	};
	secret.metadata.resourceVersion = String(
		Number(secret.metadata.resourceVersion) + 1,
	);
	f.cluster.get(
		`deployment/agent-infra-${secretName.split("-")[0]}`,
	).spec.template.metadata.annotations[
		"agent-infra.agora.io/runtime-inputs-hash"
	] = sha256(
		JSON.stringify(
			Object.entries(secret.data).sort(([a], [b]) => a.localeCompare(b)),
		),
	);
}

test("a successor plan appends a retained image's measured capacity after candidate expiry without re-adoption", async (t) => {
	for (const [name, measure, imageDigest] of [
		["a current-format retained ledger", retainedMeasurement, retainedDigest],
		["the legacy Claude ledger shape", legacyRetainedMeasurement, legacyDigest],
	])
		await t.test(name, async (t) => {
			const { f, resourceConfigurationHash } = await adoptedThenExpired(t);
			const live = Object.fromEntries(
				["api-config", "worker-config"].map((secret) => [
					secret,
					structuredClone(f.cluster.get(`secret/${secret}`)),
				]),
			);
			const mutations = f.mutations.length;
			const retained = await measure(f);
			const attempts = await readdir(dirname(f.files.templates));
			const result = await successorPlan(f);
			assert.equal(result.mode, "successor-plan");
			assert.equal(result.changedSecretCount, 1);
			assert.equal(f.mutations.length, mutations);
			assert.deepEqual(
				await readdir(dirname(f.files.templates)),
				attempts,
				"no new adoption attempt is minted",
			);
			for (const entry of result.successor.secrets) {
				const current = live[entry.name];
				assert.deepEqual(f.cluster.get(`secret/${entry.name}`), current);
				assert.equal(entry.uid, current.metadata.uid);
				assert.equal(entry.resourceVersion, current.metadata.resourceVersion);
				assert.deepEqual(
					entry.changedKeys,
					entry.name === "worker-config" ? ["capacity.json"] : [],
				);
				for (const key of Object.keys(current.data))
					if (key !== "capacity.json")
						assert.equal(entry.data[key], current.data[key], key);
			}
			const before = Buffer.from(
				live["worker-config"].data["capacity.json"],
				"base64",
			);
			const after = Buffer.from(
				result.successor.secrets.find((entry) => entry.name === "worker-config")
					.data["capacity.json"],
				"base64",
			);
			// Every published byte keeps its place; the new profile is inserted at the end of the list.
			const end = before.lastIndexOf("\n  ]");
			assert(after.subarray(0, end).equals(before.subarray(0, end)));
			assert(
				after
					.subarray(after.length - (before.length - end))
					.equals(before.subarray(end)),
			);
			assert.deepEqual(
				JSON.parse(after).profiles.slice(JSON.parse(before).profiles.length),
				[
					{
						schemaVersion: 1,
						imageDigest,
						resourceProfileRef: f.capacity.resourceProfileRef,
						resourceConfigurationHash,
						maximumConcurrentExecutions: 1,
						conformanceEvidenceHash: sha256(retained.bytes),
					},
				],
			);
			assert.deepEqual(
				(await successorPlan(f)).successor,
				result.successor,
				"a rerun plans the same bytes",
			);
		});
});

test("a capacity append after candidate expiry fails closed unless it is the only difference", async (t) => {
	const expired = /RUNTIME_INPUT_TEMPLATE_VALIDATION_FAILED/u;
	const otherDigest = `sha256:${"6".repeat(64)}`;
	const rerunCodex = async (f, change) => {
		const templates = JSON.parse(await readFile(f.files.templates));
		await change(
			templates.templates.find((entry) => entry.templateId === "codex"),
		);
		await f.save(f.files.templates, templates);
	};
	for (const [name, change, code = expired] of [
		[
			"an in-place plan of mutable Secrets",
			async (f) => {
				for (const secret of ["api-config", "worker-config"])
					f.cluster.get(`secret/${secret}`).immutable = false;
				return () =>
					publishRuntimeInputs(f.files, f.rendered, source, f.kubectl);
			},
		],
		[
			"a rerun template candidate",
			(f) =>
				rerunCodex(f, async (codex) => {
					for (const field of ["validationFile", "preflightFile"])
						codex[field] = await f.save(
							join(dirname(codex[field]), `rerun-${field}.json`),
							{
								...JSON.parse(await readFile(codex[field])),
								executionId: "execution-codex-rerun",
							},
						);
				}),
		],
		[
			"another template model",
			(f) =>
				rerunCodex(f, (codex) => {
					codex.modelId = "model-codex-next";
				}),
		],
		[
			"published profiles from another source",
			(f) =>
				republish(
					f,
					"worker-config",
					"capacity.json",
					jsonText({ ...publishedProfiles(f), sourceSha: "b".repeat(40) }),
				),
		],
		[
			"another resource profile policy",
			async (f) => {
				f.capacity.resourceProfileRef = "other-runtime";
				await f.save(f.files.capacity, f.capacity);
			},
			/RUNTIME_INPUTS_INVALID/u,
		],
		[
			"a current template approval removed by another writer",
			(f) => {
				const document = publishedProfiles(f);
				return republish(
					f,
					"worker-config",
					"capacity.json",
					jsonText({
						...document,
						profiles: document.profiles.filter(
							(profile) => profile.imageDigest !== f.templates[0].imageDigest,
						),
					}),
				);
			},
		],
		[
			"published profiles re-serialized by another writer",
			(f) =>
				republish(
					f,
					"worker-config",
					"capacity.json",
					Buffer.from(`${JSON.stringify(publishedProfiles(f))}\n`),
				),
		],
		[
			"a non-capacity input that differs from the mounted Secret",
			async (f) => {
				const bootstrap = JSON.parse(await readFile(f.files.bootstrap));
				await writeFile(
					bootstrap.objects.find((object) => object.name === "worker-config")
						.files["private-input"],
					"private-config-changed",
				);
			},
		],
		[
			"a live capacity key that differs from its local baseline",
			(f) => {
				const document = publishedProfiles(f);
				const secret = f.cluster.get("secret/worker-config");
				secret.data["capacity.json"] = jsonText({
					...document,
					profiles: [
						...document.profiles,
						{ ...document.profiles[0], imageDigest: otherDigest },
					],
				}).toString("base64");
				secret.metadata.resourceVersion = String(
					Number(secret.metadata.resourceVersion) + 1,
				);
			},
		],
		[
			"a Secret of another owner",
			(f) => {
				f.cluster.get("secret/worker-config").metadata.labels[ownerLabel] =
					"other-installation";
			},
			/RUNTIME_INPUT_SECRET_OWNER_INVALID/u,
		],
		[
			"one record left as a candidate in one Secret",
			async (f) =>
				republish(
					f,
					"api-config",
					"template-validation-codex.json",
					await readFile(f.templates[0].validationFile),
				),
		],
		[
			"candidate-only records",
			async (f) => {
				for (const expected of f.templates)
					for (const secret of ["api-config", "worker-config"])
						await republish(
							f,
							secret,
							`template-validation-${expected.templateId}.json`,
							await readFile(expected.validationFile),
						);
			},
		],
		[
			"a candidate capacity profile merge",
			async (f) => {
				f.capacity.candidateProfilesFile = await f.save(
					join(dirname(f.files.capacity), "candidate-profiles.json"),
					{
						schemaVersion: 1,
						profiles: [
							{ ...publishedProfiles(f).profiles[0], imageDigest: otherDigest },
						],
					},
				);
				await f.save(f.files.capacity, f.capacity);
			},
		],
		[
			"a Worker rollout that has not converged",
			(f) => {
				f.cluster.get("deployment/agent-infra-worker").status.updatedReplicas =
					0;
			},
		],
		[
			"an existing evidence entry replaced by the append",
			async (f) => {
				f.capacity.evidence = [
					...f.capacity.evidence,
					{ imageDigest: retainedDigest, file: f.capacity.evidence[0].file },
				];
				await f.save(f.files.capacity, f.capacity);
			},
		],
	])
		await t.test(name, async (t) => {
			const { f } = await adoptedThenExpired(t);
			await retainedMeasurement(f);
			const run = (await change(f)) ?? (() => successorPlan(f));
			const mutations = f.mutations.length;
			await assert.rejects(run(), code);
			assert.equal(f.mutations.length, mutations);
		});
});

test("4405 publication adopts only measured Codex SDK evidence for the operator target", async (t) => {
	const f = await fixture(t, 1, true, "ack-community-m1-4405");
	const publish = () =>
		publishRuntimeInputs(
			{ ...f.files, codexTrial: true },
			f.rendered,
			source,
			f.kubectl,
			true,
		);
	await assert.rejects(publish(), /RUNTIME_INPUT_TRIAL_TARGET_INVALID/u);
	assert.deepEqual(f.mutations, []);
	f.capacity.storageSize = "20Gi";
	f.capacity.storageClassName = "disk";
	await f.save(f.files.capacity, f.capacity);
	const entry = f.templates[0];
	entry.transport = "paseo-sdk-pod";
	const list = JSON.parse(await readFile(f.files.templates));
	await f.save(f.files.templates, { ...list, templates: [entry] });
	const preflight = JSON.parse(await readFile(entry.preflightFile));
	await f.save(entry.preflightFile, {
		...preflight,
		schemaVersion: 3,
		executionId: "execution-codex",
		transport: entry.transport,
		transportEvidence: "original-codex-driver-session",
	});
	const capacityFile = join(
		dirname(entry.validationFile),
		"runtime-capacity.receipt.json",
	);
	const measured = JSON.parse(await readFile(capacityFile));
	const half = {
		requests: { cpu: "50m", memory: "64Mi" },
		limits: { cpu: "500m", memory: "1Gi" },
	};
	await f.save(capacityFile, {
		...measured,
		storageSize: f.capacity.storageSize,
		storageClassName: f.capacity.storageClassName,
		transport: entry.transport,
		resourceConfigurationHash: workloadResourceConfigurationHashV1(f.capacity),
		observedContainerResources: [
			{ name: "runtime", resources: half },
			{ name: "pi-paseo", resources: half },
		],
	});
	for (const failure of [
		"api-native",
		"worker-native",
		"api-reference",
		"api-repository",
		"worker-repository",
		"worker-env",
	]) {
		f.httpState.consumerFailure = failure;
		await assert.rejects(
			publish(),
			/RUNTIME_INPUT_TRIAL_CONSUMER_INVALID/u,
			failure,
		);
		assert.deepEqual(f.mutations, []);
	}
	f.httpState.consumerFailure = undefined;
	const result = await publish();
	assert.equal(result.templateCount, 1);
	const record = JSON.parse(
		Buffer.from(
			f.cluster.get("secret/api-config").data["template-validation-codex.json"],
			"base64",
		),
	);
	assert.deepEqual(
		record.adoption.target,
		JSON.parse(await readFile(f.files.trustedTrialTarget)),
	);
	assert.equal(record.candidate.imageDigest, entry.imageDigest);
});

async function recoveryFixture(t) {
	const namespace = "ack-community-m1-4405";
	const source = recoveryPublication.source;
	const f = await fixture(t, 1, true, namespace, source);
	f.capacity.storageSize = "20Gi";
	f.capacity.storageClassName = "disk";
	await f.save(f.files.capacity, f.capacity);
	const entry = f.templates[0];
	entry.transport = "paseo-sdk-pod";
	const list = JSON.parse(await readFile(f.files.templates));
	await f.save(f.files.templates, { ...list, templates: [entry] });
	const trusted = JSON.parse(await readFile(f.files.trustedTrialTarget));
	const preflight = JSON.parse(await readFile(entry.preflightFile));
	await f.save(entry.preflightFile, {
		...preflight,
		schemaVersion: 3,
		executionId: "execution-codex",
		transport: entry.transport,
		transportEvidence: "original-codex-driver-session",
		validationTarget: trusted,
	});
	const capacity = join(
		dirname(entry.validationFile),
		"runtime-capacity.receipt.json",
	);
	const measured = JSON.parse(await readFile(capacity));
	const half = {
		requests: { cpu: "50m", memory: "64Mi" },
		limits: { cpu: "500m", memory: "1Gi" },
	};
	await f.save(capacity, {
		...measured,
		transport: entry.transport,
		computeInstanceId: "eci-recoverytest",
		resourceConfigurationHash: workloadResourceConfigurationHashV1(f.capacity),
		storageSize: f.capacity.storageSize,
		storageClassName: f.capacity.storageClassName,
		observedContainerResources: [
			{ name: "runtime", resources: half },
			{ name: "pi-paseo", resources: half },
		],
	});
	const sourceBytes = await Promise.all(
		[entry.validationFile, entry.preflightFile, capacity].map((file) =>
			readFile(file),
		),
	);
	const validUntil = JSON.parse(sourceBytes[0]).validUntil;
	const operation = { run: "987", attempt: "1" };
	const imageReference = `${codexRepository}@${entry.imageDigest}`;
	const activeImage = `${codexRepository}@sha256:${"e".repeat(64)}`;
	const envelope = {
		schemaVersion: 1,
		status: "passed",
		architecture: "linux/amd64",
		binding: {
			target: trusted,
			operation,
			imageDigest: entry.imageDigest,
			imageReference,
			activeImage,
		},
		configurationRevision: entry.configurationRevision,
		modelId: entry.modelId,
		validUntil,
		files: sourceBytes.map((bytes) => ({
			bytes: bytes.toString("base64"),
			sha256: createHash("sha256").update(bytes).digest("hex"),
		})),
	};
	f.cluster.set(`secret/${candidateReceiptName}`, {
		kind: "Secret",
		type: "Opaque",
		metadata: {
			namespace,
			name: candidateReceiptName,
			uid: "candidate-receipt",
			resourceVersion: "1",
			labels: { [ownerLabel]: owner },
		},
		data: {
			"receipt.json": Buffer.from(JSON.stringify(envelope)).toString("base64"),
		},
	});
	return { f, namespace, source, trusted, entry, activeImage, sourceBytes };
}

test("4405 recovery adoption retains private capacity evidence after the producer scratch is removed", async (t) => {
	const { f, source, entry, sourceBytes } = await recoveryFixture(t);
	const images = await f.save(
		join(dirname(f.files.templates), "recovery-images.json"),
		{
			schemaVersion: 1,
			commitSha: source,
			platform: "linux/amd64",
			images: {
				codex: { repository: codexRepository, digest: entry.imageDigest },
			},
		},
	);
	for (const component of ["api", "worker"]) {
		const deployment = f.cluster.get(`deployment/agent-infra-${component}`);
		const digest = `sha256:${"5".repeat(64)}`;
		deployment.spec.template.spec.containers.find(
			(c) => c.name === `platform-${component}`,
		).image = `registry.example.test/platform-${component}@${digest}`;
	}
	const renderedDocuments = parseAllDocuments(f.rendered).map((d) =>
		d.toJSON(),
	);
	for (const deployment of renderedDocuments.filter(
		(d) => d.kind === "Deployment",
	)) {
		deployment.spec.template.spec.containers = f.cluster.get(
			`deployment/${deployment.metadata.name}`,
		).spec.template.spec.containers;
	}
	const files = {
		...f.files,
		codexTrial: true,
		recoveryOperation: "987/1",
		templateImages: images,
	};
	const rendered = renderedDocuments
		.map((document) => JSON.stringify(document))
		.join("\n---\n");
	let candidateReads = 0;
	f.beforeCall((args) => {
		if (
			args.includes("get") &&
			args.includes(candidateReceiptName) &&
			++candidateReads === 2
		)
			f.cluster.get(`secret/${candidateReceiptName}`).metadata.resourceVersion =
				"2";
	});
	await assert.rejects(
		publishRuntimeInputs(files, rendered, source, f.kubectl, true),
		/RUNTIME_INPUT_RECOVERY_CANDIDATE_INVALID/,
	);
	assert.deepEqual(f.mutations, []);
	f.beforeCall(() => {});
	const receipt = await publishRuntimeInputs(
		files,
		rendered,
		source,
		f.kubectl,
		true,
	);
	assert.equal(receipt.status, "passed");
	const publishedCapacity = JSON.parse(await readFile(files.capacity));
	assert.equal(
		dirname(publishedCapacity.evidence[0].file),
		await realpath(dirname(files.capacity)),
	);
	assert.deepEqual(
		await readFile(publishedCapacity.evidence[0].file),
		sourceBytes[2],
	);
	const observedDigest = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
		import { readFile } from "node:fs/promises";
		import { currentCapacityEvidence } from "./deploy/ack/workload-capacity.ts";
		const capacity = JSON.parse(await readFile(process.argv[1]));
		const { profiles } = JSON.parse(await readFile(capacity.profilesFile));
		const evidence = await currentCapacityEvidence(capacity.evidence, profiles, capacity);
		process.stdout.write([...evidence.keys()].join());
	`,
			files.capacity,
		],
		{ cwd: join(import.meta.dirname, ".."), encoding: "utf8" },
	);
	assert.equal(observedDigest, entry.imageDigest);
});

async function namedHelmDryRun(
	t,
	{ previous, chart, release, namespace, directory, mounted },
) {
	const version = "v3.18.5";
	let binary = "helm";
	const versionResult = spawnSync(
		binary,
		["version", "--template", "{{.Version}}"],
		{ encoding: "utf8" },
	);
	if (versionResult.stdout !== version) {
		assert.ok(
			process.platform === "linux" && process.arch === "x64",
			`Install Helm ${version} on PATH`,
		);
		const archive = join(directory, "named-helm.tgz");
		const fetcher = join(
			import.meta.dirname,
			"../deploy/ack/fetch-deploy-tool.sh",
		);
		execFileSync(
			"bash",
			[
				"-c",
				'source "$1"; fetch "$2" "$3" "$4" 30 0 0 1',
				"_",
				fetcher,
				`https://get.helm.sh/helm-${version}-linux-amd64.tar.gz`,
				"9879bf9c471cdecbbee5ee17cf1de1849b0ffd12871ea01f17ede6861d7134f5",
				archive,
			],
			{ stdio: "pipe" },
		);
		execFileSync("tar", ["-xzf", archive, "-C", directory, "linux-amd64/helm"]);
		binary = join(directory, "linux-amd64", "helm");
	}
	const objects = mounted(previous.record.manifest);
	const groupPath = (apiVersion) =>
		apiVersion === "v1" ? "/api/v1" : "/apis/" + apiVersion;
	const plural = (kind) =>
		({ NetworkPolicy: "networkpolicies", Ingress: "ingresses" })[kind] ??
		kind.toLowerCase() + "s";
	const resources = new Map();
	for (const { apiVersion, kind } of objects) {
		if (!resources.has(apiVersion)) resources.set(apiVersion, new Map());
		resources.get(apiVersion).set(kind, {
			kind,
			name: plural(kind),
			namespaced: true,
			verbs: ["get"],
		});
	}
	resources.get("v1").set("Secret", {
		kind: "Secret",
		name: "secrets",
		namespaced: true,
		verbs: ["get", "list"],
	});
	const secretPath = `/api/v1/namespaces/${namespace}/secrets`;
	const historyName = `sh.helm.release.v1.${release}.v30`;
	const history = {
		kind: "Secret",
		apiVersion: "v1",
		type: "helm.sh/release.v1",
		metadata: {
			uid: "original-release-uid",
			resourceVersion: "30",
			name: historyName,
			namespace,
			labels: {
				owner: "helm",
				name: release,
				status: "deployed",
				version: "30",
			},
		},
		data: {
			release: Buffer.from(
				gzipSync(Buffer.from(JSON.stringify(previous.record))).toString(
					"base64",
				),
			).toString("base64"),
		},
	};
	const current = new Map(
		objects.map((item) => [
			`${groupPath(item.apiVersion)}/namespaces/${namespace}/${plural(item.kind)}/${item.metadata.name}`,
			item,
		]),
	);
	current.set(`${secretPath}/${historyName}`, history);
	const allowed = new Set(
		objects.filter((x) => x.kind === "Secret").map((x) => x.metadata.name),
	);
	allowed.add(historyName);
	const requests = [];
	const groupVersions = [...resources.keys()]
		.filter((name) => name !== "v1")
		.map((groupVersion) => {
			const [name, version] = groupVersion.split("/");
			const entry = { groupVersion, version };
			return { name, versions: [entry], preferredVersion: entry };
		});
	const api = new Map([
		[
			"/openapi/v3",
			{
				paths: Object.fromEntries(
					[...resources.keys()].map((version) => [
						groupPath(version).slice(1),
						{
							serverRelativeURL: `/openapi/v3${groupPath(version)}?hash=ABC123`,
						},
					]),
				),
			},
		],
		...[...resources].map(([apiVersion, list]) => [
			`/openapi/v3${groupPath(apiVersion)}`,
			{
				openapi: "3.0.0",
				paths: Object.fromEntries(
					[...list.values()].map(({ kind, name }) => {
						const [group, version] =
							apiVersion === "v1" ? ["", "v1"] : apiVersion.split("/");
						return [
							`${groupPath(apiVersion)}/namespaces/{namespace}/${name}/{name}`,
							{
								patch: {
									"x-kubernetes-group-version-kind": { group, version, kind },
									parameters: [{ name: "fieldValidation", in: "query" }],
								},
							},
						];
					}),
				),
			},
		]),
		["/version", { gitVersion: "v1.36.1", major: "1", minor: "36" }],
		["/api", { apiVersion: "v1", kind: "APIVersions", versions: ["v1"] }],
		[
			"/apis",
			{ apiVersion: "v1", kind: "APIGroupList", groups: groupVersions },
		],
		...[...resources].map(([apiVersion, list]) => [
			groupPath(apiVersion),
			{
				kind: "APIResourceList",
				apiVersion: "v1",
				groupVersion: apiVersion,
				resources: [...list.values()],
			},
		]),
	]);
	let allowHistoryCollection = false;
	const namedResponses = new Map();
	const server = createServer((request, response) => {
		const { pathname, searchParams } = new URL(request.url, "http://127.0.0.1");
		const selector = searchParams.get("labelSelector");
		let code = 200;
		let result = api.get(pathname) ?? current.get(pathname);
		if (request.method !== "GET") code = 403;
		else if (pathname === secretPath) {
			if (allowHistoryCollection && selector === `name=${release},owner=helm`)
				result = { apiVersion: "v1", kind: "SecretList", items: [history] };
			else code = 403;
		} else if (
			pathname.startsWith(secretPath + "/") &&
			!allowed.has(pathname.split("/").at(-1))
		)
			code = 403;
		if (code === 200 && !result) {
			const forced = namedResponses.get(pathname);
			if (forced) {
				requests.push({
					method: request.method,
					pathname,
					selector,
					code: forced.code,
				});
				response.writeHead(forced.code, {
					"content-type": forced.contentType ?? "application/json",
				});
				response.end(
					typeof forced.body === "string"
						? forced.body
						: JSON.stringify(forced.body),
				);
				return;
			}
			code = 404;
		}
		requests.push({ method: request.method, pathname, selector, code });
		response.writeHead(code, { "content-type": "application/json" });
		response.end(
			JSON.stringify(
				code === 200
					? result
					: {
							apiVersion: "v1",
							kind: "Status",
							status: "Failure",
							reason: code === 403 ? "Forbidden" : "NotFound",
							message: `${code === 403 ? "Secret GET forbidden" : "not found"}: ${pathname}`,
							...(code === 404 &&
								pathname.startsWith(`${secretPath}/`) && {
									details: {
										kind: "secrets",
										name: pathname.split("/").at(-1),
									},
								}),
							code,
						},
			),
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	const kubeconfig = join(directory, "named-helm-kubeconfig.json");
	await writeFile(
		kubeconfig,
		JSON.stringify({
			apiVersion: "v1",
			kind: "Config",
			"current-context": "test",
			clusters: [
				{
					name: "test",
					cluster: { server: `http://127.0.0.1:${server.address().port}` },
				},
			],
			contexts: [
				{ name: "test", context: { cluster: "test", user: "test", namespace } },
			],
			users: [{ name: "test", user: {} }],
		}),
		{ mode: 0o600 },
	);
	const run = async (values, useCollection = false, upgradeChart = chart) => {
		allowHistoryCollection = useCollection;
		const proc = spawn(
			binary,
			[
				"upgrade",
				release,
				upgradeChart,
				"--namespace",
				namespace,
				"--kubeconfig",
				kubeconfig,
				"--reset-values",
				"--no-hooks",
				"--history-max",
				"0",
				"-f",
				"-",
				"-o",
				"json",
				"--dry-run=server",
			],
			{ env: { ...process.env, HELM_DRIVER: "secret" } },
		);
		let stdout = "";
		let stderr = "";
		proc.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		proc.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		proc.stdin.on("error", () => {});
		proc.stdin.end(values);
		const [status] = await once(proc, "close");
		if (status !== 0)
			throw Object.assign(new Error(stderr), { exitCode: status });
		return JSON.parse(stdout);
	};
	const plan = async (values, configurationSecrets, upgradeChart = chart) =>
		planOriginalRecoveryUpgrade({
			directory: await mkdtemp(join(directory, "helm-plan-")),
			helm: binary,
			chart: upgradeChart,
			release,
			namespace,
			values,
			history,
			configurationSecrets,
			target: { server: new URL(`http://127.0.0.1:${server.address().port}`) },
		});
	return {
		namedResponses,
		allowed,
		binary,
		history,
		plan,
		requests,
		run,
		secretPath,
		api: `http://127.0.0.1:${server.address().port}`,
	};
}

for (const outcome of [
	"adopted-empty",
	"adopted-old",
	"adopted-original-api",
	"adopted-independent-intent",
	"adopted-follow-up",
	"adopted-later-intent",
	"follow-up-before-catalog-drift",
	"independent-original-drift",
	"after-helm-receipt-drift",
	"before-catalog-receipt-drift",
	"receipt-drift",
	"stale-mount",
	"activation-unknown",
	"validation-ref-mismatch",
	"expired-plan",
	"wrong-plan-target",
	"tampered-plan-source",
	"web-drift",
	"web-reread-drift",
]) {
	test(`4405 first adoption uses the assembled Chart and real readiness getter: ${outcome}`, {
		skip:
			outcome === "adopted-original-api" &&
			!process.env.PLATFORM_LOCAL_DOCKER_CONTEXT,
	}, async (t) => {
		const { f, namespace, trusted, entry, activeImage, sourceBytes } =
			await recoveryFixture(t);
		const laterIntent = outcome === "adopted-later-intent";
		const followUp = [
			"adopted-follow-up",
			"adopted-later-intent",
			"follow-up-before-catalog-drift",
		].includes(outcome);
		const beforeCatalogDrift = [
			"before-catalog-receipt-drift",
			"follow-up-before-catalog-drift",
		].includes(outcome);
		const selectedKey = laterIntent
			? "recovery-intent.4.json"
			: followUp
				? "recovery-follow-up.json"
				: "recovery-intent.json";
		const independent =
			followUp ||
			[
				"adopted-independent-intent",
				"independent-original-drift",
				"after-helm-receipt-drift",
				"before-catalog-receipt-drift",
			].includes(outcome);
		const initialSlot = f.cluster.get(`secret/${candidateReceiptName}`);
		let originalReceipt;
		let selectedReceipt;
		let priorIntentReceipt;
		let priorFollowUpReceipt;
		let approvedIntent;
		if (independent) {
			const passed = JSON.parse(
				Buffer.from(initialSlot.data["receipt.json"], "base64"),
			);
			const original = {
				schemaVersion: 1,
				status: "claimed",
				binding: {
					...passed.binding,
					operation: { run: "986", attempt: "1" },
					qualificationScope: {
						owner: "93a7edb2-f14a-488a-a214-a775c5dd2888",
						sha256: "a".repeat(64),
					},
				},
			};
			originalReceipt = Buffer.from(JSON.stringify(original) + "\n").toString(
				"base64",
			);
			passed.binding.qualificationScope = {
				owner: "fd161c3a-6bfa-4967-aa18-7f176bc503e0",
				sha256: "b".repeat(64),
			};
			approvedIntent = {
				schemaVersion: 1,
				originalOperation: "986/1",
				originalReceiptSha256: createHash("sha256")
					.update(originalReceipt)
					.digest("hex"),
				receiptUid: initialSlot.metadata.uid,
				scopeOwner: passed.binding.qualificationScope.owner,
				scopeSha256: passed.binding.qualificationScope.sha256,
			};
			if (followUp) {
				const prior = {
					schemaVersion: 1,
					status: "claimed",
					binding: {
						...passed.binding,
						operation: { run: "985", attempt: "1" },
						intent: approvedIntent,
					},
				};
				priorIntentReceipt = Buffer.from(JSON.stringify(prior) + "\n").toString(
					"base64",
				);
				passed.binding.qualificationScope = {
					owner: "8da8f0e0-49de-45a5-9a4c-3ed73a1ee236",
					sha256: "c".repeat(64),
				};
				approvedIntent = {
					...approvedIntent,
					schemaVersion: 2,
					previousIntentOperation: "985/1",
					previousIntentSha256: createHash("sha256")
						.update(priorIntentReceipt)
						.digest("hex"),
					scopeOwner: passed.binding.qualificationScope.owner,
					scopeSha256: passed.binding.qualificationScope.sha256,
				};
			}
			if (laterIntent) {
				priorFollowUpReceipt = Buffer.from(
					JSON.stringify({
						schemaVersion: 1,
						status: "claimed",
						binding: {
							...passed.binding,
							operation: { run: "984", attempt: "1" },
							intent: approvedIntent,
						},
					}),
				).toString("base64");
				passed.binding.qualificationScope = {
					owner: "c0d91f83-9f27-4a19-8191-ae73c60ddba0",
					sha256: "d".repeat(64),
				};
				approvedIntent = {
					...approvedIntent,
					previousIntentOperation: "984/1",
					previousIntentSha256: createHash("sha256")
						.update(priorFollowUpReceipt)
						.digest("hex"),
					scopeOwner: passed.binding.qualificationScope.owner,
					scopeSha256: passed.binding.qualificationScope.sha256,
				};
			}
			passed.binding.intent = approvedIntent;
			selectedReceipt = Buffer.from(JSON.stringify(passed) + "\n").toString(
				"base64",
			);
			initialSlot.data = {
				"receipt.json": originalReceipt,
				...(followUp && { "recovery-intent.json": priorIntentReceipt }),
				...(laterIntent && { "recovery-follow-up.json": priorFollowUpReceipt }),
				[selectedKey]: selectedReceipt,
			};
		}
		let database;
		if (outcome === "adopted-original-api") {
			const { openPostgresTestClient, startPostgresTestDatabase } =
				await import("../packages/platform-store/src/postgres-test.ts");
			database = await startPostgresTestDatabase("4405-adoption");
			t.after(() => database.stop());
			const sql = openPostgresTestClient(database, 1);
			const migrations = join(import.meta.dirname, "../migrations/platform");
			const { entries } = JSON.parse(
				await readFile(join(migrations, "meta/_journal.json")),
			);
			try {
				// Apply the repository schema in this isolated fixture to exercise the App and its real store.
				await sql.begin(async (transaction) => {
					await transaction`create schema platform_migrations`;
					await transaction`create table platform_migrations.history
						(id serial primary key, hash text not null, created_at bigint)`;
					for (const { tag, when } of entries) {
						const migration = await readFile(
							join(migrations, `${tag}.sql`),
							"utf8",
						);
						for (const statement of migration
							.split("--> statement-breakpoint")
							.filter((value) => value.trim()))
							await transaction.unsafe(statement);
						await transaction`insert into platform_migrations.history (hash, created_at)
							values (${createHash("sha256").update(migration).digest("hex")}, ${when})`;
					}
				});
			} finally {
				await sql.end();
			}
		}
		const directory = await mkdtemp(join(tmpdir(), "ack-4405-first-adoption-"));
		t.after(() => rm(directory, { recursive: true, force: true }));
		const repositoryRoot = join(import.meta.dirname, "..");
		const executorChart = join(repositoryRoot, "deploy/ack/chart");
		const chart = laterIntent ? join(directory, "r30-chart") : executorChart;
		if (laterIntent) {
			await cp(executorChart, chart, { recursive: true });
			for (const component of ["api", "worker"]) {
				const file = join(chart, "templates", `${component}.yaml`);
				const current = await readFile(file, "utf8");
				const original = current.replace(
					"            - name: PLATFORM_SESSION_RECOVERY_WRITER_POD_UID\n" +
						"              valueFrom: {fieldRef: {fieldPath: metadata.uid}}\n",
					"",
				);
				assert.notEqual(current, original);
				await writeFile(file, original);
			}
		}
		const release = "ack4519-d215";
		const publicationId = "prepared-codex-recovery";
		const validationKey = "template-validation-codex.json";
		const capacityKey = "execution-capacity-profiles.json";
		const b64 = (value) => Buffer.from(value).toString("base64");
		const mounted = (manifest) =>
			parseAllDocuments(manifest)
				.map((item) => {
					assert.deepEqual(item.errors, []);
					return item.toJSON();
				})
				.filter(Boolean);
		const helm = (values, upgrade = false, renderChart = chart) =>
			execFileSync(
				"helm",
				[
					"template",
					release,
					renderChart,
					"--namespace",
					namespace,
					"--kube-version",
					"1.36.1",
					...(upgrade ? ["--is-upgrade", "--no-hooks"] : []),
					"-f",
					"-",
				],
				{
					encoding: "utf8",
					input: JSON.stringify(values),
					stdio: ["pipe", "pipe", "pipe"],
				},
			);
		const previousDigest = activeImage.split("@")[1];
		const previousSource = "a".repeat(40);
		const previousContext = { ...trusted, sourceCommit: previousSource };
		const previousRecord =
			outcome === "adopted-old"
				? adoptTemplateValidationV2({
						candidate: {
							...JSON.parse(sourceBytes[0]),
							sourceCommit: previousSource,
							imageDigest: previousDigest,
							configurationRevision: "original-catalog",
						},
						context: previousContext,
						adoptedAt: Date.now(),
						candidateFileSha256: "e".repeat(64),
						preflightFileSha256: "f".repeat(64),
					})
				: {};
		const binding = {
			templateId: "codex",
			driver: "codex",
			protocol: "openai-responses-v1",
			transport: "paseo-sdk-pod",
			imageDigest: previousDigest,
			imageRepository: codexRepository,
		};
		const literal = (name, value) => `const ${name}=${JSON.stringify(value)};`;
		const preface = `import {readFileSync} from "node:fs";
const json=name=>JSON.parse(readFileSync(new URL(name,import.meta.url),"utf8"));
const publishedTemplates=Object.freeze([${JSON.stringify(binding)}]);
`;
		const apiModule = `${preface}${literal("sourceSha", previousSource)}
const codex=publishedTemplates[0];
const validationContext=Object.freeze({sourceCommit:sourceSha,clusterUid:${JSON.stringify(trusted.clusterUid)},namespace:${JSON.stringify(namespace)},namespaceUid:${JSON.stringify(trusted.namespaceUid)},installationId:${JSON.stringify(trusted.installationId)}});
export const apiInput=Object.freeze({templates:[{templateId:codex.templateId,imageDigest:codex.imageDigest,
imageReference:codex.imageRepository+"@"+codex.imageDigest,modelBinding:codex,configurationRevision:"original-catalog",
validationContext,loadValidation:async()=>json("${validationKey}")}]});
`;
		const policy = {
			namespace,
			resourceProfileRef: f.capacity.resourceProfileRef,
			resources,
			storageSize: f.capacity.storageSize,
			storageClassName: f.capacity.storageClassName,
		};
		const runtimeHostDigest = `sha256:${"9".repeat(64)}`;
		const workerModule = `${preface}
const runtimeDigest = "${runtimeHostDigest}";
if(runtimeDigest!=="${runtimeHostDigest}") throw Error("runtime image drift");
import {createRequire} from "node:module";
import {join} from "node:path";
const require=createRequire(import.meta.url);
const packageFile=name=>join(process.env.AGENT_INFRA_WORKER_PACKAGE_ROOT ?? "/app/node_modules/@agent-infra",name,"dist/index.mjs");
const models=()=>require(packageFile("model-catalog"));
function codexBinding() {
  const record=json("${validationKey}");
  if (!Object.keys(record).length) return [];
  const context=${JSON.stringify(previousContext)};
  const binding=publishedTemplates[0];
  if (models().standardTemplateReadinessV1({templateId:binding.templateId,imageDigest:binding.imageDigest,binding,configurationRevision:"original-catalog",validationContext:context,validation:record,now:Date.now()}).state!=="ready") throw Error("WORKER_TEMPLATE_UNREADY");
  return [binding];
}
export const workloadInput={
  policy:${JSON.stringify(policy)},
  get templateModelBindings(){return codexBinding();},
  get executionCapacityProfiles(){return json("${capacityKey}").profiles;},
};
`;
		const values = {
			publicOrigin: "https://localhost:18451",
			workloadNamespace: namespace,
			ingress: { enabled: false },
			replicas: { api: 2 },
			images: {
				api: `registry.example/platform-api@sha256:${"a".repeat(64)}`,
				worker: `registry.example/platform-worker@sha256:${"b".repeat(64)}`,
				runtimeHost: { digest: runtimeHostDigest },
			},
			sigCorePilot: "new",
			sigCoreSdkTrialImage: activeImage,
			agentWorkloadScheduling: { enabled: true },
			sessionRuntimeScheduling: { enabled: true },
			isolatedPublicationAdminId: publicationId,
			automaticTemplatePublication: {
				enabled: true,
				publicationIds: {},
				origin: `https://agent-infra-template-publication.${namespace}.svc`,
				secretRef: {
					name: "ack4405-publication-authority",
					key: "publications.json",
				},
				clusterTLS: {
					serverSecretName: "ack4405-publication-tls",
					caConfigMapName: "ack4405-publication-ca",
				},
			},
			configuration: {
				enabled: true,
				api: {
					"configuration.mjs": b64(apiModule),
					[validationKey]: b64(JSON.stringify(previousRecord)),
				},
				worker: {
					"configuration.mjs": b64(workerModule),
					[validationKey]: b64(JSON.stringify(previousRecord)),
					[capacityKey]: b64(
						JSON.stringify({
							schemaVersion: 1,
							sourceSha: previousSource,
							profiles:
								outcome === "adopted-old"
									? [
											{
												schemaVersion: 1,
												imageDigest: previousDigest,
												resourceProfileRef: f.capacity.resourceProfileRef,
												resourceConfigurationHash: "a".repeat(64),
												maximumConcurrentExecutions: 1,
												conformanceEvidenceHash: "b".repeat(64),
											},
										]
									: [],
						}),
					),
				},
			},
		};
		const chartEntries = async (prefix) =>
			Promise.all(
				(
					await readdir(join(chart, prefix), {
						recursive: true,
						withFileTypes: true,
					})
				)
					.filter((entry) => entry.isFile())
					.map(async (entry) => {
						const path = join(entry.parentPath, entry.name);
						return {
							name: path.slice(chart.length + 1),
							data: b64(await readFile(path)),
						};
					}),
			);
		const previous = {
			secret: { metadata: { uid: "r30-uid", resourceVersion: "30" } },
			record: {
				name: release,
				namespace,
				chart: {
					metadata: parse(await readFile(join(chart, "Chart.yaml"), "utf8")),
					values: parse(await readFile(join(chart, "values.yaml"), "utf8")),
					schema: b64(await readFile(join(chart, "values.schema.json"))),
					templates: await chartEntries("templates"),
					files: await chartEntries("files"),
				},
				version: 30,
				info: { status: "deployed" },
				config: values,
				manifest: helm(values),
			},
		};
		const releaseDigest = (record) =>
			"sha256:" +
			createHash("sha256").update(JSON.stringify(record)).digest("hex");
		previous.digest = releaseDigest(previous.record);
		const premature = structuredClone(values);
		premature.automaticTemplatePublication.publicationIds = {
			codex: publicationId,
		};
		premature.configuration.worker["template-publication.mjs"] = b64(
			await readFile(join(chart, "files/template-publication.mjs")),
		);
		premature.sigCoreSdkTrialImage = `${codexRepository}@${entry.imageDigest}`;
		if (outcome === "adopted-old") {
			const prematureWorker = mounted(helm(premature)).find(
				(item) =>
					item.kind === "Secret" &&
					item.metadata.labels["app.kubernetes.io/component"] ===
						"platform-worker",
			);
			const renderedConfig = Buffer.from(
				prematureWorker.data["configuration.mjs"],
				"base64",
			).toString("utf8");
			assert(
				renderedConfig.includes(`"targetImageDigest":"${previousDigest}"`),
			);
		} else {
			assert.throws(
				() => helm(premature),
				/does not match the adopted catalog/u,
			);
		}
		const originalPvc = {
			metadata: { name: "c1-original", uid: "original-pvc" },
			status: { phase: "Bound" },
		};
		f.cluster.set("pvc/c1-original", originalPvc);
		const helmAnnotations = {
			"meta.helm.sh/release-name": release,
			"meta.helm.sh/release-namespace": namespace,
		};
		const applyManifest = (manifest, version) => {
			for (const resource of mounted(manifest)) {
				resource.metadata = {
					...resource.metadata,
					...(/(?:Mutating|Validating)AdmissionPolicy/u.test(resource.kind)
						? {}
						: { namespace }),
					uid: `${resource.metadata.name}-uid`,
					resourceVersion: String(version),
					generation: version,
					annotations: { ...resource.metadata.annotations, ...helmAnnotations },
				};
				if (resource.kind === "Deployment")
					resource.status = {
						observedGeneration: version,
						replicas: resource.spec.replicas,
						updatedReplicas: resource.spec.replicas,
						availableReplicas: resource.spec.replicas,
						readyReplicas: resource.spec.replicas,
					};
				f.cluster.set(
					`${resource.kind.toLowerCase()}/${resource.metadata.name}`,
					resource,
				);
			}
		};
		applyManifest(previous.record.manifest, 30);

		const get = (kind, name) => {
			const resource = f.cluster.get(`${kind}/${name}`);
			assert(resource, `fixture missing ${kind}/${name}`);
			return structuredClone(resource);
		};
		const pods = new Map();
		const order = [];
		const publications = [];
		let preparedRef;
		let referenceReads = 0;
		const expose = (component, dir, stale = false) => {
			const deployment = get("deployment", `agent-infra-${component}`);
			const config = get(
				"secret",
				configurationMount(deployment.spec.template.spec, component).name,
			);
			mkdirSync(dir, { recursive: true });
			symlinkSync(
				join(repositoryRoot, "apps/platform-worker/node_modules"),
				join(dir, "node_modules"),
				"dir",
			);
			for (const [key, encoded] of Object.entries(config.data))
				writeFileSync(
					join(dir, key),
					stale && key === validationKey
						? "{}"
						: Buffer.from(encoded, "base64"),
				);
		};
		const nodeEnv = (dir, component) => ({
			...process.env,
			...Object.fromEntries(
				get("deployment", `agent-infra-${component}`)
					.spec.template.spec.containers.find(
						(item) => item.name === `platform-${component}`,
					)
					.env.filter((entry) => typeof entry.value === "string")
					.map((entry) => [entry.name, entry.value]),
			),
			AGENT_INFRA_WORKER_PACKAGE_ROOT: join(repositoryRoot, "packages"),
			AGENT_INFRA_CACHE_PLAN_COLLECTOR: "true",
			PLATFORM_WORKER_NAMESPACE: namespace,
			PLATFORM_API_CONFIGURATION_MODULE: pathToFileURL(
				join(dir, "configuration.mjs"),
			).href,
			PLATFORM_WORKER_DEPLOYMENT_MODULE: pathToFileURL(
				join(dir, "deployment.mjs"),
			).href,
		});
		const baselineDir = join(directory, "baseline-pod");
		expose("worker", baselineDir);
		assert.equal(
			execFileSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					"console.log((await import(process.env.PLATFORM_API_CONFIGURATION_MODULE)).workloadInput.templateModelBindings.length)",
				],
				{
					cwd: join(repositoryRoot, "apps/platform-worker"),
					env: nodeEnv(baselineDir, "worker"),
					encoding: "utf8",
				},
			).trim(),
			outcome === "adopted-old" ? "1" : "0",
		);
		const kubectl = (args, input) => {
			if (args.includes("exec")) {
				const component = args.at(-2);
				const expected = JSON.parse(args.at(-1));
				if (["check", "activate", "status"].includes(component)) {
					const item = expected[0];
					assert.equal(item.publicationId, publicationId);
					assert.equal(item.imageDigest, entry.imageDigest);
					assert.equal(item.catalogRevision, entry.configurationRevision);
					publications.push(item);
					order.push(component);
					execFileSync(
						process.execPath,
						["--input-type=module", "-", JSON.stringify(item), preparedRef],
						{
							input: `const [raw, validationRef] = process.argv.slice(2);
process.argv[1] = "./package.json";
const { publicationPhaseRequest } = await import("./deploy/ack/template-publication-deploy.ts");
const item = JSON.parse(raw);
const request = publicationPhaseRequest({
  config: { loadBinding: async () => ({ publicationId: item.publicationId, templateId: item.templateId,
    catalogRevision: item.catalogRevision, targetImageDigest: item.imageDigest, deploymentRef: item.deploymentRef, validationRef, expectedPreviousPublicationId: null }) },
  createTransport: () => ({ request: async () => { throw new Error("fixture reached transport"); } }),
  parseStatus: () => { throw Error("unexpected response"); },
});
try { await request("prepared-status", item); }
catch (error) { if(error.message !== "fixture reached transport") throw error; }
`,
							cwd: repositoryRoot,
							stdio: ["pipe", "pipe", "pipe"],
						},
					);
					if (component === "activate" && outcome === "activation-unknown")
						throw new Error("activation response lost");
					if (component === "activate" && database) {
						const dir = join(directory, "activation-api");
						expose("api", dir);
						execFileSync(
							process.execPath,
							[
								join(
									repositoryRoot,
									"tests/fixtures/ack-codex-recovery-activation.mjs",
								),
							],
							{
								env: nodeEnv(dir, "api"),
								stdio: ["pipe", "pipe", "pipe"],
								input: JSON.stringify({
									databaseUrl: database.databaseUrl,
									binding: {
										schemaVersion: 1,
										publicationId: item.publicationId,
										templateId: item.templateId,
										targetImageDigest: item.imageDigest,
										catalogRevision: item.catalogRevision,
										deploymentRef: item.deploymentRef,
										validationRef: preparedRef,
										servicePrincipalRef: "publisher-fixture",
										authorizationRevision: "authority-fixture",
										expiresAt: new Date(Date.now() + 60_000).toISOString(),
										expectedPreviousPublicationId: null,
										operatorIds: ["admin-fixture"],
									},
								}),
							},
						);
					}
					return JSON.stringify([
						{
							...item,
							status:
								component === "activate" || order.includes("activate")
									? "active"
									: "prepared",
						},
					]);
				}
				if (component === "candidate-reference") {
					const dir = join(directory, "reference", String(++referenceReads));
					expose("api", dir);
					return execFileSync(
						process.execPath,
						["--input-type=module", "-", component, JSON.stringify(expected)],
						{
							input,
							encoding: "utf8",
							cwd: join(repositoryRoot, "apps/platform-worker"),
							env: nodeEnv(dir, "api"),
							stdio: ["pipe", "pipe", "pipe"],
						},
					);
				}
				const dir = join(directory, args[args.indexOf("exec") + 2]);
				expose(
					component,
					dir,
					outcome === "stale-mount" && component === "worker",
				);
				expected.recordFile = join(dir, validationKey);
				const output = execFileSync(
					process.execPath,
					["--input-type=module", "-", component, JSON.stringify(expected)],
					{
						input,
						encoding: "utf8",
						cwd: join(repositoryRoot, "apps/platform-worker"),
						env: nodeEnv(dir, component),
						stdio: ["pipe", "pipe", "pipe"],
					},
				);
				order.push(component);
				return output;
			}
			const at = args.indexOf("get");
			assert(at >= 0);
			const [kind, name] = args.slice(at + 1);
			if (kind.includes("/"))
				return JSON.stringify({
					items: args.slice(at + 1, args.indexOf("-o")).map((key) => {
						const [type, name] = key.split("/");
						return get(type.toLowerCase(), name);
					}),
				});
			if (kind === "pods") {
				const component = args.some((arg) =>
					arg.includes("component=platform-api"),
				)
					? "api"
					: "worker";
				const deployment = get("deployment", `agent-infra-${component}`);
				const spec = deployment.spec.template.spec;
				const image = spec.containers.find(
					(item) => item.name === `platform-${component}`,
				).image;
				const items = Array.from(
					{ length: deployment.spec.replicas ?? 1 },
					(_, index) => {
						const podName = `pod-${component}-${index}`;
						const pod = {
							metadata: {
								name: podName,
								namespace,
								uid: podName,
								ownerReferences: [
									{
										kind: "ReplicaSet",
										controller: true,
										name: component,
										uid: component,
									},
								],
							},
							spec,
							status: {
								containerStatuses: [
									{
										name: `platform-${component}`,
										ready: true,
										imageID: image,
									},
								],
							},
						};
						pods.set(podName, pod);
						return pod;
					},
				);
				return JSON.stringify({ items });
			}
			if (kind === "replicaset")
				return JSON.stringify({
					metadata: {
						uid: name,
						ownerReferences: [
							{
								kind: "Deployment",
								controller: true,
								uid: get("deployment", `agent-infra-${name}`).metadata.uid,
							},
						],
					},
				});
			if (kind === "pod") return JSON.stringify(pods.get(name));
			return JSON.stringify(get(kind, name));
		};
		let successor;
		const request = {
			schemaVersion: 1,
			executorSource: "b".repeat(40),
			candidateOperation: "987/1",
			publicationId,
			capacity: {
				schemaVersion: 1,
				resourceProfileRef: f.capacity.resourceProfileRef,
				resources,
				storageSize: f.capacity.storageSize,
				storageClassName: f.capacity.storageClassName,
			},
			pvc: { name: "c1-original", uid: "original-pvc" },
		};
		const protectedEnvironment = (sha, command) => ({
			GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
			GITHUB_EVENT_NAME: "workflow_dispatch",
			GITHUB_REF: "refs/heads/main",
			GITHUB_REF_PROTECTED: "true",
			GITHUB_WORKFLOW_REF:
				"AgoraIO-Extensions/agent-infra/.github/workflows/maintain-ack-4405.yml@refs/heads/main",
			GITHUB_SHA: sha,
			ACK_4405_COMMAND: command,
		});
		const protectedExecution = (sha, command) => {
			const env = protectedEnvironment(sha, command);
			assertMaintenanceSource(env);
			return env.GITHUB_SHA;
		};
		const planExecutorSource = protectedExecution(
			request.executorSource,
			"plan-codex-recovery",
		);
		const adoptionExecutorSource = protectedExecution(
			"d".repeat(40),
			"adopt-codex-recovery",
		);
		const statusExecutorSource = protectedExecution(
			"e".repeat(40),
			"codex-recovery-status",
		);
		let planning = true;
		let frozenValidation;
		const driftCandidate = () => {
			const slot = f.cluster.get(`secret/${candidateReceiptName}`);
			const value = JSON.parse(Buffer.from(slot.data[selectedKey], "base64"));
			value.binding.qualificationScope.owner =
				"be971af4-a882-4ff9-b13b-ddc6c32104e1";
			value.binding.intent.scopeOwner = value.binding.qualificationScope.owner;
			slot.data[selectedKey] = Buffer.from(JSON.stringify(value)).toString(
				"base64",
			);
			slot.metadata.resourceVersion += "drift";
		};
		const nativeHelm =
			laterIntent &&
			(await namedHelmDryRun(t, {
				previous,
				chart,
				release,
				namespace,
				directory,
				mounted,
			}));
		if (nativeHelm) {
			previous.secret = nativeHelm.history;
			previous.digest = `sha256:${createHash("sha256").update(previous.secret.data.release).digest("hex")}`;
		}
		let preparationProof;
		const preparationReply = (request, mode) => {
			const originalRun = 96391;
			const jobId = 96392;
			const repo = {
				full_name: "AgoraIO-Extensions/agent-infra",
				id: 10,
				owner: { id: 20 },
			};
			const path = `actions/runs/${originalRun}/attempts/1`;
			const replies = {
				[path]: {
					id: originalRun,
					run_attempt: 1,
					path: ".github/workflows/maintain-ack-4405.yml",
					event: "workflow_dispatch",
					head_branch: "main",
					head_sha: planExecutorSource,
					display_title:
						"workflow_dispatch | maintain-ack-4405 | plan-codex-recovery",
					repository: repo,
					head_repository: repo,
					status: "completed",
					conclusion: "failure",
				},
				[path + "/jobs"]: {
					total_count: 1,
					jobs: [
						{
							id: jobId,
							name: "maintain",
							run_id: originalRun,
							run_attempt: 1,
							head_sha: planExecutorSource,
							status: "completed",
							conclusion: "failure",
							steps: [
								{
									name: "Download trusted executor code",
									status: "completed",
									conclusion: "success",
								},
								{
									name: "Maintain original ACK installation",
									status: "completed",
									conclusion: "failure",
								},
							],
						},
					],
				},
			};
			if (request === `actions/jobs/${jobId}/logs`) {
				assert.equal(mode, "log");
				return `2026-12-08T02:00:00.000Z ${JSON.stringify(preparationProof)}\n`;
			}
			return JSON.stringify(replies[request]);
		};
		const githubEnvironment = {
			GITHUB_RUN_ID: "96394",
			GITHUB_RUN_ATTEMPT: "1",
			GITHUB_REPOSITORY_ID: "10",
			GITHUB_REPOSITORY_OWNER_ID: "20",
		};
		const verifyPreparation = (proof) =>
			verifyRecoveryPreparationRun(
				proof,
				githubEnvironment,
				async (request, mode) => preparationReply(request, mode),
			);

		const adoption = {
			operation: "adopt",
			executorSource: adoptionExecutorSource,
			request,
			directory: join(directory, "adopt"),
			target: trusted,
			imageDigest: entry.imageDigest,
			approvedIntent,
			activeImage,
			previous,
			get,
			kubectl,
			verifyTransition: (_manifest, image) =>
				assert.equal(image, `${codexRepository}@${entry.imageDigest}`),
			beforeWrite() {
				if (!planning && outcome === "web-reread-drift")
					f.cluster.get("deployment/agent-infra-web").spec.replicas += 1;
				if (!planning && outcome === "receipt-drift")
					f.cluster.get(
						`secret/${candidateReceiptName}`,
					).metadata.resourceVersion = "new-version";
				assert.equal(successor, undefined);
			},
			render: (restoredChart, encoded) =>
				renderRecoveryPreparation(
					(args) => {
						assert.deepEqual(args, ["version", "-o", "json"]);
						return JSON.stringify({
							clientVersion: { gitVersion: "v1.31.0" },
							serverVersion: { gitVersion: "v1.36.1" },
						});
					},
					encoded,
					(file, args, { input }) => {
						assert.equal(file, "helm");
						return execFileSync(nativeHelm ? nativeHelm.binary : file, args, {
							encoding: "utf8",
							input,
							stdio: ["pipe", "pipe", "pipe"],
						});
					},
					restoredChart,
				),
			preparationRun: { run: "96391", attempt: "1" },
			reportPreparation: (proof) => {
				preparationProof = proof;
			},
			verifyPreparation,
			claim(current, bytes, key) {
				const slot = f.cluster.get(`secret/${candidateReceiptName}`);
				assert.equal(
					current.metadata.resourceVersion,
					slot.metadata.resourceVersion,
				);
				slot.data[key] = bytes;
				slot.metadata.resourceVersion = `${slot.metadata.resourceVersion}x`;
				order.push(key === recoveryAdoptionAttemptKey ? "claim" : "freeze");
			},
			async helm(
				dry,
				restoredChart,
				encoded,
				_expectedHash,
				configurationSecrets,
			) {
				const config = JSON.parse(encoded);
				const rendered =
					nativeHelm && dry
						? configurationSecrets
							? await nativeHelm.plan(
									encoded,
									configurationSecrets,
									restoredChart,
								)
							: await nativeHelm.run(encoded, true, restoredChart)
						: {
								name: release,
								namespace,
								version: 31,
								info: { status: "deployed" },
								config,
								manifest: helm(config, true, restoredChart),
							};
				assert.deepEqual(rendered.config, config);
				const mountedAdoptions = mounted(rendered.manifest).filter(
					(item) => item.kind === "Secret" && item.data?.[validationKey],
				);
				assert.equal(mountedAdoptions.length, 2);
				assert.equal(
					mountedAdoptions[0].data[validationKey],
					mountedAdoptions[1].data[validationKey],
				);
				if (!planning)
					assert.equal(
						mountedAdoptions[0].data[validationKey],
						frozenValidation,
					);
				assert.equal(
					JSON.parse(
						Buffer.from(mountedAdoptions[0].data[validationKey], "base64"),
					).schemaVersion,
					2,
				);
				if (!dry) {
					order.push("helm");
					successor = { record: rendered };
					applyManifest(rendered.manifest, 31);
					if (outcome === "after-helm-receipt-drift") driftCandidate();
				}
				return rendered;
			},
			readRelease: (revision) => {
				assert.equal(revision, 31);
				return successor;
			},
			afterWrite: (phase) => {
				if (phase === "activate" && beforeCatalogDrift) driftCandidate();
			},
		};
		const planDir = join(directory, "plan");
		await mkdir(planDir, { mode: 0o700 });
		await mkdir(adoption.directory, { mode: 0o700 });
		if (outcome === "adopted-independent-intent" || followUp) {
			const before = [...order];
			const status = {
				request,
				executorSource: statusExecutorSource,
				target: trusted,
				get,
				directory,
				approvedIntent,
				officialCandidateDigest: async () => entry.imageDigest,
				observeSuccessor: () =>
					assert.fail("unconfirmed candidate read successor"),
				kubectl,
			};
			await assert.rejects(
				originalCodexRecoveryStatus({
					...status,
					officialCandidateDigest: async () => activeImage.split("@")[1],
				}),
				/ACK_4405_CANDIDATE_BINDING_INVALID/u,
			);
			const altered = JSON.parse(Buffer.from(selectedReceipt, "base64"));
			altered.binding.qualificationScope.owner =
				"be971af4-a882-4ff9-b13b-ddc6c32104e1";
			altered.binding.intent.scopeOwner =
				altered.binding.qualificationScope.owner;
			initialSlot.data[selectedKey] = Buffer.from(
				JSON.stringify(altered),
			).toString("base64");
			await assert.rejects(
				originalCodexRecoveryStatus(status),
				/ACK_4405_CANDIDATE_INTENT_INVALID/u,
			);
			await assert.rejects(
				recoverOriginalCodex({
					...adoption,
					operation: "plan",
					executorSource: planExecutorSource,
					directory: planDir,
				}),
				/ACK_4405_CANDIDATE_INTENT_INVALID/u,
			);
			assert.deepEqual(order, before);
			initialSlot.data[selectedKey] = selectedReceipt;
			if (followUp) {
				const planCandidate = (candidateOperation) =>
					recoverOriginalCodex({
						...adoption,
						operation: "plan",
						executorSource: planExecutorSource,
						directory: planDir,
						request: { ...request, candidateOperation },
					});
				for (const candidateOperation of [
					"986/1",
					"985/1",
					...(laterIntent ? ["984/1"] : []),
				]) {
					const historical = await originalCodexRecoveryStatus({
						...status,
						request: { ...request, candidateOperation },
					});
					assert.equal(historical.candidateStatus, "claimed");
					assert.equal(historical.submission, "unknown");
					await assert.rejects(
						planCandidate(candidateOperation),
						/ACK_4405_CANDIDATE_UNAVAILABLE/u,
					);
				}
				await assert.rejects(
					planCandidate("999/1"),
					/ACK_4405_CANDIDATE_BINDING_INVALID/u,
				);
				for (const damage of [
					(value) => {
						value.validUntil = Date.now() - 1;
					},
					(value) => {
						value.files.pop();
					},
					(value) => {
						value.files[1].sha256 = "0".repeat(64);
					},
				]) {
					const invalid = JSON.parse(Buffer.from(selectedReceipt, "base64"));
					damage(invalid);
					initialSlot.data[selectedKey] = Buffer.from(
						JSON.stringify(invalid),
					).toString("base64");
					await assert.rejects(
						planCandidate(request.candidateOperation),
						/ACK_4405_CANDIDATE_(?:FILES_CHANGED|BINDING_INVALID)/u,
					);
					await rm(join(planDir, "candidate"), {
						recursive: true,
						force: true,
					});
				}
				initialSlot.data[selectedKey] = selectedReceipt;
				assert.deepEqual(order, before);
			}
		}
		await assert.rejects(
			recoverOriginalCodex({
				...adoption,
				operation: "plan",
				directory: planDir,
			}),
			/ACK_4405_ADOPTION_EXECUTOR_SOURCE_INVALID/u,
		);
		const freezeDir = join(directory, "freeze");
		await mkdir(freezeDir, { mode: 0o700 });
		let frozenValues;
		const freezeStarted = Date.now();
		const preparationKey = recoveryAdoptionPreparationKey(
			request.candidateOperation,
		);
		if (nativeHelm) {
			for (const damage of [
				(record) => {
					delete record.chart;
				},
				(record) => {
					record.chart.files[0].name = "files/../../outside";
				},
				(record) => {
					record.chart.templates[0].data = "bad base64";
				},
				(record) => {
					record.chart.templates.push(record.chart.templates[0]);
				},
				(record) => {
					record.chart.metadata.dependencies = [{ name: "other" }];
				},
			]) {
				const invalid = structuredClone(previous);
				damage(invalid.record);
				invalid.digest = releaseDigest(invalid.record);
				const invalidDir = await mkdtemp(join(directory, "invalid-chart-"));
				await assert.rejects(
					recoverOriginalCodex({
						...adoption,
						operation: "plan",
						executorSource: planExecutorSource,
						directory: invalidDir,
						previous: invalid,
						render: () => assert.fail("invalid stored Chart reached Helm"),
					}),
					/ACK_4405_ADOPTION_STORED_CHART_INVALID/u,
				);
				assert(!(await readdir(invalidDir)).includes("r30-chart"));
			}
			assert.deepEqual(order, []);
		}
		const preparation = await recoverOriginalCodex({
			...adoption,
			operation: "plan",
			executorSource: planExecutorSource,
			directory: freezeDir,
			helm: () => assert.fail("freeze attempted server dry-run"),
			render: (restoredChart, values) => {
				frozenValues = values;
				return adoption.render(restoredChart, values);
			},
		});
		assert.equal(preparation.status, "frozen");
		assert.equal(preparation.validationRef, undefined);
		assert.equal(preparationProof.validation, undefined);
		assert.equal(
			preparationProof.preparationSha256,
			createHash("sha256")
				.update(initialSlot.data[preparationKey])
				.digest("hex"),
		);
		assert.deepEqual(order.splice(0), ["freeze"]);
		const frozenRecord = JSON.parse(
			Buffer.from(initialSlot.data[preparationKey], "base64"),
		);
		assert.equal(initialSlot.data[recoveryAdoptionAttemptKey], undefined);
		assert.deepEqual(
			frozenRecord.configurationSecrets,
			preparation.configurationSecrets,
		);
		if (nativeHelm) {
			const env = (manifest, component) =>
				mounted(manifest)
					.find(
						(item) =>
							item.kind === "Deployment" &&
							item.metadata.name === `agent-infra-${component}`,
					)
					.spec.template.spec.containers.find(
						(item) => item.name === `platform-${component}`,
					).env;
			const originalRender = helm(JSON.parse(frozenValues), true, chart);
			const executorRender = helm(
				JSON.parse(frozenValues),
				true,
				executorChart,
			);
			const writerPodUid = "PLATFORM_SESSION_RECOVERY_WRITER_POD_UID";
			for (const component of ["api", "worker"]) {
				assert(
					env(executorRender, component).some(
						(item) => item.name === writerPodUid,
					),
				);
				assert(
					!env(originalRender, component).some(
						(item) => item.name === writerPodUid,
					),
				);
				assert.equal(
					preparation.configurationSecrets[component],
					configurationMount(
						mounted(originalRender).find(
							(item) =>
								item.kind === "Deployment" &&
								item.metadata.name === `agent-infra-${component}`,
						).spec.template.spec,
						component,
					).name,
				);
			}
			t.diagnostic(
				"First freeze used the installed r30 Chart despite the same-version executor Chart adding an API/Worker environment entry",
			);
			assert.equal(frozenRecord.baselineReleaseSha256, previous.digest);
			const changed = structuredClone(previous);
			changed.record.chart.files[0].data = b64(
				"same version, different file bytes",
			);
			changed.digest = releaseDigest(changed.record);
			await assert.rejects(
				recoverOriginalCodex({
					...adoption,
					operation: "plan",
					executorSource: planExecutorSource,
					directory: planDir,
					previous: changed,
					render: () => assert.fail("changed r30 Chart reached Helm"),
				}),
				/ACK_4405_ADOPTION_PREPARATION_DRIFT/u,
			);
			assert.equal(initialSlot.data[recoveryAdoptionAttemptKey], undefined);
			assert.deepEqual(order, []);
			const adoptionTime = JSON.parse(
				Buffer.from(frozenRecord.validation, "base64"),
			).adoption.adoptedAt;
			assert(adoptionTime >= freezeStarted && adoptionTime <= Date.now());
			assert.equal(
				preparation.valuesSha256,
				createHash("sha256").update(frozenValues).digest("hex"),
			);
			assert.throws(
				() =>
					execFileSync(
						nativeHelm.binary,
						[
							"template",
							release,
							chart,
							"--namespace",
							namespace,
							"--is-upgrade",
							"--no-hooks",
							"-f",
							"-",
						],
						{
							encoding: "utf8",
							input: frozenValues,
							stdio: ["pipe", "pipe", "pipe"],
						},
					),
				(error) =>
					/sessionRuntimeScheduling requires Kubernetes 1.36 or later/u.test(
						error.stderr,
					),
			);
			const withNewTimestamp = JSON.parse(frozenValues);
			for (const component of ["api", "worker"]) {
				const validation = JSON.parse(
					Buffer.from(
						withNewTimestamp.configuration[component][validationKey],
						"base64",
					),
				);
				validation.adoption.adoptedAt += 2_000;
				withNewTimestamp.configuration[component][validationKey] = b64(
					JSON.stringify(validation),
				);
			}
			const changedConfigurationNames = mounted(helm(withNewTimestamp))
				.filter((item) => item.kind === "Secret" && item.data?.[validationKey])
				.map((item) => item.metadata.name);
			assert.equal(changedConfigurationNames.length, 2);
			assert(
				changedConfigurationNames.every(
					(name) =>
						!Object.values(preparation.configurationSecrets).includes(name),
				),
			);
			const originalEncodedPreparation = initialSlot.data[preparationKey];
			for (const fields of [
				{ executorSource: "c".repeat(40) },
				{ valuesSha256: "0".repeat(64) },
				{
					configurationSecrets: { api: "forged-api", worker: "forged-worker" },
				},
				{ preparationRun: "96395" },
			]) {
				const invalidDir = await mkdtemp(
					join(directory, "invalid-preparation-"),
				);
				initialSlot.data[preparationKey] = b64(
					JSON.stringify({ ...frozenRecord, ...fields }),
				);
				await assert.rejects(
					recoverOriginalCodex({
						...adoption,
						operation: "plan",
						executorSource: planExecutorSource,
						directory: invalidDir,
						helm: () => assert.fail("invalid freeze reached Helm"),
					}),
					/ACK_4405_ADOPTION_PREPARATION_(?:DRIFT|UNVERIFIED)/u,
				);
			}
			initialSlot.data[preparationKey] = originalEncodedPreparation;
			const statusDir = await mkdtemp(join(directory, "frozen-status-"));
			const statusInput = {
				request,
				executorSource: statusExecutorSource,
				target: trusted,
				approvedIntent,
				get,
				kubectl,
				directory: statusDir,
				officialCandidateDigest: async () => entry.imageDigest,
				verifyPreparation,
				observeSuccessor: () => assert.fail("preparation read successor"),
			};
			const status = await originalCodexRecoveryStatus(statusInput);
			assert.deepEqual(
				status.preparation.configurationSecrets,
				preparation.configurationSecrets,
			);
			for (const changes of [
				{
					configurationSecrets: { api: "forged-api", worker: "forged-worker" },
				},
				{ valuesSha256: "0".repeat(64) },
				{ preparationRun: "96395" },
			]) {
				initialSlot.data[preparationKey] = b64(
					JSON.stringify({ ...frozenRecord, ...changes }),
				);
				await assert.rejects(
					originalCodexRecoveryStatus({
						...statusInput,
						directory: await mkdtemp(join(directory, "invalid-frozen-status-")),
					}),
					/ACK_4405_ADOPTION_PREPARATION_UNVERIFIED/u,
				);
			}
			initialSlot.data[preparationKey] = originalEncodedPreparation;
			await assert.rejects(nativeHelm.run(frozenValues), {
				exitCode: 1,
				message: /UPGRADE FAILED: query: failed to query with labels/u,
			});
			assert.deepEqual(
				nativeHelm.requests
					.splice(0)
					.map(({ method, pathname, code }) => [method, pathname, code]),
				[
					["GET", "/version", 200],
					["GET", nativeHelm.secretPath, 403],
				],
			);
			t.diagnostic(
				"Helm v3.18.5 direct exit 1 after GET /version 200 and Secret collection GET 403",
			);
			const deniedDir = join(directory, "freeze-without-named-get");
			await mkdir(deniedDir, { mode: 0o700 });
			await assert.rejects(
				recoverOriginalCodex({
					...adoption,
					operation: "plan",
					executorSource: planExecutorSource,
					directory: deniedDir,
				}),
				/ACK_4405_ADOPTION_HELM_PLAN_FAILED/u,
			);
			assert.equal(initialSlot.data[recoveryAdoptionAttemptKey], undefined);
			assert(
				nativeHelm.requests.some(
					({ pathname, code }) =>
						code === 403 &&
						Object.values(preparation.configurationSecrets).some(
							(name) => pathname === `${nativeHelm.secretPath}/${name}`,
						),
				),
			);
			for (const name of Object.values(preparation.configurationSecrets))
				nativeHelm.allowed.add(name);
			await assert.rejects(
				nativeHelm.plan(
					JSON.stringify(withNewTimestamp),
					preparation.configurationSecrets,
				),
				/ACK_4405_ADOPTION_HELM_PLAN_FAILED/u,
			);
			assert(
				nativeHelm.requests.every(
					({ pathname }) =>
						!changedConfigurationNames.some(
							(name) => pathname === `${nativeHelm.secretPath}/${name}`,
						),
				),
			);
			const apiName = preparation.configurationSecrets.api;
			const apiPath = `${nativeHelm.secretPath}/${apiName}`;
			const notFound = {
				apiVersion: "v1",
				kind: "Status",
				status: "Failure",
				reason: "NotFound",
				code: 404,
				details: { kind: "secrets", name: apiName },
			};
			const exactSecret = {
				apiVersion: "v1",
				kind: "Secret",
				type: "Opaque",
				metadata: {
					name: apiName,
					namespace,
					uid: "configuration-uid",
					resourceVersion: "30",
					labels: { "app.kubernetes.io/managed-by": "Helm" },
					annotations: helmAnnotations,
				},
			};
			const malformedReads = [
				[
					"unstructured-404",
					{
						code: 404,
						contentType: "text/plain",
						body: "fixture intermediary returned 404",
					},
				],
				[
					"wrong-name-404",
					{
						code: 404,
						body: {
							...notFound,
							details: { kind: "secrets", name: "other-secret" },
						},
					},
				],
				["status-200", { code: 200, body: notFound }],
				[
					"wrong-name-200",
					{
						code: 200,
						body: {
							...exactSecret,
							metadata: { ...exactSecret.metadata, name: "other-secret" },
						},
					},
				],
				[
					"wrong-namespace-200",
					{
						code: 200,
						body: {
							...exactSecret,
							metadata: {
								...exactSecret.metadata,
								namespace: "other-namespace",
							},
						},
					},
				],
				[
					"wrong-kind-200",
					{ code: 200, body: { ...exactSecret, kind: "ConfigMap" } },
				],
			];
			for (const [label, response] of malformedReads) {
				nativeHelm.namedResponses.set(apiPath, response);
				const abnormalDir = await mkdtemp(
					join(directory, "abnormal-named-get-"),
				);
				await assert.rejects(
					recoverOriginalCodex({
						...adoption,
						operation: "plan",
						executorSource: planExecutorSource,
						directory: abnormalDir,
					}),
					/ACK_4405_ADOPTION_HELM_PLAN_FAILED/u,
					label,
				);
				assert.equal(
					initialSlot.data[recoveryAdoptionAttemptKey],
					undefined,
					label,
				);
			}
			nativeHelm.namedResponses.set(apiPath, { code: 200, body: exactSecret });
			assert.equal(
				(await nativeHelm.plan(frozenValues, preparation.configurationSecrets))
					.version,
				31,
			);
			t.diagnostic(
				"Helm rejected abnormal 200 and 404 named responses without recording planned, and accepted an exact v1 Secret",
			);
			nativeHelm.namedResponses.delete(apiPath);
			nativeHelm.requests.length = 0;
			const originalClock = Date.now;
			t.mock.method(Date, "now", () => originalClock() + 2_000);
		}

		const planInCommand = async () => {
			const deploymentImages = [
				["web", "web", "web"],
				["api", "platform-api", "platform-api"],
				["worker", "platform-worker", "platform-worker"],
				["directory", "enterprise-directory-sync", "directory"],
			].map(([deployment, name, container]) => {
				const image = get(
					"deployment",
					`agent-infra-${deployment}`,
				).spec.template.spec.containers.find(
					(item) => item.name === container,
				).image;
				return { name, source: image, digest: image.split("@")[1] };
			});
			const runtimeImage = get(
				"deployment",
				"agent-infra-worker",
			).spec.template.spec.containers.find(
				(item) => item.name === "platform-worker",
			);
			const runtimeRepository = runtimeImage.env.find(
				(item) => item.name === "AGENT_INFRA_RUNTIME_IMAGE_REPOSITORY",
			).value;
			const workerConfiguration = configurationMount(
				get("deployment", "agent-infra-worker").spec.template.spec,
				"worker",
			).name;
			const history = nativeHelm.history;
			const digest = (value) =>
				`sha256:${createHash("sha256").update(value).digest("hex")}`;
			const app = { run: "96390", attempt: "1", source: previousSource };
			const runnerSecret = "ack4405-maintenance";
			f.cluster.set(`secret/${runnerSecret}`, {
				metadata: {
					name: runnerSecret,
					namespace,
					uid: "supply-uid",
					resourceVersion: "2",
				},
				data: {
					"maintenance.json": b64(
						JSON.stringify({
							schemaVersion: 1,
							release,
							target: trusted,
							app,
							codex: app,
							workerConfiguration: {
								name: workerConfiguration,
								sha256: digest(
									Buffer.from(
										get("secret", workerConfiguration).data[
											"configuration.mjs"
										],
										"base64",
									),
								),
							},
							repair: {
								revision: 30,
								helmHistoryRetained: true,
								releaseSha256: digest(history.data.release),
								previousDigest: `sha256:${"0".repeat(64)}`,
								runtimeHostDigest,
							},
							recoveryQualificationIntent: approvedIntent,
						}),
					),
					"codex-recovery-adoption.json": b64(JSON.stringify(request)),
				},
			});
			f.cluster.set("namespace/kube-system", {
				metadata: { uid: trusted.clusterUid, resourceVersion: "1" },
			});
			f.cluster.set(`namespace/${namespace}`, {
				metadata: {
					name: namespace,
					uid: trusted.namespaceUid,
					resourceVersion: "1",
					labels: {
						"agent-infra.agora.io/bootstrap-id": trusted.installationId,
					},
				},
			});
			f.cluster.set(`secret/${history.metadata.name}`, history);
			const calls = [];
			const result = await runRecoveryPlanCli({
				directory,
				repositoryRoot,
				helm: nativeHelm.binary,
				api: nativeHelm.api,
				env: {
					...protectedEnvironment(planExecutorSource, "plan-codex-recovery"),
					...githubEnvironment,
				},
				dispatch({ file, args, input, path }) {
					if (file === "github") {
						const prefix = "/repos/AgoraIO-Extensions/agent-infra/";
						assert(path.startsWith(prefix));
						return preparationReply(
							path.slice(prefix.length),
							path.endsWith("/logs") ? "log" : "json",
						);
					}
					if (file === "gh") {
						const candidate = args
							.at(-1)
							.includes(`/runs/${recoveryPublication.run}/`);
						return JSON.stringify(
							candidate
								? {
										status: "planned",
										sourceSha: recoveryPublication.source,
										images: [
											{
												name: "agent-runtime-codex",
												source: `${codexRepository}@${entry.imageDigest}`,
												digest: entry.imageDigest,
											},
										],
									}
								: {
										status: "planned",
										sourceSha: previousSource,
										images: [
											...deploymentImages,
											{
												name: "agent-runtime-codex",
												source: activeImage,
												digest: previousDigest,
											},
											{
												name: "agent-runtime-host",
												source: `${runtimeRepository}@${runtimeHostDigest}`,
												digest: runtimeHostDigest,
											},
										],
									},
						);
					}
					assert.deepEqual(args.slice(0, 1), ["--kubeconfig"]);
					let command = args.slice(2);
					if (command[0] === "--namespace") command = command.slice(3);
					calls.push(command);
					if (command[0] === "version")
						return JSON.stringify({ serverVersion: { gitVersion: "v1.36.1" } });
					if (
						command[0] === "get" &&
						command[1] === "secret" &&
						command[2] === history.metadata.name.replace(/30$/u, "31")
					) {
						throw Object.assign(new Error("successor absent"), {
							status: 1,
							stderr: `Error from server (NotFound): secrets "${command[2]}" not found\n`,
						});
					}
					if (command[0] === "patch") {
						assert.deepEqual(command.slice(0, 4), [
							"patch",
							"secret",
							candidateReceiptName,
							"--type=json",
						]);
						const patch = JSON.parse(readFileSync(command[5], "utf8"));
						const current = get("secret", candidateReceiptName);
						assert.deepEqual(patch.slice(0, 3), [
							{
								op: "test",
								path: "/metadata/uid",
								value: current.metadata.uid,
							},
							{
								op: "test",
								path: "/metadata/resourceVersion",
								value: current.metadata.resourceVersion,
							},
							{ op: "test", path: "/data", value: current.data },
						]);
						assert.equal(patch[3].path, `/data/${recoveryAdoptionAttemptKey}`);
						adoption.claim(current, patch[3].value, recoveryAdoptionAttemptKey);
						return `secret/${candidateReceiptName}`;
					}
					return kubectl(command, input);
				},
			});
			assert.deepEqual(result.diagnostics, []);
			assert.equal(result.code, 0, result.stderr);
			assert.equal(result.stderr, "");
			assert.equal(calls.filter((command) => command[0] === "patch").length, 1);
			assert(
				calls.every(
					(command) =>
						["get", "version", "patch"].includes(command[0]) ||
						(command[0] === "-n" &&
							(command[2] === "get" ||
								(command[2] === "exec" &&
									command.at(-2) === "candidate-reference"))),
				),
			);
			const namedHistoryReads = calls.filter(
				([verb, kind, name]) =>
					verb === "get" &&
					kind === "secret" &&
					name.startsWith("sh.helm.release"),
			);
			assert(
				namedHistoryReads.filter(
					(command) => command[2].endsWith("v30") && command.at(-1) === "json",
				).length >= 3,
			);
			assert(
				namedHistoryReads.filter(
					(command) => command[2].endsWith("v31") && command.at(-1) === "name",
				).length >= 3,
			);
			assert(
				calls
					.filter(([verb, kind]) => verb === "get" && kind === "secret")
					.every((command) => command[2] && command[2] !== "-o"),
			);
			return JSON.parse(result.stdout);
		};
		const plan = nativeHelm
			? await planInCommand()
			: await recoverOriginalCodex({
					...adoption,
					operation: "plan",
					executorSource: planExecutorSource,
					directory: planDir,
				});
		assert.equal(plan.status, "planned");
		if (nativeHelm) {
			for (const field of ["uid", "resourceVersion"]) {
				const moved = structuredClone(previous);
				moved.secret.metadata[field] += "-drift";
				await assert.rejects(
					recoverOriginalCodex({ ...adoption, previous: moved }),
					/ACK_4405_ADOPTION_PLAN_DRIFT/u,
				);
			}
		}
		assert.equal(
			JSON.parse(
				Buffer.from(initialSlot.data[recoveryAdoptionAttemptKey], "base64"),
			).validation,
			frozenRecord.validation,
		);
		assert.deepEqual(
			plan.configurationSecrets,
			preparation.configurationSecrets,
		);
		if (nativeHelm) {
			const secretRequests = nativeHelm.requests.filter(({ pathname }) =>
				pathname.startsWith(`${nativeHelm.secretPath}/`),
			);
			assert.deepEqual(
				secretRequests
					.map(({ pathname, code }) => `${pathname} ${code}`)
					.sort(),
				Object.values(preparation.configurationSecrets)
					.map((name) => `${nativeHelm.secretPath}/${name} 404`)
					.sort(),
			);
			assert(
				nativeHelm.requests.some(
					({ pathname, code }) =>
						pathname === "/openapi/v3/api/v1" && code === 200,
				),
			);
			assert(
				nativeHelm.requests.every(
					({ method, pathname }) =>
						method === "GET" &&
						pathname !== nativeHelm.secretPath &&
						(!pathname.startsWith(`${nativeHelm.secretPath}/`) ||
							Object.values(preparation.configurationSecrets).some(
								(name) => pathname === `${nativeHelm.secretPath}/${name}`,
							)),
				),
			);
			t.diagnostic(
				"Formal maintenance CLI exit 0 with Helm v3.18.5, target OpenAPI, two frozen Secret GETs, and one plan CAS",
			);
		}
		assert.equal(plan.planExecutorSource, planExecutorSource);
		assert.match(plan.validationRef, /^template-[a-f0-9]{64}$/u);
		assert.equal(plan.validationRef, frozenRecord.validationRef);
		assert.deepEqual(order.splice(0), ["claim"]);
		await assert.rejects(
			recoverOriginalCodex({
				...adoption,
				operation: "plan",
				executorSource: planExecutorSource,
				directory: planDir,
			}),
			/ACK_4405_ADOPTION_ALREADY_PLANNED/u,
		);
		if (nativeHelm) {
			const frozenBytes = initialSlot.data[preparationKey];
			const plannedBytes = initialSlot.data[recoveryAdoptionAttemptKey];
			const plannedRecord = JSON.parse(Buffer.from(plannedBytes, "base64"));
			assert.match(plannedRecord.preparationSha256, /^[0-9a-f]{64}$/u);
			try {
				for (const { hasFreeze, digest } of [
					{ hasFreeze: false, digest: undefined },
					{ hasFreeze: false, digest: plannedRecord.preparationSha256 },
					{ hasFreeze: true, digest: undefined },
					{ hasFreeze: true, digest: "0".repeat(64) },
				]) {
					if (hasFreeze) initialSlot.data[preparationKey] = frozenBytes;
					else delete initialSlot.data[preparationKey];
					initialSlot.data[recoveryAdoptionAttemptKey] = b64(
						JSON.stringify({ ...plannedRecord, preparationSha256: digest }),
					);
					await assert.rejects(
						recoverOriginalCodex({
							...adoption,
							directory: await mkdtemp(join(directory, "invalid-adopt-proof-")),
							helm: () => assert.fail("invalid preparation reached Helm"),
							claim: () => assert.fail("invalid preparation reached CAS"),
						}),
						/ACK_4405_ADOPTION_PREPARATION_DRIFT/u,
					);
				}
			} finally {
				initialSlot.data[preparationKey] = frozenBytes;
				initialSlot.data[recoveryAdoptionAttemptKey] = plannedBytes;
			}
		}
		await rm(planDir, { recursive: true });
		const slot = get("secret", candidateReceiptName);
		const frozen = JSON.parse(
			Buffer.from(slot.data[recoveryAdoptionAttemptKey], "base64"),
		);
		frozenValidation = frozen.validation;
		if (independent) {
			assert.equal(slot.data["receipt.json"], originalReceipt);
			assert.equal(slot.data[selectedKey], selectedReceipt);
			assert.equal(
				frozen.receiptSha256,
				createHash("sha256").update(selectedReceipt).digest("hex"),
			);
			const liveSlot = f.cluster.get(`secret/${candidateReceiptName}`);
			liveSlot.data[selectedKey] = "invalid candidate";
			const oldOperations = laterIntent
				? ["986/1", "985/1", "984/1"]
				: ["986/1"];
			for (const candidateOperation of oldOperations) {
				const old = await originalCodexRecoveryStatus({
					request: { ...request, candidateOperation },
					executorSource: statusExecutorSource,
					target: trusted,
					observeSuccessor: () => assert.fail("old status read successor"),
					get,
					directory,
					kubectl,
				});
				assert.equal(old.status, "not-attempted");
				assert.equal(old.candidateStatus, "claimed");
				assert.equal(old.submission, "unknown");
				assert.equal(old.validationRef, undefined);
				assert.equal(old.successorState, undefined);
			}
			const newer = JSON.parse(Buffer.from(selectedReceipt, "base64"));
			liveSlot.data[selectedKey] = Buffer.from(
				JSON.stringify({
					schemaVersion: 1,
					status: "claimed",
					binding: newer.binding,
				}),
			).toString("base64");
			await assert.rejects(
				originalCodexRecoveryStatus({
					request,
					executorSource: statusExecutorSource,
					target: trusted,
					approvedIntent,
					observeSuccessor: () =>
						assert.fail("status read successor for a stale plan"),
					get,
					directory,
					kubectl,
				}),
				/ACK_4405_ADOPTION_PLAN_DRIFT/u,
			);
			liveSlot.data[selectedKey] = selectedReceipt;
			if (outcome === "independent-original-drift")
				initialSlot.data["receipt.json"] += "=";
		}
		if (database) {
			const snapshot = await f.save(join(directory, "named-slot.json"), {
				slot,
				request,
				executorSource: statusExecutorSource,
				target: trusted,
			});
			const recovered = execFileSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`
import { readFileSync } from "node:fs";
import { originalCodexRecoveryStatus } from "./deploy/ack/isolated-recovery-adoption.ts";
const { slot, request, executorSource, target } = JSON.parse(readFileSync(process.argv[1]));
const result = await originalCodexRecoveryStatus({ request, executorSource, target, get: () => slot, observeSuccessor: () => ({ successorState: "not-found" }) });
process.stdout.write(JSON.stringify(result));
`,
					snapshot,
				],
				{ cwd: repositoryRoot, encoding: "utf8" },
			);
			assert.equal(JSON.parse(recovered).validationRef, plan.validationRef);
			assert.equal(
				JSON.parse(recovered).planExecutorSource,
				planExecutorSource,
			);
			assert.equal(
				JSON.parse(recovered).statusExecutorSource,
				statusExecutorSource,
			);
		}
		planning = false;
		if (outcome === "expired-plan") {
			const expiredAt = JSON.parse(sourceBytes[0]).validUntil + 1;
			t.mock.method(Date, "now", () => expiredAt);
		}
		preparedRef =
			outcome === "validation-ref-mismatch"
				? `template-${"c".repeat(64)}`
				: plan.validationRef;
		if (outcome === "web-drift")
			f.cluster.get("deployment/agent-infra-web").spec.replicas += 1;
		if (outcome === "tampered-plan-source") {
			const candidateSlot = f.cluster.get(`secret/${candidateReceiptName}`);
			const marker = JSON.parse(
				Buffer.from(candidateSlot.data[recoveryAdoptionAttemptKey], "base64"),
			);
			candidateSlot.data[recoveryAdoptionAttemptKey] = Buffer.from(
				JSON.stringify({
					...marker,
					executorSource: adoptionExecutorSource,
				}),
			).toString("base64");
		}
		const result = recoverOriginalCodex(
			outcome === "wrong-plan-target"
				? {
						...adoption,
						target: { ...trusted, namespaceUid: "different-namespace-uid" },
					}
				: adoption,
		);
		if (outcome.startsWith("adopted") || outcome === "activation-unknown") {
			if (outcome === "activation-unknown")
				await assert.rejects(
					result,
					/RUNTIME_INPUT_RECOVERY_CATALOG_UNCONFIRMED/u,
				);
			else {
				const receipt = await result;
				assert.equal(receipt.status, "active");
				assert.equal(receipt.observedRevision, 31);
				assert.equal(receipt.planExecutorSource, planExecutorSource);
				assert.equal(receipt.adoptionExecutorSource, adoptionExecutorSource);
			}
			assert.deepEqual(order, [
				"check",
				"claim",
				"check",
				"helm",
				"api",
				"api",
				"worker",
				"activate",
			]);
			assert.deepEqual(publications, [
				publications[0],
				publications[0],
				publications[0],
			]);
		} else {
			const failures = {
				"receipt-drift": [
					/Expected values to be strictly deep-equal/u,
					["check"],
				],
				"independent-original-drift": [
					/ACK_4405_CANDIDATE_INTENT_INVALID/u,
					[],
				],
				"after-helm-receipt-drift": [
					/ACK_4405_ADOPTION_RECEIPT_DRIFT/u,
					["check", "claim", "check", "helm"],
				],
				"before-catalog-receipt-drift": [
					/ACK_4405_ADOPTION_RECEIPT_DRIFT/u,
					["check", "claim", "check", "helm", "api", "api", "worker"],
				],
				"stale-mount": [
					/RUNTIME_INPUT_TRIAL_CONSUMER_INVALID/u,
					["check", "claim", "check", "helm", "api", "api"],
				],
				"validation-ref-mismatch": [
					/RUNTIME_INPUT_RECOVERY_CATALOG_NOT_PREPARED/u,
					["check"],
				],
				"expired-plan": [/ACK_4405_CANDIDATE_BINDING_INVALID/u, []],
				"wrong-plan-target": [/ACK_4405_ADOPTION_PLAN_DRIFT/u, []],
				"tampered-plan-source": [/ACK_4405_ADOPTION_PLAN_DRIFT/u, []],
				"web-drift": [/ACK_4405_BASELINE_OBJECT_DRIFT/u, []],
				"web-reread-drift": [/ACK_4405_BASELINE_OBJECT_DRIFT/u, ["check"]],
			};
			const [error, steps] =
				failures[beforeCatalogDrift ? "before-catalog-receipt-drift" : outcome];
			await assert.rejects(result, error);
			assert.deepEqual(order, steps);
		}
		if (successor)
			await assert.rejects(
				recoverOriginalCodex(adoption),
				/ACK_4405_ADOPTION_ALREADY_ATTEMPTED/u,
			);
		const statusInput = {
			request,
			executorSource: statusExecutorSource,
			target: trusted,
			directory,
			approvedIntent,
			officialCandidateDigest: async () => entry.imageDigest,
			observeSuccessor: () => ({
				successorState: successor ? "present" : "not-found",
				installed: successor,
			}),
			get,
			kubectl,
		};
		if (
			outcome === "tampered-plan-source" ||
			outcome === "independent-original-drift" ||
			outcome === "after-helm-receipt-drift" ||
			beforeCatalogDrift
		) {
			await assert.rejects(originalCodexRecoveryStatus(statusInput));
			return;
		}
		const status = await originalCodexRecoveryStatus(statusInput);
		if (independent) {
			const current = get("secret", candidateReceiptName);
			assert.equal(current.data["receipt.json"], originalReceipt);
			assert.equal(current.data[selectedKey], selectedReceipt);
			if (followUp)
				assert.equal(current.data["recovery-intent.json"], priorIntentReceipt);
			if (laterIntent)
				assert.equal(
					current.data["recovery-follow-up.json"],
					priorFollowUpReceipt,
				);
		}
		assert.equal(status.planExecutorSource, planExecutorSource);
		assert.equal(status.statusExecutorSource, statusExecutorSource);
		if (successor)
			assert.equal(status.adoptionExecutorSource, adoptionExecutorSource);
		assert.equal(
			status.status,
			outcome.startsWith("adopted") || outcome === "activation-unknown"
				? "active"
				: successor
					? "prepared"
					: outcome === "expired-plan"
						? "expired"
						: "planned",
		);
		assert.deepEqual(get("pvc", "c1-original"), originalPvc);
		assert.deepEqual(f.mutations, []);
	});
}

test("product publication binds the Codex SDK receipt to the rendered and live ACS placement", async (t) => {
	const namespace = "ack-community-m1-4405";
	const f = await fixture(t, 1, false, namespace);
	f.capacity.storageSize = "20Gi";
	f.capacity.storageClassName = "disk";
	const entry = { ...f.templates[0], transport: "paseo-sdk-pod" };
	const loadJson = async (file) => JSON.parse(await readFile(file));
	const expectations = await loadJson(f.files.templates);
	await f.save(f.files.templates, { ...expectations, templates: [entry] });
	const requests = await loadJson(f.files.requests);
	await f.save(f.files.requests, {
		...requests,
		requests: [requests.requests[0]],
	});
	const sessionRuntimePlacement = { compute: "acs", architecture: "amd64" };
	f.httpState.acsPlacement = sessionRuntimePlacement;
	f.files.templateImages = await f.save(
		join(dirname(f.files.templates), "source-images.json"),
		{
			schemaVersion: 1,
			commitSha: source,
			platform: "linux/amd64",
			images: {
				codex: { repository: codexRepository, digest: entry.imageDigest },
			},
		},
	);
	const placementEnv = {
		name: "AGENT_INFRA_SESSION_RUNTIME_PLACEMENT",
		value: JSON.stringify(sessionRuntimePlacement),
	};
	const documents = f.rendered.split("\n---\n").map((d) => JSON.parse(d));
	documents
		.find((d) => d.metadata.name === "agent-infra-worker")
		.spec.template.spec.containers[0].env.push(placementEnv);
	const deploymentPlacement = {
		name: "AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT",
		value: JSON.stringify({
			architecture: "amd64",
			legacyUnplaced: "retain-until-lifecycle",
		}),
	};
	const chart = execFileSync(
		"helm",
		[
			"template",
			"test",
			"deploy/ack/chart",
			"--namespace",
			namespace,
			"--kube-version",
			"1.36.0",
			"--set",
			"agentWorkloadScheduling.enabled=true,sessionRuntimeScheduling.enabled=true,sessionRuntimeScheduling.compute=acs",
		],
		{ encoding: "utf8" },
	);
	for (const policy of parseAllDocuments(chart)
		.map((d) => d.toJSON())
		.filter((d) =>
			[
				"MutatingAdmissionPolicy",
				"MutatingAdmissionPolicyBinding",
				"ValidatingAdmissionPolicy",
				"ValidatingAdmissionPolicyBinding",
			].includes(d?.kind),
		)) {
		documents.push(policy);
		f.cluster.set(
			policy.kind.toLowerCase() + "/" + policy.metadata.name,
			structuredClone(policy),
		);
	}
	const workerDocument = documents.find(
		(d) => d.metadata.name === "agent-infra-worker",
	);
	workerDocument.spec.template.spec.containers[0].env.push(deploymentPlacement);
	for (const component of ["worker", "api"]) {
		const image = "registry.test/" + component + "@sha256:" + "d".repeat(64);
		documents.find(
			(d) => d.metadata.name === "agent-infra-" + component,
		).spec.template.spec.containers[0].image = image;
		f.cluster.get(
			"deployment/agent-infra-" + component,
		).spec.template.spec.containers[0].image = image;
	}
	const rendered = documents.map((d) => JSON.stringify(d)).join("\n---\n");
	const liveEnv = f.cluster.get("deployment/agent-infra-worker").spec.template
		.spec.containers[0].env;
	const publish = () =>
		publishRuntimeInputs(f.files, rendered, source, f.kubectl, true);
	const measuredFile = join(
		dirname(entry.validationFile),
		"runtime-capacity.receipt.json",
	);
	const half = {
		requests: { cpu: "50m", memory: "64Mi" },
		limits: { cpu: "500m", memory: "1Gi" },
	};
	await f.save(entry.preflightFile, {
		...(await loadJson(entry.preflightFile)),
		schemaVersion: 3,
		executionId: "execution-codex",
		transport: entry.transport,
		transportEvidence: "original-codex-driver-session",
	});
	await f.save(measuredFile, {
		...(await loadJson(measuredFile)),
		transport: entry.transport,
		sessionRuntimePlacement,
		computeInstanceId: "acs-sample",
		storageSize: f.capacity.storageSize,
		storageClassName: f.capacity.storageClassName,
		resourceConfigurationHash: workloadResourceConfigurationHashV1({
			...f.capacity,
			sessionRuntimePlacement,
		}),
		observedContainerResources: ["runtime", "pi-paseo"].map((name) => ({
			name,
			resources: half,
		})),
	});
	await assert.rejects(publish(), /COMPUTE_DRIFT/u);
	await f.save(f.files.capacity, { ...f.capacity, sessionRuntimePlacement });
	await assert.rejects(publish(), /COMPUTE_DRIFT/u);
	assert.deepEqual(f.mutations, []);
	liveEnv.push(deploymentPlacement, placementEnv);
	const liveWorker = f.cluster.get("deployment/agent-infra-worker").spec
		.template.spec.containers[0];
	const originalImage = liveWorker.image;
	liveWorker.image = "registry.test/stale@sha256:" + "e".repeat(64);
	await assert.rejects(publish(), /RUNTIME_INPUT_CODEX_CONSUMER_INVALID/u);
	liveWorker.image = originalImage;
	f.httpState.consumerFailure = "retired-api-trial";
	await assert.rejects(publish(), /RUNTIME_INPUT_CODEX_CONSUMER_INVALID/u);
	f.httpState.consumerFailure = "retired-trial";
	await assert.rejects(publish(), /RUNTIME_INPUT_CODEX_CONSUMER_INVALID/u);
	f.httpState.consumerFailure = "agent-pod-compute";
	await assert.rejects(publish(), /RUNTIME_INPUT_CODEX_CONSUMER_INVALID/u);
	f.httpState.consumerFailure = "worker-native";
	await assert.rejects(publish(), /RUNTIME_INPUT_CODEX_CONSUMER_INVALID/u);
	assert.deepEqual(f.mutations, []);
	f.httpState.consumerFailure = undefined;
	const sdkReceipt = await loadJson(measuredFile);
	const beforeSdkDrift = f.mutations.length;
	for (const drift of [
		{ storageSize: "25Gi" },
		{ storageClassName: "wrong-storage" },
		{
			observedResources: {
				...sdkReceipt.observedResources,
				requests: {
					...sdkReceipt.observedResources.requests,
					"ephemeral-storage": "2Gi",
				},
			},
		},
	]) {
		await f.save(measuredFile, { ...sdkReceipt, ...drift });
		await assert.rejects(
			publish(),
			(error) => error.receipt?.mutationStatus === "not-applied",
		);
		assert.equal(f.mutations.length, beforeSdkDrift);
	}
	await f.save(measuredFile, sdkReceipt);
	const otherRetained = {
		templateId: "claude",
		imageDigest: "sha256:" + "9".repeat(64),
		measurementDirectory: join(dirname(f.files.capacity), "historical-claude"),
	};
	await f.save(f.files.capacity, {
		...f.capacity,
		sessionRuntimePlacement,
		retainedTemplateMeasurements: [otherRetained],
	});
	const api = () => f.cluster.get("secret/api-config").data;
	const worker = () => f.cluster.get("secret/worker-config").data;
	const otherRecords = (data) =>
		Object.fromEntries(
			["claude", "opencode", "pi"].map((id) => [
				id,
				data[`template-validation-${id}.json`],
			]),
		);
	const priorApi = otherRecords(api());
	const priorWorker = otherRecords(worker());
	assert.equal((await publish()).templateCount, 1);
	assert.deepEqual(
		(await loadJson(f.files.capacity)).retainedTemplateMeasurements,
		[otherRetained],
	);
	const record = api()["template-validation-codex.json"];
	assert.deepEqual(JSON.parse(Buffer.from(record, "base64")).adoption.target, {
		...validationTarget,
		namespace,
	});
	assert.equal(worker()["template-validation-codex.json"], record);
	assert.deepEqual(otherRecords(api()), priorApi);
	assert.deepEqual(otherRecords(worker()), priorWorker);
	const eciHash = workloadResourceConfigurationHashV1(f.capacity);
	const native = await retainedMeasurement(f, {
		receipt: {
			transport: undefined,
			sessionRuntimePlacement: undefined,
			observedContainerResources: undefined,
			observedResources: f.capacity.resources,
			computeInstanceId: "eci-sample",
			storageSize: f.capacity.storageSize,
			storageClassName: f.capacity.storageClassName,
			resourceConfigurationHash: eciHash,
		},
		target: { namespace },
		owned: {
			namespace,
			resources: retainedLedger(
				`ack-preflight-codex-${retainedOwner.slice(0, 8)}`,
			),
		},
	});
	f.httpState.retainedWorkerDigests = [retainedDigest];
	const mixedCapacity = {
		...(await loadJson(f.files.capacity)),
		sessionRuntimePlacement,
		evidence: [
			...(await loadJson(f.files.capacity)).evidence,
			{ imageDigest: entry.imageDigest, file: measuredFile },
		],
	};
	await f.save(f.files.capacity, mixedCapacity);
	const beforeWrongStorage = f.mutations.length;
	for (const drift of [
		{ storageSize: "30Gi" },
		{ storageClassName: "other-disk" },
	]) {
		await f.save(native.receiptFile, { ...native.receipt, ...drift });
		await assert.rejects(
			publish(),
			(error) => error.receipt?.mutationStatus === "not-applied",
		);
		assert.equal(f.mutations.length, beforeWrongStorage);
	}
	await f.save(native.receiptFile, native.receipt);
	await publish();
	const mixedProfiles = JSON.parse(
		Buffer.from(worker()["capacity.json"], "base64"),
	).profiles;
	assert.equal(
		mixedProfiles.find(({ imageDigest }) => imageDigest === retainedDigest)
			?.resourceConfigurationHash,
		eciHash,
	);
	assert.equal(
		mixedProfiles.find(({ imageDigest }) => imageDigest === entry.imageDigest)
			?.resourceConfigurationHash,
		workloadResourceConfigurationHashV1(mixedCapacity),
	);
	const check = (
		nativeBinding = { driver: "codex", protocol: "openai-responses-v1" },
		policyOverride = {},
	) =>
		checkWorkloadCapacity(
			f.files.capacity,
			f.files.requests,
			f.files.templates,
			source,
			(secretRef) => ({
				...mixedCapacity,
				...policyOverride,
				templateModelBindings: [
					{ ...entry, driver: "codex", protocol: "openai-responses-v1" },
					{
						templateId: "codex",
						imageDigest: retainedDigest,
						...nativeBinding,
					},
				],
				bytes: Buffer.from(worker()["capacity.json"], "base64"),
				profiles: mixedProfiles,
				secretRef,
			}),
		);
	assert.equal((await check()).retainedImageCount, 1);
	const adoptedCapacity = await loadJson(f.files.capacity);
	for (const [drift, code] of [
		[{ storageSize: "30Gi" }, /CAPACITY_STORAGE_SIZE_DRIFT/u],
		[{ storageClassName: "other-disk" }, /CAPACITY_STORAGE_CLASS_DRIFT/u],
	]) {
		await f.save(f.files.capacity, { ...adoptedCapacity, ...drift });
		await assert.rejects(check(undefined, drift), code);
	}
	await f.save(f.files.capacity, adoptedCapacity);
	for (const binding of [
		{},
		{ driver: "claude", protocol: "openai-responses-v1" },
		{ driver: "codex", protocol: "anthropic-messages-v1" },
	])
		await assert.rejects(check(binding), /CAPACITY_WORKER_TEMPLATE_DRIFT/u);
	const beforeDrift = f.mutations.length;
	await f.save(native.receiptFile, {
		...native.receipt,
		computeInstanceId: "acs-wrong",
	});
	await assert.rejects(
		publish(),
		(error) =>
			error.receipt?.phase === "preflight" &&
			error.receipt.mutationStatus === "not-applied",
	);
	await f.save(native.receiptFile, native.receipt);
	f.httpState.consumerFailure = "retained-transport";
	await assert.rejects(publish(), /RUNTIME_INPUT_CODEX_CONSUMER_INVALID/u);
	f.httpState.consumerFailure = undefined;
	assert.equal(f.mutations.length, beforeDrift);
	const mutations = f.mutations.length;
	assert.equal((await publish()).templateCount, 1);
	assert.equal(api()["template-validation-codex.json"], record);
	assert.equal(f.mutations.length, mutations);
});
