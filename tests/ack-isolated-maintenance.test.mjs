import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { parseAllDocuments } from "yaml";
import {
	networkPolicyDeploymentConfig,
	renderedEnforcementManifest,
	workerConfigurationSource,
} from "./support/networkpolicy-evidence.mjs";

test("the maintenance CLI rejects unprotected sources before it needs any private inputs", () => {
	const repository = "AgoraIO-Extensions/agent-infra";
	const env = {
		PATH: process.env.PATH,
		GITHUB_REPOSITORY: repository,
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "false",
		GITHUB_WORKFLOW_REF:
			repository + "/.github/workflows/maintain-ack-4405.yml@refs/heads/main",
		GITHUB_SHA: "a".repeat(40),
	};
	const result = spawnSync(
		process.execPath,
		["deploy/ack/isolated-maintenance.ts"],
		{ env, encoding: "utf8" },
	);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, "ACK_4405_UNTRUSTED_SOURCE\n");
});

const namespace = "ack-community-m1-4405";
const oldDigest = "sha256:" + "1".repeat(64);
const newDigest = "sha256:" + "2".repeat(64);
const codeDigest = "sha256:" + "3".repeat(64);
const source = "a".repeat(40);
const { assertMaintenanceImages, assertTarget, runMaintenance } = await import(
	"../deploy/ack/isolated-maintenance.ts"
);

test("the isolated namespace UID and bootstrap installation are mandatory", () => {
	const target = {
		namespace,
		namespaceUid: "original-uid",
		installationId: "original-install",
		clusterUid: "original-cluster",
	};
	const cluster = { metadata: { uid: target.clusterUid } };
	const installed = {
		metadata: {
			name: namespace,
			uid: target.namespaceUid,
			labels: { "agent-infra.agora.io/bootstrap-id": target.installationId },
		},
	};
	assert.equal(
		assertTarget(target, source, cluster, installed).namespaceUid,
		target.namespaceUid,
	);
	for (const change of [
		{ namespace: "agent-infra-preview-p1" },
		{ namespaceUid: "another-uid" },
		{ installationId: "another-install" },
	]) {
		assert.throws(
			() => assertTarget({ ...target, ...change }, source, cluster, installed),
			/^Error: ACK_4405_TARGET_MISMATCH$/u,
		);
	}
});

const ghcr = "ghcr.io/agoraio-extensions/agent-infra";
const image = (name, digest) => ({
	name,
	digest,
	source: `${ghcr}/${name}@${digest}`,
});
const app = new Map(
	[
		"web",
		"platform-api",
		"platform-worker",
		"enterprise-directory-sync",
		"agent-runtime-host",
	].map((name) => [name, image(name, newDigest)]),
);
const codex = new Map([
	["agent-runtime-codex", image("agent-runtime-codex", codeDigest)],
]);

function releaseObjects(runtimeDigest = oldDigest) {
	return [
		["agent-infra-web", "web", "web"],
		["agent-infra-api", "platform-api", "platform-api"],
		["agent-infra-worker", "platform-worker", "platform-worker"],
		["agent-infra-directory", "directory", "enterprise-directory-sync"],
	].map(([name, container, published]) => ({
		kind: "Deployment",
		metadata: { name },
		spec: {
			template: {
				spec: {
					containers: [
						{
							name: container,
							image: app.get(published).source,
							env:
								container === "platform-worker"
									? [
											{
												name: "AGENT_INFRA_RUNTIME_IMAGE_REPOSITORY",
												value: ghcr + "/agent-runtime-host",
											},
											{
												name: "AGENT_INFRA_RUNTIME_IMAGE_DIGEST",
												value: runtimeDigest,
											},
											{
												name: "AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE",
												value: codex.get("agent-runtime-codex").source,
											},
										]
									: [],
						},
					],
				},
			},
		},
	}));
}

test("the repair digest, live Platform images and independent Codex binding match the official image set", () => {
	const values = { app: { source }, repair: { runtimeHostDigest: newDigest } };
	const deployed = releaseObjects();
	assert.equal(
		assertMaintenanceImages(values, app, codex, deployed, deployed)
			.runtimeDigest,
		oldDigest,
	);
	assert.throws(
		() =>
			assertMaintenanceImages(
				{ repair: { runtimeHostDigest: oldDigest } },
				app,
				codex,
				deployed,
				deployed,
			),
		/RUNTIME_IMAGE_MISMATCH/u,
	);
	const drifted = structuredClone(deployed);
	drifted[2].spec.template.spec.containers[0].image = image(
		"platform-worker",
		oldDigest,
	).source;
	assert.throws(
		() => assertMaintenanceImages(values, app, codex, deployed, drifted),
		/APP_IMAGE_MISMATCH/u,
	);
	assert.throws(
		() =>
			assertMaintenanceImages(
				values,
				app,
				new Map([
					["agent-runtime-codex", image("agent-runtime-codex", oldDigest)],
				]),
				deployed,
				deployed,
			),
		/CODEX_IMAGE_MISMATCH/u,
	);
});

const repository = "AgoraIO-Extensions/agent-infra";
const release = "ack4519-d215";
const configSecret = "worker-config";
const privateMarker = "synthetic-private-marker";
const digestEnv = "AGENT_INFRA_RUNTIME_IMAGE_DIGEST";
const successorSecret = `sh.helm.release.v1.${release}.v30`;
const deploymentRevision = "deployment.kubernetes.io/revision";
const exchangeEgress = "PLATFORM_WORKER_FILE_EXCHANGE_EGRESS";

function maintenanceFixture(
	t,
	{
		action = "repair-runtime-host",
		publishedSource = source,
		boundStatus = "deployed",
		helmHistoryRetained = true,
		successor = "not-found",
		successorAfterDryRun,
		successorAfterFirstRead,
		staleFingerprint = false,
		apiPilotDrift,
		qualificationWaitSeconds,
		childError = false,
		changeAtWrite,
		changeInDryRun = false,
		rolloutRevision,
		rolloutUserAnnotation = false,
		networkEnvironmentDrift = false,
		workerImage = app.get("platform-worker").source,
		activeWorkerImage = workerImage,
		liveDigest = oldDigest,
	} = {},
) {
	const directory = mkdtempSync(join(tmpdir(), "ack-4405-entry-test-"));
	t.after(() => rmSync(directory, { force: true, recursive: true }));
	const target = {
		namespace,
		namespaceUid: "11111111-1111-4111-8111-111111111111",
		installationId: "22222222-2222-4222-8222-222222222222",
		clusterUid: "33333333-3333-4333-8333-333333333333",
	};
	const stamp = { uid: "fixture", resourceVersion: "1" };
	const workerConfiguration =
		`const runtimeDigest = "${newDigest}";\nif(runtimeDigest!=="${newDigest}")throw Error("wrong digest");\n// ${privateMarker}\n` +
		workerConfigurationSource(networkPolicyDeploymentConfig()).replace(
			"policy: {",
			"policy: { runtimeAuth: {},",
		);

	const hash = (value) =>
		`sha256:${createHash("sha256").update(value).digest("hex")}`;
	const seal = (values) =>
		Object.fromEntries(
			Object.entries(values).map(([key, value]) => [
				key,
				Buffer.from(value).toString("base64"),
			]),
		);
	const declared = releaseObjects();
	const workerSpec = declared[2].spec.template.spec;
	workerSpec.containers[0].image = workerImage;
	workerSpec.containers[0].env.push({
		name: "PLATFORM_WORKER_DEPLOYMENT_MODULE",
		value: "file:///app/dist/deployment.mjs",
	});
	workerSpec.containers[0].volumeMounts = [
		{
			name: "worker-config",
			mountPath: "/app/dist/configuration.mjs",
			readOnly: true,
			subPath: "configuration.mjs",
		},
	];
	workerSpec.volumes = [
		{ name: "worker-config", secret: { secretName: configSecret } },
	];
	if (action === "qualify-codex") {
		declared[1].spec.template.spec.containers[0].env.push({
			name: "PLATFORM_SIG_CORE_NEW_SESSIONS_NAMESPACE",
			value: namespace,
		});
		const [networkWorker, ...networkResources] = parseAllDocuments(
			renderedEnforcementManifest(
				namespace,
				{ architecture: "amd64", legacyUnplaced: "reject" },
				"amd64",
				[
					{
						name: "PLATFORM_WORKER_FILE_EXCHANGE_ORIGIN",
						value: "https://files.example.test",
					},
					{
						name: exchangeEgress,
						value: JSON.stringify({ ip: "198.51.100.7" }),
					},
				],
			),
		).map((doc) => doc.toJSON());
		declared[2].spec.selector = networkWorker.spec.selector;
		declared[2].spec.template.metadata = networkWorker.spec.template.metadata;
		workerSpec.containers[0].env.push(
			...networkWorker.spec.template.spec.containers[0].env.filter(
				(entry) => entry.name !== "PLATFORM_WORKER_DEPLOYMENT_MODULE",
			),
		);
		declared.push(...networkResources);
	}
	const chart = { metadata: { name: "agent-infra-ack" }, files: null };
	const encoded = Buffer.from(
		gzipSync(
			JSON.stringify({
				name: release,
				namespace,
				version: 29,
				info: { status: boundStatus },
				chart,
				config: { images: { runtimeHost: { digest: oldDigest } } },
				manifest: declared
					.map((object) => JSON.stringify(object))
					.join("\n---\n"),
			}),
		).toString("base64"),
	).toString("base64");
	const live = new Map(
		declared
			.filter((object) => object.kind === "Deployment")
			.map((object) => [object.metadata.name, structuredClone(object)]),
	);
	for (const [name, item] of live)
		Object.assign(item.metadata, stamp, {
			uid: name,
			namespace,
			annotations: {
				"meta.helm.sh/release-name": release,
				"meta.helm.sh/release-namespace": namespace,
			},
		});
	if (apiPilotDrift) {
		const api = live.get("agent-infra-api").spec.template.spec.containers[0];
		const index = api.env.findIndex(
			(entry) => entry.name === "PLATFORM_SIG_CORE_NEW_SESSIONS_NAMESPACE",
		);
		assert.notEqual(index, -1);
		api.env.splice(index, 1, ...apiPilotDrift);
	}
	const worker = live.get("agent-infra-worker");
	// Existing scale and unrelated Secret references are legitimate live drift to preserve.
	worker.spec.replicas = 4;
	worker.spec.template.spec.containers[0].env.push({
		name: "EXTRA",
		valueFrom: { secretKeyRef: { name: "existing-reference", key: "value" } },
	});
	worker.spec.template.spec.containers[0].env.find(
		(entry) => entry.name === digestEnv,
	).value = liveDigest;
	if (rolloutRevision) worker.metadata.annotations[deploymentRevision] = "29";
	if (networkEnvironmentDrift) {
		const env = worker.spec.template.spec.containers[0].env;
		const position = env.findIndex((entry) => entry.name === exchangeEgress);
		assert.notEqual(position, -1);
		env[position] = {
			name: exchangeEgress,
			valueFrom: { secretKeyRef: { name: "runtime-input", key: "egress" } },
		};
	}
	const publication = { run: "10", attempt: "1", source };
	const supply = {
		schemaVersion: 1,
		release,
		target,
		app: publication,
		codex: publication,
		workerConfiguration: {
			name: configSecret,
			sha256: hash(workerConfiguration),
		},
		repair: {
			revision: 29,
			...(helmHistoryRetained === null ? {} : { helmHistoryRetained }),
			releaseSha256: staleFingerprint ? codeDigest : hash(encoded),
			previousDigest: oldDigest,
			runtimeHostDigest: newDigest,
		},
	};
	const marker = "published-indexes";
	const platformMarker = "published-platform-indexes";
	const artifact = (name) => `${name}-${source}-1`;
	const rows = (names) =>
		names
			.map((name) =>
				JSON.stringify({
					commitSha: source,
					reference: `${ghcr}/${name}:release-${source}`,
					digest: newDigest,
					indexDigest: newDigest,
					platformDigests: {
						"linux/amd64":
							name === "agent-runtime-codex" ? codeDigest : newDigest,
					},
				}),
			)
			.join("\n");
	const path = ".github/workflows/publish-images.yml";
	const responses = {
		"actions/runs/10/attempts/1": {
			id: 10,
			run_attempt: 1,
			workflow_id: 20,
			conclusion: "success",
			status: "completed",
			repository: { full_name: repository },
			head_repository: { full_name: repository },
			path,
			event: "workflow_dispatch",
			head_branch: "main",
			display_title: `workflow_dispatch | publish-images | main | ${publishedSource}`,
		},
		"actions/workflows/publish-images.yml": { id: 20, path },
		"git/ref/heads/main": {
			ref: "refs/heads/main",
			object: { type: "commit", sha: source },
		},
		[`compare/${source}...${source}`]: { status: "identical" },
		"actions/runs/10/artifacts?per_page=100": [
			{
				artifacts: [marker, platformMarker].map((name) => ({
					name: artifact(name),
					size_in_bytes: 50,
				})),
			},
		],
	};
	const stdout = [];
	const stderr = [];
	const writes = [];
	const patches = [];
	const secretReads = [];
	const qualificationRuns = [];
	let dryRunCompleted = false;
	const run = (file, args, options) => {
		if (file === process.execPath) {
			assert.ok(args[0].endsWith("/template-model-preflight.mjs"));
			qualificationRuns.push({
				timeout: options.timeout,
				podReadyTimeoutSeconds: JSON.parse(readFileSync(args[1], "utf8"))
					.podReadyTimeoutSeconds,
			});
			throw new Error("TEMPLATE_POD_READINESS_FAILED");
		}
		if (file === "gh") {
			if (args[0] === "api")
				return JSON.stringify(
					responses[args.at(-1).slice(`repos/${repository}/`.length)],
				);
			const platform =
				args[args.indexOf("--name") + 1] === artifact(platformMarker);
			const destination = args[args.indexOf("--dir") + 1];
			mkdirSync(destination);
			const names = platform
				? [...app.keys()].filter((name) => name !== "agent-runtime-host")
				: [
						"agent-runtime-host",
						"agent-runtime-codex",
						"agent-runtime-claude",
						"agent-runtime-opencode",
						"agent-runtime-pi",
						"custom-agent-base",
					];
			writeFileSync(
				join(destination, `${platform ? platformMarker : marker}.jsonl`),
				rows(names),
			);
			return "";
		}
		const [verb, kind, name] = args.slice(5);
		assert.equal(file, "kubectl");
		if (verb === "rollout") {
			const annotations = live.get("agent-infra-worker").metadata.annotations;
			if (rolloutRevision) annotations[deploymentRevision] = rolloutRevision;
			if (rolloutUserAnnotation) annotations["example.test/user"] = "changed";
			return "";
		}
		if (verb === "patch") {
			assert.equal(kind, "deployment");
			assert.equal(name, "agent-infra-worker");
			const dry = args.includes("--dry-run=server");
			if (!dry && changeAtWrite)
				worker.metadata[changeAtWrite] = "changed-at-write";
			const patchFile = args[args.indexOf("--patch-file") + 1];
			assert.ok(patchFile.startsWith(directory + "/"));
			assert.equal(statSync(patchFile).mode & 0o777, 0o600);
			const operations = JSON.parse(readFileSync(patchFile, "utf8"));
			patches.push(patchFile);
			const response = structuredClone(worker);
			for (const { op, path, value } of operations) {
				const parts = path.slice(1).split("/");
				const key = parts.pop();
				const parent = parts.reduce((object, part) => object[part], response);
				if (op === "replace") parent[key] = value;
				else assert.equal(parent[key], value);
			}
			if (dry && changeInDryRun === "revision")
				response.metadata.annotations[deploymentRevision] = "30";
			if (dry && changeInDryRun === true) response.spec.replicas = 2;
			if (!dry) {
				live.set(name, response);
				writes.push({ kind, name, patch: operations });
			}
			if (dry) dryRunCompleted = true;
			return JSON.stringify(response);
		}
		assert.equal(verb, "get");
		if (kind === "namespace")
			return JSON.stringify({
				metadata:
					name === "kube-system"
						? { ...stamp, uid: target.clusterUid }
						: {
								...stamp,
								name: namespace,
								uid: target.namespaceUid,
								labels: {
									"agent-infra.agora.io/bootstrap-id": target.installationId,
								},
							},
			});
		if (kind === "deployment") return JSON.stringify(live.get(name));
		if (kind === "pods,deployments,replicasets") {
			const active = structuredClone(
				live.get("agent-infra-worker").spec.template.spec,
			);
			active.containers[0].image = activeWorkerImage;
			return JSON.stringify({ items: [{ kind: "Pod", spec: active }] });
		}
		if (
			[
				"pods,statefulsets,deployments,replicasets,jobs",
				"pods,statefulsets",
				"pods",
				"sandboxes.agents.x-k8s.io",
			].includes(kind)
		)
			return JSON.stringify({ items: [] });
		assert.equal(kind, "secret");
		secretReads.push(name);
		if (name === successorSecret) {
			assert.equal(args[args.indexOf("-o") + 1], "name");
			let observed = successor;
			if (dryRunCompleted && successorAfterDryRun)
				observed = successorAfterDryRun;
			if (
				successorAfterFirstRead &&
				secretReads.filter((read) => read === name).length > 1
			)
				observed = successorAfterFirstRead;
			if (["pending-upgrade", "failed", "deployed"].includes(observed))
				return `secret/${name}\n`;
			if (observed === "empty") return "";
			const stderr =
				observed === "forbidden"
					? `Error from server (Forbidden): secrets "${name}" is forbidden\n`
					: `Error from server (NotFound): secrets "${observed === "not-found" ? name : name + "-other"}" not found\n`;
			throw Object.assign(new Error("kubectl get failed"), {
				status: 1,
				stderr,
			});
		}
		if (childError)
			throw Object.assign(new Error(privateMarker), {
				stdout: privateMarker,
				stderr: privateMarker,
			});
		const qualification =
			qualificationWaitSeconds === undefined
				? {}
				: {
						"codex-job.json": JSON.stringify({
							schemaVersion: 1,
							scope: "isolated-template-real-model",
							namespace,
							sourceCommit: source,
							templateId: "codex",
							driver: "codex",
							protocol: "openai-responses-v1",
							transport: "paseo-sdk-pod",
							operatorApprovalRef: "fixture-approval",
							imageReference: codex.get("agent-runtime-codex").source,
							imageDigest: codeDigest,
							modelId: "fixture",
							modelOptionId: "fixture",
							reasoningLevel: "high",
							configurationRevision: "fixture",
							runtimeConfigVersion: "fixture",
							approvedRelayOrigin: "https://relay.example.test",
							expectedResourceLimits: { cpu: "1", memory: "2Gi" },
							placement: { nodeSelector: { type: "virtual-kubelet" } },
							podReadyTimeoutSeconds: qualificationWaitSeconds,
							resourceProfileRef: "small",
							storageSize: "1Gi",
							storageClassName: "test-essd",
							modelEgress: [
								{ destination: { ip: "198.51.100.10" }, port: 443 },
							],
							dnsEgress: [{ ip: "198.51.100.53" }],
							validationContext: { ...target, sourceCommit: source },
						}),
						"grant-key": "synthetic-key",
						"service-token": "synthetic-token",
						"relay-key": "synthetic-relay",
					};
		const secrets = {
			"ack4405-maintenance": {
				data: seal({
					"maintenance.json": JSON.stringify(supply),
					...qualification,
				}),
			},
			[configSecret]: {
				data: seal({ "configuration.mjs": workerConfiguration }),
			},
			[`sh.helm.release.v1.${release}.v29`]: {
				type: "helm.sh/release.v1",
				data: { release: encoded },
				metadata: {
					labels: {
						name: release,
						status: boundStatus,
						version: "29",
						owner: "helm",
					},
				},
			},
		};
		const secret = secrets[name];
		return JSON.stringify({
			...secret,
			metadata: { ...stamp, namespace, name, ...secret.metadata },
		});
	};
	return {
		stdout,
		stderr,
		writes,
		patches,
		secretReads,
		qualificationRuns,
		live,
		start: () =>
			runMaintenance(
				{
					GITHUB_REPOSITORY: repository,
					GITHUB_EVENT_NAME: "workflow_dispatch",
					GITHUB_REF: "refs/heads/main",
					GITHUB_REF_PROTECTED: "true",
					GITHUB_SHA: source,
					GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/maintain-ack-4405.yml@refs/heads/main`,
					ACK_4405_COMMAND: action,
					KUBERNETES_OIDC_AUDIENCE: "fixture",
					RUNNER_TEMP: directory,
				},
				{
					stdout: (value) => stdout.push(value),
					stderr: (value) => stderr.push(value),
				},
				{ run, caExists: () => true },
			),
	};
}

test("an official run with a source different from the protected input is rejected before any write", async (t) => {
	const fixture = maintenanceFixture(t, { publishedSource: "b".repeat(40) });
	assert.equal(await fixture.start(), 1);
	assert.deepEqual(fixture.stderr, ["ACK_4405_PUBLICATION_MISMATCH"]);
	assert.deepEqual(fixture.stdout, []);
	assert.deepEqual(fixture.writes, []);
});

test("private child output is suppressed at the command entry point", async (t) => {
	const fixture = maintenanceFixture(t, { childError: true });
	assert.equal(await fixture.start(), 1);
	assert.deepEqual(fixture.stdout, []);
	assert.deepEqual(fixture.stderr, ["ACK_4405_MAINTENANCE_FAILED"]);
});

test("the repair writes a guarded Worker digest patch and reports the original Helm revision separately", async (t) => {
	const fixture = maintenanceFixture(t);
	assert.equal(await fixture.start(), 0, fixture.stderr.join("\n"));
	assert.deepEqual(
		fixture.writes.map(({ kind, name }) => [kind, name]),
		[["deployment", "agent-infra-worker"]],
	);
	assert.deepEqual(
		fixture.writes[0].patch.map(({ op }) => op),
		["test", "test", "test", "replace"],
	);
	const spec = fixture.live.get("agent-infra-worker").spec;
	assert.equal(spec.replicas, 4);
	assert.equal(
		spec.template.spec.containers[0].env.find((entry) => entry.name === "EXTRA")
			.valueFrom.secretKeyRef.name,
		"existing-reference",
	);
	const receipt = JSON.parse(fixture.stdout[0]);
	assert.equal(receipt.boundRevision, 29);
	assert.equal(receipt.boundReleaseStatus, "deployed");
	assert.equal(receipt.runtimeHostDigest, oldDigest);
	assert.equal(receipt.liveRuntimeHostDigest, newDigest);
	assert.equal(receipt.liveDiffersFromHelm, true);
	assert.equal(receipt.successorState, "not-found");
	assert.equal(await fixture.start(), 0, fixture.stderr.join("\n"));
	assert.equal(fixture.writes.length, 1);
});

test("admission drift and a resource version change at patch time produce no writes", async (t) => {
	for (const [options, code] of [
		[{ changeInDryRun: true }, "ACK_4405_WORKER_PATCH_DRIFT"],
		[{ changeInDryRun: "revision" }, "ACK_4405_WORKER_PATCH_DRIFT"],
		[{ changeAtWrite: "resourceVersion" }, "ACK_4405_WORKER_PATCH_REJECTED"],
		[{ changeAtWrite: "uid" }, "ACK_4405_WORKER_PATCH_REJECTED"],
	]) {
		const fixture = maintenanceFixture(t, options);
		assert.equal(await fixture.start(), 1);
		assert.deepEqual(fixture.stderr, [code]);
		assert.deepEqual(fixture.writes, []);
		assert.equal(
			fixture.live
				.get("agent-infra-worker")
				.spec.template.spec.containers[0].env.find(
					(entry) => entry.name === digestEnv,
				).value,
			oldDigest,
		);
	}
});

test("status reads a failed or pending bound record and rejects repair", async (t) => {
	for (const boundStatus of ["pending-upgrade", "failed"]) {
		const status = maintenanceFixture(t, {
			action: "status",
			boundStatus,
			liveDigest: newDigest,
		});
		assert.equal(await status.start(), 0, status.stderr.join("\n"));
		const receipt = JSON.parse(status.stdout[0]);
		assert.equal(receipt.boundRevision, 29);
		assert.equal(receipt.boundReleaseStatus, boundStatus);
		assert.equal(receipt.latestRevision, null);
		assert.equal(receipt.latestReleaseStatus, "unknown");
		assert.equal(receipt.liveRuntimeHostDigest, newDigest);
		const repair = maintenanceFixture(t, { boundStatus });
		assert.equal(await repair.start(), 1);
		assert.deepEqual(repair.stderr, ["ACK_4405_STALE_REPAIR"]);
		assert.deepEqual(repair.writes, []);
	}
});

test("repair and qualification reject a changed bound release fingerprint", async (t) => {
	for (const [action, code] of [
		["repair-runtime-host", "ACK_4405_STALE_REPAIR"],
		["qualify-codex", "ACK_4405_RUNTIME_REPAIR_REQUIRED"],
	]) {
		const fixture = maintenanceFixture(t, {
			action,
			staleFingerprint: true,
			liveDigest: newDigest,
		});
		assert.equal(await fixture.start(), 1);
		assert.deepEqual(fixture.stderr, [code]);
		assert.deepEqual(fixture.writes, []);
		assert.deepEqual(fixture.qualificationRuns, []);
	}
});

test("after rollout the Deployment controller revision may advance but a user annotation change is rejected", async (t) => {
	const clean = maintenanceFixture(t, { rolloutRevision: "30" });
	assert.equal(await clean.start(), 0, clean.stderr.join("\n"));
	assert.equal(
		clean.live.get("agent-infra-worker").metadata.annotations[
			deploymentRevision
		],
		"30",
	);
	assert.equal(clean.patches.length, 2);
	assert.equal(clean.patches[0], clean.patches[1]);
	assert.equal(existsSync(clean.patches[0]), false);
	assert.equal(JSON.parse(clean.stdout[0]).liveRuntimeHostDigest, newDigest);

	const drifted = maintenanceFixture(t, {
		rolloutRevision: "30",
		rolloutUserAnnotation: true,
	});
	assert.equal(await drifted.start(), 1);
	assert.deepEqual(drifted.stderr, ["ACK_4405_WORKER_PATCH_DRIFT"]);
	assert.deepEqual(drifted.stdout, []);
});

test("qualification derives NetworkPolicy from the live Worker and rejects drift to valueFrom", async (t) => {
	const options = { action: "qualify-codex", liveDigest: newDigest };
	const declared = maintenanceFixture(t, options);
	assert.equal(await declared.start(), 1);
	assert.deepEqual(declared.stderr, ["ACK_4405_PRIVATE_INPUT_UNAVAILABLE"]);

	const drifted = maintenanceFixture(t, {
		...options,
		networkEnvironmentDrift: true,
	});
	assert.equal(await drifted.start(), 1);
	assert.deepEqual(drifted.stderr, ["ACK_4405_NETWORK_DECLARATION_REJECTED"]);
	assert.deepEqual(drifted.writes, []);
	assert.deepEqual(drifted.stdout, []);
});

test("original internal Worker image reaches the qualification job gate only with the official digest", async (t) => {
	const mirror = "hub.agoralab.co/server/eep/agent-infra";
	const workerImage = `${mirror}/platform-worker@${newDigest}`;
	const options = {
		action: "qualify-codex",
		liveDigest: newDigest,
		workerImage,
	};
	const mirrored = maintenanceFixture(t, options);
	assert.equal(await mirrored.start(), 1);
	assert.deepEqual(mirrored.stderr, ["ACK_4405_PRIVATE_INPUT_UNAVAILABLE"]);

	const status = maintenanceFixture(t, { action: "status", workerImage });
	assert.equal(await status.start(), 0);
	const receipt = JSON.parse(status.stdout[0]);
	assert.equal(receipt.workerImage, workerImage);
	assert.deepEqual(receipt.workerPublication, {
		commitSha: source,
		source: app.get("platform-worker").source,
		digest: newDigest,
	});

	for (const reference of [
		`unexpected.example.test/server/eep/agent-infra/platform-worker@${newDigest}`,
		`${mirror}/platform-worker@${oldDigest}`,
	]) {
		const release = maintenanceFixture(t, {
			...options,
			workerImage: reference,
		});
		assert.equal(await release.start(), 1);
		assert.deepEqual(release.stderr, ["ACK_4405_APP_IMAGE_MISMATCH"]);
		assert.deepEqual(release.writes, []);

		const active = maintenanceFixture(t, {
			...options,
			activeWorkerImage: reference,
		});
		assert.equal(await active.start(), 1);
		assert.deepEqual(active.stderr, ["ACK_4405_TRIAL_SCOPE_REJECTED"]);
		assert.deepEqual(active.writes, []);
	}
});

test("named Secret access supports the maintenance entry and never claims the global latest revision", async (t) => {
	const status = maintenanceFixture(t, { action: "status" });
	assert.equal(await status.start(), 0, status.stderr.join("\n"));
	const receipt = JSON.parse(status.stdout[0]);
	assert.equal(receipt.boundRevision, 29);
	assert.equal(receipt.boundReleaseStatus, "deployed");
	assert.equal(receipt.latestRevision, null);
	assert.equal(receipt.latestReleaseStatus, "unknown");
	assert.deepEqual(
		new Set(status.secretReads),
		new Set([
			"ack4405-maintenance",
			configSecret,
			`sh.helm.release.v1.${release}.v29`,
			successorSecret,
		]),
	);
	assert.equal(receipt.successorRevision, 30);
	assert.equal(receipt.successorState, "not-found");
});

test("qualification refuses live API trial-routing drift before starting the template job", async (t) => {
	for (const env of [
		[],
		[{ name: "PLATFORM_SIG_CORE_NEW_SESSIONS_NAMESPACE", value: "another" }],
		[
			{
				name: "PLATFORM_SIG_CORE_NEW_SESSIONS_NAMESPACE",
				valueFrom: { secretKeyRef: { name: "api-env", key: "scope" } },
			},
		],
	]) {
		const fixture = maintenanceFixture(t, {
			action: "qualify-codex",
			liveDigest: newDigest,
			apiPilotDrift: env,
		});
		assert.equal(await fixture.start(), 1);
		assert.deepEqual(fixture.stderr, ["ACK_4405_TRIAL_SCOPE_REJECTED"]);
		assert.deepEqual(fixture.qualificationRuns, []);
	}
});

test("maintenance leaves the maximum Pod readiness budget and cleanup with the template tool", async (t) => {
	const fixture = maintenanceFixture(t, {
		action: "qualify-codex",
		liveDigest: newDigest,
		qualificationWaitSeconds: 2_700,
	});
	assert.equal(await fixture.start(), 1);
	assert.deepEqual(fixture.qualificationRuns, [
		{ podReadyTimeoutSeconds: 2_700, timeout: 0 },
	]);
	assert.deepEqual(fixture.stderr, ["ACK_4405_MAINTENANCE_FAILED"]);
	assert.deepEqual(fixture.stdout, []);
});

test("a pending or failed immediate Helm successor blocks repair and qualification", async (t) => {
	for (const successor of ["pending-upgrade", "failed"]) {
		for (const action of ["repair-runtime-host", "qualify-codex"]) {
			const fixture = maintenanceFixture(t, {
				action,
				successor,
				...(action === "qualify-codex" && { liveDigest: newDigest }),
			});
			assert.equal(await fixture.start(), 1);
			assert.deepEqual(fixture.stderr, ["ACK_4405_HELM_SUCCESSOR_PRESENT"]);
			assert.deepEqual(fixture.writes, []);
			assert.deepEqual(fixture.patches, []);
			assert.deepEqual(fixture.qualificationRuns, []);
		}
	}
});

test("forbidden, empty or misdirected Helm successor reads cannot authorize a repair", async (t) => {
	for (const successor of ["forbidden", "empty", "wrong-not-found"]) {
		const fixture = maintenanceFixture(t, { successor });
		assert.equal(await fixture.start(), 1);
		assert.deepEqual(fixture.stderr, ["ACK_4405_HELM_SUCCESSOR_UNAVAILABLE"]);
		assert.deepEqual(fixture.patches, []);
		assert.deepEqual(fixture.writes, []);
	}
});

test("repair rejects a successor that appears after dry-run", async (t) => {
	const fixture = maintenanceFixture(t, {
		successorAfterDryRun: "pending-upgrade",
	});
	assert.equal(await fixture.start(), 1);
	assert.deepEqual(fixture.stderr, ["ACK_4405_HELM_SUCCESSOR_PRESENT"]);
	assert.equal(fixture.patches.length, 1);
	assert.deepEqual(fixture.writes, []);
	assert.equal(
		fixture.secretReads.filter((name) => name === successorSecret).length,
		2,
	);
});

test("unconfirmed Helm history makes status unavailable and stops repair", async (t) => {
	for (const helmHistoryRetained of [false, null]) {
		const status = maintenanceFixture(t, {
			action: "status",
			helmHistoryRetained,
		});
		assert.equal(await status.start(), 0);
		const receipt = JSON.parse(status.stdout[0]);
		assert.equal(receipt.successorState, "unavailable");
		assert.equal(receipt.latestReleaseStatus, "unknown");
		assert.ok(!status.secretReads.includes(successorSecret));

		const fixture = maintenanceFixture(t, { helmHistoryRetained });
		assert.equal(await fixture.start(), 1);
		assert.deepEqual(fixture.stderr, ["ACK_4405_HELM_SUCCESSOR_UNAVAILABLE"]);
		assert.deepEqual(fixture.writes, []);
	}
});

test("qualification rechecks the successor after preparation before invoking the template tool", async (t) => {
	const fixture = maintenanceFixture(t, {
		action: "qualify-codex",
		liveDigest: newDigest,
		qualificationWaitSeconds: 2_700,
		successorAfterFirstRead: "pending-upgrade",
	});
	assert.equal(await fixture.start(), 1);
	assert.deepEqual(fixture.qualificationRuns, []);
	assert.deepEqual(fixture.stderr, ["ACK_4405_HELM_SUCCESSOR_PRESENT"]);
	assert.equal(
		fixture.secretReads.filter((name) => name === successorSecret).length,
		2,
	);
});

test("the protected maintenance entry distinguishes a recovery candidate from the active Codex template", async (t) => {
	const fixture = maintenanceFixture(t, {
		action: "qualify-codex-recovery",
		liveDigest: newDigest,
	});
	assert.equal(await fixture.start(), 1);
	assert.deepEqual(fixture.stderr, ["ACK_4405_RECOVERY_INPUT_INVALID"]);
	assert.deepEqual(fixture.qualificationRuns, []);
	assert.deepEqual(fixture.writes, []);
});
