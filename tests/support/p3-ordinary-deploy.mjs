import assert from "node:assert/strict";
import child from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { paseoTemplateBinding } from "../../deploy/ack/paseo-template.mjs";
import {
	adoptionKeys,
	pack,
	preflightCapacityInputSha256,
	profileKey,
} from "../../deploy/ack/preflight-results.ts";
import {
	configurationArchiveBytes,
	previewConfigurationArchivePath,
	previewConfigurationPackageBinding,
	previewConfigurationVersionPath,
} from "../../deploy/ack/preview-configuration-package.ts";
import { applyPreviewHelm } from "../../deploy/ack/preview-helm-write.ts";
import {
	createPreviewOrdinaryDiff,
	ordinaryPackageSnapshot,
	previewOrdinaryDiffPath,
} from "../../deploy/ack/preview-ordinary-diff.ts";
import {
	p3Application,
	p3Branch,
} from "../../deploy/ack/preview-p3-sequence.ts";
import { measurePreviewTemplatePreflight } from "../../deploy/ack/preview-template-preflight.ts";
import { templatePreflightValidationReceipt } from "../../deploy/ack/template-validation.mjs";
import { adoptTemplateValidationV2 } from "../../packages/model-catalog/dist/index.mjs";
import {
	piContainerResources,
	workloadResourceConfigurationHashV1,
} from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { writeNetworkPolicyEvidence } from "./networkpolicy-evidence.mjs";
import { p3AppSource, p3Run, validationContext } from "./p3-model-egress.mjs";
import { approvedBytes } from "./p3-preview-release.mjs";

export const installation = {
	namespaceUid: "11111111-1111-4111-8111-111111111111",
	installationId: "22222222-2222-4222-8222-222222222222",
	clusterUid: "33333333-3333-4333-8333-333333333333",
};
const { namespaceUid, installationId, clusterUid } = installation;
const { namespace } = validationContext;
const previousVersion = "44444444-4444-4444-8444-444444444444";
const version = "55555555-5555-4555-8555-555555555555";
const repository = "AgoraIO-Extensions/agent-infra";
const encode = (v) =>
	Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64");
const encoded = (obj) =>
	Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, encode(v)]));
const moduleUrl = (name) =>
	new URL(`../../deploy/ack/${name}.ts`, import.meta.url).href;

// An existing synthetic Helm revision, built independently of the writer.
// It is input to reuse/withdrawal only. No child produces a successful Turn.
export function installedArchive(input, context, transports, start, selected) {
	const source = context.sourceCommit;
	const bytes = readFileSync(
		join(
			input.slot.laneRoot,
			".secrets/p3/config/worker/session-capacity.json",
		),
	);
	const policy = JSON.parse(bytes);
	const { resources, storageSize, storageClassName, resourceProfileRef } =
		policy;
	const images = input.release.manifests["templates-amd64"].images;
	const hash = (value) => createHash("sha256").update(value).digest("hex");
	const files = {};
	const record = (templateId, validatedAt, kind) => {
		const transport = kind ? "paseo-sdk-pod" : transports[templateId];
		const sdk = transport && paseoTemplateBinding(templateId, transport);
		const driver = templateId === "opencode" ? "acp" : templateId;
		const imageDigest = images[templateId].digest;
		const executionId = "prior-" + (kind ?? "421-1") + "-" + templateId;
		const candidate = {
			schemaVersion: 1,
			sourceCommit: source,
			templateId,
			driver,
			imageDigest,
			configurationRevision: "rev-1",
			modelId: "test-model",
			executionId,
			status: "passed",
			evidenceKind: "real-runtime-model",
			validatedAt,
			validUntil: validatedAt + 3600000,
		};
		const terminal = { terminalStatus: "completed", modelOperationCount: 1 };
		const preflight = templatePreflightValidationReceipt({
			...candidate,
			...terminal,
			scope: "isolated-template-real-model",
			modelFactSource: "protected-driver-journal",
			validationTarget: context,
			transport,
			transportEvidence: sdk?.evidence,
			...(kind === "paseo-stdio" && {
				provider: templateId,
				paseoVersion: "0.17.4",
				sessionLayout: "session-sandbox",
				stdioRelaySha256: hash("prior"),
			}),
		});
		const validation = adoptTemplateValidationV2({
			candidate,
			context,
			adoptedAt: start + 60000,
			candidateFileSha256: hash(JSON.stringify(candidate)),
			preflightFileSha256: hash(JSON.stringify(preflight)),
		});
		const resourceConfigurationHash =
			workloadResourceConfigurationHashV1(policy);
		const receipt = {
			schemaVersion: 1,
			scope: "ack-runtime-capacity",
			sourceCommit: source,
			imageDigest,
			...terminal,
			transport,
			maximumConcurrentExecutions: 1,
			submittedAt: validatedAt,
			completedAt: validatedAt,
			replyMatched: true,
			storageSize,
			storageClassName,
			resourceConfigurationHash,
			observedResources: resources,
			...(sdk && {
				observedContainerResources: [
					{
						name: "runtime",
						resources: piContainerResources(resources, "host"),
					},
					{
						name: sdk.companionName,
						resources: piContainerResources(resources, "pi"),
					},
				],
			}),
		};
		const conformanceEvidenceHash = hash(JSON.stringify(receipt));
		const profile = {
			schemaVersion: 1,
			imageDigest,
			resourceProfileRef,
			resourceConfigurationHash,
			maximumConcurrentExecutions: 1,
			conformanceEvidenceHash,
		};
		const folder = "evidence/" + (kind ?? "template-validation/" + templateId);
		files[folder + "/candidate.json"] = encode(candidate);
		files[folder + "/preflight.json"] = encode(preflight);
		files["evidence/capacity/" + conformanceEvidenceHash + ".json"] =
			encode(receipt);
		if (!kind)
			files["api/template-validation-" + templateId + ".json"] =
				encode(validation);
		else {
			const { paseoStdioSelection, claudePaseoCandidate } = input.chart.values;
			const stdio = kind === "paseo-stdio";
			const { claudePaseo, ...scope } = claudePaseoCandidate ?? {};
			const binding = encode({
				schemaVersion: 1,
				validation,
				capacity: profile,
				preflight: encode(preflight),
				scope: stdio ? paseoStdioSelection.scope : scope,
				target: stdio
					? {
							...paseoStdioSelection.target,
							installedRun: Number(input.env.GITHUB_RUN_ID),
							installedAttempt: 1,
						}
					: claudePaseo,
				imageRepository:
					"registry.example.test/project/agent-infra/preview/p3/agent-runtime-" +
					templateId,
			});
			for (const role of ["api", "worker"])
				files[role + "/" + kind + "-candidate-binding.json"] = binding;
		}
		return profile;
	};
	const profiles = ["codex", "claude", "opencode", "pi"].map((id, i) =>
		record(id, start + i * 10000),
	);
	files[profileKey] = encode({ schemaVersion: 1, profiles });
	if (selected === "claude") record(selected, start + 40000, "claude-paseo");
	if (selected) record(selected, start + 50000, "paseo-stdio");
	return pack(
		{ source, capacity: preflightCapacityInputSha256(bytes), files },
		[],
	);
}

// Dispatch checkout, material projection and cluster mutations are isolated.
// Keep the input reader, status checks, both real writers and the App validator.
export function checkoutSource(sha, dir) {
	if (sha === p3Application) return symlinkSync(p3AppSource, dir);
	assert.equal(sha, p3Run.GITHUB_SHA);
	const root = join(dir, "deploy/ack");
	const executor = join(dir, "../../executor");
	symlinkSync(executor, dir);
	const stub = (name, body) => writeFileSync(join(root, `${name}.ts`), body);
	for (const name of [
		"preview-template-preflight",
		"preview-claude-paseo-withdrawal",
	])
		stub(name, `export * from "${moduleUrl(name)}";`);
	stub(
		"preview-material",
		"export const verifyPreviewSlotMaterial=()=>{},verifyPreviewMaterialProjection=()=>({});",
	);
	stub("preview-registry-pull", "export const verifyPreviewPullImages=()=>{};");
	stub(
		"preview-single-agent",
		"export const hasPreviewSingleAgentInput=()=>false,readInstalledPreviewSingleAgentRelease=()=>({});",
	);
	stub(
		"preview-helm-write",
		'export { isolatedHelm as applyPreviewHelm } from "' +
			import.meta.url +
			'";',
	);
}

async function loadWriter() {
	const writer = `${moduleUrl("preview-deploy")}?ordinary`;
	const mocks = {
		"./source-checkout.ts": `export {checkoutSource} from "${import.meta.url}";`,
		"./preview-bootstrap.ts":
			'export * from "' +
			moduleUrl("preview-bootstrap") +
			'"; export const validatePreviewRoleBindings=()=>{},bootstrapPreviewInstallation=async(_s,_w,_e,kube)=>kube.scenario.uid;',
		"./preview-deploy-materials.ts":
			"export const projectPreviewDeployMaterials=(_s,_e,kube)=>()=>kube.scenario.checkMaterials?.();",
		"./preview-installation.ts":
			'export * from "' +
			moduleUrl("preview-installation") +
			'"; export const restorePreviewMaterial=()=>({}),persistPreviewMaterial=()=>{},preparePreviewDeployment=()=>"' +
			namespaceUid +
			'";',
	};
	const hooks = registerHooks({
		resolve(name, ctx, next) {
			return ctx.parentURL === writer && Object.hasOwn(mocks, name)
				? next(`data:text/javascript,${encodeURIComponent(mocks[name])}`, ctx)
				: next(name, ctx);
		},
	});
	try {
		return await import(writer);
	} finally {
		hooks.deregister();
	}
}

export function isolatedHelm(input) {
	const s = input.kube.scenario;
	s.checkout = input.env.GITHUB_WORKSPACE;
	s.steps.push("helm");
	s.atHelm?.(input);
	return applyPreviewHelm(input, {
		verifyPreviewPlatformAccess: () => true,
		verifyRenderedPreviewRegistry() {},
		verifyPreviewPullImages() {},
		runPreviewNetworkPolicy() {},
		readPreviewPaseoStdioSelection() {},
		previewSingleAgentRelease() {},
		bootstrapPreviewRegistryPull() {},
		previewClusterInventory: () => ({ objects: [] }),
		runPreviewCertificate() {},
		updateSlot(phase) {
			if (phase === "values") return {};
			s.steps.push(phase);
			s.atMarker?.(phase);
			return "8";
		},
		renderPreviewChart({ options, release, slot, work }) {
			s.steps.push(options.pending ? "pending" : "final");
			if (!options.pending) {
				const root = join(slot.laneRoot, ".secrets/p3");
				const values = structuredClone(s.input.chart.values);
				const config = values.values.configuration;
				for (const key of [...adoptionKeys, profileKey]) {
					const [role, name] = key.split("/");
					config[role][name] = readFileSync(
						join(root, "release-config", p3Application, key),
					).toString("base64");
				}
				config.worker["session-capacity.json"] = readFileSync(
					join(root, "config/worker/session-capacity.json"),
				).toString("base64");
				s.generated = join(work, "values.json");
				writeFileSync(
					s.generated,
					JSON.stringify({
						...values.values,
						deploymentRelease: release,
						postgres: { bootstrapInstallationId: installationId },
					}),
					{ flag: "wx", mode: 0o600 },
				);
				return { ...s.input.chart, values, valuesArgs: ["-f", s.generated] };
			}
			return { ...s.input.chart, valuesArgs: [] };
		},
		async measurePreviewTemplatePreflight(args) {
			s.steps.push("measure");
			assert.equal(
				JSON.parse(
					readFileSync(
						join(args.slot.laneRoot, "environments/p3/template-preflight.json"),
					),
				).attempts,
				2,
			);
			s.atMeasure?.(args);
			const file = await measurePreviewTemplatePreflight(args);
			s.reused = readFileSync(file, "utf8");
			s.afterMeasure?.(file);
			return file;
		},
	});
}

// Supply only synthetic control-plane reads. Stop on the original --set-file;
// neither a Helm deployment nor a model acceptance is simulated by this stop.
export async function ordinaryDeployment(t, s, original) {
	const { deployPreview, previewAppSourceIo } = await loadWriter();
	const root = s.input.slot.laneRoot;
	const read = (path) => JSON.parse(readFileSync(join(root, path)));
	const env = {
		...p3Run,
		GITHUB_RUN_ID: "422",
		GITHUB_REPOSITORY: repository,
		GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/deploy-preview.yml@refs/heads/main`,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_EVENT_PATH: join(root, "event.json"),
		RUNNER_TEMP: root,
		KUBERNETES_OIDC_AUDIENCE: "test",
		PREVIEW_PRIVATE_SHA: "d".repeat(40),
		PREVIEW_CONFIGURATION_VERSION: version,
		PREVIEW_RELEASE: encode({
			...s.input.release,
			source: { ...s.input.release.source, branchSha256: p3Branch },
		}),
	};
	writeFileSync(
		env.GITHUB_EVENT_PATH,
		JSON.stringify({
			inputs: {
				command: "deploy",
				branch: "main",
				slot: "p3",
				source_sha: p3Application,
				browser_declaration: approvedBytes(),
			},
		}),
	);
	const evidence = await writeNetworkPolicyEvidence(root, {
		namespace,
		namespaceUid,
		kubeSystemNamespaceUid: clusterUid,
	});
	const policy = JSON.parse(
		readFileSync(evidence.env.ACK_NETWORKPOLICY_EVIDENCE_FILE),
	);
	policy.namespace.platformAgentAdmissionSha256 = "a".repeat(64);
	const capacity = ".secrets/p3/config/worker/session-capacity.json";
	const before = {
		schemaVersion: 1,
		slot: "p3",
		version: previousVersion,
		sourceSha: env.PREVIEW_PRIVATE_SHA,
		namespace,
		installationId,
		namespaceUid,
		files: encoded({
			"values-p3.yaml": "{}",
			"values-generic-chart-p3.yaml": "{}",
			"environments/p3/lane.json": {
				...read("environments/p3/lane.json"),
				productionHosts: [],
			},
			"environments/p3/template-preflight.json": read(
				"environments/p3/template-preflight.json",
			),
			"environments/p3/deploy-materials.json": { files: {} },
			".secrets/p3/secrets.json": { items: {} },
			".secrets/p3/evidence.json": policy,
			".secrets/p3/material/installation.json": {
				schemaVersion: 1,
				environment: "p3",
				namespace,
				installationId,
				namespaceUid,
			},
			[capacity]: read(capacity),
		}),
	};
	const after = {
		...before,
		version,
		files: { ...before.files, "values-p3.yaml": encode("foo: bar") },
	};
	const previousApply = {
		run: 421,
		attempt: 1,
		creator: { run: 420, attempt: 1 },
		source: { uid: "source", resourceVersion: "7" },
		snapshot: ordinaryPackageSnapshot(before, 1),
	};
	const descriptor = createPreviewOrdinaryDiff({
		before,
		after,
		previousApply,
		purpose: "synthetic ordinary change",
		startsAt: s.now - 60000,
		expiresAt: s.now + 1800000,
	});
	function delivery() {
		assert.equal(read("environments/p3/template-preflight.json").attempts, 2);
		const pkg = {
			...after,
			files: {
				...after.files,
				[previewOrdinaryDiffPath]: encode(s.descriptor),
			},
		};
		const config = previewConfigurationPackageBinding(pkg);
		const packed = gzipSync(
			JSON.stringify({
				...pkg.files,
				[previewConfigurationArchivePath]:
					configurationArchiveBytes(pkg).toString("base64"),
				[previewConfigurationVersionPath]: encode(config),
			}),
		);
		const binding = {
			slot: "p3",
			commit: env.PREVIEW_PRIVATE_SHA,
			run: env.GITHUB_RUN_ID,
			attempt: "1",
			sha256: createHash("sha256").update(packed).digest("hex"),
			configurationVersion: version,
			configurationSha256: config.packageSha256,
			p3Stage: "ordinary",
			previousRun: 421,
			previousAttempt: 1,
			previousVersion,
			sourceIdentity: { uid: "source", resourceVersion: "8" },
			ordinaryDiffDigest: descriptor.diffDigest,
			ordinarySource: previousApply.source,
			...s.binding,
		};
		return {
			"binding.json": encode(binding),
			"inputs.gz": packed.toString("base64"),
		};
	}
	const origin = {
		slot: "p3",
		branch: "main",
		sourceSha: p3Application,
		runId: "421",
		attempt: "1",
	};
	const status = {
		...origin,
		state: "deployed",
		namespaceUid,
		revision: "1",
		configurationVersion: previousVersion,
	};
	const kube = (args, body) => {
		const [op, kind, name] = args.slice(
			args.findIndex((a) => ["get", "auth", "create"].includes(a)),
		);
		if (op === "auth") return "yes";
		if (op === "create" && kind === "-n" && name === `${namespace}-logs`)
			return "synthetic-log";
		if (op === "create" && kind === "--raw")
			return JSON.stringify({
				...JSON.parse(body),
				status: { allowed: false },
			});
		assert.equal(op, "get");
		if (kind === "namespace") {
			const uid = name === namespace ? s.uid : clusterUid;
			if (args.at(-1).startsWith("jsonpath")) return uid;
			return JSON.stringify({
				metadata: {
					name,
					uid,
					creationTimestamp: "2026-12-23T17:00:00Z",
					labels: {
						"agent-infra.agora.io/environment": "p3",
						"agent-infra.agora.io/bootstrap-id": installationId,
						"agent-infra.agora.io/preview-status": "ready",
					},
				},
			});
		}
		if (kind === "secret" && name === "p3-deploy-input")
			return JSON.stringify({
				type: "Opaque",
				metadata: {
					name,
					namespace: "agent-infra-preview-control",
					resourceVersion: "7",
				},
				data: delivery(),
			});
		if (kind === "secret" && name === "preview-slot-status")
			return JSON.stringify({
				metadata: { name, namespace, uid: "marker", resourceVersion: "7" },
				data: encoded(s.status),
			});
		if (kind === "--raw")
			return JSON.stringify({
				metadata: { name: name.split("/").at(-2), namespace, generation: 1 },
				spec: { replicas: 1 },
				status: { observedGeneration: 1, readyReplicas: 1 },
			});
		if (kind === "ingress" || kind === "pods")
			return JSON.stringify({ items: [] });
		if (
			kind === "validatingadmissionpolicy" ||
			args.includes("--ignore-not-found")
		)
			return "";
		assert.fail(args.join(" "));
	};
	kube.scenario = s;
	s.command = (cmd, args) => {
		if (cmd === "git") {
			assert.equal(args[0], "check-ref-format");
			return { status: 0 };
		}
		assert.equal(cmd, "kubectl");
		return { status: 0, stdout: kube(args) };
	};
	t.mock.method(previewAppSourceIo, "onMain", (sha) => sha === p3Application);
	t.mock.method(child, "execFileSync", (cmd, args, options) => {
		if (cmd === "pnpm") return;
		if (cmd === "kubectl") return Buffer.from(kube(args, options.input));
		assert.equal(cmd, "helm");
		if (args.includes("list")) return "agent-infra";
		if (args.includes("values")) return JSON.stringify(s.installed);
		assert(args.includes("upgrade") && args.includes("--set-file"));
		s.consumed = readFileSync(
			args[args.indexOf("--set-file") + 1].split("=")[1],
			"utf8",
		);
		throw new Error("ISOLATED_HELM_STOP");
	});
	t.mock.method(console, "log", (text) => {
		s.result = JSON.parse(text);
	});
	syncBuiltinESMExports();
	s.input.initialRelay = undefined;
	s.input.initialDeadline = undefined;
	// Read the installed projections independently of the returned archive.
	s.mounted = original;
	return ({
		origin: writer,
		status: prior,
		expiresAt,
		installationId: installed,
		...change
	}) => {
		Object.assign(s, {
			origin: { ...origin, ...writer },
			archive: original,
			revision: 1,
			uid: namespaceUid,
			status: { ...status, ...prior },
			descriptor: structuredClone(descriptor),
			binding: {},
			steps: [],
			reads: 0,
			consumed: undefined,
			reused: undefined,
			atHelm: undefined,
			atMeasure: undefined,
			afterMeasure: undefined,
			atMarker: undefined,
			onArchiveRead: undefined,
			checkMaterials: undefined,
			result: undefined,
			fault: undefined,
			...change,
		});
		if (expiresAt) s.descriptor.expiresAt = expiresAt;
		if (installed)
			s.descriptor.previousApply.snapshot.installationId = installed;
		s.input.assertMaterialsCurrent();
		return deployPreview(env, { kube });
	};
}
