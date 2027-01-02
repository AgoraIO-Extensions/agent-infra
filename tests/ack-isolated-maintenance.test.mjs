import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import fs, {
	existsSync,
	fstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createConnection, createServer } from "node:net";
import { constants as osConstants, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { describe, test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { gzipSync } from "node:zlib";
import { parseAllDocuments } from "yaml";
import {
	candidateReceiptName,
	recoveryAdoptionPreparationKey,
	recoveryPublication,
} from "../deploy/ack/isolated-recovery-candidate.ts";
import { readQualificationScope } from "../deploy/ack/isolated-recovery-qualification.ts";
import { readQualificationFailure } from "../deploy/ack/template-preflight-failure-codes.mjs";
import {
	fixtureAdmissionDenial,
	fixtureAdmits,
	modelToken,
	relayKey,
	reserveFixtureForwardPort,
} from "./support/ack-recovery-qualification-api.mjs";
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

const nativeFixtureErrors = new Set([
	"ACK_TEMPLATE_PREFLIGHT_FAILED",
	"FIXTURE_FROZEN_RUNTIME_SOURCE_UNAVAILABLE",
	"FIXTURE_SYNTHETIC_API_START_FAILED",
	"PORT_FORWARD_FAILED",
	"PORT_FORWARD_TIMEOUT",
	"PREFLIGHT_CLEANUP_FAILED",
	"PREFLIGHT_PRIVATE_CLEANUP_FAILED",
	"TEMPLATE_POD_READINESS_FAILED",
	"TEMPLATE_PREFLIGHT_FAILED",
]);

function nativeExit(stage, { status, signal, code, stderr }) {
	const fixedError = stderr
		?.split(/\r?\n/u)
		.find((line) => nativeFixtureErrors.has(line));
	return [
		`${stage}: status=${Number.isInteger(status) ? status : "none"}`,
		`signal=${Object.hasOwn(osConstants.signals, signal) ? signal : "none"}`,
		`code=${typeof code === "string" && /^E[A-Z_]+$/u.test(code) ? code : "none"}`,
		`error=${fixedError ?? "none"}`,
	].join(" ");
}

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
	for (const invalidSource of ["", "f".repeat(39)]) {
		assert.throws(
			() => assertTarget(target, invalidSource, cluster, installed),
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

// Linux cutime + cstime (fields 16 and 17) count CPU ticks of reaped children
// across the process, including any descendants they waited for. Keep raw ticks.
function reapedTicks() {
	if (process.platform !== "linux") return;
	try {
		const stat = readFileSync("/proc/self/stat", "utf8");
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return Number(fields[13]) + Number(fields[14]);
	} catch {
		// Missing process accounting must not change the test outcome.
	}
}

function recoveryTiming(sample) {
	let phase;
	function end() {
		if (!phase) return;
		const now = performance.now();
		const cpu = process.cpuUsage(phase.cpu);
		const ticks = reapedTicks() - phase.ticks;
		console.error(
			`${phase.label} end atMs=${now.toFixed(1)} calls=${phase.calls}`,
			`syncMs=${phase.syncMs.toFixed(1)} parentCpuUs=${cpu.user + cpu.system}`,
			`reapedTicks=${Number.isSafeInteger(ticks) && ticks >= 0 ? ticks : "na"}`,
		);
		phase = undefined;
	}

	// One pair per contiguous review batch or native preflight. The synchronous
	// call includes startup and execution. Its return or throw is not a verdict.
	function measure(file, args, invoke) {
		const review =
			file === "kubectl" &&
			args[5] === "create" &&
			args[6] === "--raw" &&
			(args[7] === "/apis/authorization.k8s.io/v1/selfsubjectrulesreviews" ||
				args[7] === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews");
		if (!review) end();
		if (!review && file !== process.execPath) return invoke();
		if (!phase) {
			const label = `[recovery-timing] sample=${sample} ${review ? "reviews" : "preflight"}`;
			console.error(`${label} begin atMs=${performance.now().toFixed(1)}`);
			phase = {
				label,
				calls: 0,
				syncMs: 0,
				cpu: process.cpuUsage(),
				ticks: reapedTicks(),
			};
		}
		const start = performance.now();
		try {
			return invoke();
		} finally {
			phase.syncMs += performance.now() - start;
			phase.calls++;
			if (!review) end();
		}
	}
	return { measure, end };
}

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
		recoveryWindow,
		removeDirectory,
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
	const boundRevision = recoveryWindow ? 30 : 29;
	const recoveryDigest = recoveryWindow?.scope.imageDigest;
	const grant =
		recoveryWindow &&
		generateKeyPairSync("ed25519")
			.privateKey.export({ type: "pkcs8", format: "pem" })
			.toString();
	const boundHistory = `sh.helm.release.v1.${release}.v${boundRevision}`;
	const nextHistory = `sh.helm.release.v1.${release}.v${boundRevision + 1}`;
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
	if (recoveryWindow?.scope.imageTransport) {
		workerSpec.imagePullSecrets = [{ name: "fixture-installation-pull" }];
		if (recoveryWindow.mode === "mirror-worker-extra-pull")
			workerSpec.imagePullSecrets.push({ name: "fixture-foreign-pull" });
	}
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
	if (action === "qualify-codex" || recoveryWindow) {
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
				version: boundRevision,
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
		target:
			recoveryWindow?.mode === "target-drift"
				? { ...target, installationId: "different-installation" }
				: target,
		...(recoveryWindow && {
			recoveryQualification:
				recoveryWindow.mode === "mirror-scope-forged-reference"
					? {
							...recoveryWindow.scope,
							imageTransport: {
								...recoveryWindow.scope.imageTransport,
								imageReference:
									"registry.example.test/agent-runtime-codex:test",
							},
						}
					: recoveryWindow.scope,
			recoveryQualificationIntent: recoveryWindow.intent,
		}),
		app: publication,
		codex: publication,
		workerConfiguration: {
			name: configSecret,
			sha256: hash(workerConfiguration),
		},
		repair: {
			revision: boundRevision,
			...(helmHistoryRetained === null ? {} : { helmHistoryRetained }),
			releaseSha256: staleFingerprint ? codeDigest : hash(encoded),
			previousDigest: oldDigest,
			runtimeHostDigest: newDigest,
		},
	};
	const marker = "published-indexes";
	const platformMarker = "published-platform-indexes";
	const artifact = (name, sha = source) => `${name}-${sha}-1`;
	const rows = (names, sha = source) =>
		names
			.map((name) =>
				JSON.stringify({
					commitSha: sha,
					reference: `${ghcr}/${name}:release-${sha}`,
					digest: newDigest,
					indexDigest: newDigest,
					platformDigests: {
						"linux/amd64":
							name === "agent-runtime-codex"
								? sha === source
									? codeDigest
									: recoveryDigest
								: newDigest,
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
	if (recoveryWindow) {
		const prefix = `actions/runs/${recoveryPublication.run}`;
		responses[`${prefix}/attempts/1`] = {
			...responses["actions/runs/10/attempts/1"],
			id: Number(recoveryPublication.run),
			display_title: `workflow_dispatch | publish-images | main | ${recoveryPublication.source}`,
		};
		responses[`compare/${recoveryPublication.source}...${source}`] = {
			status: "ahead",
		};
		responses[`${prefix}/artifacts?per_page=100`] = [
			{
				artifacts: [
					{
						name: artifact(marker, recoveryPublication.source),
						size_in_bytes: 50,
					},
				],
			},
		];
	}
	const stdout = [];
	const stderr = [];
	const nativeDiagnostics = [];
	const writes = [];
	const patches = [];
	const secretReads = [];
	const qualificationRuns = [];
	const credentialEvents = [];
	const credentialFiles = ["grant-key", "service-token", "relay-key"];
	const observeFollowUp = recoveryWindow?.mode.startsWith("follow-up:");
	if (observeFollowUp) {
		// Observe completed writes without collecting the data passed to the filesystem.
		const actualWrite = fs.writeFileSync;
		fs.writeFileSync = (file, ...args) => {
			const result = actualWrite(file, ...args);
			if (
				typeof file === "string" &&
				dirname(dirname(dirname(file))) === directory &&
				basename(dirname(file)) === "qualification"
			) {
				const name = basename(file);
				if (credentialFiles.includes(name)) credentialEvents.push(name);
			}
			return result;
		};
		t.after(() => {
			fs.writeFileSync = actualWrite;
			syncBuiltinESMExports();
		});
		syncBuiltinESMExports();
	}
	let dryRunCompleted = false;
	let childCompleted = false;
	let candidateClaimWritten = false;
	let acknowledgedClaim;
	const admittedDryRuns = new Set();
	const runNative = (stage, file, args, options, denialProbe = false) => {
		try {
			return recoveryWindow.timing.measure(file, args, () =>
				execFileSync(file, args, {
					...options,
					encoding: "utf8",
					stdio: options.stdio ?? ["pipe", "pipe", "pipe"],
				}),
			);
		} catch (error) {
			// These deliberate dry-run denials prove the fixture's admission boundary.
			if (
				denialProbe &&
				error.status === 1 &&
				error.stderr?.trim() ===
					`Error from server (Forbidden): ${fixtureAdmissionDenial}`
			)
				throw error;
			nativeDiagnostics.push(nativeExit(stage, error));
			if (options.detached && error.code === "ETIMEDOUT" && error.pid > 0) {
				try {
					process.kill(-error.pid, "SIGKILL");
				} catch (cleanupError) {
					if (cleanupError.code !== "ESRCH")
						nativeDiagnostics.push(
							nativeExit("native preflight teardown", cleanupError),
						);
				}
			}
			throw error;
		}
	};
	const run = (file, args, options) => {
		if (file === process.execPath && recoveryWindow) {
			if (observeFollowUp) credentialEvents.push("preflight");
			recoveryWindow.childStarted = true;
			if (recoveryWindow.preflightFailure) {
				assert.ok(args[0].endsWith("/template-model-preflight.mjs"));
				assert.equal(args[2], "--codex-recovery-candidate");
				qualificationRuns.push(args[2]);
				const {
					missingJob,
					script: failureScript,
					timeout,
					stderr,
					stdout = "TEMPLATE_POD_READINESS_FAILED\n",
					status = 1,
				} = recoveryWindow.preflightFailure;
				if (missingJob) {
					// Let the real CLI redact the filesystem error before maintenance sees it.
					const missingPath = join(dirname(args[1]), privateMarker);
					try {
						return execFileSync(file, [args[0], missingPath, args[2]], {
							env: options.env,
							encoding: "utf8",
							stdio: ["ignore", "pipe", "pipe"],
						});
					} catch (error) {
						recoveryWindow.preflightExit = {
							status: error.status,
							stdout: error.stdout,
							stderr: error.stderr,
						};
						throw error;
					}
				}
				return execFileSync(
					process.execPath,
					[
						"-e",
						failureScript ??
							"process.stdout.write(process.argv[1]); process.stderr.write(process.argv[2]); process.exitCode = Number(process.argv[3])",
						stdout,
						stderr ?? "",
						String(status),
					],
					{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout },
				);
			}
			const nativeTemp = mkdtempSync(join(directory, "preflight-"));
			const runnerFault =
				[
					"malformed-runner-job",
					"runner-aborted-before-handoff",
					"runner-aborted-after-acceptance",
				].includes(recoveryWindow.mode) &&
				`data:text/javascript,${encodeURIComponent(`
				import fs from "node:fs/promises";
				import { basename } from "node:path";
				import { syncBuiltinESMExports } from "node:module";
				const mode = ${JSON.stringify(recoveryWindow.mode)};
				const runner = process.argv[1]?.endsWith("/template-model-preflight-runner.mts");
				if (runner && mode === "runner-aborted-before-handoff") process.kill(process.pid, "SIGTERM");
				const writeFile = fs.writeFile;
				fs.writeFile = async (path, data, options) => {
					const file = basename(path);
					await writeFile(path, mode === "malformed-runner-job" && file === "runner-job.json" ? "{synthetic private payload" : data, options);
					if (runner && mode === "runner-aborted-after-acceptance" && file === "in-flight.json") {
						process.kill(process.pid, "SIGTERM");
						await new Promise(() => {});
					}
				};
				syncBuiltinESMExports();
			`)}`;
			// Scaling the clock can exhaust a command between the loop guard and GET.
			// Advance one Pod cleanup window only once the native readback settles.
			const cleanupClock =
				cleanupScenarios[recoveryWindow.mode]?.expireAfterReadback &&
				`data:text/javascript,${encodeURIComponent(`
				import childProcess from "node:child_process";
				import { syncBuiltinESMExports } from "node:module";
				import { isDeepStrictEqual } from "node:util";
				if (process.argv[1]?.endsWith("/template-model-preflight.mjs")) {
					const pod = ${JSON.stringify(recoveryWindow.name)};
					const path = "/api/v1/namespaces/${namespace}/pods/" + pod;
					const exec = childProcess.execFileSync;
					let awaitingReadback = false;
					childProcess.execFileSync = (file, args, options) => {
						const matches = command => file === "kubectl" && isDeepStrictEqual(args.slice(-command.length), command);
						const readback = awaitingReadback && matches(["get", "pods", pod, "--ignore-not-found", "-o", "json"]);
						try {
							const result = exec(file, args, options);
							if (matches(["delete", "--raw", path, "-f", "-"])) awaitingReadback = true;
							return result;
						} finally {
							if (readback) {
								awaitingReadback = false;
								const now = performance.now.bind(performance);
								Object.defineProperty(performance, "now", { value: () => now() + 600_000 });
							}
						}
					};
					syncBuiltinESMExports();
				}
			`)}`;
			const preload = runnerFault || cleanupClock;
			try {
				const result = runNative("native template preflight", file, args, {
					...options,
					env: {
						...options.env,
						AGENT_INFRA_PREFLIGHT_PORT: String(recoveryWindow.forwardPort),
						KUBECACHEDIR: join(directory, "kube-cache"),
						PATH: process.env.PATH,
						TMPDIR: nativeTemp,
						...(preload && {
							NODE_OPTIONS: "--import=" + preload,
						}),
					},
					// Give the native 30s port-forward wait room for fixture setup and teardown.
					// The 60s test deadline and qualification expiry are separate bounds.
					timeout: cleanupScenarios[recoveryWindow.mode] ? 60_000 : 45_000,
					detached: true,
					killSignal: "SIGKILL",
				});
				childCompleted = true;
				return result;
			} finally {
				rmSync(nativeTemp, { force: true, recursive: true });
			}
		}
		if (file === process.execPath) {
			assert.ok(args[0].endsWith("/template-model-preflight.mjs"));
			qualificationRuns.push({
				timeout: options.timeout,
				podReadyTimeoutSeconds: JSON.parse(readFileSync(args[1], "utf8"))
					.podReadyTimeoutSeconds,
			});
			throw Object.assign(new Error(privateMarker), {
				status: 1,
				stderr: "TEMPLATE_POD_READINESS_FAILED\n",
			});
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
				rows(
					names,
					args[2] === recoveryPublication.run
						? recoveryPublication.source
						: source,
				),
			);
			return "";
		}
		const [verb, kind, name] = args.slice(5);
		assert.equal(file, "kubectl");
		if (recoveryWindow) {
			// Fake only the original published installation and GitHub provenance.
			// The scoped path and the actual child use the native client against loopback.
			const inheritedConfig = args[1] === "/dev/fd/3";
			if (inheritedConfig) {
				assert.equal(name, candidateReceiptName);
				assert(!existsSync(dirname(recoveryWindow.kubeconfig)));
				assert.equal(typeof options.stdio[3], "number");
			}
			if (!inheritedConfig && recoveryWindow.kubeconfig !== args[1]) {
				writeFileSync(
					args[1],
					JSON.stringify({
						apiVersion: "v1",
						kind: "Config",
						clusters: [
							{ name: "fixture", cluster: { server: recoveryWindow.url } },
						],
						contexts: [
							{
								name: "fixture",
								context: { cluster: "fixture", user: "fixture" },
							},
						],
						"current-context": "fixture",
						users: [{ name: "fixture", user: {} }],
					}),
				);
				recoveryWindow.kubeconfig = args[1];
			}
			if (
				verb === "auth" ||
				verb === "create" ||
				kind.startsWith("ValidatingAdmission") ||
				name === candidateReceiptName ||
				name === recoveryWindow.name
			) {
				let claimPatch;
				if (verb === "patch" && name === candidateReceiptName) {
					const patchPath = args[args.indexOf("--patch-file") + 1];
					let patchBytes;
					if (inheritedConfig) {
						assert.equal(patchPath, "/dev/fd/4");
						const fd = options.stdio[4];
						patchBytes = Buffer.alloc(fstatSync(fd).size);
						assert.equal(
							readSync(fd, patchBytes, 0, patchBytes.length, 0),
							patchBytes.length,
						);
					} else {
						patchBytes = readFileSync(patchPath);
					}
					const operations = JSON.parse(patchBytes);
					const write = operations.at(-1);
					const status = JSON.parse(
						Buffer.from(
							write.path === "/data"
								? write.value["receipt.json"]
								: write.value,
							"base64",
						),
					).status;
					if (status === "claimed") {
						candidateClaimWritten = true;
						claimPatch = operations;
						for (const key of credentialFiles)
							assert(!existsSync(join(dirname(args[1]), "qualification", key)));
					} else if (observeFollowUp && status === "passed") {
						credentialEvents.push("passed-patch");
					}
				}
				const nativeOptions = {
					...options,
					env: { ...process.env, KUBECACHEDIR: join(directory, "kube-cache") },
					timeout: 10_000,
				};
				const dryRun =
					verb === "create" && kind === "--raw" && name.endsWith("?dryRun=All");
				const positive = dryRun && !admittedDryRuns.has(name);
				const probe = dryRun && JSON.parse(options.input);
				if (
					positive &&
					recoveryWindow.mode === "dry-run-pod-denied" &&
					probe.kind === "Pod"
				) {
					probe.spec.nodeSelector.type = "ordinary";
					nativeOptions.input = JSON.stringify(probe);
				}
				const denialProbe =
					dryRun &&
					!positive &&
					!fixtureAdmits(
						readQualificationScope(recoveryWindow.scope),
						probe,
						true,
					);
				const result = runNative(
					positive ? "native positive dry-run" : "native scoped kubectl",
					file,
					args,
					nativeOptions,
					denialProbe,
				);
				if (observeFollowUp && claimPatch) acknowledgedClaim = claimPatch;
				if (positive) admittedDryRuns.add(name);
				if (
					verb === "get" &&
					name === candidateReceiptName &&
					candidateClaimWritten
				) {
					if (acknowledgedClaim) {
						const [uid, version, data, write] = acknowledgedClaim;
						const observed = JSON.parse(result);
						const key = write.path.slice("/data/".length);
						if (
							observed.metadata.uid === uid.value &&
							observed.metadata.resourceVersion !== version.value &&
							isDeepStrictEqual(observed.data, {
								...data.value,
								[key]: write.value,
							})
						)
							credentialEvents.push("claim-readback");
						acknowledgedClaim = undefined;
					}
					recoveryWindow.afterCandidateRead?.(childCompleted);
				}
				return result;
			}
		}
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
				kind: "Namespace",
				metadata:
					name === "kube-system"
						? { ...stamp, name, uid: target.clusterUid }
						: {
								...stamp,
								name: namespace,
								uid: target.namespaceUid,
								...(recoveryWindow?.mode === "terminating-namespace" && {
									deletionTimestamp: "2026-12-05T06:00:00Z",
								}),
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
		if (name === nextHistory) {
			assert(
				!recoveryWindow?.statusOperation,
				"qualification status touched the successor",
			);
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
				status: 1,
				stdout: privateMarker,
				stderr: "TEMPLATE_POD_READINESS_FAILED\n",
			});
		const qualification =
			qualificationWaitSeconds === undefined
				? {}
				: {
						[recoveryWindow ? "codex-recovery-job.json" : "codex-job.json"]:
							JSON.stringify({
								schemaVersion: 1,
								scope: "isolated-template-real-model",
								namespace,
								sourceCommit: recoveryWindow
									? recoveryPublication.source
									: source,
								templateId: "codex",
								driver: "codex",
								protocol: "openai-responses-v1",
								transport: "paseo-sdk-pod",
								operatorApprovalRef: "fixture-approval",
								imageReference: recoveryWindow
									? `${recoveryWindow.mode === "mirror-job-foreign-source" ? "registry.example.test" : ghcr}/agent-runtime-codex@${recoveryDigest}`
									: codex.get("agent-runtime-codex").source,
								imageDigest: recoveryDigest ?? codeDigest,
								modelId: recoveryWindow ? "fixture-model" : "fixture",
								modelOptionId: recoveryWindow ? "fixture-option" : "fixture",
								reasoningLevel: "high",
								configurationRevision: "fixture",
								runtimeConfigVersion: recoveryWindow
									? "fixture-config"
									: "fixture",
								approvedRelayOrigin: "https://relay.example.test",
								expectedResourceLimits: { cpu: "1", memory: "2Gi" },
								placement: {
									nodeSelector: {
										type: "virtual-kubelet",
										...(recoveryWindow && { "kubernetes.io/arch": "amd64" }),
									},
								},
								podReadyTimeoutSeconds: qualificationWaitSeconds,
								resourceProfileRef: "small",
								storageSize: "1Gi",
								storageClassName: "test-essd",
								modelEgress: [
									{ destination: { ip: "198.51.100.10" }, port: 443 },
								],
								dnsEgress: [{ ip: "198.51.100.53" }],
								validationContext: {
									...target,
									sourceCommit: recoveryWindow
										? recoveryPublication.source
										: source,
								},
							}),
						"grant-key":
							recoveryWindow?.mode === "expired-claim"
								? ""
								: (grant ?? "synthetic-key"),
						"service-token": recoveryWindow ? modelToken : "synthetic-token",
						"relay-key": recoveryWindow ? relayKey : "synthetic-relay",
					};
		const secrets = {
			"ack4405-maintenance": {
				data: seal({
					"maintenance.json": JSON.stringify(
						recoveryWindow?.statusOperation
							? { ...supply, recoveryQualification: undefined }
							: supply,
					),
					...(recoveryWindow?.statusOperation && {
						"codex-recovery-adoption.json": JSON.stringify({
							schemaVersion: 1,
							executorSource: source,
							candidateOperation: recoveryWindow.statusOperation,
							publicationId: "fixture-approved",
							capacity: { schemaVersion: 1 },
							pvc: { name: "original-pvc", uid: "fixture-pvc" },
						}),
					}),
					...qualification,
				}),
			},
			[configSecret]: {
				data: seal({ "configuration.mjs": workerConfiguration }),
			},
			[boundHistory]: {
				type: "helm.sh/release.v1",
				data: { release: encoded },
				metadata: {
					labels: {
						name: release,
						status: boundStatus,
						version: String(boundRevision),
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
		nativeDiagnostics,
		writes,
		patches,
		secretReads,
		qualificationRuns,
		credentialEvents,
		live,
		start: (selected = action) => {
			admittedDryRuns.clear();
			acknowledgedClaim = undefined;
			return runMaintenance(
				{
					GITHUB_REPOSITORY: repository,
					GITHUB_EVENT_NAME: "workflow_dispatch",
					GITHUB_REF: "refs/heads/main",
					GITHUB_REF_PROTECTED: "true",
					GITHUB_SHA: source,
					GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/maintain-ack-4405.yml@refs/heads/main`,
					ACK_4405_COMMAND: selected,
					KUBERNETES_OIDC_AUDIENCE: "fixture",
					RUNNER_TEMP: directory,
					...(recoveryWindow && {
						GITHUB_RUN_ID: recoveryWindow.run ?? "10101",
						GITHUB_RUN_ATTEMPT: recoveryWindow.attempt ?? "1",
						GITHUB_REPOSITORY_OWNER_ID: "10",
						GITHUB_REPOSITORY_ID: "20",
					}),
				},
				{
					stdout: (value) => stdout.push(value),
					stderr: (value) => stderr.push(value),
				},
				{ run, caExists: () => true, removeDirectory },
			);
		},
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
	for (const action of ["repair-runtime-host", "qualify-codex-recovery"]) {
		const fixture = maintenanceFixture(t, { action, childError: true });
		assert.equal(await fixture.start(), 1);
		assert.deepEqual(fixture.stdout, []);
		assert.deepEqual(fixture.stderr, [
			action === "qualify-codex-recovery"
				? "ACK_4405_QUALIFICATION_FAILED stage=input-preparation code=CHILD_EXIT"
				: "ACK_4405_MAINTENANCE_FAILED",
		]);
		assert.deepEqual(fixture.qualificationRuns, []);
		assert.deepEqual(fixture.writes, []);
	}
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

test("the maintenance fixture skips occupied IPv4 ports and releases its reservation", async (t) => {
	const occupied = await reserveFixtureForwardPort();
	t.after(() => new Promise((resolve) => occupied.close(resolve)));
	const preferred = occupied.address().port;

	const reservation = await reserveFixtureForwardPort(preferred);
	t.after(() => {
		if (reservation.listening)
			return new Promise((resolve) => reservation.close(resolve));
	});
	const selected = reservation.address().port;
	assert.notEqual(selected, preferred);
	assert(occupied.listening);
	await new Promise((resolve) => reservation.close(resolve));

	const forwarded = createServer();
	t.after(() => new Promise((resolve) => forwarded.close(resolve)));
	forwarded.listen(selected, "127.0.0.1");
	await once(forwarded, "listening");
});

async function resetFixturePortForward(
	port,
	name,
	signal,
	expectedStatus = 101,
) {
	const socket = createConnection(port, "127.0.0.1");
	try {
		await once(socket, "connect", { signal });
		socket.write(
			[
				`POST /api/v1/namespaces/${namespace}/pods/${name}/portforward HTTP/1.1`,
				"Host: 127.0.0.1",
				"Connection: Upgrade",
				"Upgrade: SPDY/3.1",
				"X-Stream-Protocol-Version: portforward.k8s.io",
				"",
				"",
			].join("\r\n"),
		);
		const [response] = await once(socket, "data", { signal });
		assert.equal(Number(response.toString().split(" ", 3)[1]), expectedStatus);
		if (!socket.destroyed) socket.resetAndDestroy();
	} finally {
		socket.destroy();
	}
}

function portForwardFailureReceipt(facts, authorizedResetRequests) {
	const authorizedUpgradeRequests = Array.isArray(facts.calls)
		? facts.calls.filter((call) => call?.resource === "pods/portforward").length
		: undefined;
	const rejection = facts.portForwardRejection;
	return `synthetic port-forward receipt: ${JSON.stringify({
		authorizedResetRequests,
		authorizedNativeUpgradeRequests:
			authorizedUpgradeRequests === undefined ||
			authorizedUpgradeRequests < authorizedResetRequests
				? "unknown"
				: authorizedUpgradeRequests - authorizedResetRequests,
		// The snapshot does not count health requests to the synthetic RuntimeHost.
		healthProbes: "unknown",
		fixtureRejection:
			rejection === 403 || rejection === 503 ? rejection : "unknown",
	})}`;
}

const extraQualificationPermissions = [
	"extra-permission",
	"extra-serviceaccount-get",
	"extra-serviceaccount-list-watch",
];
const intentFailures = {
	"intent-missing": "CANDIDATE_OPERATION_EXISTS",
	"intent-adoption-exists": "CANDIDATE_OPERATION_EXISTS",
	"intent-already-passed": "CANDIDATE_INTENT_INVALID",
	"intent-old-run": "CANDIDATE_INTENT_INVALID",
	"intent-rerun": "CANDIDATE_INTENT_INVALID",
	"intent-wrong-uid": "CANDIDATE_SLOT_CHANGED",
	"intent-wrong-scope": "CANDIDATE_INTENT_INVALID",
	"intent-extra-permission": "QUALIFICATION_PERMISSION_UNVERIFIED",
	"intent-original-drift": "CANDIDATE_DELIVERY_UNCONFIRMED",
	"intent-cas-conflict": "CANDIDATE_DELIVERY_UNCONFIRMED",
	"intent-lost-response": "CANDIDATE_DELIVERY_UNCONFIRMED",
	"intent-pass-lost-response": "CANDIDATE_DELIVERY_UNCONFIRMED",
	"intent-unconfirmed": "CANDIDATE_DELIVERY_UNCONFIRMED",
	"intent-readback-mismatch": "CANDIDATE_DELIVERY_UNCONFIRMED",
	"intent-predecessor-mismatch": "CANDIDATE_INTENT_INVALID",
	"intent-expired": "QUALIFICATION_WINDOW_EXPIRED",
};
const cleanupScenarios = {
	"cleanup-delayed": { passed: true },
	"cleanup-initial-read-transient": {
		primary: "stage=runtime-submit code=PORT_FORWARD_FAILED",
		removed: true,
	},
	"cleanup-readback-transient": { passed: true },
	"cleanup-delete-unknown": { passed: true },
	"cleanup-outer-maintenance-directory": {
		resource: "MaintenanceDirectory",
		step: "remove",
		code: "PREFLIGHT_PRIVATE_CLEANUP_FAILED",
		removed: true,
	},
	"cleanup-material-directory": {
		resource: "MaintenanceDirectory",
		step: "remove",
		code: "PREFLIGHT_PRIVATE_CLEANUP_FAILED",
		removed: true,
	},
	"cleanup-still-present": {
		step: "absence-timeout",
		expireAfterReadback: true,
	},
	"cleanup-readback-denied": {
		step: "readback-unconfirmed",
		expireAfterReadback: true,
	},
	"cleanup-readiness-owner-drift": {
		step: "identity-drift",
		primary: "stage=pod-startup code=TEMPLATE_POD_READINESS_FAILED",
	},
	"cleanup-create-unknown": {
		step: "create-unconfirmed",
		primary: "stage=pod-startup code=CHILD_EXIT",
	},
};
const impossibleCleanupRecord =
	"ACK_4405_QUALIFICATION_FAILED stage=cleanup code=PREFLIGHT_CLEANUP_FAILED cleanup=Pod:absence-timeout,Secret:delete-unconfirmed\n";

test("qualification decoder rejects noncanonical cleanup records and preserves legacy records", () => {
	assert.equal(readQualificationFailure(1, impossibleCleanupRecord), undefined);
	const reachable =
		"ACK_4405_QUALIFICATION_FAILED stage=cleanup code=PREFLIGHT_CLEANUP_FAILED cleanup=Pod:ledger-write,Secret:delete-unconfirmed\n";
	assert.deepEqual(
		readQualificationFailure(1, reachable)?.cleanup,
		new Map([
			["Pod", "ledger-write"],
			["Secret", "delete-unconfirmed"],
		]),
	);
	const primary =
		"ACK_4405_QUALIFICATION_FAILED stage=pod-startup code=TEMPLATE_POD_READINESS_FAILED";
	for (const suffix of [
		" cleanup=ConfigMap:absence-timeout",
		" cleanup=Pod:delete",
		" cleanup=Secret:remove",
		" cleanup=Pod:initial-read,Pod:initial-read",
		" cleanup=Secret:initial-read,Pod:initial-read",
		" cleanup=MaintenanceDirectory:remove",
		" cleanup=Pod:initial-read synthetic private detail",
		"\nACK_4405_QUALIFICATION_FAILED stage=cleanup code=PREFLIGHT_CLEANUP_FAILED",
		" cleanup=" + "Pod:initial-read,".repeat(30),
	])
		assert.equal(
			readQualificationFailure(1, primary + suffix + "\n"),
			undefined,
		);
	assert.equal(
		readQualificationFailure(
			1,
			"ACK_4405_QUALIFICATION_FAILED stage=cleanup code=UNKNOWN cleanup=Pod:initial-read\n",
		),
		undefined,
	);
	assert.deepEqual(readQualificationFailure(1, primary + "\n"), {
		stage: "pod-startup",
		code: "TEMPLATE_POD_READINESS_FAILED",
	});
	assert.deepEqual(
		readQualificationFailure(
			1,
			primary + " cleanup=Pod:ledger-write,PrivateDirectory:remove\n",
		),
		{
			stage: "pod-startup",
			code: "TEMPLATE_POD_READINESS_FAILED",
			cleanup: new Map([
				["Pod", "ledger-write"],
				["PrivateDirectory", "remove"],
			]),
		},
	);
});

const preflightFailures = {
	"preflight-cleanup-impossible-combination": {
		stderr: impossibleCleanupRecord,
	},
	"preflight-cleanup-invalid-combination": {
		stderr:
			"ACK_4405_QUALIFICATION_FAILED stage=cleanup code=PREFLIGHT_CLEANUP_FAILED cleanup=Secret:remove\n",
	},
	"preflight-failure-and-maintenance-directory": {
		stderr:
			"ACK_4405_QUALIFICATION_FAILED stage=pod-startup code=TEMPLATE_POD_READINESS_FAILED cleanup=Pod:identity-drift\n",
		expected:
			"ACK_4405_QUALIFICATION_FAILED stage=pod-startup code=TEMPLATE_POD_READINESS_FAILED cleanup=Pod:identity-drift,MaintenanceDirectory:remove",
	},
	"preflight-readiness": {
		stderr: "TEMPLATE_POD_READINESS_FAILED\n",
		expected: "TEMPLATE_POD_READINESS_FAILED",
	},
	"preflight-measurement": {
		stderr: "CAPACITY_MEASUREMENT_INVALID\n",
		expected: "CAPACITY_MEASUREMENT_INVALID",
	},
	"preflight-runner-failure": {
		stderr:
			JSON.stringify({
				status: "failed",
				code: "TEMPLATE_REAL_MODEL_PREFLIGHT_FAILED",
				stage: "actual-runtime-submit",
				lastHttpStatus: 503,
				lastProtocolCode: "RUNTIME_EXECUTION_FAILED",
				errorName: "Error",
			}) + "\nTEMPLATE_PREFLIGHT_FAILED\n",
	},
	"preflight-cleanup": {
		stderr: "PREFLIGHT_CLEANUP_FAILED\n",
		expected: "PREFLIGHT_CLEANUP_FAILED",
	},
	"preflight-unknown": { stderr: "UNRECOGNIZED_UPPERCASE_CODE\n" },
	"preflight-oversized": { stderr: "A".repeat(4096) + "\n" },
	"preflight-ambiguous": {
		stderr: "TEMPLATE_POD_READINESS_FAILED\nPREFLIGHT_CLEANUP_FAILED\n",
	},
	"preflight-mixed": {
		stderr: `TEMPLATE_POD_READINESS_FAILED\nAuthorization: Bearer ${privateMarker}\n/private/fixture/kubeconfig\n{"response":"synthetic upstream body"}\n`,
	},
	"preflight-stdout-only": { stderr: "" },
	"preflight-fallback-private": {
		stderr: `ACK_TEMPLATE_PREFLIGHT_FAILED\n/private/fixture/${privateMarker}\n`,
	},
	"preflight-fallback-json": {
		stderr: '{"status":"failed"}\nACK_TEMPLATE_PREFLIGHT_FAILED\n',
	},
	"preflight-fallback-multiple-codes": {
		stderr: "ACK_TEMPLATE_PREFLIGHT_FAILED\nTEMPLATE_PREFLIGHT_FAILED\n",
	},
	"preflight-fallback-stdout-only": {
		stdout: "ACK_TEMPLATE_PREFLIGHT_FAILED\n",
		stderr: "",
	},
	"preflight-fallback-abnormal-exit": {
		stderr:
			"ACK_4405_QUALIFICATION_FAILED stage=terminal-evidence code=SYNTAX_ERROR\n",
		status: 2,
	},
	"preflight-aborted": {
		script: "process.kill(process.pid, 'SIGTERM')",
		expected:
			"ACK_4405_QUALIFICATION_FAILED stage=preflight-unknown code=ABORTED",
	},
	"preflight-timeout": {
		script: "setInterval(() => {}, 1000)",
		timeout: 50,
		expected:
			"ACK_4405_QUALIFICATION_FAILED stage=preflight-unknown code=TIMEOUT",
	},
	"preflight-success-without-evidence": {
		status: 0,
		expected:
			"ACK_4405_QUALIFICATION_FAILED stage=terminal-evidence code=NOT_FOUND",
	},
	"preflight-unknown-stage": {
		stderr:
			"ACK_4405_QUALIFICATION_FAILED stage=pretend-phase code=SYNTAX_ERROR\n",
	},
	"preflight-unknown-category": {
		stderr:
			"ACK_4405_QUALIFICATION_FAILED stage=terminal-evidence code=SYNTHETIC_PRIVATE_CODE\n",
	},
	"follow-up:intent-preflight-fallback": {
		missingJob: true,
		expected:
			"ACK_4405_QUALIFICATION_FAILED stage=input-preparation code=NOT_FOUND",
	},
};
describe("protected recovery qualification", () => {
	let sample = 0;
	for (const mode of [
		...Object.keys(preflightFailures),
		...Object.keys(cleanupScenarios),
		"named-success",
		"foreign-resource",
		"foreign-resource-forward-failed",
		"forward-failed",
		"malformed-runtime-events",
		"malformed-runner-job",
		"runner-aborted-before-handoff",
		"runner-aborted-after-acceptance",
		"claim-changed",
		"occupied",
		"name-collision",
		"wrong-guard-owner",
		"terminating-namespace",
		"target-drift",
		...extraQualificationPermissions,
		"dry-run-pod-drift",
		"dry-run-pod-denied",
		"expired-claim",
		"expired-publication",
		"intent-success",
		...Object.keys(intentFailures).filter(
			(mode) =>
				!["intent-readback-mismatch", "intent-predecessor-mismatch"].includes(
					mode,
				),
		),
		...[
			"intent-success",
			"intent-cas-conflict",
			"intent-lost-response",
			"intent-pass-lost-response",
			"intent-readback-mismatch",
			"intent-predecessor-mismatch",
		].map((mode) => `follow-up:${mode}`),
	]) {
		test(
			`protected maintenance uses one scoped recovery claim with native clients: ${mode}`,
			{
				timeout: cleanupScenarios[mode] ? 75_000 : 60_000,
			},
			(t) => exerciseRecoveryQualification(t, mode),
		);
	}

	test("protected maintenance advances from a failed fourth qualification to the approved fifth", async (t) => {
		let fourth;
		await t.test(
			"the fourth claim stays unknown after preflight fails",
			{ timeout: 60_000 },
			async (t) => {
				fourth = await exerciseRecoveryQualification(
					t,
					"follow-up:intent-preflight-fallback",
					{ later: true },
				);
			},
		);
		if (fourth === undefined) return;
		await t.test(
			"the fifth claim passes and leaves all four earlier records intact",
			{ timeout: 60_000 },
			(t) =>
				exerciseRecoveryQualification(t, "follow-up:intent-success", {
					later: true,
					fourth,
				}),
		);
	});

	test(
		"protected maintenance retains an expired fourth pass and completes a new qualification",
		{ timeout: 60_000 },
		(t) =>
			exerciseRecoveryQualification(t, "follow-up:intent-success", {
				later: true,
				expiredFourth: true,
			}),
	);

	test(
		"protected maintenance appends a fixed-mirror qualification after GHCR history",
		{ timeout: 60_000 },
		(t) =>
			exerciseRecoveryQualification(t, "follow-up:intent-success", {
				later: true,
				mirror: true,
			}),
	);

	const mirrorFailures = {
		"mirror-worker-extra-pull": [
			"QUALIFICATION_PULL_REFERENCE_MISMATCH",
			false,
			0,
		],
		"mirror-job-foreign-source": ["PREFLIGHT_JOB_BINDING_INVALID", false, 0],
		"mirror-scope-forged-reference": ["QUALIFICATION_SCOPE_INVALID", false, 0],
		"mirror-dry-run-extra-pull": ["QUALIFICATION_GUARD_UNVERIFIED", false, 0],
		"mirror-startup-image-drift": ["QUALIFICATION_POD_IMAGE_MISMATCH", true, 0],
		"mirror-startup-status-image-drift": [
			"QUALIFICATION_POD_IMAGE_MISMATCH",
			true,
			0,
		],
		"mirror-terminal-pull-drift": ["QUALIFICATION_POD_IMAGE_MISMATCH", true, 1],
		"mirror-terminal-status-image-drift": [
			"QUALIFICATION_POD_IMAGE_MISMATCH",
			true,
			1,
		],
	};
	for (const mode of Object.keys(mirrorFailures)) {
		test(
			`protected maintenance fails closed for fixed-mirror qualification: ${mode}`,
			{ timeout: 60_000 },
			(t) => exerciseRecoveryQualification(t, mode, { mirror: true }),
		);
	}

	for (const mode of [
		"intent-cas-conflict",
		"intent-lost-response",
		"intent-readback-mismatch",
		"intent-predecessor-mismatch",
	]) {
		test(
			`protected maintenance checks the fourth claim before handing off credentials: ${mode}`,
			{
				timeout: 60_000,
			},
			(t) =>
				exerciseRecoveryQualification(t, `follow-up:${mode}`, { later: true }),
		);
	}

	async function exerciseRecoveryQualification(
		t,
		mode,
		{ later = false, fourth, expiredFourth = false, mirror = false } = {},
	) {
		const timing = recoveryTiming(++sample);
		if (
			spawnSync("kubectl", ["version", "--client"], { stdio: "ignore" })
				.status !== 0
		) {
			t.skip("kubectl is unavailable");
			return;
		}
		const owner =
			fourth || expiredFourth
				? "61a78c1d-5200-456f-9fc4-27f5bf815a8c"
				: "93a7edb2-f14a-488a-a214-a775c5dd2888";
		const run = fourth || expiredFourth ? "10102" : "10101";
		const scope = {
			schemaVersion: 1,
			owner,
			architecture: "linux/amd64",
			actor:
				"github:repo:AgoraIO-Extensions@10/agent-infra@20:environment:ack-4405-maintenance",
			target: {
				namespace,
				namespaceUid: "11111111-1111-4111-8111-111111111111",
				installationId: "22222222-2222-4222-8222-222222222222",
				clusterUid: "33333333-3333-4333-8333-333333333333",
				sourceCommit: recoveryPublication.source,
			},
			imageDigest: "sha256:" + "d".repeat(64),
			receiptUid: "581d789e-7dd0-4d7b-91ba-b4aa852ea01f",
			expiresAt: Date.now() + 60_000,
			...(mirror && {
				imageTransport: {
					kind: "isolated-mirror",
					pullSecretName: "fixture-installation-pull",
				},
			}),
		};
		const followUp = mode.startsWith("follow-up:");
		const apiMode = followUp ? mode.slice("follow-up:".length) : mode;
		const originalReceipt = apiMode.startsWith("intent-")
			? Buffer.from(
					JSON.stringify({
						schemaVersion: 1,
						status: mode === "intent-already-passed" ? "passed" : "claimed",
						...(mode === "intent-already-passed" && {
							validUntil: scope.expiresAt,
							architecture: scope.architecture,
						}),
						binding: {
							target: readQualificationScope(scope).approved.target,
							imageReference: codex
								.get("agent-runtime-codex")
								.source.replace(
									/@sha256:[a-f0-9]{64}$/u,
									"@" + scope.imageDigest,
								),
							imageDigest: scope.imageDigest,
							activeImage: codex.get("agent-runtime-codex").source,
							operation: { run: "10001", attempt: "1" },
							qualificationScope: {
								owner: "fd161c3a-6bfa-4967-aa18-7f176bc503e0",
								sha256: "7".repeat(64),
							},
						},
					}),
				).toString("base64")
			: undefined;
		const hashEncoded = (encoded) =>
			createHash("sha256").update(encoded).digest("hex");
		const previousIntent = followUp
			? (() => {
					const previous = JSON.parse(Buffer.from(originalReceipt, "base64"));
					previous.binding.operation = { run: "10002", attempt: "1" };
					const scopeOwner = "8da8f0e0-49de-45a5-9a4c-3ed73a1ee236";
					const scopeSha256 = "8".repeat(64);
					previous.binding.qualificationScope = {
						owner: scopeOwner,
						sha256: scopeSha256,
					};
					previous.binding.intent = {
						schemaVersion: 1,
						originalOperation: "10001/1",
						originalReceiptSha256: hashEncoded(originalReceipt),
						receiptUid: scope.receiptUid,
						scopeOwner,
						scopeSha256,
					};
					return Buffer.from(JSON.stringify(previous) + "\n").toString(
						"base64",
					);
				})()
			: undefined;
		const third = later
			? (() => {
					const previous = JSON.parse(Buffer.from(previousIntent, "base64"));
					previous.binding.operation = { run: "10003", attempt: "1" };
					const scopeOwner = "c0d91f83-9f27-4a19-8191-ae73c60ddba0";
					const scopeSha256 = "9".repeat(64);
					previous.binding.qualificationScope = {
						owner: scopeOwner,
						sha256: scopeSha256,
					};
					previous.binding.intent = {
						...previous.binding.intent,
						schemaVersion: 2,
						scopeOwner,
						scopeSha256,
						previousIntentOperation: "10002/1",
						previousIntentSha256: hashEncoded(previousIntent),
					};
					return Buffer.from(JSON.stringify(previous) + "\n").toString(
						"base64",
					);
				})()
			: undefined;
		const historicalValidUntil = Date.now() - 60_000;
		if (expiredFourth) {
			const receipt = JSON.parse(Buffer.from(third, "base64"));
			const scopeOwner = "b654013c-495a-4598-a671-2d6b18f6f3af";
			const scopeSha256 = "5".repeat(64);
			receipt.binding = {
				...receipt.binding,
				operation: { run: "10101", attempt: "1" },
				qualificationScope: { owner: scopeOwner, sha256: scopeSha256 },
				intent: {
					...receipt.binding.intent,
					scopeOwner,
					scopeSha256,
					previousIntentOperation: "10003/1",
					previousIntentSha256: hashEncoded(third),
				},
			};
			fourth = Buffer.from(
				JSON.stringify({
					...receipt,
					status: "passed",
					architecture: "linux/amd64",
					validUntil: historicalValidUntil,
					files: [
						JSON.stringify({
							validUntil: historicalValidUntil,
							imageDigest: scope.imageDigest,
							sourceCommit: scope.target.sourceCommit,
						}),
						"historical-preflight",
						"historical-capacity",
					].map((bytes) => ({
						bytes: Buffer.from(bytes).toString("base64"),
						sha256: hashEncoded(bytes),
					})),
				}),
			).toString("base64");
		}
		const additionalHistory = {
			...(third && { "recovery-follow-up.json": third }),
			...(fourth && { "recovery-intent.4.json": fourth }),
			...(expiredFourth && {
				[recoveryAdoptionPreparationKey("10101/1")]: Buffer.from(
					JSON.stringify({
						schemaVersion: 1,
						operation: "10101/1",
						validUntil: historicalValidUntil,
						receiptUid: scope.receiptUid,
						receiptSha256: hashEncoded(fourth),
						validation: "YWJj",
						validationRef: `template-${"a".repeat(64)}`,
						valuesSha256: "b".repeat(64),
						configurationSecrets: {
							api: "fixture-api-config",
							worker: "fixture-worker-config",
						},
					}),
				).toString("base64"),
			}),
		};
		const predecessor = fourth ?? third ?? previousIntent;
		const predecessorOperation = fourth
			? "10101/1"
			: later
				? "10003/1"
				: "10002/1";

		const child = spawn(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
			import { readQualificationScope } from "./deploy/ack/isolated-recovery-qualification.ts";
			import { apiFixture } from "./tests/support/ack-recovery-qualification-api.mjs";
			const cleanup = [];
			try {
				const ports = await apiFixture({ after(close) { cleanup.unshift(close); } }, readQualificationScope(JSON.parse(process.argv[1])), process.argv[3], process.argv[2], process.argv[4], process.argv[5], JSON.parse(process.argv[6] ?? "{}"));
				console.log(JSON.stringify(ports));
			} catch (error) {
				const code = error?.message === "FIXTURE_FROZEN_RUNTIME_SOURCE_UNAVAILABLE"
					? error.message : "FIXTURE_SYNTHETIC_API_START_FAILED";
				process.stderr.write(code + "\\n");
				process.exitCode = 1;
				for (const close of cleanup) close();
			}
		`,
				JSON.stringify(scope),
				codex.get("agent-runtime-codex").source,
				apiMode,
				...(originalReceipt ? [originalReceipt] : []),
				...(previousIntent
					? [previousIntent, JSON.stringify(additionalHistory)]
					: []),
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		const closed = new Promise((resolve) =>
			child.once("close", (status, signal) => resolve({ status, signal })),
		);
		t.after(async () => {
			child.kill("SIGKILL");
			await closed;
		});
		let startupError;
		createInterface({ input: child.stderr }).on("line", (value) => {
			if (nativeFixtureErrors.has(value)) startupError = value;
		});
		const ready = createInterface({ input: child.stdout });
		const { port, forwardPort } = await Promise.race([
			once(ready, "line", { signal: t.signal }).then(([line]) =>
				JSON.parse(line),
			),
			closed.then((exit) =>
				assert.fail(
					nativeExit("synthetic API startup", {
						...exit,
						stderr: startupError,
					}),
				),
			),
			once(child, "error").then(([error]) => {
				throw error;
			}),
		]).catch((error) => {
			if (error instanceof assert.AssertionError) throw error;
			assert.fail(nativeExit("synthetic API startup", error));
		});
		assert(
			[port, forwardPort].every(
				(value) => Number.isSafeInteger(value) && value > 0,
			),
			"synthetic API startup: invalid ports",
		);
		const actualNow = Date.now.bind(Date);
		let clock;
		if (
			["expired-claim", "expired-publication", "intent-expired"].includes(mode)
		)
			t.mock.method(Date, "now", () => clock ?? actualNow());
		const preflightFailure = preflightFailures[mode];
		const recoveryWindow = {
			timing,
			forwardPort,
			scope,
			mode,
			preflightFailure,
			run: mode === "intent-old-run" || mode === "intent-rerun" ? "10001" : run,
			attempt: mode === "intent-rerun" ? "2" : undefined,
			intent:
				originalReceipt && mode !== "intent-missing"
					? {
							schemaVersion: followUp ? 2 : 1,
							originalOperation: "10001/1",
							originalReceiptSha256: createHash("sha256")
								.update(originalReceipt)
								.digest("hex"),
							receiptUid: scope.receiptUid,
							scopeOwner: owner,
							scopeSha256:
								mode === "intent-wrong-scope"
									? "0".repeat(64)
									: readQualificationScope(scope).binding.sha256,
							...(followUp && {
								previousIntentOperation: predecessorOperation,
								previousIntentSha256: hashEncoded(
									apiMode === "intent-predecessor-mismatch"
										? predecessor + "="
										: predecessor,
								),
							}),
						}
					: undefined,
			afterCandidateRead: (childCompleted) => {
				if (
					(["expired-claim", "intent-expired"].includes(mode) &&
						!childCompleted) ||
					(mode === "expired-publication" && childCompleted)
				)
					clock = scope.expiresAt;
			},
			name: `ack-preflight-codex-${owner.slice(0, 8)}`,
			url: `http://127.0.0.1:${port}`,
		};
		const fixture = maintenanceFixture(t, {
			action: "qualify-codex-recovery",
			qualificationWaitSeconds: 60,
			liveDigest: newDigest,
			recoveryWindow,
			removeDirectory: (path, options) => {
				if (
					(mode === "cleanup-material-directory" &&
						basename(path) === "qualification") ||
					((mode === "preflight-failure-and-maintenance-directory" ||
						mode === "cleanup-outer-maintenance-directory") &&
						basename(path).startsWith("ack-4405-"))
				)
					throw new Error(privateMarker);
				rmSync(path, options);
			},
		});
		if (mode === "named-success") {
			await resetFixturePortForward(port, recoveryWindow.name, t.signal);
			await resetFixturePortForward(port, "unapproved-pod", t.signal, 403);
			const competitor = createServer();
			t.after(() => {
				if (competitor.listening)
					return new Promise((resolve) => competitor.close(resolve));
			});
			const listening = once(competitor, "listening", { signal: t.signal });
			competitor.listen(recoveryWindow.forwardPort, "127.0.0.1");
			await assert.rejects(
				listening,
				{ code: "EADDRINUSE" },
				"resetting a synthetic upgrade before the Pod exists must leave the native port reserved",
			);
		}
		const result = await fixture.start();
		// A denied review may be the last native call.
		timing.end();
		const snapshot = async () => {
			try {
				const response = await fetch(recoveryWindow.url + "/_fixture", {
					signal: t.signal,
				});
				return await response.json();
			} catch (error) {
				assert.fail(
					[
						...fixture.nativeDiagnostics,
						nativeExit("synthetic API snapshot", {
							status: child.exitCode,
							signal: child.signalCode,
							code: error.cause?.code ?? error.code,
						}),
					].join("\n"),
				);
			}
		};
		const facts = await snapshot();
		if (mirrorFailures[mode]) {
			const [code, claimed, submits] = mirrorFailures[mode];
			const logs = [...fixture.nativeDiagnostics, ...fixture.stderr].join("\n");
			assert.equal(result, 1, logs);
			assert.match(logs, new RegExp(code, "u"));
			assert.deepEqual(fixture.stdout, []);
			assert.equal(facts.submitCount, submits);
			assert.equal(facts.receiptStatus, claimed ? "claimed" : null);
			assert.equal(Boolean(recoveryWindow.childStarted), claimed);
			assert.deepEqual(
				facts.writes.map(([verb]) => verb),
				claimed
					? ["patch", ...Array(5).fill("create"), ...Array(5).fill("delete")]
					: [],
			);
			assert.deepEqual(facts.remainingKinds, []);
			assert.ok(!fixture.secretReads.includes("fixture-installation-pull"));
			return;
		}
		if (preflightFailure) {
			if (preflightFailure.missingJob) {
				assert.deepEqual(
					recoveryWindow.preflightExit,
					{ status: 1, stdout: "", stderr: preflightFailure.expected + "\n" },
					[...fixture.nativeDiagnostics, ...fixture.stderr].join("\n"),
				);
			}
			assert.equal(result, 1);
			assert.deepEqual(fixture.stdout, []);
			assert.deepEqual(fixture.qualificationRuns, [
				"--codex-recovery-candidate",
			]);
			assert.equal(facts.receiptStatus, "claimed");
			assert.equal(facts.submitCount, 0);
			assert.deepEqual(
				facts.writes.map(([verb]) => verb),
				["patch"],
			);
			assert.deepEqual(fixture.stderr, [
				preflightFailure.expected ??
					"ACK_4405_QUALIFICATION_FAILED stage=preflight-unknown code=CHILD_EXIT",
			]);
			if (!originalReceipt) return;
		}
		const cleanup = cleanupScenarios[mode];
		if (cleanup) {
			const first =
				cleanup.primary ??
				"stage=cleanup code=" + (cleanup.code ?? "PREFLIGHT_CLEANUP_FAILED");
			const suffix = cleanup.step
				? " cleanup=" + (cleanup.resource ?? "Pod") + ":" + cleanup.step
				: "";
			assert.deepEqual(
				fixture.stderr,
				cleanup.passed
					? []
					: ["ACK_4405_QUALIFICATION_FAILED " + first + suffix],
			);
			assert.equal(result, cleanup.passed ? 0 : 1);
			assert.equal(facts.receiptStatus, cleanup.passed ? "passed" : "claimed");
			assert.equal(facts.submitCount, cleanup.primary ? 0 : 1);
			if (mode === "cleanup-initial-read-transient")
				assert.equal(facts.deniedInitialRead, true);
			assert.equal(fixture.stdout.length, cleanup.passed ? 1 : 0);
			assert.deepEqual(
				facts.writes
					.filter(([verb]) => verb === "create")
					.map(([, resource]) => resource),
				[
					"secrets",
					"serviceaccounts",
					"networkpolicies",
					"persistentvolumeclaims",
					"pods",
				],
			);
			const podDelete = facts.calls.findIndex(
				({ verb, resource }) => verb === "delete" && resource === "pods",
			);
			assert.equal(
				facts.calls.filter(
					({ verb, resource }) => verb === "delete" && resource === "pods",
				).length,
				cleanup.primary && !cleanup.removed ? 0 : 1,
			);
			assert.equal(
				facts.writes.filter(
					([verb, resource]) => verb === "delete" && resource !== "pods",
				).length,
				cleanup.passed || cleanup.removed ? 4 : 0,
			);
			assert.equal(
				facts.remainingKinds.length,
				cleanup.passed || cleanup.removed ? 0 : 5,
			);
			if (podDelete >= 0) {
				const calls = facts.calls.slice(podDelete + 1);
				assert(!calls.some(({ verb }) => verb === "list" || verb === "watch"));
				assert(
					calls.filter(
						({ verb, resource, name }) =>
							verb === "get" &&
							resource === "pods" &&
							name === recoveryWindow.name,
					).length >=
						(mode === "cleanup-delayed"
							? 3
							: mode === "cleanup-readback-transient"
								? 2
								: 1),
				);
				assert.equal(calls[0].verb, "get");
				assert.equal(calls[0].resource, "pods");
				if (cleanup.expireAfterReadback)
					assert.equal(
						calls.filter(({ resource }) => resource === "pods").length,
						1,
					);
			}
			if (mode === "cleanup-outer-maintenance-directory") {
				assert.equal(
					facts.writes.filter(([verb]) => verb === "patch").length,
					1,
				);
				assert.equal(await fixture.start(), 1);
				assert.match(
					fixture.stderr.at(-1),
					/ACK_4405_CANDIDATE_OPERATION_EXISTS/u,
				);
				const repeated = await snapshot();
				assert.deepEqual(repeated.writes, facts.writes);
				assert.equal(repeated.submitCount, 1);
			}
			return;
		}
		const expectedResult = mode === "named-success" ? 0 : 1;
		const logs = [
			...([403, 503].includes(facts.portForwardRejection)
				? [
						`synthetic port-forward upgrade: status=${facts.portForwardRejection}`,
					]
				: []),
			...(["EADDRINUSE", "bound", "unknown"].includes(
				facts.portForwardFallbackProbe,
			)
				? [
						"synthetic port-forward GET rejected: status=400 reservation probe=" +
							facts.portForwardFallbackProbe,
					]
				: []),
			...(facts.portForwardHandedOff === true
				? ["synthetic port-forward upgrade: reservation released"]
				: []),
			...fixture.nativeDiagnostics,
			...fixture.stderr,
			...(!originalReceipt && result !== expectedResult
				? [portForwardFailureReceipt(facts, mode === "named-success" ? 1 : 0)]
				: []),
		].join("\n");
		assert(
			[...fixture.stdout, logs].every(
				(value) => !value.includes(modelToken) && !value.includes(relayKey),
			),
			"maintenance output contains a fixture credential",
		);
		if (mode === "forward-failed") {
			assert.equal(facts.portForwardRejection, 503);
			assert.deepEqual(
				fixture.stderr,
				[
					"ACK_4405_QUALIFICATION_FAILED stage=runtime-submit code=PORT_FORWARD_FAILED",
				],
				logs,
			);
		}
		if (mode === "malformed-runner-job") {
			assert.deepEqual(fixture.stdout, []);
			assert.deepEqual(fixture.stderr, [
				"ACK_4405_QUALIFICATION_FAILED stage=input-preparation code=SYNTAX_ERROR",
			]);
			assert.equal(facts.portForwardHandedOff, false);
		}
		if (
			mode === "runner-aborted-before-handoff" ||
			mode === "runner-aborted-after-acceptance"
		) {
			const handedOff = mode === "runner-aborted-after-acceptance";
			const phase = handedOff ? "runtime-submit" : "pod-startup";
			assert.deepEqual(fixture.stdout, []);
			assert.equal(facts.portForwardHandedOff, handedOff);
			assert.deepEqual(fixture.stderr, [
				`ACK_4405_QUALIFICATION_FAILED stage=${phase} code=ABORTED`,
			]);
		}
		if (mode === "malformed-runtime-events") {
			assert.deepEqual(fixture.stdout, []);
			assert.deepEqual(fixture.stderr, [
				"ACK_4405_QUALIFICATION_FAILED stage=terminal-evidence code=SYNTAX_ERROR",
			]);
		}
		if (mode === "foreign-resource-forward-failed") {
			assert.equal(facts.portForwardRejection, 503);
			assert.deepEqual(
				fixture.stderr,
				[
					"ACK_4405_QUALIFICATION_FAILED stage=runtime-submit code=PORT_FORWARD_FAILED cleanup=Pod:identity-drift",
				],
				logs,
			);
		}
		if (["forward-failed", "foreign-resource-forward-failed"].includes(mode))
			assert.equal(facts.portForwardHandedOff, false, logs);
		if (mode === "named-success") {
			assert.equal(facts.portForwardFallbackProbe, "EADDRINUSE", logs);
			assert.deepEqual(
				facts.calls
					.filter(({ resource }) => resource === "pods/portforward")
					.map(({ verb }) => verb),
				["create", "get", "create"],
				logs,
			);
		}
		if (facts.submitCount > 0)
			assert.equal(facts.portForwardHandedOff, true, logs);
		if (originalReceipt) {
			const success = apiMode === "intent-success";
			const measured = success || apiMode === "intent-pass-lost-response";
			assert.equal(result, success ? 0 : 1, logs);
			assert.equal(
				facts.receiptStatus,
				mode === "intent-already-passed" ? "passed" : "claimed",
			);
			assert.equal(
				facts.intentData["receipt.json"],
				originalReceipt + (mode === "intent-original-drift" ? "=" : ""),
			);
			assert.equal(facts.submitCount, measured ? 1 : 0, logs);
			const key = later
				? `recovery-intent.${fourth ? 5 : 4}.json`
				: followUp
					? "recovery-follow-up.json"
					: "recovery-intent.json";
			const persisted = facts.intentData[key];
			const credentialSequence =
				measured || preflightFailure
					? [
							"claim-readback",
							"grant-key",
							"service-token",
							"relay-key",
							"preflight",
							...(measured ? ["passed-patch"] : []),
						]
					: [];
			if (followUp) {
				assert.deepEqual(fixture.credentialEvents, credentialSequence);
				assert.equal(facts.receiptUid, scope.receiptUid);
				assert.equal(facts.intentData["recovery-intent.json"], previousIntent);
				for (const [key, encoded] of Object.entries(additionalHistory))
					assert.equal(facts.intentData[key], encoded);
				assert.equal(
					facts.receiptPatches.length,
					measured ? 2 : apiMode === "intent-predecessor-mismatch" ? 0 : 1,
				);
				if (facts.receiptPatches.length) {
					const [claimPatch, passedPatch] = facts.receiptPatches;
					const oldData = {
						"receipt.json": originalReceipt,
						"recovery-intent.json": previousIntent,
						...additionalHistory,
					};
					assert.deepEqual(claimPatch.slice(0, 3), [
						{ op: "test", path: "/metadata/uid", value: scope.receiptUid },
						{ op: "test", path: "/metadata/resourceVersion", value: "4" },
						{ op: "test", path: "/data", value: oldData },
					]);
					assert.equal(claimPatch[3].path, `/data/${key}`);
					if (passedPatch) {
						assert.equal(passedPatch[3].path, `/data/${key}`);
						assert.deepEqual(passedPatch[2].value, {
							...oldData,
							[key]: claimPatch[3].value,
						});
					}
				}
			}
			if (measured) {
				if (mirror) {
					const value = JSON.parse(Buffer.from(persisted, "base64"));
					const capacity = JSON.parse(
						Buffer.from(value.files[2].bytes, "base64"),
					);
					const expectedTransport = {
						kind: "isolated-mirror",
						imageReference:
							"hub.agoralab.co/server/eep/agent-infra/agent-runtime-codex@" +
							scope.imageDigest,
						scopeSha256: readQualificationScope(scope).binding.sha256,
					};
					assert.equal(
						value.binding.imageReference,
						"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@" +
							scope.imageDigest,
					);
					assert.deepEqual(capacity.imageTransport, expectedTransport);
					assert.deepEqual(
						JSON.parse(fixture.stdout[0]).qualification.imageTransport,
						expectedTransport,
					);
				}
				assert.equal(
					JSON.parse(Buffer.from(persisted, "base64")).status,
					"passed",
				);
				if (success)
					assert.deepEqual(facts.runtimeStartup, {
						rendered: "accepted",
						fullUuid: "RUNTIME_CONFIGURATION_INVALID",
						wrongAgent: "RUNTIME_CONFIGURATION_INVALID",
					});
				assert.deepEqual(
					facts.writes.map(([verb]) => verb),
					[
						"patch",
						...Array(5).fill("create"),
						...Array(5).fill("delete"),
						"patch",
					],
				);
				if (!success) {
					assert.match(logs, /ACK_4405_CANDIDATE_DELIVERY_UNCONFIRMED/u);
					assert.deepEqual(fixture.stdout, []);
				}
				if (!success || later) {
					const readStatus = async (candidateOperation) => {
						recoveryWindow.statusOperation = candidateOperation;
						try {
							assert.equal(
								await fixture.start("codex-recovery-status"),
								0,
								fixture.stderr.join("\n"),
							);
							return JSON.parse(fixture.stdout.at(-1));
						} finally {
							delete recoveryWindow.statusOperation;
						}
					};
					assert.equal((await readStatus("10001/1")).submission, "unknown");
					if (followUp)
						assert.equal((await readStatus("10002/1")).submission, "unknown");
					if (later)
						assert.equal((await readStatus("10003/1")).submission, "unknown");
					if (fourth) {
						const previous = await readStatus("10101/1");
						if (expiredFourth) {
							assert.equal(previous.candidateStatus, "expired");
							assert.equal(previous.validUntil, historicalValidUntil);
							assert.equal(previous.receiptSha256, hashEncoded(fourth));
							assert.equal(previous.submission, undefined);
						} else assert.equal(previous.submission, "unknown");
					}
					const confirmed = await readStatus(`${run}/1`);
					assert.equal(confirmed.candidateStatus, "passed");
					assert.equal(
						confirmed.receiptSha256,
						createHash("sha256").update(persisted).digest("hex"),
					);
					if (fourth) {
						const approved = recoveryWindow.intent.scopeSha256;
						recoveryWindow.intent.scopeSha256 = "0".repeat(64);
						recoveryWindow.statusOperation = `${run}/1`;
						try {
							const priorReports = fixture.stdout.length;
							assert.equal(await fixture.start("codex-recovery-status"), 1);
							assert.equal(fixture.stdout.length, priorReports);
						} finally {
							delete recoveryWindow.statusOperation;
							recoveryWindow.intent.scopeSha256 = approved;
						}
					}
				}
			} else if (preflightFailure) {
				assert.ok(persisted);
				assert.deepEqual(
					JSON.parse(Buffer.from(persisted, "base64")).binding.operation,
					{ run, attempt: "1" },
				);
				assert.deepEqual(fixture.writes, []);
				assert.deepEqual(fixture.patches, []);
			} else {
				assert.match(logs, new RegExp("ACK_4405_" + intentFailures[apiMode]));
				assert.equal(recoveryWindow.childStarted, undefined);
				assert(
					!facts.writes.some(
						([verb]) => verb === "create" || verb === "delete",
					),
				);
			}
			if (persisted) {
				assert.notEqual(facts.receiptVersion, "4");
				if (!measured)
					assert.equal(
						JSON.parse(Buffer.from(persisted, "base64")).status,
						"claimed",
					);
				clock = scope.expiresAt - 30_000;
				assert.equal(await fixture.start(), 1);
				assert(fixture.stderr.includes("ACK_4405_CANDIDATE_OPERATION_EXISTS"));
				const retried = await snapshot();
				assert.deepEqual(retried.writes, facts.writes);
				assert.equal(retried.submitCount, facts.submitCount);
				if (preflightFailure) {
					assert.deepEqual(retried.intentData, facts.intentData);
					assert.deepEqual(retried.receiptPatches, facts.receiptPatches);
					assert.deepEqual(fixture.stdout, []);
					assert.deepEqual(fixture.qualificationRuns, [
						"--codex-recovery-candidate",
					]);
				}
			}
			if (followUp)
				assert.deepEqual(fixture.credentialEvents, credentialSequence);
			return persisted;
		}
		assert.equal(result, expectedResult, logs);
		assert.equal(
			facts.submitCount,
			[
				"named-success",
				"foreign-resource",
				"expired-publication",
				"malformed-runtime-events",
				"runner-aborted-after-acceptance",
			].includes(mode)
				? 1
				: 0,
			logs,
		);
		const beforeClaim = [
			"occupied",
			"name-collision",
			"wrong-guard-owner",
			"terminating-namespace",
			"target-drift",
			...extraQualificationPermissions,
			"dry-run-pod-drift",
			"dry-run-pod-denied",
		];
		const expectedStatus = beforeClaim.includes(mode)
			? null
			: mode === "named-success"
				? "passed"
				: "claimed";
		assert.equal(facts.receiptStatus, expectedStatus);
		const expectedWrites = {
			occupied: [],
			"name-collision": [],
			"wrong-guard-owner": [],
			"terminating-namespace": [],
			"target-drift": [],
			...Object.fromEntries(
				extraQualificationPermissions.map((mode) => [mode, []]),
			),
			"dry-run-pod-drift": [],
			"dry-run-pod-denied": [],
			"claim-changed": ["patch"],
			"expired-claim": ["patch"],
			"expired-publication": [
				"patch",
				...Array(5).fill("create"),
				...Array(5).fill("delete"),
			],
			"foreign-resource": ["patch", ...Array(5).fill("create")],
			"foreign-resource-forward-failed": ["patch", ...Array(5).fill("create")],
			"forward-failed": [
				"patch",
				...Array(5).fill("create"),
				...Array(5).fill("delete"),
			],
			...Object.fromEntries(
				[
					"runner-aborted-before-handoff",
					"runner-aborted-after-acceptance",
				].map((mode) => [
					mode,
					["patch", ...Array(5).fill("create"), ...Array(5).fill("delete")],
				]),
			),
			"malformed-runner-job": [
				"patch",
				...Array(5).fill("create"),
				...Array(5).fill("delete"),
			],
			"malformed-runtime-events": [
				"patch",
				...Array(5).fill("create"),
				...Array(5).fill("delete"),
			],
			"named-success": [
				"patch",
				...Array(5).fill("create"),
				...Array(5).fill("delete"),
				"patch",
			],
		};
		assert.deepEqual(
			facts.writes.map(([verb]) => verb),
			expectedWrites[mode],
		);
		assert(
			facts.writes
				.filter(([verb]) => verb !== "patch")
				.every(([, , name]) => name === recoveryWindow.name),
		);
		if (mode === "terminating-namespace")
			assert.deepEqual(fixture.secretReads, []);
		if (["occupied", "name-collision", "wrong-guard-owner"].includes(mode)) {
			assert.match(
				logs,
				mode === "wrong-guard-owner"
					? /ACK_4405_QUALIFICATION_GUARD_UNVERIFIED/u
					: /ACK_4405_QUALIFICATION_RESOURCE_OCCUPIED/u,
			);
			assert.equal(recoveryWindow.childStarted, undefined);
			assert(!facts.calls.some((call) => call.verb === "create"));
		}
		if (mode === "target-drift") {
			assert.deepEqual(fixture.secretReads, ["ack4405-maintenance"]);
			assert.match(logs, /ACK_4405_TARGET_MISMATCH/u);
			assert.equal(recoveryWindow.childStarted, undefined);
		}
		if (extraQualificationPermissions.includes(mode)) {
			assert.match(logs, /ACK_4405_QUALIFICATION_PERMISSION_UNVERIFIED/u);
			assert.equal(recoveryWindow.childStarted, undefined);
			assert(!facts.calls.some((call) => call.verb === "create"));
		}
		if (mode === "dry-run-pod-drift")
			assert.match(logs, /ACK_4405_QUALIFICATION_GUARD_UNVERIFIED/u);
		if (mode === "dry-run-pod-denied") {
			assert.match(
				logs,
				/^native positive dry-run: status=1 signal=none code=none error=none\nACK_4405_QUALIFICATION_GUARD_UNVERIFIED$/u,
			);
			assert.equal(recoveryWindow.childStarted, undefined);
		}
		if (mode === "expired-claim" || mode === "expired-publication") {
			const phase =
				mode === "expired-claim" ? "input-preparation" : "terminal-evidence";
			assert.deepEqual(fixture.stderr, [
				`ACK_4405_QUALIFICATION_FAILED stage=${phase} code=ACK_4405_QUALIFICATION_WINDOW_EXPIRED`,
			]);
		}
		if (mode === "expired-claim")
			assert.equal(recoveryWindow.childStarted, undefined);
		if (beforeClaim.includes(mode)) return;
		if (mode === "named-success") {
			assert.deepEqual(facts.runtimeStartup, {
				rendered: "accepted",
				fullUuid: "RUNTIME_CONFIGURATION_INVALID",
				wrongAgent: "RUNTIME_CONFIGURATION_INVALID",
			});
			assert.equal(
				JSON.parse(fixture.stdout[0]).qualification.receipt,
				"delivered",
			);
			assert(
				facts.calls.some(
					(call) =>
						call.resource === "pods/exec" && call.name === recoveryWindow.name,
				),
			);
			assert(
				facts.calls.filter(
					(call) =>
						call.resource === "pods/portforward" &&
						call.name === recoveryWindow.name,
				).length >= 2,
				"the reset probe and the native client each use the approved Pod",
			);
			assert(
				facts.calls.some(
					(call) =>
						call.resource === "pods" &&
						call.selector === `metadata.name=${recoveryWindow.name}`,
				),
			);
			assert(
				!facts.calls.some(
					(call) =>
						call.resource === "secrets" &&
						["list", "watch"].includes(call.verb),
				),
			);
		}
		if (mode === "expired-claim" || mode === "expired-publication")
			clock = scope.expiresAt - 30_000;
		assert.equal(await fixture.start(), 1);
		assert(
			fixture.stderr.includes("ACK_4405_CANDIDATE_OPERATION_EXISTS"),
			fixture.stderr.join("\n"),
		);
		const repeated = await snapshot();
		assert.deepEqual(repeated.writes, facts.writes);
		assert.equal(repeated.submitCount, facts.submitCount);
	}
});
