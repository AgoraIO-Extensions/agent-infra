import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import child, { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs, {
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { gzipSync } from "node:zlib";
import { appSourceExports } from "../deploy/ack/app-executor.ts";
import { readPreviewCandidateWithdrawalAdoption } from "../deploy/ack/preview-candidate-adoption.ts";
import { readPendingClaudePaseoWithdrawal } from "../deploy/ack/preview-claude-paseo-withdrawal.ts";
import {
	configurationArchiveBytes,
	initialRegistryKey,
	initialRegistryPublication,
	previewConfigurationArchivePath,
	previewConfigurationBindingKey,
	previewConfigurationMarker,
	previewConfigurationPackageBinding,
	previewConfigurationPackageKey,
	previewConfigurationVersionPath,
} from "../deploy/ack/preview-configuration-package.ts";
import {
	checkInitialPackage,
	initialEvidenceFile,
	initialInputsSha256,
	initialPackageWindow,
	initialProbeSource,
	initialScope,
} from "../deploy/ack/preview-initial-evidence.ts";
import {
	installationObjects,
	writer,
} from "../deploy/ack/preview-input-guards.ts";
import {
	p3NamespaceUidSha256,
	readReviewedP3Scope,
} from "../deploy/ack/preview-p3-scope.ts";
import {
	p3Branch,
	p3Deadline,
	p3Application as source,
} from "../deploy/ack/preview-p3-sequence.ts";
import { approvedBytes } from "./support/p3-preview-release.mjs";
import { mockMeasurementCheckout } from "./support/p3-reviewed-scope.mjs";

const namespace = "agent-infra-preview-p3";
const key = "agent-infra.agora.io/";
const preparation = 51381248649;
const repository = "AgoraIO-Extensions/agent-infra";
const uid = "11111111-1111-4111-8111-111111111111";
const clusterUid = "22222222-2222-4222-8222-222222222222";
const installationId = "33333333-3333-4333-8333-333333333333";
const control = "agent-infra-preview-control";
const sha = (value) => createHash("sha256").update(value).digest("hex");
const encode = (value) =>
	Buffer.from(
		typeof value === "string" ? value : JSON.stringify(value),
	).toString("base64");
const data = (values) =>
	Object.fromEntries(Object.entries(values).map(([k, v]) => [k, encode(v)]));
const group = "rbac.authorization.k8s.io";
const deployer = `${namespace}-deployer`;
const markerName = "preview-slot-status";
const access = (kind, name) => ({
	apiVersion: `${group}/v1`,
	kind: "RoleBinding",
	metadata: { name, namespace },
	roleRef: { apiGroup: group, kind, name },
	subjects: [{ kind: "User", apiGroup: group, name: writer }],
});

// Exercise the writer, both withdrawal readers, installation, fence and bootstrap.
// End at the business Helm boundary. No checkout, certificate, registry or cluster IO.
export function checkoutSource(_sha, dir) {
	const root = join(dir, "deploy/ack");
	mkdirSync(join(root, "chart"), { recursive: true });
	writeFileSync(join(root, "chart/Chart.yaml"), "");
	for (const [file, names] of Object.entries(appSourceExports))
		writeFileSync(
			join(dir, file),
			names.map((name) => `export function ${name}(){}`).join("\n"),
		);
	const stub = (file, body) => writeFileSync(join(root, `${file}.ts`), body);
	stub(
		"preview-material",
		"export const verifyPreviewSlotMaterial=()=>{}, verifyPreviewMaterialProjection=()=>({});",
	);
	stub("preview-registry-pull", "export const verifyPreviewPullImages=()=>{};");
	for (const name of [
		"preview-claude-paseo-withdrawal",
		"preview-single-agent",
	])
		stub(
			name,
			`export * from "${new URL(`../deploy/ack/${name}.ts`, import.meta.url).href}";`,
		);
	stub(
		"preview-helm-write",
		'export function applyPreviewHelm({kube,namespaceUid}){kube(["fixture-helm",namespaceUid]);return {revision:1}}',
	);
}

const certificateRestores = new Map();
export function runPreviewCertificate([action], env, beforeCreate) {
	if (action === "restore")
		certificateRestores.get(env.GITHUB_EVENT_PATH)?.(beforeCreate);
}

// These boundary cases predate the reviewed extension. Supply a synthetic
// source identity only to the install input reader, never a later deadline.
// At the cutoff even this fixture has to find the real reviewed scope.
const historicalSource = new AsyncLocalStorage();
export function fixtureScope(executor, action) {
	const current = initialScope(executor, action);
	if (current || action !== "apply") return current;
	return historicalSource.getStore();
}
export function fixtureWindow(value, application, executor, scope) {
	if (!scope || scope !== historicalSource.getStore())
		return initialPackageWindow(value, application, executor, scope);
	assert.equal(scope.executorSha, executor);
	checkInitialPackage(value, scope);
	return initialPackageWindow(value, application, executor);
}

const mocks = {
	"./source-checkout.ts": `export {checkoutSource} from "${import.meta.url}"`,
	"./preview-platform-access.ts":
		"export const verifyPreviewPlatformAccess=()=>true;",
	"./preview-certificate.ts": `export {runPreviewCertificate} from "${import.meta.url}"`,
};
let deployPreview;
let previewAppSourceIo;
before(async () => {
	const hooks = registerHooks({
		resolve(name, ctx, next) {
			if (
				name === "./preview-initial-evidence.ts" &&
				ctx.parentURL.endsWith("/preview-deployment-inputs.ts")
			) {
				const original = new URL(name, ctx.parentURL).href;
				const fixture = `export * from "${original}";
					export { fixtureScope as initialScope, fixtureWindow as initialPackageWindow } from "${import.meta.url}"`;
				return next(`data:text/javascript,${encodeURIComponent(fixture)}`, ctx);
			}
			return Object.hasOwn(mocks, name)
				? next(`data:text/javascript,${encodeURIComponent(mocks[name])}`, ctx)
				: next(name, ctx);
		},
	});
	try {
		({ deployPreview, previewAppSourceIo } = await import(
			"../deploy/ack/preview-deploy.ts"
		));
	} finally {
		hooks.deregister();
	}
});

const packages = new Map();
async function fixture(t, earlier = "outer", originalTrial = null) {
	let trial;
	let draft;
	const installs = [];
	const homes = [];
	const builds = [];
	let sealed = packages.get(earlier);
	const reviewed = earlier === "reviewed";
	if (!reviewed)
		t.mock.timers.enable({ apis: ["Date"], now: p3Deadline - 3600000 });
	const root = mkdtempSync(join(tmpdir(), "p3-install-"));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const env = {
		GITHUB_REPOSITORY: repository,
		GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/deploy-preview.yml@refs/heads/main`,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_SHA: "c".repeat(40),
		GITHUB_RUN_ID: "51381248655",
		GITHUB_RUN_ATTEMPT: "1",
		GITHUB_EVENT_PATH: join(root, "event.json"),
		RUNNER_TEMP: root,
		KUBERNETES_OIDC_AUDIENCE: "test",
		PREVIEW_PRIVATE_SHA: "d".repeat(40),
		PREVIEW_CONFIGURATION_VERSION: reviewed
			? "44444444-4444-4444-8444-444444444444"
			: clusterUid,
		PREVIEW_RELEASE: encode({
			source: {
				repository,
				previewSlot: "p3",
				branchSha256: p3Branch,
				sha: source,
			},
		}),
	};
	writeFileSync(
		env.GITHUB_EVENT_PATH,
		JSON.stringify({
			inputs: {
				command: "deploy",
				branch: "main",
				source_sha: source,
				slot: "p3",
				browser_declaration: approvedBytes(),
			},
		}),
	);
	const metadata = {
		name: namespace,
		uid,
		creationTimestamp: "2026-12-23T17:00:00Z",
		resourceVersion: "42",
		labels: {
			[`${key}bootstrap-id`]: installationId,
			[`${key}environment`]: "p3",
			[`${key}preview-status`]: "initializing",
		},
		annotations: {
			[`${key}p3-created-attempt`]: "51381248649/1",
			[`${key}p3-created-branch-sha256`]: p3Branch,
			[`${key}p3-previous-uid`]: "",
			[`${key}p3-prepared-source`]: source,
		},
		finalizers: [`${key}p3-bootstrap`],
	};
	const profile = {
		schemaVersion: 1,
		slot: "p3",
		namespace,
		installationId,
		namespaceUid: uid,
		version: reviewed ? "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" : clusterUid,
	};
	const inputs = {
		"values-p3.yaml": "{}",
		"values-generic-chart-p3.yaml": "{}",
		"environments/p3/lane.json": {
			environment: "p3",
			namespace,
			release: "agent-infra",
			cluster: { kubeSystemUid: clusterUid },
			productionHosts: [],
			images: {
				pullPrefix: "registry.example/project/agent-infra",
				releasePullPrefix: "registry.example/project/agent-infra/preview/p3",
			},
		},
		"environments/p3/certificate.json": {
			ingress: { host: "p3.invalid" },
			publicOrigin: "https://p3.invalid",
		},
		"environments/p3/deploy-access.yaml": access("ClusterRole", deployer),
		"environments/p3/status-access.yaml": [
			{
				apiVersion: `${group}/v1`,
				kind: "Role",
				metadata: { namespace, name: markerName },
			},
			access("Role", markerName),
		]
			.map((x) => JSON.stringify(x))
			.join("\n---\n"),
		"environments/p3/deploy-materials.json": {
			...profile,
			files: { "material/relay-key": "text" },
		},
		".secrets/p3/secrets.json": { items: {} },
		".secrets/p3/material/installation.json": {
			schemaVersion: 1,
			environment: "p3",
			namespace,
			installationId,
			namespaceUid: uid,
		},
	};
	const { measureInitialPackage, initialRegistryAnswer, ordinary } =
		await import("./support/p3-initial-network.mjs");
	const input = {
		...profile,
		version: env.PREVIEW_CONFIGURATION_VERSION,
		sourceSha: env.PREVIEW_PRIVATE_SHA,
		files: data(inputs),
	};
	const sourceIdentity = { uid: installationId, resourceVersion: "12" };
	let approval;
	let transport;
	if (reviewed) {
		// Use the reviewed Apply graph and package. No historical clock,
		// registry connection, probe or status authority is needed here.
		const { reviewedTransport, setInitialProbe } = await import(
			"./support/p3-reviewed-preflight.mjs"
		);
		const { reviewedP3Fixture } = await import(
			"./support/p3-reviewed-scope.mjs"
		);
		const { writeNetworkPolicyEvidence } = await import(
			"./support/networkpolicy-evidence.mjs"
		);
		const options = {
			executorSha: env.GITHUB_SHA,
			now: Date.parse("2026-12-26T23:59:59Z"),
			clusterUid,
			namespaceUid: uid,
			installationId,
			configurationVersion: input.version,
			materialVersion: profile.version,
		};
		transport = reviewedTransport(
			fs.realpathSync(root),
			"writer",
			undefined,
			t,
			root,
			options,
			installationCommand,
		);
		const { f } = transport;
		approval = readReviewedP3Scope(
			reviewedP3Fixture(options).get,
			f.executorSha,
			"publish",
			f.now,
		);
		sealed = ordinary(structuredClone(input), uid);
		if (originalTrial) {
			const { trialSource } = await import("./support/p3-trial-source.mjs");
			const { candidateReleaseManifests } = await import(
				"./support/preview-candidate-archive.mjs"
			);
			trial = trialSource(originalTrial).prepare(sealed, f.now, {
				clusterUid,
				installationId,
			});
			draft = structuredClone(sealed);
			const release = JSON.parse(Buffer.from(env.PREVIEW_RELEASE, "base64"));
			release.manifests = candidateReleaseManifests(source, {
				codex: undefined,
				claude: undefined,
				opencode: undefined,
				pi: undefined,
			});
			env.PREVIEW_RELEASE = encode(release);
		}
		const { env: proof } = await writeNetworkPolicyEvidence(root, {
			namespace,
			namespaceUid: uid,
			kubeSystemNamespaceUid: clusterUid,
		});
		const evidence = JSON.parse(
			fs.readFileSync(proof.ACK_NETWORKPOLICY_EVIDENCE_FILE),
		);
		evidence.namespace.platformAgentAdmissionSha256 = sha("admission");
		evidence.namespace.initialNetwork = {
			applicationSha: source,
			executorSha: env.GITHUB_SHA,
			inputsSha256: initialInputsSha256(sealed),
			networkSha256: sha("network"),
			...initialProbeSource(sealed).pull,
		};
		setInitialProbe(evidence, f.now, 1800000);
		sealed.files[initialEvidenceFile] = encode(evidence);
	}
	const { encoded, reviewId } = initialRegistryAnswer(
		root,
		input,
		sourceIdentity.uid,
		installationId,
		env.GITHUB_SHA,
		approval?.reviewId,
		draft,
	);
	const scope = {
		executorSha: env.GITHUB_SHA,
		reviewId,
		configurationVersion: profile.version,
		materialVersion: profile.version,
		namespaceUidSha256: p3NamespaceUidSha256(uid),
		installationSha256: sha(
			JSON.stringify(["p3", clusterUid, uid, installationId]),
		),
	};
	// Measure once before the first writer's clock, then isolate every case's
	// mutable fields. Never refresh the evidence when a test changes an input.
	if (!sealed) {
		const now = Date.now();
		t.mock.timers.setTime(now - 60_000);
		const { complete } = await measureInitialPackage(
			t,
			root,
			env,
			input,
			metadata.annotations[key + "p3-created-attempt"],
			{ validHours: earlier === "evidence" ? 0.5 : undefined },
		);
		t.mock.timers.setTime(now);
		packages.set(earlier, complete);
		sealed = complete;
	}
	const files = Object.fromEntries(
		Object.entries(sealed.files).map(([path, bytes]) => {
			const text = Buffer.from(bytes, "base64").toString();
			return [
				path,
				path === initialEvidenceFile ||
				path === "environments/p3/deploy-access.yaml"
					? JSON.parse(text)
					: text,
			];
		}),
	);
	const original = structuredClone(files);
	// Preserve the sealed archive even in negative cases. Only the delivered
	// inputs explicitly mutated by the scenario differ from its exact bytes.
	const delivered = () =>
		Object.fromEntries(
			Object.entries(files).map(([path, value]) => [
				path,
				isDeepStrictEqual(original[path], value)
					? sealed.files[path]
					: encode(value),
			]),
		);
	const objects = installationObjects(profile, {});
	const rules = (name) =>
		objects.find((o) => o.kind === "ClusterRole" && o.metadata.name === name)
			.rules;
	const permits = (role, resource, verb, name) =>
		rules(role).some(
			(rule) =>
				rule.resources.includes(resource) &&
				rule.verbs.includes(verb) &&
				(!rule.resourceNames || rule.resourceNames.includes(name)),
		);
	const events = [];
	const state = {
		bound: false,
		installs,
		homes,
		builds,
		metadata,
		files,
		events,
		// The initial network package adds two separate Registry readers.
		// Keep the source's registration independent of the delivered files.
		materialRegistration: {
			files: [
				["material/app.json", "json"],
				["material/node.json", "json"],
				["material/relay-key", "text"],
			],
			keys: [
				["application-reader", "credentials.json", "material/app.json"],
				["registry-reader", ".dockerconfigjson", "material/node.json"],
			],
		},
		materialContents: data({
			"material/app.json": { synthetic: "application" },
			"material/node.json": {
				auths: { "registry.example": { auth: encode("isolated-node") } },
			},
			"material/relay-key": reviewed
				? "synthetic-relay-credential-0123456789012345"
				: "synthetic",
		}),
		stage: "install",
		previousRun: preparation,
		previousVersion: installationId,
		reads: 0,
	};
	state.initialRegistrySha256 = initialRegistryPublication(
		sourceIdentity,
		previewConfigurationPackageBinding(sealed).packageSha256,
		encoded,
		env.GITHUB_RUN_ID,
		env.GITHUB_RUN_ATTEMPT,
	);
	state.initialRegistry = { source: sourceIdentity, encoded };
	const allowed = () =>
		permits(`${namespace}-bootstrap`, "secrets", "get", markerName) ||
		(state.bound && permits(deployer, "secrets", "get", markerName));
	certificateRestores.set(env.GITHUB_EVENT_PATH, (check) =>
		state.restore?.(check),
	);
	t.after(() => certificateRestores.delete(env.GITHUB_EVENT_PATH));
	function kube(args, stdin) {
		state.beforeRequest?.(args, stdin);
		const result = respond(args, stdin);
		state.afterRequest?.(args);
		return result;
	}
	function respond(args, stdin) {
		const start = args.findIndex((a) =>
			["get", "auth", "create", "apply", "patch", "fixture-helm"].includes(a),
		);
		const [op, kind, name] = args.slice(start);
		if (op === "auth") return state.denyLogs ? "no" : "yes";
		if (op === "get" && kind === "namespace") {
			assert.ok([namespace, "kube-system"].includes(name));
			const meta = name === namespace ? metadata : { uid: clusterUid };
			return args.at(-1).startsWith("jsonpath")
				? meta.uid
				: JSON.stringify({
						apiVersion: "v1",
						kind: "Namespace",
						metadata: meta,
					});
		}
		if (op === "get" && args.includes(control)) {
			const meta = {
				name,
				namespace: control,
				uid: installationId,
				resourceVersion: "12",
			};
			if (name === "p3-input-source") {
				const archive = JSON.parse(
					configurationArchiveBytes(sealed).toString("utf8"),
				);
				return JSON.stringify({
					type: "Opaque",
					metadata: {
						...meta,
						annotations: {
							[previewConfigurationMarker]: sealed.installationId,
						},
					},
					data: {
						[previewConfigurationPackageKey]: archive.package,
						[initialRegistryKey]: encoded,
						[previewConfigurationBindingKey]: encode(
							previewConfigurationPackageBinding(sealed),
						),
					},
				});
			}
			if (name === "p3-deploy-input") {
				const binding = previewConfigurationPackageBinding(sealed);
				const packed = gzipSync(
					JSON.stringify({
						...delivered(),
						[previewConfigurationVersionPath]: encode(binding),
						[previewConfigurationArchivePath]:
							configurationArchiveBytes(sealed).toString("base64"),
					}),
				);
				return JSON.stringify({
					type: "Opaque",
					metadata: meta,
					data: {
						"inputs.gz": packed.toString("base64"),
						"binding.json": encode({
							slot: "p3",
							commit: env.PREVIEW_PRIVATE_SHA,
							run: env.GITHUB_RUN_ID,
							attempt: env.GITHUB_RUN_ATTEMPT,
							sha256: sha(packed),
							configurationVersion: binding.version,
							configurationSha256: binding.packageSha256,
							p3Stage: state.stage,
							previousRun: state.previousRun,
							previousAttempt: 1,
							previousVersion: state.previousVersion,
							sourceIdentity,
							...(state.stage === "install" && {
								reviewId,
								initialRegistrySha256: state.initialRegistrySha256,
							}),
						}),
					},
				});
			}
			assert.equal(name, "p3-deploy-material-source");
			if (state.changedMaterials) meta.resourceVersion = "13";
			const { files, keys } = state.materialRegistration;
			return JSON.stringify({
				apiVersion: "v1",
				kind: "Secret",
				type: "Opaque",
				metadata: {
					...meta,
					annotations: { [`${key}preview-deploy-material-source`]: "p3" },
				},
				data: data({
					"binding.json": {
						...profile,
						clusterUid,
						initialTrial: trial,
						...(state.stage === "install" && {
							initialRegistry: state.initialRegistry,
						}),
						configSha256: sha(
							JSON.stringify({
								files,
								keys: keys.map((key) => JSON.stringify(key)),
								initialTrialSha256: trial && sha(Buffer.from(trial, "base64")),
							}),
						),
					},
					"material.json": state.materialContents,
				}),
			});
		}
		if (op === "create" && args.includes("--dry-run=client")) return stdin;
		if (op === "create" && args.includes(`${namespace}-logs`)) return "logged";
		if (op === "create" && kind === "--raw") {
			assert.equal(
				name,
				"/apis/authorization.k8s.io/v1/selfsubjectaccessreviews",
			);
			const request = JSON.parse(stdin);
			assert.deepEqual(request.spec.resourceAttributes, {
				namespace,
				resource: "secrets",
				name: markerName,
				verb: "get",
			});
			return JSON.stringify({
				...request,
				status: state.status ?? { allowed: allowed() },
			});
		}
		if (op === "apply") {
			assert.ok(args.includes("--server-side"));
			if (args.includes("--field-manager=agent-infra-preview-deploy")) {
				assert.ok(
					permits(`${namespace}-bootstrap`, "rolebindings", "patch", deployer),
				);
				assert.ok(
					permits(`${namespace}-bootstrap`, "clusterroles", "bind", deployer),
				);
				const object = JSON.parse(stdin);
				assert.deepEqual(object, access("ClusterRole", deployer));
				const dry = args.includes("--dry-run=server");
				if (dry) state.preview?.();
				if (!dry) {
					events.push("bind");
					if (state.refuse) throw Error("apply refused");
					state.bound = true;
					state.afterBind?.();
				}
				if (!dry && state.applyReply !== undefined) return state.applyReply;
				return JSON.stringify({
					...object,
					metadata: {
						...object.metadata,
						uid: clusterUid,
						...(state.bound ? { resourceVersion: "3" } : {}),
					},
				});
			}
			assert.ok(args.includes("--field-manager=agent-infra-preview-status"));
			events.push("status-access");
			return "applied";
		}
		if (op === "get" && name === markerName) {
			assert.equal(kind, "secret");
			assert.ok(args.includes(namespace));
			events.push("marker");
			state.reads++;
			state.onRead?.(state.reads);
			if (!allowed() || state.denied === state.reads)
				throw new Error("Forbidden GET secret/preview-slot-status");
			return (
				state.markerReply ?? (state.marker ? JSON.stringify(state.marker) : "")
			);
		}
		assert.ok(allowed(), args.join(" "));
		if (op === "get" && kind === "secrets") {
			events.push("history");
			assert.ok(permits(deployer, "secrets", "list"));
			return "";
		}
		if (
			op === "get" &&
			kind === "configmap" &&
			name === "preview-claude-paseo-decisions"
		) {
			events.push("coordinator");
			return "";
		}
		if (op === "get" && name === "preview-installation-material")
			return state.store ? JSON.stringify(state.store) : "";
		if (op === "get" && kind.endsWith(".admissionregistration.k8s.io"))
			return "";
		if (op === "patch" && kind === "namespace") {
			events.push("fence");
			for (const { op, path, value } of JSON.parse(
				args[args.indexOf("-p") + 1],
			)) {
				const [, , field, label] = path.split("/");
				if (op === "test") assert.equal(metadata[field], value);
				else if (label) metadata[field][label.replace("~1", "/")] = value;
				else metadata[field] = value;
			}
			metadata.resourceVersion = String(Number(metadata.resourceVersion) + 1);
			return namespace;
		}
		if (op === "create") {
			const object = JSON.parse(stdin);
			events.push(object.metadata.name);
			if (object.metadata.name === markerName) {
				assert.equal(state.marker, undefined);
				state.marker = {
					...object,
					metadata: {
						...object.metadata,
						uid: installationId,
						resourceVersion: "9",
					},
					data: data(object.stringData),
				};
				return JSON.stringify(state.marker);
			}
			assert.equal(object.metadata.name, "preview-installation-material");
			state.store = object;
			return object.metadata.name;
		}
		if (op === "fixture-helm") {
			assert.equal(kind, uid);
			assert.equal(metadata.labels[`${key}preview-status`], "ready");
			events.push("helm");
			state.marker.data = data({
				state: "deployed",
				slot: "p3",
				namespaceUid: uid,
				branch: "main",
				sourceSha: source,
				runId: env.GITHUB_RUN_ID,
				attempt: "1",
				revision: "1",
				configurationVersion:
					state.rolloutVersion ?? env.PREVIEW_CONFIGURATION_VERSION,
			});
			return "";
		}
		if (op === "get" && kind === "--raw")
			return JSON.stringify({
				metadata: { name: name.split("/").at(-2), namespace, generation: 1 },
				spec: { replicas: 1 },
				status: { observedGeneration: 1, readyReplicas: 1 },
			});
		assert.fail(args.join(" "));
	}
	t.mock.method(previewAppSourceIo, "onMain", (value) => value === source);
	function installationCommand(cmd, args, opts) {
		if (originalTrial && cmd === "pnpm" && args[0] === "install") {
			installs.push(opts.cwd.endsWith("/main") ? "dispatch" : "app");
			homes.push(opts.env.HOME);
			assert.deepEqual(args.slice(-2), [
				"--store-dir",
				join(opts.env.HOME, "store"),
			]);
			assert.deepEqual(Object.keys(opts.env).sort(), [
				"CI",
				"HOME",
				"PATH",
				"TMPDIR",
			]);
			assert.equal(opts.stdio, "ignore");
			assert.ok(
				args.includes("--frozen-lockfile") && args.includes("--ignore-scripts"),
			);
			if (installs.length === 1) {
				assert.equal(opts.env.HOME, opts.env.TMPDIR);
				assert.ok(opts.env.HOME.startsWith(fs.realpathSync(root)));
				assert.ok(!fs.existsSync(join(opts.cwd, "node_modules")));
				fs.copyFileSync(
					new URL("../deploy/ack/preview-template-inputs.ts", import.meta.url),
					join(opts.cwd, "deploy/ack/preview-template-inputs.ts"),
				);
				fs.symlinkSync(
					fs.realpathSync(new URL("../node_modules", import.meta.url)),
					join(opts.cwd, "node_modules"),
					"dir",
				);
				if (originalTrial === "install-expired")
					transport.setNow(transport.f.now + 30000);
				if (originalTrial === "install-failed")
					throw Error("synthetic install failure");
			}
		}
		if (originalTrial && cmd === "pnpm" && args.at(-1) === "build")
			builds.push(opts.cwd.endsWith("/main") ? "dispatch" : "app");
		if (cmd === "pnpm") return;
		assert.equal(cmd, "kubectl");
		return Buffer.from(kube(args, opts.input));
	}
	if (!transport) {
		t.after(() => {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		});
		t.mock.method(child, "execFileSync", installationCommand);
	}
	t.mock.method(child, "spawnSync", (cmd, args, opts) => {
		if (cmd === "git" && args[0] === "check-ref-format") return { status: 0 };
		if (cmd === "helm") {
			assert.ok(allowed() && args.includes("list"));
			return { status: 0, stdout: Buffer.from("[]") };
		}
		assert.equal(cmd, "kubectl");
		const response = kube(args, opts.input);
		return {
			status: 0,
			stdout: opts.encoding ? response : Buffer.from(response),
		};
	});
	syncBuiltinESMExports();
	t.mock.method(console, "log", (text) => {
		state.result = JSON.parse(text);
	});
	return Object.assign(state, {
		kube,
		transport,
		expire: () => t.mock.timers.setTime(p3Deadline),
		run: () =>
			historicalSource.run(
				!reviewed && state.stage === "install" ? scope : undefined,
				() => deployPreview(env, { kube }),
			),
	});
}

for (const fault of [
	"ready",
	"native",
	"worker-sdk",
	"api-sdk",
	"expired-scope",
	"install-expired",
	"install-failed",
]) {
	test("sealed p3 trial at the Apply entry: " + fault, async (t) => {
		const f = await fixture(t, "reviewed", fault);
		f.denyLogs = fault !== "ready";
		const ops = [];
		let gets = 0;
		f.beforeRequest = (args) => {
			if (args.includes("p3-deploy-material-source")) gets++;
			const op = args.find((x) =>
				["auth", "create", "apply", "patch", "fixture-helm"].includes(x),
			);
			if (op) ops.push(op);
		};
		let opened = 0;
		const open = fs.openSync;
		t.mock.method(fs, "openSync", (file, flags, ...rest) => {
			if (
				String(file).endsWith("/material/relay-key") &&
				typeof flags === "number" &&
				!(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR))
			)
				opened++;
			return open(file, flags, ...rest);
		});
		syncBuiltinESMExports();
		if (fault === "ready") {
			await f.run();
			assert.equal(f.result.passed, true);
			assert.equal(gets, 8);
			assert.equal(f.transport.f.reads.length, 3);
			assert.deepEqual(f.installs, ["dispatch", "app"]);
			assert.deepEqual(f.builds, ["dispatch", "app"]);
			assert.equal(f.homes[0], f.homes[1]);
			assert.equal(fs.existsSync(f.homes[0]), false);
			assert.equal(ops[0], "auth");
			assert.deepEqual(f.events.slice(-3), ["helm", "marker", "marker"]);
			assert.equal(f.events.filter((e) => e === "bind").length, 1);
			assert.equal(opened, 0);
			t.diagnostic(
				JSON.stringify({
					gets,
					installs: f.installs,
					builds: f.builds,
					opened,
					ops,
				}),
			);
			return;
		}
		await assert.rejects(f.run(), {
			message:
				fault === "install-failed"
					? "synthetic install failure"
					: fault === "native"
						? "PREVIEW_LOG_STORAGE_UNAVAILABLE"
						: fault.endsWith("-sdk")
							? "PREVIEW_PREFLIGHT_TEMPLATE_BINDING_INVALID"
							: "PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE",
		});
		assert.equal(gets, 2);
		assert.equal(f.transport.f.reads.length, 3);
		assert.equal(opened, 0);
		assert.deepEqual(f.builds, []);
		assert(f.homes.every((home) => !fs.existsSync(home)));
		assert.deepEqual(
			f.installs,
			["expired-scope", "worker-sdk"].includes(fault) ? [] : ["dispatch"],
		);
		assert.deepEqual(ops, fault === "native" ? ["auth"] : []);
		assert.deepEqual(f.events, []);
		assert.equal(f.bound, false);
		assert.equal(f.result.logParts, undefined);
		t.diagnostic(
			JSON.stringify({
				gets,
				installs: f.installs,
				builds: f.builds,
				opened,
				ops,
			}),
		);
	});
}

const trialSource = new AsyncLocalStorage();
export function trialForApply(directory) {
	return trialSource.getStore()(directory);
}

test("reviewed p3 trial before bootstrap", async (t) => {
	// The next case needs the real Git for the App chart. Check both the
	// default objects and the live ESM imports before another mock can run.
	const bindings = () => ({
		childExec: child.execFileSync,
		execFileSync,
		childSpawn: child.spawnSync,
		spawnSync,
		fsRead: fs.readFileSync,
		readFileSync,
		fsOpen: fs.openSync,
		openSync,
		now: Date.now,
		log: console.log,
		onMain: previewAppSourceIo.onMain,
	});
	const original = bindings();
	const { trialScope } = await import("./support/p3-initial-results.mjs");
	const { readInitialTrialMaterial } = await import(
		"../deploy/ack/preview-deploy-materials.ts"
	);
	const measurementUrl = new URL(
		"../deploy/ack/preview-initial-measurement.ts",
		import.meta.url,
	).href;
	const hooks = registerHooks({
		resolve(name, ctx, next) {
			if (
				name === "./preview-deploy-materials.ts" &&
				trialSource.getStore() &&
				ctx.parentURL?.split("#", 1)[0] === measurementUrl
			) {
				const code = `export { trialForApply as readInitialTrialMaterial } from "${import.meta.url}"`;
				return next(`data:text/javascript,${encodeURIComponent(code)}`, ctx);
			}
			return next(name, ctx);
		},
	});
	t.after(() => hooks.deregister());
	const denied = { message: "PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE" };
	for (const fault of [
		"original",
		"issued",
		"missing",
		"duplicate",
		"wrong",
		"version",
		"conflicting",
		"expired",
		"unknown",
		"log-denied",
		"changed",
		"material",
		"bind-expiry",
		"hold-expiry",
		"lost",
		"bound",
	]) {
		await t.test(fault, async (scenario) => {
			const f = await fixture(scenario, "reviewed");
			f.denyLogs = fault === "log-denied";
			const scope = trialScope().map((issued) => ({
				issued: { ...issued, clusterUid, namespaceUid: uid, installationId },
			}));
			if (fault === "missing") scope.pop();
			if (fault === "duplicate") scope[3] = scope[0];
			if (fault === "wrong") scope[0].issued.modelOptionId += "-other";
			if (fault === "version")
				scope[0].issued.materialVersion = scope[0].issued.configurationVersion;
			if (fault === "conflicting") scope[0].issued.keySha256 = sha("other");
			if (fault === "expired") scope[3].issued.expiresAt = Date.now();
			const operations = [];
			const owners = [];
			let beforeHold = 0;
			let projections = 0;
			const sources = [];
			let opened = 0;
			const open = fs.openSync;
			scenario.mock.method(fs, "openSync", (file, flags, ...rest) => {
				if (
					String(file).endsWith("/material/relay-key") &&
					typeof flags === "number" &&
					!(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR))
				)
					opened++;
				return open(file, flags, ...rest);
			});
			syncBuiltinESMExports();
			f.beforeRequest = (args) => {
				if (args.includes("p3-deploy-material-source")) projections++;
				const op = args.find((a) =>
					["auth", "create", "apply", "patch", "fixture-helm"].includes(a),
				);
				if (op) operations.push(op);
			};
			f.afterRequest = ([op, kind, name, flag]) => {
				if (kind !== "namespace" || name !== namespace) return;
				if (op === "patch")
					owners.push(f.metadata.annotations[key + "p3-bootstrap-attempt"]);
				// After the fifth marker read, the first GET rechecks the
				// namespace and the fence's own GET immediately precedes hold.
				if (
					fault === "hold-expiry" &&
					f.reads === 5 &&
					op === "get" &&
					flag === "-o" &&
					++beforeHold === 2
				)
					f.transport.setNow(scope[0].issued.expiresAt);
			};
			const supply = (directory) => {
				sources.push([
					projections,
					fs.existsSync(join(directory, "material/relay-key")),
				]);
				if (fault === "unknown") throw new Error("unavailable");
				return { ...readInitialTrialMaterial(directory), scope };
			};
			if (fault === "changed")
				f.preview = () => {
					scope[0].issued.payer += "-changed";
				};
			if (fault === "material")
				f.preview = () => {
					f.changedMaterials = true;
				};
			if (fault === "bind-expiry")
				f.preview = () => {
					// Cross the bound during the last namespace GET after dry run.
					f.afterRequest = (args) => {
						if (args.includes("namespace") && args.includes("kube-system"))
							f.transport.setNow(scope[0].issued.expiresAt);
					};
				};
			if (fault === "lost")
				f.afterBind = () => {
					throw Error("binding response lost");
				};
			if (fault === "bound") {
				f.bound = true;
				f.onRead = () => {
					scope.reverse();
					f.transport.setNow(f.transport.f.now + 2000);
				};
			}
			const run =
				fault === "original" ? f.run() : trialSource.run(supply, f.run);
			if (fault === "issued" || fault === "bound") {
				await run;
				assert.equal(f.result.passed, true);
				assert.equal(
					f.events.filter((e) => e === "bind").length,
					fault === "issued" ? 1 : 0,
				);
				assert.deepEqual(owners, ["51381248655/1", undefined]);
				assert.deepEqual(f.events.slice(-3), ["helm", "marker", "marker"]);
			} else {
				const expected =
					{
						material: { message: "PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE" },
						"log-denied": { message: "PREVIEW_LOG_STORAGE_UNAVAILABLE" },
					}[fault] ?? denied;
				await assert.rejects(
					run,
					fault === "lost" ? /binding response lost/ : expected,
				);
				assert.equal(f.result.passed, false);
				assert.equal(
					f.metadata.annotations[key + "p3-bootstrap-attempt"],
					undefined,
				);
				if (fault === "hold-expiry") {
					assert.equal(f.events[0], "bind");
					assert.equal(beforeHold, 2);
					assert.equal(f.reads, 5);
					assert(!f.events.includes("fence"));
				} else {
					assert.deepEqual(f.events, fault === "lost" ? ["bind"] : []);
					assert.equal(f.reads, 0);
				}
				if (
					![
						"changed",
						"material",
						"bind-expiry",
						"hold-expiry",
						"lost",
					].includes(fault)
				) {
					assert.equal(projections, 2);
					assert.deepEqual(operations, fault === "log-denied" ? ["auth"] : []);
					assert.equal(f.result.logParts, undefined);
				}
			}
			assert.equal(f.transport.f.reads.length, 3);
			assert.deepEqual(sources, fault === "original" ? [] : [[2, true]]);
			assert.equal(opened, 0);
		});
		for (const [name, binding] of Object.entries(bindings()))
			assert.equal(binding, original[name], `${fault} leaked ${name}`);
	}

	// A separate submission boundary. Supplying the complete issuance to
	// the writer cannot stand in for a decision on the runner's intent.
	await t.test(
		"the runner still requires admission for this intent",
		async (scenario) => {
			const { initialTrialBatch } = await import(measurementUrl);
			const original = process.env;
			const directory = join(tmpdir(), randomUUID(), ".secrets/p3");
			process.env = {
				AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE: join(
					directory,
					"evidence.json",
				),
			};
			scenario.after(() => {
				process.env = original;
			});
			const issues = trialScope();
			const {
				clusterUid,
				namespaceUid,
				installationId,
				configurationVersion,
				materialVersion,
				keySha256,
			} = issues[0];
			const reviewed = {
				action: "model",
				configurationVersion,
				materialVersion,
			};
			const jobs = new Map(
				["codex", "claude", "opencode", "pi"].map((templateId) => [
					templateId,
					{
						templateId,
						modelId: "test-model",
						modelOptionId: "test:model",
						reasoningLevel: "high",
						runtimeConfigVersion: "v1",
						validationContext: { clusterUid, namespaceUid, installationId },
					},
				]),
			);
			const job = jobs.get("codex");
			const codex = issues.find((item) => item.templateId === "codex");
			const reads = [];
			let receiver;
			const supply = () => ({
				scope: issues.map((issued) => ({
					issued,
					get receiver() {
						reads.push(issued.templateId);
						return receiver;
					},
				})),
				readKey() {
					reads.push("key");
				},
			});
			await trialSource.run(supply, async () => {
				const check = await initialTrialBatch(directory, jobs, reviewed);
				check(job, { keySha256 });
				assert.deepEqual(reads, []);
				for (const revoked of [false, true]) {
					const measurement = {
						measureId: randomUUID(),
						grantPublicKeySha256: sha("public"),
					};
					// Each runner owns one measurement. Its first submission seals
					// the receiver, even when that runner has no admission source.
					const { initialExecutionId, submitInitialTurn } = await import(
						`${measurementUrl}#${measurement.measureId}`
					);
					const executionId = initialExecutionId(measurement);
					const intent = sha(executionId);
					const agentId = randomUUID();
					if (revoked)
						receiver = {
							admit(turn, accept) {
								reads.push(turn.intentSha256);
								accept({ ...codex, ...turn, revoked: true });
							},
						};
					await assert.rejects(
						submitInitialTurn(
							measurement,
							"",
							intent,
							"v1",
							{
								schemaVersion: 4,
								executionSource: "eval",
								channelId: "isolated-template-validation",
								executionId,
								agentId,
								principal: { kind: "application", id: randomUUID() },
								keyBinding: { purpose: "agent-default", subjectId: agentId },
								selection: {
									modelOptionId: job.modelOptionId,
									reasoningLevel: job.reasoningLevel,
								},
							},
							{
								job,
								window: { reviewed, check() {} },
								claims: {
									issuedAt: Date.now() - 1000,
									expiresAt: Date.now() + 10000,
								},
								send() {
									reads.push("send");
								},
							},
						),
						denied,
					);
					assert.deepEqual(
						reads.splice(0),
						revoked ? ["codex", intent] : ["codex"],
					);
				}
				issues.find((item) => item.templateId === "pi").keyVersion +=
					"-rotated";
				assert.throws(() => check(job, { keySha256 }), denied);
				assert.deepEqual(reads, []);
			});
		},
	);
});

test("the preparation grant alone cannot read either withdrawal record", async (t) => {
	const f = await fixture(t);
	assert.throws(
		() => readPendingClaudePaseoWithdrawal(namespace, f.kube),
		/Forbidden GET/,
	);
	assert.throws(
		() => readPreviewCandidateWithdrawalAdoption(namespace, uid, f.kube),
		/Forbidden GET/,
	);
	assert.deepEqual(f.events, ["marker", "marker"]);
});

test("p3 prepared only with bootstrap access reaches both withdrawal reads and ordinary install", async (t) => {
	const f = await fixture(t);
	const { events } = f;
	await f.run();
	assert.equal(f.result.passed, true);
	assert.equal(f.result.p3.stage, "install");
	assert.equal(f.result.p3.previousRun, preparation);
	assert.deepEqual(events.slice(0, 4), ["bind", "marker", "marker", "history"]);
	assert.equal(events.filter((e) => e === "bind").length, 1);
	assert.deepEqual(events.slice(-3), ["helm", "marker", "marker"]);
});

test("p3 initial deadline fixture requires both original Registry links before binding", async (t) => {
	for (const field of ["initialRegistrySha256", "initialRegistry"]) {
		await t.test(field, async (scenario) => {
			const f = await fixture(scenario);
			delete f[field];
			await assert.rejects(f.run, {
				message: "PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE",
			});
			assert.deepEqual(f.events, []);
		});
	}
});

test("p3 installation rejects a stale registration or missing Registry input before binding", async (t) => {
	for (const fault of ["relay only", "shared node reader", "app", "node"]) {
		await t.test(fault, async (scenario) => {
			const f = await fixture(scenario);
			if (fault === "relay only") {
				f.materialRegistration = {
					files: [["material/relay-key", "text"]],
					keys: [],
				};
			} else if (fault === "shared node reader") {
				f.materialRegistration.keys[0][2] = "material/node.json";
			} else {
				delete f.materialContents[`material/${fault}.json`];
			}
			await assert.rejects(f.run, /PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE/);
			assert.deepEqual(f.events, []);
		});
	}
});

function freshMarker() {
	return {
		kind: "Secret",
		apiVersion: "v1",
		type: "Opaque",
		metadata: {
			name: markerName,
			namespace,
			uid: installationId,
			resourceVersion: "7",
			ownerReferences: [
				{ kind: "Namespace", apiVersion: "v1", name: namespace, uid },
			],
		},
		data: data({
			state: "initializing",
			freshDestroy: "true",
			inventoryComplete: "true",
			namespaceUid: uid,
			slot: "p3",
		}),
	};
}

test("an existing binding and same installation marker need neither another grant nor marker creation", async (t) => {
	const f = await fixture(t);
	f.bound = true;
	f.marker = freshMarker();
	await f.run();
	assert.deepEqual(f.events.slice(0, 3), ["marker", "marker", "history"]);
	assert.ok(!f.events.includes("bind") && !f.events.includes(markerName));
	assert.equal(f.result.passed, true);
});

test("a lost binding response stops immediately and reentry reads instead of replaying the write", async (t) => {
	const f = await fixture(t);
	f.afterBind = () => {
		throw Error("lost response");
	};
	await assert.rejects(f.run, /lost response/);
	assert.deepEqual(f.events, ["bind"]);
	f.status = { allowed: false };
	await assert.rejects(f.run, /PREVIEW_BOOTSTRAP_ACCESS_INVALID/);
	assert.deepEqual(f.events, ["bind"]);
	delete f.status;
	await f.run();
	assert.deepEqual(f.events.slice(0, 4), [
		"bind",
		"marker",
		"marker",
		"history",
	]);
	assert.equal(f.events.filter((e) => e === "bind").length, 1);
	assert.equal(f.result.passed, true);
});

test("only the protected initial stage may bind, with stable inputs and an unambiguous access decision", async (t) => {
	const cases = {
		installation: (f) => {
			f.metadata.labels[`${key}bootstrap-id`] = uid;
		},
		"evidence UID": (f) => {
			f.files[".secrets/p3/evidence.json"].namespace.uid = clusterUid;
		},
		"live UID": (f) => {
			f.metadata.uid = installationId;
		},
		source: (f) => {
			f.metadata.annotations[`${key}p3-prepared-source`] = "a".repeat(40);
		},
		branch: (f) => {
			f.metadata.annotations[`${key}p3-created-branch-sha256`] = sha("other");
		},
		creator: (f) => {
			f.metadata.annotations[`${key}p3-created-attempt`] = `${preparation}/2`;
		},
		"other prior publication": (f) => {
			f.previousRun--;
		},
		"no finalizer": (f) => {
			f.metadata.finalizers = [];
		},
		"missing predecessor": (f) => {
			delete f.metadata.annotations[`${key}p3-previous-uid`];
		},
		destroy: (f) => {
			f.metadata.annotations[`${key}p3-destroy-uid`] = uid;
		},
		"active bootstrap": (f) => {
			f.metadata.annotations[`${key}p3-bootstrap-attempt`] = "11/1";
		},
		terminating: (f) => {
			f.metadata.deletionTimestamp = new Date().toISOString();
		},
		"unknown phase": (f) => {
			delete f.metadata.labels[`${key}preview-status`];
		},
		"invalid deploy role": (f) => {
			f.files["environments/p3/deploy-access.yaml"].roleRef.name = "elsewhere";
		},
		"review error": (f) => {
			f.status = { allowed: false, evaluationError: "unknown" };
		},
		"explicit denial": (f) => {
			f.status = { allowed: false, denied: true };
		},
		"ambiguous review": (f) => {
			f.status = { allowed: "false" };
		},
		"changed before apply": (f) => {
			f.preview = () => {
				f.metadata.resourceVersion = "43";
			};
		},
		"changed materials": (f) => {
			f.preview = () => {
				f.changedMaterials = true;
			};
		},
		"temporary agent": (f) => {
			f.files["environments/p3/operator/single-agent-template-release.json"] =
				{};
		},
		"window closed": (f) => {
			f.preview = f.expire;
		},
	};
	for (const [name, mutate] of Object.entries(cases)) {
		await t.test(name, async (scenario) => {
			const f = await fixture(scenario);
			mutate(f);
			await assert.rejects(f.run, /PREVIEW_/);
			assert.deepEqual(f.events, []);
		});
	}
});

test("binding and withdrawal failures cannot reach the hold or mutate the marker", async (t) => {
	const cases = {
		"rejected apply": { refuse: true },
		"bad acknowledgment": { applyReply: "{}" },
		"Claude GET denied": { denied: 1 },
		"generic GET denied": { denied: 2 },
		"malformed response": { markerReply: "null" },
	};
	for (const [name, change] of Object.entries(cases)) {
		await t.test(name, async (scenario) => {
			const f = Object.assign(await fixture(scenario), change);
			await assert.rejects(f.run, /PREVIEW_|apply refused|Forbidden GET/);
			const reads = change.denied ?? (change.markerReply ? 1 : 0);
			assert.deepEqual(f.events, ["bind", ...Array(reads).fill("marker")]);
		});
	}
});

test("a change after binding, between the two withdrawal checks, during history or before hold stops installation", async (t) => {
	for (const when of [
		"after binding",
		"UID lost",
		"malformed second read",
		"second read",
		"history",
		"before hold",
	]) {
		await t.test(when, async (scenario) => {
			const f = await fixture(scenario);
			f.afterBind = () => {
				if (when === "after binding") f.metadata.uid = clusterUid;
			};
			f.onRead = (n) => {
				if (n === 1 && when === "UID lost") f.metadata.uid = "";
				if (n === 2 && when === "malformed second read") f.markerReply = "{}";
				if (
					(n === 2 && when === "second read") ||
					(n === 3 && when === "history") ||
					(n === 5 && when === "before hold")
				)
					f.marker = freshMarker();
			};
			await assert.rejects(f.run, /PREVIEW_/);
			assert.deepEqual(
				f.events.filter((e) => !["marker", "history"].includes(e)),
				["bind"],
			);
		});
	}
});

test("the existing Claude and generic readers still reject contradictory candidate or withdrawal state without reapplying access", async (t) => {
	for (const [field, state, reads] of [
		["claudePaseoWithdrawal", "changing", 1],
		["claudePaseoAdoption", "deployed", 3],
		["previousClaudePaseoAdoption", "changing", 2],
		["claudePaseoPlan", "initializing", 2],
		["previousDeployment", "initializing", 2],
		["namespaceUid", "initializing", 2],
	]) {
		await t.test(field, async (scenario) => {
			const f = await fixture(scenario);
			f.bound = true;
			f.marker = freshMarker();
			Object.assign(f.marker.data, data({ state, [field]: "{}" }));
			const before = structuredClone(f.marker);
			await assert.rejects(f.run, /PREVIEW_/);
			assert.deepEqual(f.marker, before);
			assert.deepEqual(f.events, Array(reads).fill("marker"));
		});
	}
});

test("an existing deployment or an unreachable status cannot fall back to the preparation grant", async (t) => {
	for (const [stage, bound] of [
		["install", true],
		["withdraw-codex", true],
		["withdraw-codex", false],
	]) {
		await t.test(`${stage} bound=${bound}`, async (scenario) => {
			const f = await fixture(scenario);
			f.stage = stage;
			f.bound = bound;
			f.metadata.labels[`${key}preview-status`] = "ready";
			f.marker = freshMarker();
			f.marker.data = data({
				state: "deployed",
				slot: "p3",
				namespaceUid: uid,
				branch: "main",
				sourceSha: source,
				runId: String(preparation),
				attempt: "1",
				revision: "1",
				configurationVersion: f.previousVersion,
			});
			await assert.rejects(
				f.run,
				bound ? /PREVIEW_P3_SEQUENCE_UNVERIFIED/ : /PREVIEW_STATUS_UNAVAILABLE/,
			);
			assert.deepEqual(f.events, bound ? ["marker", "marker"] : ["marker"]);
		});
	}
});

function candidateMarker() {
	const run = { runId: String(preparation + 1), attempt: "1" };
	const hash = sha("candidate");
	const role = {
		image: `registry.invalid/test@sha256:${hash}`,
		assemblySha256: hash,
		configurationUid: uid,
	};
	const receipt = {
		schemaVersion: 1,
		slot: "p3",
		namespace,
		namespaceUid: uid,
		installationId,
		clusterUid,
		markerUid: installationId,
		release: "agent-infra",
		revision: 2,
		source,
		agentId: "test-agent",
		configurationRevision: 1,
		runtimeRevision: 1,
		imageDigest: `sha256:${hash}`,
		scopeSha256: hash,
		validUntil: Date.now() - 1000,
		bindingSha256: hash,
		archiveSha256: hash,
		manifestSha256: hash,
		plan: run,
		installed: run,
		verified: run,
		scopeRelease: run,
		api: role,
		worker: role,
	};
	const withdrawal = {
		scope: {
			namespace,
			validUntil: receipt.validUntil,
			sha256: hash,
			identitySha256: hash,
			claudePaseo: {
				slot: "p3",
				namespaceUid: uid,
				installationId,
				clusterUid,
				agentId: receipt.agentId,
				configurationRevision: 1,
				templateId: "claude",
				transport: "paseo-sdk-pod",
				imageDigest: receipt.imageDigest,
				browserDeclarationSha256: sha(approvedBytes()),
			},
		},
		writer: run,
		target: { branch: "main", sourceSha: source },
		priorRevision: 1,
		revision: 2,
		deploymentUid: uid,
		worker: { name: "worker", uid, containerId: "container" },
		replicaSet: { name: "worker", uid },
		archive: "synthetic",
		manifestSha256: hash,
	};
	return { run, receipt, withdrawal };
}

test("a failed install readback cannot confirm the next p3 version", async (t) => {
	const f = await fixture(t);
	f.rolloutVersion = f.previousVersion;
	await assert.rejects(f.run, /PREVIEW_P3_SEQUENCE_UNVERIFIED/);
	assert.equal(f.result.passed, false);
	assert.equal(f.result.p3, undefined);
	assert.equal(f.events.filter((event) => event === "bind").length, 1);
});

test("a prior candidate from another publication or version is refused before withdrawal", async (t) => {
	for (const field of ["previousRun", "previousVersion"]) {
		await t.test(field, async (scenario) => {
			const f = await fixture(scenario);
			const { run, receipt } = candidateMarker();
			f.bound = true;
			f.stage = "withdraw-codex";
			f.previousRun = Number(run.runId);
			f.metadata.labels[`${key}preview-status`] = "ready";
			f.marker = freshMarker();
			f.marker.data = data({
				state: "deployed",
				slot: "p3",
				namespaceUid: uid,
				branch: "main",
				sourceSha: source,
				...run,
				revision: "2",
				configurationVersion: f.previousVersion,
				claudePaseoAdoption: receipt,
			});
			f[field] = field === "previousRun" ? preparation : uid;
			await assert.rejects(f.run, /PREVIEW_P3_SEQUENCE_UNVERIFIED/);
			assert.deepEqual(f.events, ["marker", "marker"]);
		});
	}
});

for (const claude of [false, true]) {
	const stage = claude ? "withdraw-claude" : "withdraw-codex";
	test(`${stage} retains its existing path and cannot become an initial install`, async (t) => {
		const f = await fixture(t);
		const { run, receipt, withdrawal } = candidateMarker();
		f.bound = true;
		f.stage = stage;
		f.previousRun = Number(run.runId);
		f.metadata.labels[`${key}preview-status`] = "ready";
		f.marker = freshMarker();
		f.marker.data = data({
			state: "deployed",
			slot: "p3",
			namespaceUid: uid,
			branch: "main",
			sourceSha: source,
			...run,
			revision: "2",
			configurationVersion: f.previousVersion,
			claudePaseoAdoption: receipt,
			...(claude && { claudePaseoWithdrawal: withdrawal }),
		});
		await f.run();
		assert.equal(f.result.p3.stage, stage);
		assert.deepEqual(
			f.events.filter((e) => e !== "marker"),
			claude ? ["helm"] : ["coordinator", "helm"],
		);
	});
	test(
		stage +
			" recorded in an initializing namespace prevents ordinary installation",
		async (t) => {
			const f = await fixture(t);
			const { run, receipt, withdrawal } = candidateMarker();
			f.bound = true;
			f.marker = freshMarker();
			f.marker.data = data({
				state: "deployed",
				slot: "p3",
				namespaceUid: uid,
				sourceSha: source,
				...run,
				revision: "2",
				claudePaseoAdoption: receipt,
				...(claude && { claudePaseoWithdrawal: withdrawal }),
			});
			await assert.rejects(
				f.run,
				/PREVIEW_CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE/,
			);
			assert.deepEqual(
				f.events,
				claude ? ["marker"] : ["marker", "marker", "marker", "coordinator"],
			);
		},
	);
}

// All boundaries below use deployPreview, including its real access decision,
// both withdrawal readers, namespace fences and protected material readback.
for (const earlier of ["outer", "evidence"]) {
	test(
		"initial Apply uses the earlier " +
			earlier +
			" deadline throughout bootstrap",
		async (t) => {
			const writes = [
				"bind",
				"fence",
				"status-access",
				markerName,
				"tls",
				"fence",
				"preview-installation-material",
				"helm",
			];
			const originalLog = "preview-log-51381248655-1-1";
			const rejectExpiredInput = async (scenario, f) => {
				if (earlier === "evidence")
					return assert.rejects(f.run, /PREVIEW_INITIAL_NETWORK_INVALID/);

				// After the old cutoff Apply must find its own reviewed scope before
				// reading the delivery or even submitting a log access review.
				const file = new URL(
					"../.github/p3-remaining-6045.json",
					import.meta.url,
				);
				const read = fs.readFileSync;
				let attempts = 0;
				scenario.mock.method(fs, "readFileSync", (target, ...args) => {
					if (target?.href !== file.href) return read(target, ...args);
					attempts++;
					throw Object.assign(new Error("missing review"), { code: "ENOENT" });
				});
				syncBuiltinESMExports();
				const prefix = [...f.events];
				const prior = [...f.afterExpiry];
				if (prefix.length) assert.equal(prior.at(-1), originalLog);
				await assert.rejects(f.run, { message: "PREVIEW_P3_SCOPE_UNVERIFIED" });
				assert.equal(attempts, 1);
				assert.deepEqual(f.afterExpiry, prior);
				assert.equal(f.result.passed, false);
				assert.deepEqual(f.events, prefix);
			};
			const setup = async (scenario) => {
				// The cutoff case models the missing first review, before either
				// later measurement existed in the executor's checkout.
				if (earlier === "outer") mockMeasurementCheckout(scenario);
				const f = await fixture(scenario, earlier);
				const expires = Date.parse(f.files[initialEvidenceFile].expiresAt);
				assert.equal(expires < p3Deadline, earlier === "evidence");
				const end = Math.min(expires, p3Deadline);
				scenario.mock.timers.setTime(end - 1);
				f.afterExpiry = [];
				const expire = (late = 0) => {
					scenario.mock.timers.setTime(end + late);
					f.beforeRequest = (args, input) => {
						const log =
							args[0] === "create" && args.includes(`${namespace}-logs`);
						f.afterExpiry.push(log ? JSON.parse(input).metadata.name : args[0]);
					};
				};
				const issued = () => f.events.filter((event) => writes.includes(event));
				f.restore = (check) => {
					check();
					f.events.push("tls");
				};
				return { f, expire, issued };
			};
			for (const [point, count] of [
				["on entry", 0],
				["last read before deploy binding", 0],
				["after binding", 1],
				["hold internal GET", 1],
				["after hold", 2],
				["read before status access", 2],
				["after status access", 3],
				["last namespace read before marker", 3],
				["after marker", 4],
				["certificate internal read", 4],
				["after certificate", 5],
				["ready internal GET", 5],
				["after ready", 6],
				["material identity read", 6],
				["after material", 7],
				["after accepted Helm", 8],
			]) {
				await t.test(point, async (scenario) => {
					const { f, expire, issued } = await setup(scenario);
					let crossed = false;
					let dry = false;
					let holdReads = 0;
					const cross = () => {
						crossed = true;
						expire();
					};
					if (point === "on entry") cross();
					f.preview = () => {
						dry = true;
					};
					f.restore = (check) => {
						if (point === "certificate internal read") cross();
						check();
						f.events.push("tls");
						if (point === "after certificate") cross();
						f.events.push("tls-readback");
					};
					f.afterRequest = (args) => {
						if (crossed) return;
						const raw =
							args.join(" ") === "get namespace " + namespace + " -o json";
						const last = f.events.at(-1);
						const ready = f.metadata.labels[key + "preview-status"] === "ready";
						if (
							point === "last read before deploy binding" &&
							dry &&
							!f.bound &&
							raw
						)
							cross();
						if (point === "after binding" && last === "bind") cross();
						if (
							point === "hold internal GET" &&
							raw &&
							f.reads === 5 &&
							++holdReads === 2
						)
							cross();
						if (point === "after hold" && last === "fence" && !ready) cross();
						if (
							point === "read before status access" &&
							last === "fence" &&
							!ready &&
							args[0] === "get"
						)
							cross();
						if (point === "after status access" && last === "status-access")
							cross();
						if (
							point === "last namespace read before marker" &&
							f.reads === 6 &&
							args[1] === "namespace" &&
							args[2] === namespace
						)
							cross();
						if (point === "after marker" && last === markerName) cross();
						if (
							point === "ready internal GET" &&
							raw &&
							last === "tls-readback"
						)
							cross();
						if (point === "after ready" && last === "fence" && ready) cross();
						if (
							point === "material identity read" &&
							ready &&
							args[0] === "--kubeconfig" &&
							args.includes("namespace") &&
							args.includes(namespace)
						)
							cross();
						if (
							point === "after material" &&
							last === "preview-installation-material"
						)
							cross();
						if (point === "after accepted Helm" && last === "helm") cross();
					};
					if (count === writes.length) {
						await f.run();
						assert.equal(f.result.passed, true);
						assert.deepEqual(f.events.slice(-3), ["helm", "marker", "marker"]);
					} else if (point === "on entry" && earlier === "outer") {
						await rejectExpiredInput(scenario, f);
					} else if (point === "after binding") {
						// The accepted binding remains. Material revalidation wraps
						// the deadline refusal before its GET. Only log cleanup may run.
						await assert.rejects(f.run, {
							message: "PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE",
						});
						assert.equal(f.result.passed, false);
						assert.equal(f.bound, true);
						assert.equal(f.reads, 0);
						assert.deepEqual(f.afterExpiry, [originalLog]);
					} else {
						await assert.rejects(
							f.run,
							/PREVIEW_(INITIAL_NETWORK_INVALID|DEPLOY_INPUT_INVALID|P3_SEQUENCE_UNVERIFIED|NETWORKPOLICY_INPUT_INVALID)/,
						);
						assert.equal(f.result.passed, false);
					}
					assert(crossed, point);
					assert.deepEqual(issued(), writes.slice(0, count));
					if (count >= 5) assert(f.events.includes("tls-readback"));
				});
			}
			for (const [name, count] of [
				["hold", 2],
				["status access", 3],
				["marker", 4],
				["ready", 6],
			]) {
				await t.test(
					`timeout after accepted ${name} keeps the original attempt and stops re-entry`,
					async (scenario) => {
						const { f, expire, issued } = await setup(scenario);
						f.afterRequest = () => {
							if (issued().length !== count) return;
							delete f.afterRequest;
							expire(1);
							throw Error("request timed out");
						};
						await assert.rejects(f.run, /request timed out/);
						assert.equal(f.result.passed, false);
						assert(f.result.logParts > 0);
						await rejectExpiredInput(scenario, f);
						assert.deepEqual(issued(), writes.slice(0, count));
						if (count >= 4) assert.equal(f.marker.metadata.uid, installationId);
					},
				);
			}
			await t.test(
				"unacknowledged binding cannot be replayed after expiry",
				async (scenario) => {
					const { f, expire, issued } = await setup(scenario);
					f.afterBind = () => {
						expire();
						throw Error("lost response");
					};
					await assert.rejects(f.run, /lost response/);
					delete f.afterBind;
					await rejectExpiredInput(scenario, f);
					assert.deepEqual(issued(), ["bind"]);
					assert.equal(f.reads, 0);
				},
			);
			await t.test(
				"resumed marker still checks the ready fence after its read",
				async (scenario) => {
					const { f, expire, issued } = await setup(scenario);
					f.bound = true;
					f.marker = freshMarker();
					f.afterRequest = (args) => {
						if (f.events.at(-1) === "tls" && args[1] === "namespace") expire();
					};
					await assert.rejects(f.run, /PREVIEW_INITIAL_NETWORK_INVALID/);
					assert.deepEqual(issued(), ["fence", "status-access", "tls"]);
					assert.deepEqual(f.events.slice(0, 3), [
						"marker",
						"marker",
						"history",
					]);
				},
			);
			await t.test(
				"late material create with lost response is read back once and never resent",
				async (scenario) => {
					const { f, expire, issued } = await setup(scenario);
					let readbacks = 0;
					f.afterRequest = (args) => {
						if (!f.store) return;
						if (args.includes("create") && args.includes(namespace)) {
							expire();
							throw Error("response lost");
						}
						if (
							args.includes("get") &&
							args.includes("preview-installation-material")
						)
							readbacks++;
					};
					await assert.rejects(f.run, /PREVIEW_INITIAL_NETWORK_INVALID/);
					assert.equal(readbacks, 1);
					assert.deepEqual(issued(), writes.slice(0, 7));
					await rejectExpiredInput(scenario, f);
					assert.deepEqual(issued(), writes.slice(0, 7));
					assert.equal(readbacks, 1);
				},
			);
		},
	);
}
