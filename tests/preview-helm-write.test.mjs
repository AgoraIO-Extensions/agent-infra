import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { parseAllDocuments, stringify } from "yaml";
import { readPlatformAgentAdmissionV1 } from "../deploy/ack/networkpolicy-enforcement.mjs";
import {
	pack,
	paseoStdioBindingFile,
	unpack,
} from "../deploy/ack/preflight-results.ts";
import {
	readClaudePaseoWithdrawalHosts,
	watchClaudePaseoSignerExit,
} from "../deploy/ack/preview-claude-paseo-withdrawal.ts";
import { previewStepErrorCodes } from "../deploy/ack/preview-deploy.ts";
import { applyPreviewHelm } from "../deploy/ack/preview-helm-write.ts";
import { runPreviewNetworkPolicy } from "../deploy/ack/preview-networkpolicy.ts";
import {
	p3Application,
	p3Deadline,
} from "../deploy/ack/preview-p3-sequence.ts";
import { previewSingleAgentRelease } from "../deploy/ack/preview-single-agent.ts";
import { updateSlot } from "../deploy/ack/preview-slot-writer.ts";
import { main as previewStatus } from "../deploy/ack/preview-status.ts";
import { measurePreparedPreviewJobs } from "../deploy/ack/preview-template-preflight.ts";
import {
	verifyLivePreviewClaudePaseo,
	verifyLivePreviewPaseoStdio,
	verifyPreviewWorkers,
} from "../deploy/ack/preview-verify.ts";
import {
	adoptTemplateValidationV2,
	claudePaseoScopeIdentityV1,
	parseClaudePaseoCandidateBindingV1,
	parsePaseoStdioCandidateBindingV1,
	paseoStdioCandidateIdentityV1,
} from "../packages/model-catalog/dist/index.mjs";
import { previewCandidateRoleAssemblyV1 } from "../packages/model-catalog/src/preview-candidate-adoption.ts";
import { workloadResourceConfigurationHashV1 } from "../packages/platform-core/src/workload-resource-configuration.ts";
import {
	networkPolicyDeploymentConfig,
	previewAdmissionResponses,
	workerConfigurationSource,
	writeNetworkPolicyEvidence,
} from "./support/networkpolicy-evidence.mjs";
import { installedArchive } from "./support/p3-ordinary-deploy.mjs";
import { candidateReleaseManifests } from "./support/preview-candidate-archive.mjs";
import { writeRoleMount } from "./support/preview-candidate-role.mjs";

function fixture(
	t,
	id,
	failure = "",
	site = undefined,
	priorFixture = undefined,
	sourceSha = "f".repeat(40),
) {
	const work = mkdtempSync(join(tmpdir(), "preview-helm-write-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const namespace = "agent-infra-preview-" + id;
	const slot = { laneRoot: work, id, kubeconfig: join(work, "kubeconfig") };
	const uid =
		priorFixture === "paseo-stdio"
			? "12345678-abcd-1234-abcd-123456abcdef"
			: "test-uid";
	const phase = [];
	const file = (name, value) => {
		const out = join(work, name);
		mkdirSync(dirname(out), { recursive: true });
		writeFileSync(out, JSON.stringify(value), { mode: 0o600 });
		return out;
	};
	file(`environments/${id}/lane.json`, {
		namespace,
		release: "agent-infra",
		environment: id,
		cluster: { kubeSystemUid: "test-cluster" },
		productionHosts: ["prod.example.test"],
		images: { pullSecret: "slot-pull" },
	});
	const repository = "AgoraIO-Extensions/agent-infra";
	const branch = sourceSha === p3Application ? "main" : "topic/helm-fence";
	const run = { runId: "42", attempt: "1" };
	const provenance = {
		...(id === "p1" ? {} : { slot: id }),
		branch,
		sourceSha,
		...run,
	};
	const siteImage = `registry.example.test/preview/${id}/platform-api@sha256:${"d".repeat(64)}`;
	const executorSha = "e".repeat(40);
	const release = {
		source: { repository, branch, sha: sourceSha, previewSlot: id },
		manifests: {
			"templates-amd64": {
				images: Object.fromEntries(
					["claude", "codex", "opencode", "pi"].map((template) => [
						template,
						{ digest: `sha256:${"d".repeat(64)}` },
					]),
				),
			},
		},
	};
	const markerFile = file("marker.json", {});
	const namespaceFile = file("namespace.json", {});
	let markerVersion = 0;
	const saveMarker = (data) =>
		writeFileSync(
			markerFile,
			JSON.stringify({
				metadata: {
					name: "preview-slot-status",
					namespace,
					uid: "marker-uid",
					resourceVersion: String(++markerVersion),
				},
				data: Object.fromEntries(
					Object.entries({ ...data, slot: id, namespaceUid: uid }).map(
						([key, value]) => [key, Buffer.from(value).toString("base64")],
					),
				),
			}),
		);
	const prior = { ...provenance, runId: "41", sourceSha: "8".repeat(40) };
	const verifiedWithdrawal = priorFixture === "verified-withdrawal";
	const hadFixture = Boolean(
		priorFixture && priorFixture !== "omitted" && !verifiedWithdrawal,
	);
	let fixtureActive = hadFixture && priorFixture !== "revoked";
	saveMarker(
		priorFixture
			? {
					...prior,
					state: "deployed",
					revision: "2",
					...(verifiedWithdrawal && {
						runId: "40",
						attempt: "2",
						installedRunId: prior.runId,
						installedAttempt: prior.attempt,
					}),
					...(hadFixture && {
						browserSite: JSON.stringify({ fixture: priorFixture }),
					}),
				}
			: { state: "initializing", freshDestroy: "true" },
	);
	const history = priorFixture ? [{ revision: 2, status: "deployed" }] : [];
	const readValues = (revision) =>
		JSON.stringify({
			...(revision === "1" ? { bootstrap: { databaseOnly: true } } : {}),
			previewSlot: priorFixture ? prior : provenance,
			...(priorFixture && {
				deploymentRelease: {
					...release,
					source: { ...release.source, sha: prior.sourceSha },
				},
			}),
		});
	const env = {
		...process.env,
		GITHUB_WORKSPACE: work,
		GITHUB_SHA: executorSha,
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/deploy-preview.yml@refs/heads/main`,
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_RUN_ID: run.runId,
		GITHUB_RUN_ATTEMPT: run.attempt,
		GITHUB_EVENT_PATH: file("event.json", {
			inputs: { slot: id, branch, source_sha: sourceSha },
		}),
		AGENT_INFRA_KUBECONFIG: slot.kubeconfig,
		AGENT_INFRA_CHART_DIR: work,
		AGENT_INFRA_RELEASE_FILE: file("release.json", release),
	};
	const state = (event) => phase.push(event);
	const io = {
		verifyPreviewPlatformAccess(target) {
			assert.deepEqual(target, {
				id,
				namespace,
				laneRoot: work,
				namespaceUid: uid,
			});
			state("platform access");
		},
		renderPreviewChart({
			slot: target,
			options,
			provenance: observed,
			ingressClassName,
			skillHubEnabled,
			postgresInitializationSecret,
			browserSite,
			browserSiteRevision,
		}) {
			assert.deepEqual(target, slot);
			assert.deepEqual(observed, { previewSlot: provenance });
			assert.equal(options.expectedUid, uid);
			assert.equal(ingressClassName, "fixture-nginx");
			assert.equal(skillHubEnabled, true);
			assert.equal(postgresInitializationSecret, "fixture-postgres-init");
			state(options.pending ? "preflight render" : "deployment render");
			if (options.pending && failure === "preflight render")
				throw Error("PREVIEW_RENDER_CACHE_LIMIT: 9 groups exceed the limit 8");
			assert.deepEqual(browserSite, options.pending ? undefined : site);
			if (browserSiteRevision !== undefined)
				assert.equal(browserSiteRevision, 2);
			return {
				manifest: "",
				manifestPath: work + "/manifest",
				valuesArgs: ["-f", `values-${id}.yaml`],
				documents: [],
				values: { values: { deploymentRelease: release, configuration: {} } },
			};
		},
		retireBrowserSite(targetNamespace, targetUid) {
			assert.equal(targetNamespace, namespace);
			assert.equal(targetUid, uid);
			state("retire browser site");
			fixtureActive = false;
		},
		installBrowserSite(target, _documents, revision, _kube, check) {
			assert.deepEqual(target, site);
			assert.equal(revision, 2);
			check();
			state("install browser site");
			fixtureActive = true;
		},
		verifyBrowserSiteAdmission(target, expectedUid) {
			assert.deepEqual(target, site);
			assert.equal(expectedUid, uid);
			state("site admission");
		},
		previewImagePullContext(target, receipt) {
			assert.deepEqual(target, slot);
			assert.deepEqual(receipt, release);
			return {
				reference(name) {
					assert.equal(name, "platform-api");
					return siteImage;
				},
			};
		},
		projectBrowserSite(target, installed) {
			assert.deepEqual(target, site);
			assert.deepEqual(installed, {
				namespaceUid: uid,
				executorSha,
				sourceSha,
				image: siteImage,
			});
			return site;
		},
		verifyPreviewBrowserSite(target, revision) {
			assert.deepEqual(target, site);
			assert.equal(revision, 2);
			state("verify browser site");
			if (failure === "verify browser site") throw Error(failure);
			return {
				binding: {
					slot: id,
					namespace,
					namespaceUid: uid,
					executorSha,
					sourceSha,
					revision,
					image: siteImage,
				},
				podUid: "fixture-pod",
				instance: "fixture-instance",
			};
		},
		async verifyRenderedPreviewRegistry(target) {
			assert.deepEqual(target, slot);
			state("registry admission");
			if (failure === "registry admission") throw Error(failure);
		},
		async verifyPreviewPullImages(target, _release, config) {
			assert.deepEqual(target, slot);
			assert.equal(config.postgresImage, "fixture-postgres");
			state("digest verification");
			if (failure === "digest verification") throw Error(failure);
		},
		runPreviewNetworkPolicy({ slot: target }) {
			assert.deepEqual(target, slot);
			state("network policy");
		},
		bootstrapPreviewRegistryPull(target) {
			assert.equal(target.namespace, namespace);
			state("pull secret");
		},
		measurePreviewTemplatePreflight({ slot: target }) {
			assert.deepEqual(target, slot);
			state("model evidence");
			return work + "/measured";
		},
		previewSingleAgentRelease(target) {
			assert.deepEqual(target, slot);
			return {
				prepare(first) {
					assert.equal(first, !priorFixture);
					state("prepare grant");
				},
				publish() {
					state("confirm grant");
				},
			};
		},
		previewClusterInventory(_, target) {
			assert.equal(target, namespace);
			return { objects: [] };
		},
		updateSlot(event, target, releaseName, opts, _, ...rest) {
			assert.equal(target, namespace);
			assert.equal(opts.AGENT_INFRA_PREVIEW_NAMESPACE_UID, uid);
			if (event !== "values") state(event);
			return updateSlot(
				event,
				target,
				releaseName,
				opts,
				(tool, args) => {
					if (tool === "gh" && priorFixture)
						return JSON.stringify({
							status: "completed",
							id: verifiedWithdrawal ? 40 : Number(prior.runId),
							run_attempt: verifiedWithdrawal ? 2 : Number(prior.attempt),
							repository: { full_name: repository },
							head_repository: { full_name: repository },
							path: ".github/workflows/deploy-preview.yml",
							event: "workflow_dispatch",
							head_branch: "main",
							conclusion: "success",
							display_title: `deploy-preview | ${id} | deploy`,
						});
					assert.deepEqual(args.slice(0, 2), ["--kubeconfig", slot.kubeconfig]);
					if (tool === "helm") {
						if (args.includes("history")) return JSON.stringify(history);
						if (args.includes("manifest") && priorFixture)
							return "original Platform manifest";
						assert.ok(args.includes("values"));
						return readValues(args[args.indexOf("--revision") + 1]);
					}
					assert.equal(tool, "kubectl");
					if (args.includes("namespace")) return kube(args.slice(2));
					if (args.includes("get")) return readFileSync(markerFile, "utf8");
					const patch = JSON.parse(
						readFileSync(args[args.indexOf("--patch-file") + 1], "utf8"),
					);
					assert.deepEqual(patch.metadata, {
						uid: "marker-uid",
						resourceVersion: String(markerVersion),
					});
					saveMarker(patch.stringData);
					return String(markerVersion);
				},
				...rest,
			);
		},
		runPreviewCertificate([event, selected, target]) {
			assert.deepEqual([event, selected, target], ["restore", id, namespace]);
			state("certificate");
		},
		deployedPreviewRevision(target) {
			assert.deepEqual(target, slot);
			return 2;
		},
		verifyLivePreviewClaudePaseo() {
			throw new Error("unexpected scoped candidate");
		},
		verifyPreviewClaudePaseoTarget() {
			throw new Error("unexpected scoped candidate");
		},
		verifyPreviewWorkers(target, resolved, expected, live) {
			assert.deepEqual(target, slot);
			assert.deepEqual(resolved, release);
			assert.equal(expected, uid);
			assert.equal(live, "deployed manifest");
			state("verify live worker");
			if (failure === "verify live worker") throw Error(failure);
		},
		verifyPreviewPreflight(target, revision, archive) {
			assert.deepEqual(target, slot);
			assert.equal(revision, 2);
			assert.equal(archive, work + "/measured");
			state("verify measured revision");
			if (failure === "verify measured revision") throw Error(failure);
		},
	};
	writeFileSync(
		namespaceFile,
		JSON.stringify({
			metadata: {
				name: namespace,
				uid,
				creationTimestamp: "2026-12-04T12:00:00Z",
				labels: {
					"agent-infra.agora.io/environment": id,
					"agent-infra.agora.io/preview-status": "ready",
				},
			},
		}),
	);
	const kube = (args, input) => {
		if (
			args[0] === "create" &&
			args[2]?.endsWith("/selfsubjectaccessreviews")
		) {
			const { apiVersion, kind, spec } = JSON.parse(input);
			assert.deepEqual(spec.resourceAttributes, {
				namespace,
				group: "rbac.authorization.k8s.io",
				resource: "rolebindings",
				name: "browser-acceptance-site-reader",
				verb: "get",
			});
			state("read site authorization");
			return JSON.stringify({
				apiVersion,
				kind,
				status: { allowed: fixtureActive },
			});
		}
		if (args.includes("--ignore-not-found")) {
			assert(
				!["rolebindings", "roles"].includes(args[1]),
				"ordinary writer must not probe forbidden fixture RBAC",
			);
			return "";
		}
		if (args[2] === "kube-system") return "test-cluster";
		if (args[1] === "ingress") return JSON.stringify({ items: [] });
		assert.equal(args[2], namespace);
		return readFileSync(namespaceFile, "utf8");
	};
	const helm = (args) => {
		assert.ok(args.includes(namespace));
		if (args[0] === "list") return priorFixture ? "agent-infra" : "";
		if (args[0] === "get") {
			if (priorFixture && args.includes("values")) return readValues("2");
			assert.deepEqual(args.slice(-2), ["--revision", "2"]);
			return "deployed manifest";
		}
		if (args[0] === "test") {
			state("Helm test");
			if (failure === "Helm test") throw Error(failure);
			return "";
		}
		assert.equal(args[0], "upgrade");
		assert.ok(args.includes("--atomic"));
		assert.ok(args.includes(`values-${id}.yaml`));
		if (site) assert.ok(args.includes("browserAcceptanceSite=null"));
		if (args.includes("bootstrap.databaseOnly=true")) {
			state("install database");
			history.push({ revision: 1, status: "deployed" });
		} else {
			assert.ok(
				args.includes("deploymentPreflightResults=" + work + "/measured"),
			);
			state("upgrade workload");
			if (failure === "fixture upgrade failure") {
				if (priorFixture) {
					assert.equal(fixtureActive, false);
					const prior = history.at(-1);
					prior.status = "superseded";
					history.push(
						{ revision: prior.revision + 1, status: "failed" },
						{ revision: prior.revision + 2, status: "deployed" },
					);
				}
				throw Error(failure);
			}
			history[0].status = "superseded";
			history.push({ revision: 2, status: "deployed" });
		}
		return "";
	};
	writeFileSync(
		join(work, "kubectl"),
		`#!/bin/sh
case "$5" in
  namespace) exec cat "$RUNNER_TEMP/namespace.json" ;;
  secret) exec cat "$RUNNER_TEMP/marker.json" ;;
  --raw)
    workload=\${6%/status}
    workload=\${workload##*/}
    printf '{"metadata":{"name":"%s","namespace":"${namespace}","generation":1},"spec":{"replicas":1},"status":{"readyReplicas":1,"observedGeneration":1}}\n' "$workload"
    ;;
  *) exit 1 ;;
esac
`,
		{ mode: 0o700 },
	);
	const log = openSync(join(work, "log"), "a", 0o600);
	t.after(() => closeSync(log));
	return {
		sourceSha,
		release,
		slot,
		kube,
		phase,
		fixtureActive: () => fixtureActive,
		marker: () => JSON.parse(readFileSync(markerFile, "utf8")),
		status: () =>
			previewStatus("status", {
				...env,
				PREVIEW_SLOT: id,
				RUNNER_TEMP: work,
				PATH: `${work}:${process.env.PATH}`,
				KUBERNETES_OIDC_AUDIENCE: "test-audience",
			}),
		run: (overrides = {}, inputOverrides = {}) =>
			applyPreviewHelm(
				{
					slot,
					work,
					env,
					namespaceUid: uid,
					approved: {
						messagingEnabled: false,
						skillHubEnabled: true,
						ingressClassName: "fixture-nginx",
						postgresInitializationSecret: "fixture-postgres-init",
						postgresImage: "fixture-postgres",
					},
					kube,
					helm,
					log,
					browserSite: site,
					assertMaterialsCurrent: failure.startsWith("material version changed")
						? () => {
								const boundary = {
									"material version changed during initial preflight":
										"network policy",
									"material version changed during Helm test": "Helm test",
									"material version changed": "verify measured revision",
								}[failure];
								if (phase.includes(boundary)) throw Error(failure);
							}
						: undefined,
					...inputOverrides,
				},
				{ ...io, ...overrides },
			),
	};
}

test("withdrawal records actual termination of the old signer Pod and container", async (t) => {
	const work = mkdtempSync(join(tmpdir(), "preview-signer-exit-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const binary = join(work, "kubectl");
	const record = {
		scope: { namespace: "agent-infra-preview-p2" },
		worker: {
			uid: "old-pod",
			name: "worker-abc",
			containerId: "containerd://old",
		},
	};
	const env = { ...process.env, PATH: `${work}:${process.env.PATH}` };
	const observed = "2026-12-01T00:00:00Z";
	const watch = (lines) => {
		writeFileSync(
			binary,
			`#!/bin/sh
cat <<'PODS'
${lines.join("\n")}
PODS
`,
			{ mode: 0o700 },
		);
		return watchClaudePaseoSignerExit(record, "offline-kubeconfig", env).result;
	};
	const misleading = [
		`new-pod\tSucceeded\tcontainerd://old\t${observed}`,
		`old-pod\tSucceeded\tcontainerd://replacement\t${observed}`,
		`old-pod\tRunning\tcontainerd://old\t${observed}`,
		"old-pod\tFailed\t\t",
	];
	assert.equal(await watch(misleading), undefined);
	assert.equal(
		await watch([
			...misleading,
			`old-pod\tSucceeded\tcontainerd://old\t${observed}`,
		]),
		observed,
	);
});

for (const [stdio, resume, drift, sourceSha] of [
	[false, false],
	[false, "before write"],
	[false, "after atomic rollback"],
	[true, "before write"],
	[true, "after atomic rollback"],
	[true, "before write", "unverified original"],
	[true, "after installed"],
	[true, "after installed", "wrong installed source"],
	[true, "before write", undefined, p3Application],
	[true, "after installed", undefined, p3Application],
]) {
	test(`${stdio ? "Stdio" : "Claude"} withdrawal ${resume ? `resumes ${resume}` : "first upgrades with the production wrapper"}${drift ? ` rejects ${drift}` : ""}${sourceSha ? " on fixed p3" : ""}`, async (t) => {
		const slot = stdio ? "p3" : "p2";
		const f = fixture(
			t,
			slot,
			"",
			undefined,
			stdio ? "paseo-stdio" : "omitted",
			sourceSha,
		);
		const source = { branch: f.release.source.branch, sourceSha: f.sourceSha };
		const priorRevision = resume === "after atomic rollback" ? 4 : 2;
		const nextRevision = priorRevision + 1;
		const origin = {
			...source,
			slot,
			runId: resume === "after installed" ? "41" : "42",
			attempt: "1",
		};
		const bytes = Buffer.from("fixture evidence");
		const file = bytes.toString("base64");
		const files = Object.fromEntries(
			["codex", "claude", "opencode", "pi"].flatMap((id) => [
				["api/template-validation-" + id + ".json", file],
				["evidence/template-validation/" + id + "/preflight.json", file],
				["evidence/template-validation/" + id + "/candidate.json", file],
			]),
		);
		files["worker/execution-capacity-profiles.json"] = file;
		files[
			"evidence/capacity/" +
				createHash("sha256").update(bytes).digest("hex") +
				".json"
		] = file;
		const record = {
			scope: {
				namespace: "agent-infra-preview-" + slot,
				...(stdio
					? {
							paseoStdio: {
								namespaceUid: "12345678-abcd-1234-abcd-123456abcdef",
							},
							stdioBindingSha256: createHash("sha256")
								.update(bytes)
								.digest("hex"),
						}
					: { claudePaseo: { namespaceUid: "test-uid" } }),
				validUntil: 1234,
			},
			target: source,
			writer: { runId: resume ? "41" : "42", attempt: "1" },
			revision: 3,
			priorRevision: 2,
			archive: pack(
				{ source: f.sourceSha, capacity: "c".repeat(64), files },
				[],
			),
			manifestSha256: createHash("sha256").update("").digest("hex"),
		};
		const original = {
			deploymentRelease: f.release,
			configuration: stdio
				? {
						api: { [paseoStdioBindingFile]: file },
						worker: { [paseoStdioBindingFile]: file },
					}
				: { worker: { "browser-conformance-candidate.json": "original" } },
		};
		let upgraded = resume === "after installed";
		const sealed = "b".repeat(64);
		const helm = (args) => {
			if (args[0] === "list") return "agent-infra";
			if (args[0] === "history")
				return JSON.stringify(
					upgraded
						? [
								{ status: "superseded", revision: 2 },
								{ status: "deployed", revision: nextRevision },
							]
						: priorRevision === 4
							? [
									{ status: "superseded", revision: 2 },
									{ status: "failed", revision: 3 },
									{ status: "deployed", revision: 4 },
								]
							: [{ status: "deployed", revision: 2 }],
				);
			if (args[1] === "values") {
				return JSON.stringify(
					upgraded
						? {
								previewSlot: origin,
								deploymentRelease:
									drift === "wrong installed source"
										? {
												...measuredRelease,
												source: {
													...measuredRelease.source,
													sha: "9".repeat(40),
												},
											}
										: measuredRelease,
								deploymentPreflightResults: record.archive,
							}
						: drift === "unverified original" && !args.includes("--revision")
							? {
									...original,
									configuration: { ...original.configuration, api: {} },
								}
							: original,
				);
			}
			if (args[1] === "manifest") return "deployed manifest";
			f.phase.push(args[0]);
			if (args[0] === "upgrade") {
				const archiveArgument = args.find((value) =>
					value.startsWith("deploymentPreflightResults="),
				);
				assert.equal(
					readFileSync(archiveArgument.split("=")[1], "utf8"),
					record.archive,
				);
				upgraded = true;
			}
			return "";
		};
		let measuredRelease = f.release;
		const rollout = f.run(
			{
				previewSingleAgentRelease,
				readPendingClaudePaseoWithdrawal: () => (resume ? record : undefined),
				readInstalledClaudePaseoScope: (values) =>
					values?.configuration?.worker?.["browser-conformance-candidate.json"],
				captureClaudePaseoWithdrawal: ({ priorRevision }) => ({
					...record,
					priorRevision,
					revision: priorRevision + 1,
				}),
				readClaudePaseoSignerExit: () => "2026-12-01T00:00:00Z",
				verifyPreviewWorkers() {},
				watchClaudePaseoSignerExit: () => ({
					result: Promise.resolve("2026-12-01T00:00:00Z"),
					stop() {},
				}),
				readClaudePaseoWithdrawalHosts: () => sealed,
				deployedPreviewRevision: () =>
					upgraded ? nextRevision : priorRevision,
				measurePreviewTemplatePreflight: ({ release, work }) => {
					assert.equal(
						resume,
						false,
						"a resumed write reuses original model evidence",
					);
					measuredRelease = release;
					const archivePath = join(work, "measured");
					writeFileSync(archivePath, record.archive);
					return archivePath;
				},
				verifyPreviewPreflight(_slot, rev) {
					assert.equal(rev, nextRevision);
				},
				updateSlot(phase, _ns, _release, env, _executor, _version, revision) {
					if (phase === "values") return { previewSlot: origin };
					f.phase.push(phase);
					if (phase === "helm-start")
						assert.deepEqual(
							JSON.parse(env.AGENT_INFRA_PREVIEW_WITHDRAWAL),
							record,
						);
					if (phase === "withdrawal-prepare")
						assert.deepEqual(JSON.parse(env.AGENT_INFRA_PREVIEW_WITHDRAWAL), {
							...record,
							priorRevision,
							revision: nextRevision,
							installationWriter: { runId: "42", attempt: "1" },
						});
					if (phase === "reconcile") {
						assert.equal(revision, nextRevision);
						assert.equal(env.AGENT_INFRA_PREVIEW_WITHDRAWAL_HOSTS, sealed);
					}
					return phase;
				},
			},
			{ helm },
		);
		if (drift) {
			await assert.rejects(
				rollout,
				/PREVIEW_CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE/u,
			);
			assert.ok(!f.phase.includes("upgrade") && !f.phase.includes("reconcile"));
			return;
		}
		assert.deepEqual(await rollout, {
			revision: nextRevision,
			sourceSha: f.sourceSha,
		});
		assert.deepEqual(
			f.phase.filter((event) =>
				[
					"helm-start",
					"withdrawal-resume",
					"withdrawal-prepare",
					"upgrade",
					"withdrawal-exit",
					"test",
					"withdrawal-targets",
					"reconcile",
				].includes(event),
			),
			[
				...(resume === "after installed"
					? ["withdrawal-resume"]
					: resume
						? ["withdrawal-resume", "withdrawal-prepare", "upgrade"]
						: ["helm-start", "upgrade"]),
				"withdrawal-exit",
				"test",
				"withdrawal-targets",
				"reconcile",
			],
		);
	});
}

test("pending Claude Paseo withdrawal resumes only the installed revision and sealed originals", async (t) => {
	const f = fixture(t, "p2");
	const origin = {
		slot: "p2",
		branch: "topic/helm-fence",
		sourceSha: f.sourceSha,
		runId: "41",
		attempt: "1",
	};
	const sealed = "b".repeat(64);
	const capacity = {
		schemaVersion: 1,
		resourceProfileRef: "fixture",
		resources: {
			requests: { cpu: "500m", memory: "1Gi" },
			limits: { cpu: "1", memory: "2Gi" },
		},
		storageSize: "2Gi",
		storageClassName: "fixture-storage",
	};
	const digest = `sha256:${"d".repeat(64)}`;
	const profiles = [
		{
			imageDigest: digest,
			resourceProfileRef: capacity.resourceProfileRef,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(capacity),
		},
	];
	const encode = (value) =>
		Buffer.from(JSON.stringify(value)).toString("base64");
	const evidence = encode({ synthetic: true });
	const evidenceSha = createHash("sha256")
		.update(Buffer.from(evidence, "base64"))
		.digest("hex");
	const files = Object.fromEntries(
		["claude", "codex", "opencode", "pi"].flatMap((id) => [
			[`api/template-validation-${id}.json`, evidence],
			[`evidence/template-validation/${id}/preflight.json`, evidence],
			[`evidence/template-validation/${id}/candidate.json`, evidence],
		]),
	);
	files["worker/execution-capacity-profiles.json"] = encode({ profiles });
	files[`evidence/capacity/${evidenceSha}.json`] = evidence;
	const archive = pack(
		{ files, source: f.sourceSha, capacity: evidenceSha },
		[],
	);
	const sourceRepos = "ghcr.io/agoraio-extensions/agent-infra/";
	const manifest = (roles) => ({
		schemaVersion: 1,
		commitSha: f.sourceSha,
		platform: "linux/amd64",
		images: Object.fromEntries(
			Object.entries(roles).map(([role, name]) => [
				role,
				{ repository: sourceRepos + name, digest },
			]),
		),
	});
	const installedRelease = {
		source: { ...f.release.source, releaseRun: 81, attempt: 2 },
		manifests: {
			"platform-amd64": manifest({
				web: "web",
				platformApi: "platform-api",
				platformWorker: "platform-worker",
				enterpriseDirectorySync: "enterprise-directory-sync",
			}),
			"runtime-host": manifest({
				runtimeHost: "agent-runtime-host",
				customBase: "custom-agent-base",
			}),
			"templates-amd64": manifest({
				claude: "agent-runtime-claude",
				pi: "agent-runtime-pi",
				opencode: "agent-runtime-opencode",
				codex: "agent-runtime-codex",
			}),
		},
	};
	const laneFile = join(f.slot.laneRoot, "environments/p2/lane.json");
	const lane = JSON.parse(readFileSync(laneFile, "utf8"));
	const prefix = "registry.example.test/agent-infra";
	lane.images = {
		...lane.images,
		pullPrefix: prefix,
		releasePullPrefix: prefix + "/preview/p2",
		retainedTemplateReleases: [],
	};
	lane.standardTemplateRegistry = {
		repositories: ["agent-infra/agent-runtime-claude"],
	};
	writeFileSync(laneFile, JSON.stringify(lane));
	const workerDirectory = join(f.slot.laneRoot, ".secrets/p2/config/worker");
	mkdirSync(workerDirectory, { recursive: true });
	writeFileSync(
		join(workerDirectory, "session-capacity.json"),
		JSON.stringify(capacity),
		{ mode: 0o600 },
	);
	const workerSpec = {
		containers: [
			{
				name: "platform-worker",
				image: prefix + "/preview/p2/platform-worker@" + digest,
			},
		],
	};
	const installedManifest = JSON.stringify({
		kind: "Deployment",
		metadata: { name: "agent-infra-worker", namespace: lane.namespace },
		spec: { template: { spec: workerSpec } },
	});
	const kube = (args, input) => {
		if (
			args[1] === "namespace" &&
			args[2] === lane.namespace &&
			args.includes("jsonpath={.metadata.uid}")
		)
			return "test-uid";
		if (args[1] === "pods")
			return JSON.stringify({
				items: [
					{
						metadata: { name: "worker-pod", namespace: lane.namespace },
						spec: workerSpec,
						status: { conditions: [{ type: "Ready", status: "True" }] },
					},
				],
			});
		if (args[0] === "exec")
			return JSON.stringify({
				...capacity,
				namespace: lane.namespace,
				ingressClassName: "fixture-nginx",
				profiles,
			});
		return f.kube(args, input);
	};
	const record = {
		scope: {
			namespace: "agent-infra-preview-p2",
			claudePaseo: { namespaceUid: "test-uid" },
			validUntil: 1_800_000_000_000,
		},
		target: { branch: origin.branch, sourceSha: f.sourceSha },
		writer: { runId: origin.runId, attempt: origin.attempt },
		priorRevision: 1,
		archive,
		revision: 2,
		exit: "2026-12-01T00:00:00Z",
	};
	const phases = [];
	let proofLost = false;
	let smokeFailed = false;
	let canReadExit = false;
	let pending = record;
	const services = {
		verifyPreviewWorkers,
		readPendingClaudePaseoWithdrawal: () => pending,
		readClaudePaseoSignerExit(value) {
			assert.equal(value.revision, record.revision);
			return canReadExit ? record.exit : undefined;
		},
		measurePreviewTemplatePreflight: () =>
			assert.fail("must not repeat model preflight"),
		verifyPreviewPreflight(_slot, revision, archivePath) {
			assert.equal(revision, 2);
			assert.equal(readFileSync(archivePath, "utf8"), archive);
		},
		readClaudePaseoWithdrawalHosts(value, _, verify) {
			assert.deepEqual(value.scope, record.scope);
			phases.push(verify ? "verify original Hosts" : "seal original Hosts");
			if (verify) {
				assert.equal(value.hostSet, sealed);
				if (proofLost) throw new Error("signed readiness response lost");
			}
			return sealed;
		},
		updateSlot(phase, _namespace, _release, env, _run, version, revision) {
			if (phase === "values") return { previewSlot: origin };
			phases.push(phase);
			if (phase === "withdrawal-resume") return "resume-version";
			if (phase === "withdrawal-exit") {
				assert.equal(version, "resume-version");
				assert.equal(env.AGENT_INFRA_PREVIEW_WITHDRAWAL_EXIT, record.exit);
				pending = { ...pending, exit: record.exit };
				return "exit-version";
			}
			assert.equal(env.AGENT_INFRA_PREVIEW_WITHDRAWAL_HOSTS, sealed);
			if (phase === "withdrawal-targets") {
				assert.equal(version, "resume-version");
				pending = { ...record, hostSet: sealed };
				return "sealed-version";
			}
			assert.equal(phase, "reconcile");
			assert.equal(revision, 2);
			assert.equal(version, "resume-version");
		},
	};
	const helm = (args) => {
		if (args[0] === "test") {
			phases.push("Helm smoke test");
			if (smokeFailed) throw new Error("Helm smoke failed");
			return "";
		}
		assert.equal(args[0], "get");
		assert.equal(args[args.indexOf("--revision") + 1], "2");
		return args[1] === "manifest"
			? installedManifest
			: JSON.stringify({
					previewSlot: origin,
					deploymentPreflightResults: archive,
					deploymentRelease: installedRelease,
				});
	};
	const retryWork = () => {
		const dir = mkdtempSync(join(tmpdir(), "preview-withdrawal-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		return dir;
	};
	proofLost = true;
	await assert.rejects(
		f.run(services, { helm, kube, work: retryWork() }),
		/signed readiness response lost/u,
	);
	assert.deepEqual(phases, [
		"withdrawal-resume",
		"Helm smoke test",
		"seal original Hosts",
		"withdrawal-targets",
		"verify original Hosts",
	]);
	phases.length = 0;
	proofLost = false;
	rmSync(join(f.slot.laneRoot, ".secrets/p2/release-config", f.sourceSha), {
		recursive: true,
	});
	writeFileSync(
		join(workerDirectory, "execution-capacity-profiles.json"),
		'{"profiles":[]}',
		{ mode: 0o600 },
	);
	assert.deepEqual(await f.run(services, { helm, kube, work: retryWork() }), {
		revision: 2,
		sourceSha: f.sourceSha,
	});
	assert.deepEqual(phases, [
		"withdrawal-resume",
		"Helm smoke test",
		"verify original Hosts",
		"reconcile",
	]);

	phases.length = 0;
	pending = { ...pending, exit: undefined, hostSet: undefined };
	await assert.rejects(
		f.run(services, { helm, kube, work: retryWork() }),
		/PREVIEW_CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE/u,
	);
	assert.deepEqual(phases, ["withdrawal-resume"]);
	phases.length = 0;
	canReadExit = true;
	smokeFailed = true;
	await assert.rejects(
		f.run(services, { helm, kube, work: retryWork() }),
		/Helm smoke failed/u,
	);
	assert.deepEqual(phases, [
		"withdrawal-resume",
		"withdrawal-exit",
		"Helm smoke test",
	]);
	assert.equal(pending.exit, record.exit);
});

for (const slot of ["p1", "p2", "p3"]) {
	test(`${slot} external Agent ECI candidate and rollback clear the read-only gate before Helm upgrade`, async (t) => {
		const f = fixture(t, slot, "fixture upgrade failure", undefined, "omitted");
		const directory = mkdtempSync(join(tmpdir(), "preview-eci-gate-"));
		t.after(() => rmSync(directory, { recursive: true, force: true }));
		const namespace = "agent-infra-preview-" + slot;
		const chart = join(import.meta.dirname, "../deploy/ack/chart");
		const configuration = workerConfigurationSource(
			networkPolicyDeploymentConfig(),
		);
		const valuesFile = join(directory, "configuration.json");
		writeFileSync(
			valuesFile,
			JSON.stringify({
				configuration: {
					enabled: true,
					api: {
						"configuration.mjs": Buffer.from("export {};").toString("base64"),
					},
					worker: {
						"configuration.mjs": Buffer.from(configuration).toString("base64"),
					},
				},
			}),
		);
		const render = (certificateWrites, compute = "eci") =>
			execFileSync(
				"helm",
				[
					"template",
					"agent-infra",
					chart,
					"-n",
					namespace,
					"--kube-version",
					"1.36.0",
					"--show-only",
					"templates/worker.yaml",
					"--show-only",
					"templates/configuration-secrets.yaml",
					"--set",
					"agentWorkloadScheduling.enabled=true,agentWorkloadScheduling.legacyUnplaced=reject,agentWorkloadScheduling.manageAdmissionPolicy=false,sessionRuntimeScheduling.enabled=true,sessionRuntimeScheduling.manageAdmissionPolicy=false",
					"-f",
					valuesFile,
					"--set",
					`worker.certificateReconciliationWrites=${certificateWrites},agentWorkloadScheduling.compute=${compute}`,
				],
				{ encoding: "utf8" },
			);
		const candidate = render(true);
		const rollback =
			slot === "p1"
				? render(false)
				: execFileSync(
						"helm",
						[
							"template",
							"agent-infra",
							chart,
							"-n",
							namespace,
							"--kube-version",
							"1.36.0",
							"--set",
							"bootstrap.databaseOnly=true,postgres.enabled=true,postgres.dashboardTlsKeyOnVolume=true,chartSecrets.enabled=true",
							"--set-string",
							"chartSecrets.items.fixture-bootstrap.data.key=Zml4dHVyZQ==",
						],
						{ encoding: "utf8" },
					);
		let peer = rollback;
		assert.notEqual(candidate, rollback);
		let currentCandidate = candidate;
		const documents = parseAllDocuments(candidate).map((doc) => doc.toJS());
		assert(
			!documents.some((doc) => doc.kind.startsWith("ValidatingAdmission")),
		);
		const manifestPath = join(directory, "candidate.yaml");
		writeFileSync(manifestPath, candidate);

		const evidence = await writeNetworkPolicyEvidence(directory, {
			namespace,
			namespaceUid: "11111111-1111-4111-8111-111111111111",
			kubeSystemNamespaceUid: "22222222-2222-4222-8222-222222222222",
		});
		const installationId = "33333333-3333-4333-8333-333333333333";
		const namespaceUid = "11111111-1111-4111-8111-111111111111";
		Object.assign(
			evidence.responses,
			previewAdmissionResponses(slot, namespaceUid, installationId),
		);
		const reads = join(directory, "reads.log");
		writeFileSync(reads, "");
		const bin = join(directory, "bin");
		mkdirSync(bin);
		const responses = join(directory, "responses.json");
		writeFileSync(responses, JSON.stringify(evidence.responses));
		writeFileSync(
			join(bin, "kubectl"),
			`#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const i = args.indexOf("get");
if (i < 0) process.exit(1);
const key = args[i + 1] + "/" + args[i + 2];
fs.appendFileSync(${JSON.stringify(reads)}, JSON.stringify([require("node:path").basename(process.env.ACK_RENDERED_MANIFEST_FILE), key]) + "\\n");
const objects = JSON.parse(fs.readFileSync(${JSON.stringify(responses)}, "utf8"));
const peer = require("node:path").basename(process.env.ACK_RENDERED_MANIFEST_FILE) === "atomic-peer.yaml";
const result = (peer ? objects["peer/" + key] : undefined) ?? objects[key];
if (result) process.stdout.write(JSON.stringify(result));
else if (!args.includes("--ignore-not-found")) process.exit(1);
`,
			{ mode: 0o700 },
		);
		const workspace = join(directory, "executor");
		const gate = join(workspace, "deploy/ack/networkpolicy-enforcement.mjs");
		mkdirSync(dirname(gate), { recursive: true });
		const realGate = join(
			import.meta.dirname,
			"../deploy/ack/networkpolicy-enforcement.mjs",
		);
		const diagnostic = join(directory, "gate-diagnostic.log");
		writeFileSync(diagnostic, "");
		writeFileSync(
			gate,
			`import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
const result = spawnSync(process.execPath, [${JSON.stringify(realGate)}, ...process.argv.slice(2)], { encoding: "utf8" });
appendFileSync(${JSON.stringify(diagnostic)}, result.stderr ?? "");
process.stdout.write(result.stdout ?? "");
process.exitCode = result.status ?? 1;
`,
		);
		const git = (...args) =>
			execFileSync("git", ["-C", workspace, ...args], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			});
		git("init");
		git("add", ".");
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.test",
			"-c",
			"commit.gpgsign=false",
			"-c",
			"core.hooksPath=/dev/null",
			"commit",
			"-m",
			"fixture",
		);

		const apply = (externalAgentAdmission = true, withEvidence = true) =>
			f.run({
				verifyPreviewPlatformAccess: () => externalAgentAdmission,
				renderPreviewChart: ({ release }) => ({
					manifest: currentCandidate,
					manifestPath,
					documents,
					valuesArgs: ["-f", `values-${slot}.yaml`],
					values: { values: { deploymentRelease: release } },
				}),
				runPreviewNetworkPolicy(args) {
					return runPreviewNetworkPolicy({
						...args,
						workspace,
						env: {
							...args.env,
							GITHUB_SHA: git("rev-parse", "HEAD").trim(),
							PATH: `${bin}:${process.env.PATH}`,
							AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE: withEvidence
								? evidence.env.ACK_NETWORKPOLICY_EVIDENCE_FILE
								: undefined,
							AGENT_INFRA_NETWORKPOLICY_ENFORCER_CONFIG_FILE: undefined,
						},
						helm([verb]) {
							if (verb === "list") return "agent-infra";
							if (verb === "history")
								return slot === "p2"
									? '[{"revision":4,"status":"failed"},{"revision":5,"status":"deployed"}]'
									: '[{"revision":2,"status":"deployed"}]';
							assert.equal(verb, "get");
							return peer;
						},
					});
				},
			});
		await assert.rejects(
			() => apply(false),
			/PREVIEW_NETWORKPOLICY_ADMISSION_INVALID/,
		);
		assert.equal(readFileSync(reads, "utf8"), "");
		assert(!f.phase.includes("upgrade workload"));
		const binding = `validatingadmissionpolicybindings/${namespace}-agent-workload-eci`;
		const drift = structuredClone(evidence.responses);
		drift[binding].spec.validationActions = ["Warn"];
		writeFileSync(responses, JSON.stringify(drift));
		await assert.rejects(apply, /PREVIEW_NETWORKPOLICY_VALIDATION_FAILED/);
		assert.match(readFileSync(diagnostic, "utf8"), /AGENT_ADMISSION_UNPROVEN/);
		assert(!f.phase.includes("upgrade workload"));
		writeFileSync(responses, JSON.stringify(evidence.responses));
		if (slot === "p3") {
			await assert.rejects(
				() => apply(true, false),
				/PREVIEW_NETWORKPOLICY_VALIDATION_FAILED/u,
			);
			assert.match(readFileSync(diagnostic, "utf8"), /EVIDENCE_REQUIRED/u);
			// An old receipt without object identity must not authorize this installation.
			const file = evidence.env.ACK_NETWORKPOLICY_EVIDENCE_FILE;
			const recorded = JSON.parse(readFileSync(file, "utf8"));
			await assert.rejects(apply, /PREVIEW_NETWORKPOLICY_VALIDATION_FAILED/u);
			const admission = (manifest) =>
				readPlatformAgentAdmissionV1(
					manifest,
					namespace,
					([, kind, name]) =>
						JSON.stringify(evidence.responses[kind + "/" + name]),
					slot,
				);
			const wrongSlot = structuredClone(documents);
			wrongSlot.find(
				(doc) =>
					doc.kind === "Deployment" &&
					doc.metadata.name === "agent-infra-worker",
			).metadata.namespace = "agent-infra-preview-p2";
			assert.throws(
				() => admission(wrongSlot.map((doc) => stringify(doc)).join("---\n")),
				{
					code: "RENDERED_MANIFEST_INVALID",
				},
			);
			recorded.namespace.platformAgentAdmissionSha256 =
				admission(candidate).installationSha256;
			writeFileSync(file, JSON.stringify(recorded));
			for (const mutate of [
				(objects) => {
					objects[binding].metadata.uid =
						"77777777-7777-4777-8777-777777777777";
				},
				(objects) => {
					objects[
						`validatingadmissionpolicies/${namespace}-agent-workload-eci`
					].metadata.annotations["agent-infra.agora.io/agent-eci-plan"] =
						"b".repeat(64);
				},
				(objects) => {
					objects["peer/" + binding] = structuredClone(objects[binding]);
					objects["peer/" + binding].metadata.uid =
						"88888888-8888-4888-8888-888888888888";
				},
			]) {
				const changed = structuredClone(evidence.responses);
				mutate(changed);
				writeFileSync(responses, JSON.stringify(changed));
				writeFileSync(diagnostic, "");
				await assert.rejects(apply, /PREVIEW_NETWORKPOLICY_VALIDATION_FAILED/u);
				assert.match(
					readFileSync(diagnostic, "utf8"),
					/AGENT_ADMISSION_UNPROVEN/u,
				);
			}
			writeFileSync(responses, JSON.stringify(evidence.responses));
			assert(!f.phase.includes("upgrade workload"));
			assert(!f.phase.includes("pull secret"));
		}
		if (slot !== "p1") {
			peer =
				rollback +
				"\n---\n" +
				JSON.stringify({
					apiVersion: "v1",
					kind: "ConfigMap",
					metadata: { name: "unknown" },
				});
			await assert.rejects(apply, /PREVIEW_NETWORKPOLICY_VALIDATION_FAILED/);
			assert(!f.phase.includes("upgrade workload"));
			assert(!f.phase.includes("pull secret"));

			for (const invalidSecret of [
				{ type: "kubernetes.io/service-account-token" },
				{ data: {} },
				{ stringData: { key: "unexpected bootstrap value" } },
			]) {
				const documents = parseAllDocuments(rollback).map((doc) => doc.toJS());
				const secret = documents.find(
					(doc) =>
						doc.kind === "Secret" && doc.metadata.name === "fixture-bootstrap",
				);
				assert(secret);
				Object.assign(secret, invalidSecret);
				peer = documents.map((doc) => stringify(doc)).join("---\n");
				await assert.rejects(apply, /PREVIEW_NETWORKPOLICY_VALIDATION_FAILED/);
				assert(!f.phase.includes("upgrade workload"));
				assert(!f.phase.includes("pull secret"));
			}

			peer = render(false, "acs");
			await assert.rejects(apply, /PREVIEW_NETWORKPOLICY_ADMISSION_INVALID/);
			peer = rollback;
			currentCandidate = render(true, "acs");
			writeFileSync(manifestPath, currentCandidate);
			await assert.rejects(apply, /PREVIEW_NETWORKPOLICY_ADMISSION_INVALID/);
			assert.throws(
				() =>
					execFileSync(process.execPath, [realGate, "--acs-rollout"], {
						env: {
							...process.env,
							ACK_NAMESPACE: namespace,
							ACK_RENDERED_MANIFEST_FILE: manifestPath,
							ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION: slot,
							PATH: `${bin}:${process.env.PATH}`,
						},
						encoding: "utf8",
						stdio: ["ignore", "pipe", "pipe"],
					}),
				(error) => JSON.parse(error.stderr).code === "AGENT_ADMISSION_UNPROVEN",
			);
			assert(!f.phase.includes("upgrade workload"));
			assert(!f.phase.includes("pull secret"));
			currentCandidate = candidate;
			writeFileSync(manifestPath, candidate);
		}
		writeFileSync(reads, "");
		writeFileSync(diagnostic, "");
		await assert.rejects(apply, (error) => {
			assert.equal(
				error.message,
				"fixture upgrade failure",
				readFileSync(diagnostic, "utf8"),
			);
			return true;
		});
		assert(f.phase.includes("upgrade workload"));
		const checked = readFileSync(reads, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.deepEqual(
			new Set(
				checked
					.filter(([, resource]) => resource === binding)
					.map(([manifest]) => manifest),
			),
			new Set(["candidate.yaml", "atomic-peer.yaml"]),
		);
	});
}

for (const slot of ["p2", "p5"]) {
	test(`${slot} Helm writes follow the same namespace-bound deployment and verification sequence`, async (t) => {
		const f = fixture(t, slot);
		assert.deepEqual(await f.run(), { sourceSha: f.sourceSha, revision: 2 });
		const published = f.status();
		assert.equal(published.state, "deployed");
		assert.equal(published.sourceSha, f.sourceSha);
		assert.equal(published.revision, 2);
		assert.deepEqual(f.phase, [
			"platform access",
			"preflight render",
			"registry admission",
			"digest verification",
			"network policy",
			"pull secret",
			"model evidence",
			"deployment render",
			"registry admission",
			"digest verification",
			"network policy",
			"changing",
			"certificate",
			"prepare grant",
			"pull secret",
			"helm-start",
			"install database",
			"upgrade workload",
			"Helm test",
			"confirm grant",
			"verify live worker",
			"verify measured revision",
			"reconcile",
		]);
	});
}

test("a candidate revision that changes after ordinary evidence or before Helm cannot be installed", async (t) => {
	for (const when of [
		"before scoped measurement",
		"before adoption",
		"before candidate install",
	]) {
		await t.test(when, async (nested) => {
			const f = fixture(nested, "p2", "", undefined, "omitted");
			const scope = {
				claudePaseo: { agentId: "named", configurationRevision: 4 },
			};
			let revision = 4;
			let measured = false;
			let adopted = false;
			await assert.rejects(
				f.run({
					renderPreviewChart({ options, release }) {
						if (!options.pending) revision = 5;
						return {
							manifest: "",
							valuesArgs: [],
							documents: [],
							values: {
								claudePaseoCandidate: scope,
								values: { deploymentRelease: release },
							},
						};
					},
					verifyPreviewCandidateRecordProtection(selected, namespace) {
						assert.equal(selected, "p2");
						assert.equal(namespace, "agent-infra-preview-p2");
					},
					verifyPreviewClaudePaseoTarget(selected) {
						assert.equal(selected, scope);
						assert.equal(
							revision,
							selected.claudePaseo.configurationRevision,
							"PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID",
						);
					},
					measurePreviewTemplatePreflight({ work, assertCandidateCurrent }) {
						if (when === "before scoped measurement") revision = 5;
						assertCandidateCurrent();
						measured = true;
						if (when === "before adoption") revision = 5;
						assertCandidateCurrent();
						adopted = true;
						const sample = Buffer.from("{}");
						const sampleHash = createHash("sha256")
							.update(sample)
							.digest("hex");
						const encoded = sample.toString("base64");
						const projection = Buffer.from(
							JSON.stringify({
								scope: { source: f.sourceSha },
								validation: {
									adoption: {
										provenance: {
											preflightFileSha256: sampleHash,
											candidateFileSha256: sampleHash,
										},
									},
								},
								preflight: encoded,
								capacity: { conformanceEvidenceHash: sampleHash },
							}),
						).toString("base64");
						const samples = Object.fromEntries(
							["claude", "codex", "opencode", "pi"].flatMap((id) => [
								[`api/template-validation-${id}.json`, encoded],
								[`evidence/template-validation/${id}/candidate.json`, encoded],
								[`evidence/template-validation/${id}/preflight.json`, encoded],
							]),
						);
						const files = {
							...samples,
							"api/claude-paseo-candidate-binding.json": projection,
							"worker/claude-paseo-candidate-binding.json": projection,
							"worker/execution-capacity-profiles.json": encoded,
							"evidence/claude-paseo/preflight.json": encoded,
							"evidence/claude-paseo/candidate.json": encoded,
							[`evidence/capacity/${sampleHash}.json`]: encoded,
						};
						const archive = join(work, "measured");
						writeFileSync(
							archive,
							pack({ source: f.sourceSha, capacity: sampleHash, files }, []),
						);
						return archive;
					},
				}),
				/PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID/,
			);
			assert.equal(measured, when !== "before scoped measurement");
			assert.equal(adopted, when === "before candidate install");
			assert.ok(!f.phase.includes("upgrade workload"));
			assert.ok(!f.phase.includes("helm-start"));
		});
	}
});

test("#5443 a preview offline check failure stops before the pull Secret, measurement and Helm", async (t) => {
	for (const [failure, message] of [
		["preflight render", /^PREVIEW_RENDER_CACHE_LIMIT: /u],
		["registry admission", /^registry admission$/u],
		["digest verification", /^digest verification$/u],
	]) {
		const f = fixture(t, "p2", failure);
		const marker = f.marker();
		await assert.rejects(f.run(), { message });
		assert.equal(f.phase.at(-1), failure);
		for (const write of [
			"pull secret",
			"model evidence",
			"changing",
			"helm-start",
			"upgrade workload",
		])
			assert.equal(f.phase.includes(write), false, `${failure}: ${write}`);
		assert.deepEqual(f.marker(), marker, failure);
	}
});

test("ordinary preview rejects an invalid single Agent database projection before any write", async (t) => {
	const f = fixture(t, "p2");
	const target = {
		schemaVersion: 1,
		releaseId: "fixture-release",
		agentId: "agent-a",
		templateId: "claude",
		expectedConfigurationRevision: 1,
		expectedImageDigest: "sha256:" + "e".repeat(64),
		targetImageDigest: "sha256:" + "d".repeat(64),
	};
	const operator = join(f.slot.laneRoot, "environments/p2/operator");
	mkdirSync(operator);
	writeFileSync(
		join(operator, "single-agent-template-release.json"),
		JSON.stringify({
			sourceSha: f.sourceSha,
			binding: {
				schemaVersion: 1,
				revision: "release-1",
				target,
				operatorIds: ["fixture-admin"],
			},
		}),
		{ mode: 0o600 },
	);
	const marker = f.marker();
	await assert.rejects(
		f.run({
			previewSingleAgentRelease,
			renderPreviewChart: () => ({
				documents: [],
				values: {
					values: {
						deploymentRelease: f.release,
						configuration: {
							api: {
								"standard-template-target.json": Buffer.from(
									JSON.stringify(target),
								).toString("base64"),
							},
						},
						chartSecrets: {},
						postgres: {},
					},
				},
			}),
		}),
		/PREVIEW_SINGLE_AGENT_RELEASE_INVALID/u,
	);
	assert.deepEqual(f.marker(), marker);
	assert.ok(!f.phase.includes("pull secret"));
	assert.ok(!f.phase.includes("model evidence"));
	assert.ok(!f.phase.includes("upgrade workload"));
});

test("a failed p5 atomic upgrade reconciles its state and produces no verify result", async (t) => {
	const f = fixture(t, "p5", "fixture upgrade failure");
	await assert.rejects(f.run(), /fixture upgrade failure/);
	assert.deepEqual(f.phase.slice(-3), [
		"install database",
		"upgrade workload",
		"reconcile",
	]);
});

for (const failedGate of [
	"Helm test",
	"verify live worker",
	"verify measured revision",
]) {
	test(`a p2 release that fails ${failedGate} remains incomplete in public status`, async (t) => {
		const f = fixture(t, "p2", failedGate);
		await assert.rejects(f.run(), new RegExp(failedGate));
		assert.ok(f.phase.includes("upgrade workload"));
		assert.equal(f.phase.at(-1), "reconcile");
		assert.deepEqual(f.status(), { slot: "p2", state: "incomplete" });
	});
}

for (const failure of ["", "verify browser site"]) {
	test(`fixture verification ${failure ? "failure retains incomplete" : "publishes the confirmed fixture instance"}`, async (t) => {
		const f = fixture(t, "p5", failure, {
			slot: "p5",
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		});
		const outcome = f.run();
		if (failure) {
			await assert.rejects(outcome, /verify browser site/);
			assert.deepEqual(f.status(), { slot: "p5", state: "incomplete" });
			assert.equal(f.marker().data.browserSite, undefined);
		} else {
			assert.equal((await outcome).revision, 2);
			assert.equal(f.status().state, "deployed");
			assert.equal(
				JSON.parse(
					Buffer.from(f.marker().data.browserSite, "base64").toString(),
				).instance,
				"fixture-instance",
			);
		}
		assert.ok(
			f.phase.indexOf("verify browser site") >
				f.phase.indexOf("verify measured revision"),
		);
		assert.ok(
			f.phase.indexOf("install browser site") >
				f.phase.indexOf("verify measured revision"),
		);
		assert.ok(
			f.phase.indexOf("retire browser site") <
				f.phase.indexOf("upgrade workload"),
		);
		if (failure)
			assert.equal(
				f.phase.filter((step) => step === "retire browser site").length,
				2,
			);
		assert.ok(
			f.phase.indexOf("verify browser site") < f.phase.indexOf("reconcile"),
		);
	});
}

for (const state of ["rotated", "revoked", "expired"]) {
	test(`the Platform rollback restores its verified snapshot after the fixture is ${state}`, async (t) => {
		const f = fixture(
			t,
			"p5",
			"fixture upgrade failure",
			state === "rotated"
				? {
						slot: "p5",
						expiresAt: new Date(Date.now() + 60_000).toISOString(),
					}
				: undefined,
			state,
		);
		await assert.rejects(f.run(), /fixture upgrade failure/);
		assert.equal(f.fixtureActive(), false);
		assert.equal(f.phase.includes("install browser site"), false);
		assert.equal(f.marker().data.browserSite, undefined);
		assert.deepEqual(f.status(), { slot: "p5", state: "incomplete" });
		const read = (key) =>
			Buffer.from(f.marker().data[key], "base64").toString();
		assert.equal(read("recoveredPlatformRevision"), "4");
		assert.equal(
			JSON.parse(read("previousDeployment")).sourceSha,
			"8".repeat(40),
		);
	});
}

test("two ordinary rollbacks preserve the original withdrawal installation and verification runs", async (t) => {
	const f = fixture(
		t,
		"p2",
		"fixture upgrade failure",
		undefined,
		"verified-withdrawal",
	);
	const fields = () =>
		Object.fromEntries(
			Object.entries(f.marker().data).map(([key, value]) => [
				key,
				Buffer.from(value, "base64").toString(),
			]),
		);
	const expectVerified = () =>
		assert.deepEqual(
			Object.fromEntries(
				["runId", "attempt", "installedRunId", "installedAttempt"].map(
					(key) => [key, fields()[key]],
				),
			),
			{
				runId: "40",
				attempt: "2",
				installedRunId: "41",
				installedAttempt: "1",
			},
		);
	await assert.rejects(f.run(), /fixture upgrade failure/u);
	expectVerified();
	const prior = f.marker().metadata.resourceVersion;
	const work = mkdtempSync(join(tmpdir(), "retry-verified-withdrawal-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	await assert.rejects(f.run({}, { work }), /fixture upgrade failure/u);
	expectVerified();
	assert.notEqual(f.marker().metadata.resourceVersion, prior);
});

test("ordinary p1 rollback does not require inspection of unregistered fixture RBAC", async (t) => {
	const f = fixture(t, "p1", "fixture upgrade failure", undefined, "omitted");
	await assert.rejects(f.run(), /fixture upgrade failure/);
	assert.ok(f.phase.includes("read site authorization"));
	assert.ok(!f.phase.includes("retire browser site"));
	assert.equal(
		Buffer.from(f.marker().data.state, "base64").toString(),
		"deployed",
	);
	assert.equal(Buffer.from(f.marker().data.revision, "base64").toString(), "4");
});

test("a rotating protected material source cannot publish the new verified revision", async (t) => {
	const f = fixture(t, "p2", "material version changed");
	await assert.rejects(f.run(), /material version changed/);
	assert.ok(f.phase.includes("upgrade workload"));
	assert.ok(f.phase.includes("verify measured revision"));
	assert.deepEqual(f.status(), { slot: "p2", state: "incomplete" });
});

test("a material rotation during the initial preflight prevents creating the pull Secret", async (t) => {
	const f = fixture(
		t,
		"p2",
		"material version changed during initial preflight",
	);
	await assert.rejects(
		f.run(),
		/material version changed during initial preflight/,
	);
	assert.ok(f.phase.includes("network policy"));
	assert.equal(f.phase.includes("pull secret"), false);
	assert.equal(f.phase.includes("changing"), false);
});

test("a material rotation during Helm test prevents publication and reconciles incomplete", async (t) => {
	const f = fixture(t, "p5", "material version changed during Helm test");
	await assert.rejects(f.run(), /material version changed during Helm test/);
	assert.ok(f.phase.includes("Helm test"));
	assert.equal(f.phase.includes("confirm grant"), false);
	assert.equal(f.phase.at(-1), "reconcile");
	assert.deepEqual(f.status(), { slot: "p5", state: "incomplete" });
});

for (const firstExit of [0, 1]) {
	test(`material rotation prevents a ${firstExit ? "retry" : "second template"} from being spawned`, (t) => {
		const work = mkdtempSync(join(tmpdir(), "preview-template-material-"));
		t.after(() => rmSync(work, { recursive: true, force: true }));
		const record = join(work, "started.jsonl");
		const version = join(work, "source-version");
		writeFileSync(version, "original");
		mkdirSync(join(work, "deploy/ack"), { recursive: true });
		writeFileSync(
			join(work, "deploy/ack/template-model-preflight.mjs"),
			[
				'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
				"const task = JSON.parse(readFileSync(process.argv[2]));",
				`appendFileSync(${JSON.stringify(record)}, JSON.stringify(task) + "\\n");`,
				`writeFileSync(${JSON.stringify(version)}, "rotated");`,
				`process.exitCode = ${firstExit};`,
			].join("\n"),
		);
		const prepared = ["claude", "opencode"].map((templateId) => {
			const file = join(work, templateId + ".json");
			writeFileSync(
				file,
				JSON.stringify({ templateId, outputDirectory: join(work, templateId) }),
			);
			return file;
		});
		assert.throws(
			() =>
				measurePreparedPreviewJobs({
					prepared,
					stage: work,
					workspace: work,
					env: process.env,
					attempts: 2,
					check() {},
					assertMaterialsCurrent() {
						assert.equal(
							readFileSync(version, "utf8"),
							"original",
							"material rotated",
						);
					},
				}),
			/material rotated/,
		);
		assert.deepEqual(
			readFileSync(record, "utf8").trim().split("\n").map(JSON.parse),
			[{ templateId: "claude", outputDirectory: join(work, "claude-r1") }],
		);
	});
}

const spawnSyncOriginal = spawnSync;
const submitDiagnostic =
	"TEMPLATE_PREFLIGHT_FAILED stage=runtime-submit code=CONNECTION_ERROR\n";
const cleanupDiagnostic =
	"TEMPLATE_PREFLIGHT_FAILED stage=cleanup code=PREFLIGHT_CLEANUP_FAILED\n";
const fixtureMarker =
	"SYNTHETIC_CREDENTIAL /private/synthetic/path SYNTHETIC_SESSION_BODY";
for (const [scenario, output, action, expected, attempts] of [
	[
		"fixed diagnostic",
		submitDiagnostic,
		"process.exitCode = 1",
		"runtime-submit code=CONNECTION_ERROR",
		2,
	],
	[
		"terminal evidence",
		"TEMPLATE_PREFLIGHT_FAILED stage=terminal-evidence code=TEMPLATE_PREFLIGHT_RUNTIME_UNKNOWN\n",
		"process.exitCode = 1",
		"terminal-evidence code=TEMPLATE_PREFLIGHT_RUNTIME_UNKNOWN",
		2,
	],
	[
		"terminal code outside terminal stage",
		"TEMPLATE_PREFLIGHT_FAILED stage=runtime-submit code=TEMPLATE_PREFLIGHT_RUNTIME_UNKNOWN\n",
		"process.exitCode = 1",
		"unknown code=CHILD_EXIT",
		2,
	],
	[
		"wrong exit",
		submitDiagnostic,
		"process.exitCode = 7",
		"unknown code=CHILD_EXIT",
		2,
	],
	[
		"signal",
		submitDiagnostic,
		'process.kill(process.pid, "SIGTERM")',
		"unknown code=ABORTED",
		1,
	],
	[
		"timeout",
		submitDiagnostic,
		"setInterval(() => {}, 1000)",
		"unknown code=TIMEOUT",
		1,
	],
	["missing", "", "process.exitCode = 1", "unknown code=CHILD_EXIT", 2],
	[
		"unknown code",
		"TEMPLATE_PREFLIGHT_FAILED stage=runtime-submit code=SYNTHETIC_CREDENTIAL\n",
		"process.exitCode = 1",
		"unknown code=CHILD_EXIT",
		2,
	],
	[
		"malformed",
		submitDiagnostic.trimEnd(),
		"process.exitCode = 1",
		"unknown code=CHILD_EXIT",
		2,
	],
	[
		"multiline",
		submitDiagnostic + "PREFLIGHT_POD_IDENTITY_DRIFT\n",
		"process.exitCode = 1",
		"unknown code=CHILD_EXIT",
		2,
	],
	[
		"oversize",
		submitDiagnostic + fixtureMarker.repeat(100),
		"process.exitCode = 1",
		"unknown code=CHILD_EXIT",
		2,
	],
	[
		"arbitrary error text",
		`Error: TEMPLATE_PREFLIGHT_MODEL_TIMEOUT: ${fixtureMarker}\n`,
		"process.exitCode = 1",
		"unknown code=CHILD_EXIT",
		2,
	],
	[
		"cleanup",
		cleanupDiagnostic,
		"process.exitCode = 1",
		"cleanup code=PREFLIGHT_CLEANUP_FAILED",
		1,
	],
]) {
	test(`preview model preflight reports only fixed diagnostics and preserves attempts: ${scenario}`, (t) => {
		const work = mkdtempSync(join(tmpdir(), "preview-template-codes-"));
		t.after(() => rmSync(work, { recursive: true, force: true }));
		const started = join(work, "started");
		const cli = join(work, "deploy/ack/template-model-preflight.mjs");
		mkdirSync(dirname(cli), { recursive: true });
		writeFileSync(
			cli,
			[
				'import assert from "node:assert/strict";',
				'import { appendFileSync } from "node:fs";',
				'assert.equal(process.argv[3], "--preview-diagnostics");',
				`appendFileSync(${JSON.stringify(started)}, "started\\n");`,
				`process.stdout.write(${JSON.stringify("PREFLIGHT_POD_IDENTITY_DRIFT\n" + fixtureMarker)});`,
				`process.stderr.write(${JSON.stringify(output)});`,
				action,
			].join("\n"),
		);
		if (scenario === "timeout") {
			// Exercise real spawnSync timeout without waiting through the preview measurement budget.
			t.mock.method(childProcess, "spawnSync", (command, args, options) => {
				assert.equal(options.timeout, 20 * 60_000);
				return spawnSyncOriginal(command, args, { ...options, timeout: 1_000 });
			});
			syncBuiltinESMExports();
			t.after(() => {
				t.mock.restoreAll();
				syncBuiltinESMExports();
			});
		}
		const file = join(work, "opencode.json");
		writeFileSync(
			file,
			JSON.stringify({
				templateId: "opencode",
				outputDirectory: join(work, "opencode"),
			}),
		);
		const log = join(work, "progress.log");
		const fd = openSync(log, "w");
		try {
			assert.throws(
				() =>
					measurePreparedPreviewJobs({
						prepared: [file],
						stage: work,
						workspace: work,
						env: process.env,
						log: fd,
						attempts: 2,
						check() {},
					}),
				(error) => {
					assert.equal(error.message, "PREVIEW_PREFLIGHT_MEASUREMENT_FAILED");
					const code = expected.split("code=")[1];
					assert.deepEqual(error.cause, {
						stderr: `${code}\nTEMPLATE_PREFLIGHT_FAILED\n`,
					});
					assert.deepEqual(previewStepErrorCodes(error), [
						...(code.includes("_") ? [code] : []),
						"TEMPLATE_PREFLIGHT_FAILED",
					]);
					return true;
				},
			);
		} finally {
			closeSync(fd);
		}
		assert.equal(readFileSync(started, "utf8"), "started\n".repeat(attempts));
		assert.equal(
			readFileSync(log, "utf8"),
			Array.from(
				{ length: attempts },
				(_, i) =>
					`model preflight opencode attempt ${i + 1} failed\nTEMPLATE_PREFLIGHT_FAILED stage=${expected}\n`,
			).join(""),
		);
	});
}

test("#5475 the model preflight progress line names the Session compute when it is known", (t) => {
	const work = mkdtempSync(join(tmpdir(), "preview-template-session-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	mkdirSync(join(work, "deploy/ack"), { recursive: true });
	writeFileSync(
		join(work, "deploy/ack/template-model-preflight.mjs"),
		"process.exitCode = 0;\n",
	);
	const file = join(work, "codex.json");
	writeFileSync(
		file,
		JSON.stringify({
			templateId: "codex",
			outputDirectory: join(work, "codex"),
		}),
	);
	for (const [name, sessionCompute, line] of [
		["eci-unknown", undefined, "model preflight codex attempt 1 passed\n"],
		["acs", "acs", "model preflight codex session=acs attempt 1 passed\n"],
	]) {
		const logFile = join(work, `${name}.log`);
		const log = openSync(logFile, "a", 0o600);
		try {
			measurePreparedPreviewJobs({
				prepared: [file],
				stage: join(work, name),
				workspace: work,
				env: process.env,
				log,
				attempts: 1,
				check() {},
				...(sessionCompute && { sessionCompute }),
			});
		} finally {
			closeSync(log);
		}
		assert.equal(readFileSync(logFile, "utf8"), line);
	}
});

// Use the installed four, including their separate validation times. The new
// Pi measurement below has a later clock and cannot reset any of them.
function installedFour(f, context, now, short) {
	const file = join(
		f.slot.laneRoot,
		".secrets/p3/config/worker/session-capacity.json",
	);
	const resources = { cpu: "1", memory: "2Gi" };
	const policy = JSON.stringify({
		resourceProfileRef: "small",
		resources: { requests: resources, limits: resources },
		storageSize: "20Gi",
		storageClassName: "fixture",
	});
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, policy, { mode: 0o600 });
	const [prior] = unpack(installedArchive(f, context, {}, now - 54 * 60_000));
	if (short) {
		const key = "api/template-validation-opencode.json";
		const { candidate, adoption } = JSON.parse(
			Buffer.from(prior.files[key], "base64"),
		);
		candidate.validUntil = now + 330_000;
		const bytes = Buffer.from(JSON.stringify(candidate));
		prior.files["evidence/template-validation/opencode/candidate.json"] =
			bytes.toString("base64");
		prior.files[key] = Buffer.from(
			JSON.stringify(
				adoptTemplateValidationV2({
					candidate,
					context,
					adoptedAt: adoption.adoptedAt,
					preflightFileSha256: adoption.provenance.preflightFileSha256,
					candidateFileSha256: createHash("sha256").update(bytes).digest("hex"),
				}),
			),
		).toString("base64");
	}
	return { prior, capacity: Buffer.from(policy).toString("base64") };
}

test("the preview writer records only a completed stdio Helm installation and role readback", async (t) => {
	const expired = "VALIDATION_EXPIRED_OR_CLOCK_INVALID";
	const mismatch = "PREVIEW_PREFLIGHT_ARCHIVE_MISMATCH";
	for (const [resume, failure, fixed] of [
		[false],
		[false, "Helm outcome unknown"],
		[false, "role readback mismatch"],
		[false, "archive drift"],
		[true],
		[true, "wrong installed source"],
		[true, "current and revision disagree"],
		[true, "api drift"],
		[true, "worker drift"],
		[true, "assembly drift"],
		[false, undefined, "one ms left"],
		[false, expired, "render reaches deadline"],
		[false, expired, "oldest original"],
		[false, expired, "shorter validUntil"],
		[false, expired, "candidate expires"],
		[false, expired, "remeasured"],
		[false, mismatch, "different prior"],
		[false, mismatch, "archive replaced"],
		[false, mismatch, "API replaced"],
		[false, mismatch, "Worker replaced"],
		[false, "Helm outcome unknown", "lost reply"],
		[true, undefined, "already installed"],
	]) {
		const name = fixed
			? "fixed p3 " + fixed
			: `${resume ? "resume" : "first write"} ${failure ?? "completed"}`;
		await t.test(name, async (t) => {
			let now = p3Deadline - 600_000;
			if (fixed) t.mock.method(Date, "now", () => now);
			const f = fixture(
				t,
				"p3",
				"",
				undefined,
				"paseo-stdio",
				fixed ? p3Application : undefined,
			);
			const namespace = "agent-infra-preview-p3";
			const uid = "12345678-abcd-1234-abcd-123456abcdef";
			const scope = {
				schemaVersion: 1,
				namespace,
				source: f.sourceSha,
				releaseRun: 32,
				attempt: 1,
				validUntil:
					Date.now() + (fixed === "candidate expires" ? 15_000 : 120_000),
				userIds: ["approved-user"],
			};
			const imageDigest = "sha256:" + "d".repeat(64);
			const target = {
				slot: "p3",
				namespaceUid: uid,
				clusterUid: uid,
				installationId: uid,
				agentId: "named-pi",
				configurationRevision: 3,
				runtimeRevision: 4,
				imageDigest,
				templateId: "pi",
				transport: "paseo-sdk-pod",
				provider: "pi",
				paseoVersion: "0.17.4",
				sessionLayout: "session-sandbox",
			};
			const context = {
				sourceCommit: f.sourceSha,
				clusterUid: uid,
				namespace,
				namespaceUid: uid,
				installationId: uid,
			};
			const encode = (value) =>
				Buffer.from(JSON.stringify(value)).toString("base64");
			const hash = (value) => createHash("sha256").update(value).digest("hex");
			const validatedAt = Date.now();
			const evidence = {
				templateId: "pi",
				imageDigest,
				driver: "pi",
				sourceCommit: f.sourceSha,
				configurationRevision: "template-1",
				modelId: "fixture-model",
				executionId: "fixture-execution",
				validatedAt,
			};
			const candidate = {
				...evidence,
				schemaVersion: 1,
				status: "passed",
				evidenceKind: "real-runtime-model",
				validUntil: validatedAt + 600_000,
			};
			const preflight = {
				...evidence,
				schemaVersion: 4,
				scope: "isolated-template-real-model",
				provider: "pi",
				paseoVersion: "0.17.4",
				sessionLayout: "session-sandbox",
				transport: "paseo-sdk-pod",
				transportEvidence: "original-pi-driver-session",
				stdioRelaySha256: "e".repeat(64),
				validationTarget: context,
				terminalStatus: "completed",
				modelFactSource: "protected-driver-journal",
				modelOperationCount: 1,
			};
			const evidenceHash = hash("{}");
			const binding = encode({
				schemaVersion: 1,
				scope,
				target: { ...target, installedRun: 42, installedAttempt: 1 },
				imageRepository: "registry.example/preview/p3/agent-runtime-pi",
				preflight: encode(preflight),
				capacity: {
					schemaVersion: 1,
					imageDigest,
					maximumConcurrentExecutions: 1,
					resourceProfileRef: "test",
					resourceConfigurationHash: "b".repeat(64),
					conformanceEvidenceHash: evidenceHash,
				},
				validation: adoptTemplateValidationV2({
					candidate,
					context,
					adoptedAt: validatedAt,
					candidateFileSha256: hash(JSON.stringify(candidate)),
					preflightFileSha256: hash(JSON.stringify(preflight)),
				}),
			});
			const files = Object.fromEntries(
				["codex", "claude", "opencode", "pi"].flatMap((id) => [
					["api/template-validation-" + id + ".json", encode({})],
					[
						"evidence/template-validation/" + id + "/candidate.json",
						encode({}),
					],
					[
						"evidence/template-validation/" + id + "/preflight.json",
						encode({}),
					],
				]),
			);
			Object.assign(files, {
				"worker/execution-capacity-profiles.json": encode({}),
				["evidence/capacity/" + evidenceHash + ".json"]: encode({}),
				["api/" + paseoStdioBindingFile]: binding,
				["worker/" + paseoStdioBindingFile]: binding,
				"evidence/paseo-stdio/candidate.json": encode(candidate),
				"evidence/paseo-stdio/preflight.json": encode(preflight),
			});
			const initialArchive =
				fixed && installedFour(f, context, now, fixed === "shorter validUntil");
			if (initialArchive) Object.assign(files, initialArchive.prior.files);
			const archive = pack(
				{
					source: f.sourceSha,
					capacity: initialArchive?.prior.capacity ?? "c".repeat(64),
					files,
				},
				[],
			);
			if (fixed === "different prior") {
				const key = "evidence/template-validation/codex/preflight.json";
				initialArchive.prior.files[key] = Buffer.concat([
					Buffer.from(files[key], "base64"),
					Buffer.from("\n"),
				]).toString("base64");
			}
			const origin = {
				slot: "p3",
				branch: f.release.source.branch,
				sourceSha: f.sourceSha,
				runId: "42",
				attempt: "1",
			};
			const config = {
				[paseoStdioBindingFile]: binding,
				"configuration.mjs": encode("configuration"),
				"claude-paseo-adoption-token": Buffer.from("a".repeat(64)).toString(
					"base64",
				),
			};
			const configuration = { api: { ...config }, worker: { ...config } };
			if (initialArchive) {
				configuration.worker["session-capacity.json"] = initialArchive.capacity;
				for (const [key, value] of Object.entries(initialArchive.prior.files)) {
					const [role, name] = key.split("/");
					if (configuration[role]) configuration[role][name] = value;
				}
			}
			const roles = ["api", "worker"].flatMap((role) => {
				const name = role + "-configuration";
				return [
					{
						apiVersion: "v1",
						kind: "Secret",
						metadata: { name },
						immutable: true,
						data: configuration[role],
					},
					{
						apiVersion: "apps/v1",
						kind: "Deployment",
						metadata: { name: "agent-infra-" + role },
						spec: {
							template: {
								spec: {
									volumes: [{ name, secret: { secretName: name } }],
									containers: [
										{
											name: "platform-" + role,
											volumeMounts: [
												{
													name,
													readOnly: true,
													mountPath:
														role === "worker"
															? "/var/run/agent-infra/deployment"
															: "/app/deployment",
												},
											],
											env: [
												{
													name:
														role === "worker"
															? "PLATFORM_WORKER_CANDIDATE_INSTANCE_UID"
															: "PLATFORM_API_NATIVE_METADATA_INSTANCE_UID",
													valueFrom: {
														fieldRef: { fieldPath: "metadata.uid" },
													},
												},
											],
										},
									],
								},
							},
						},
					},
				];
			});
			const manifest = roles.map((role) => stringify(role)).join("---\n");
			const values = {
				previewSlot: origin,
				deploymentRelease: f.release,
				configuration,
			};
			const assembly = join(f.slot.laneRoot, "values.json");
			const assemblyValues = structuredClone({
				configuration,
				...(fixed && {
					deploymentRelease: f.release,
					postgres: { bootstrapInstallationId: uid },
				}),
			});
			writeFileSync(assembly, JSON.stringify(assemblyValues), { mode: 0o600 });
			for (const role of Object.values(assemblyValues.configuration))
				delete role["claude-paseo-adoption-token"];
			const plan = {
				plan: { runId: "42", attempt: "1" },
				slot: "p3",
				namespaceUid: uid,
				installationId: uid,
				scopeSha256: paseoStdioCandidateIdentityV1(
					parsePaseoStdioCandidateBindingV1(
						JSON.parse(Buffer.from(binding, "base64")),
					),
				).sha256,
				validUntil: scope.validUntil,
				source: f.sourceSha,
				bindingSha256: hash(Buffer.from(binding, "base64")),
				archiveSha256: hash(archive),
				installation: {
					archive,
					assemblySha256:
						failure === "assembly drift"
							? "9".repeat(64)
							: hash(JSON.stringify([hash(JSON.stringify(assemblyValues))])),
					priorRevision: 2,
					writer: { runId: "42", attempt: "1" },
				},
			};
			let revision = resume ? 3 : 2;
			const remeasure = fixed === "remeasured";
			const measuredFile = join(f.slot.laneRoot, "paseo-archive");
			let submissions = 0;
			let measurements = 0;
			let armed = false;
			let atHandoff = false;
			if (fixed && resume) now = validatedAt + 60_000;
			let recorded;
			const selection = { scope, target };
			const outcome = f.run(
				{
					readPreviewClaudePaseoCandidate: async () => undefined,
					readPreviewPaseoStdioSelection: async () => selection,
					verifyPreviewPaseoStdioTarget() {
						// Cross the limit on the last target check after the writer
						// has fenced the plan, before the synchronous upgrade.
						if (fixed && armed && !atHandoff) {
							atHandoff = true;
							if (fixed === "one ms left") now += 59_999;
							if (fixed === "oldest original" || remeasure) now += 60_000;
							if (fixed === "shorter validUntil") now += 30_000;
							if (fixed === "candidate expires") now = scope.validUntil;
							if (fixed === "archive replaced")
								writeFileSync(measuredFile, archive + "\n");
							if (fixed === "API replaced" || fixed === "Worker replaced") {
								const projected = JSON.parse(readFileSync(assembly, "utf8"));
								if (fixed === "API replaced")
									projected.configuration.api[
										"template-validation-claude.json"
									] = encode({});
								else
									projected.configuration.worker[
										"execution-capacity-profiles.json"
									] = encode({});
								writeFileSync(assembly, JSON.stringify(projected));
							}
						}
						return 4;
					},
					verifyPreviewCandidateRecordProtection: () => {},
					renderPreviewChart: ({ options, release }) => {
						assert.deepEqual(release, f.release);
						if (!options.pending && fixed === "render reaches deadline")
							now = validatedAt + 60_000;
						if (resume) {
							assert.deepEqual(
								options.paseoStdioWriter,
								plan.installation.writer,
							);
							assert.equal(options.candidateAdoptionToken, "a".repeat(64));
						}
						assert.equal(
							options.paseoStdioBinding,
							options.pending ? undefined : binding,
						);
						return {
							manifest: options.pending ? "" : manifest,
							manifestPath: "fixture",
							valuesArgs: ["-f", assembly],
							documents: options.pending ? [] : roles,
							values: { paseoStdioSelection: selection, values },
						};
					},
					bootstrapPreviewRegistryPull: () => {},
					runPreviewNetworkPolicy: () => {},
					verifyRenderedPreviewRegistry: () => {},
					verifyPreviewPullImages: () => {},
					previewClusterInventory: () => ({ objects: [] }),
					measurePreviewTemplatePreflight: ({ paseoStdioWriter }) => {
						assert.equal(
							resume,
							false,
							"an installed candidate is already measured",
						);
						assert.deepEqual(paseoStdioWriter, { runId: "42", attempt: "1" });
						measurements++;
						writeFileSync(measuredFile, archive, { mode: 0o600 });
						return measuredFile;
					},
					deployedPreviewRevision: () => revision,
					verifyLivePreviewPaseoStdio: (
						_slot,
						_source,
						_uid,
						encoded,
						_kube,
						action,
						original,
					) => {
						assert.equal(encoded, binding);
						assert.equal(action, null);
						assert.deepEqual(original, unpack(archive)[0]);
						if (failure === "role readback mismatch") throw new Error(failure);
						const assembly = {
							image: "fixture",
							assemblySha256: "a".repeat(64),
							configurationUid: uid,
						};
						return { api: assembly, worker: assembly };
					},
					verifyPreviewWorkers: () => {},
					verifyPreviewPreflight: () => {},
					updateSlot: (
						phase,
						_namespace,
						_release,
						env,
						_execute,
						_version,
						verified,
						_site,
						receipt,
					) => {
						if (phase === "values") return { previewSlot: origin };
						if (
							phase === "helm-start" ||
							(phase === "adoption-resume" && remeasure)
						)
							armed = true;
						if (phase === "helm-start")
							assert.equal(
								JSON.parse(env.AGENT_INFRA_PREVIEW_CANDIDATE_PLAN).installation
									.priorRevision,
								2,
							);
						if (phase === "reconcile") {
							if (verified === undefined) assert.equal(receipt, undefined);
							else recorded = receipt;
						}
						return phase;
					},
				},
				{
					assertCandidateMaterialsCurrent() {},
					kube(args, input) {
						if (
							(resume || remeasure) &&
							args.slice(0, 3).join(" ") === "get secret preview-slot-status"
						) {
							return JSON.stringify({
								metadata: {
									namespace,
									name: "preview-slot-status",
									uid,
									resourceVersion: "7",
								},
								data: {
									state: Buffer.from("changing").toString("base64"),
									namespaceUid: Buffer.from(uid).toString("base64"),
									claudePaseoPlan: encode(plan),
								},
							});
						}
						return f.kube(args, input);
					},
					helm(args) {
						if (args[0] === "list") return "agent-infra";
						if (args.includes("values")) {
							if (revision === 2)
								return JSON.stringify({
									deploymentRelease: f.release,
									...(fixed && {
										deploymentPreflightResults: pack(initialArchive.prior, []),
									}),
								});
							const installed = structuredClone({
								...values,
								deploymentPreflightResults: archive,
							});
							if (failure === "archive drift")
								installed.deploymentPreflightResults = "wrong";
							if (failure === "wrong installed source")
								installed.deploymentRelease.source.sha = "9".repeat(40);
							if (
								failure === "current and revision disagree" &&
								args.includes("--revision")
							)
								installed.extra = "revision only";
							if (failure === "api drift" || failure === "worker drift") {
								const role = failure.split(" ")[0];
								installed.configuration[role] = {
									...installed.configuration[role],
									"configuration.mjs": encode("drift"),
								};
							}
							return JSON.stringify(installed);
						}
						if (args.includes("manifest")) return manifest;
						if (args[0] === "upgrade") {
							assert.equal(
								resume,
								false,
								"an installed candidate is only verified",
							);
							submissions++;
							if (fixed === "one ms left") now++;
							revision++;
							if (failure === "Helm outcome unknown") throw new Error(failure);
						}
						return "";
					},
				},
			);
			if (fixed)
				t.after(() => {
					assert.equal(
						submissions,
						Number(fixed === "one ms left" || fixed === "lost reply"),
					);
					assert.equal(measurements, resume ? 0 : 1);
					assert.equal(
						atHandoff,
						!resume &&
							fixed !== "different prior" &&
							fixed !== "render reaches deadline",
					);
				});
			if (failure) {
				await assert.rejects(
					outcome,
					resume
						? /PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE/u
						: failure === "archive drift"
							? /PREVIEW_PASEO_STDIO_CANDIDATE_INVALID/u
							: { message: failure },
				);
				assert.equal(recorded, undefined);
			} else {
				assert.deepEqual(await outcome, {
					revision: 3,
					sourceSha: f.sourceSha,
					...(resume && { verificationRun: plan.plan }),
				});
				assert.equal(recorded.revision, 3);
				assert.equal(recorded.runtimeRevision, 4);
				assert.equal(
					recorded.bindingSha256,
					hash(Buffer.from(binding, "base64")),
				);
			}
		});
	}
});

test("stdio withdrawal seals each original Host set and also checks Claude browser history", () => {
	const expected = { stdio: "c".repeat(64), browser: "d".repeat(64) };
	const combined = createHash("sha256")
		.update(
			JSON.stringify([
				{ sha256: expected.stdio, checked: 2 },
				{ sha256: expected.browser, checked: 1 },
			]),
		)
		.digest("hex");
	const namespace = "agent-infra-preview-p3";
	const owner = {
		kind: "ReplicaSet",
		name: "new-rs",
		uid: "new-rs-uid",
		controller: true,
	};
	const deployment = {
		kind: "Deployment",
		uid: "worker-deployment",
		controller: true,
	};
	const replacement = {
		metadata: {
			name: "new-pod",
			namespace,
			uid: "new-pod-uid",
			ownerReferences: [owner],
		},
		status: {
			containerStatuses: [
				{
					name: "platform-worker",
					containerID: "containerd://new",
					state: { running: { startedAt: "time" } },
				},
			],
			conditions: [{ type: "Ready", status: "True" }],
		},
	};
	const record = {
		exit: "terminated",
		scope: {
			namespace,
			paseoStdio: { provider: "claude" },
			claudePaseo: {},
			identitySha256: "a".repeat(64),
			browserIdentitySha256: "b".repeat(64),
			validUntil: 1000,
		},
		deploymentUid: deployment.uid,
		worker: { uid: "old-pod-uid" },
		replicaSet: { name: "old-rs", uid: "old-rs-uid" },
	};
	const calls = [];
	let unknown = false;
	let empty = false;
	const kube = (args) => {
		if (args[0] === "exec") {
			const [expectation, kind] = args.slice(-2);
			calls.push([kind, expectation]);
			if (unknown && kind === "claude-paseo") return "";
			return JSON.stringify(
				kind === "paseo-stdio"
					? { sha256: expected.stdio, checked: empty ? 0 : 2 }
					: { sha256: expected.browser, checked: empty ? 0 : 1 },
			);
		}
		if (args[1] === "pods") return JSON.stringify({ items: [replacement] });
		if (args[1] === "deployment")
			return JSON.stringify({
				metadata: { namespace, uid: deployment.uid, generation: 1 },
				spec: { replicas: 1, strategy: { type: "Recreate" } },
				status: { observedGeneration: 1, updatedReplicas: 1, readyReplicas: 1 },
			});
		const rs = args[2] === "new-rs" ? owner : record.replicaSet;
		return JSON.stringify({
			metadata: {
				uid: rs.uid,
				namespace,
				ownerReferences: [deployment],
				generation: 1,
			},
			spec: { replicas: 0 },
			status: { observedGeneration: 1 },
		});
	};
	assert.equal(readClaudePaseoWithdrawalHosts(record, kube, false), combined);
	assert.equal(
		readClaudePaseoWithdrawalHosts(
			{ ...record, hostSet: combined },
			kube,
			true,
		),
		combined,
	);
	assert.deepEqual(calls.slice(-4), [
		["paseo-stdio", ""],
		["claude-paseo", ""],
		["paseo-stdio", expected.stdio],
		["claude-paseo", expected.browser],
	]);
	empty = true;
	assert.throws(() =>
		readClaudePaseoWithdrawalHosts(
			{ ...record, hostSet: combined },
			kube,
			true,
		),
	);
	const zero = readClaudePaseoWithdrawalHosts(record, kube, false);
	assert.notEqual(zero, combined);
	assert.equal(
		readClaudePaseoWithdrawalHosts({ ...record, hostSet: zero }, kube, true),
		zero,
	);
	for (const provider of ["codex", "pi", "opencode"]) {
		const one = {
			...record,
			scope: {
				...record.scope,
				paseoStdio: { provider },
				claudePaseo: undefined,
				browserIdentitySha256: undefined,
			},
		};
		for (const noHosts of [true, false]) {
			empty = noHosts;
			const first = calls.length;
			const hostSet = readClaudePaseoWithdrawalHosts(one, kube, false);
			assert.equal(
				readClaudePaseoWithdrawalHosts({ ...one, hostSet }, kube, true),
				hostSet,
			);
			assert.deepEqual(calls.slice(first), [
				["paseo-stdio", ""],
				["paseo-stdio", expected.stdio],
			]);
		}
	}
	unknown = true;
	assert.throws(() =>
		readClaudePaseoWithdrawalHosts(
			{ ...record, hostSet: combined },
			kube,
			true,
		),
	);
});

// Run the exact Pod scripts. Only the role entry points, mount namespace and
// cluster replies are local fixtures. No file content is returned by exec.
function candidateReplicas(t, templateId = "claude", browserOnly = false) {
	const f = fixture(t, "p3", "", undefined, "paseo-stdio", p3Application);
	const { slot, release } = f;
	const root = slot.laneRoot;
	const uid = "12345678-abcd-1234-abcd-123456abcdef";
	const namespace = "agent-infra-preview-p3";
	const hash = (value) => createHash("sha256").update(value).digest("hex");
	const encode = (value) =>
		Buffer.from(JSON.stringify(value)).toString("base64");
	const prefix = "registry.example.test/project/agent-infra";
	const ids = ["codex", "claude", "opencode", "pi"];
	const images = Object.fromEntries(
		ids.map((id) => [id, "sha256:" + hash(id)]),
	);
	release.manifests = candidateReleaseManifests(p3Application, images);
	writeFileSync(join(root, "release.json"), JSON.stringify(release));
	const path = join(root, "environments/p3/lane.json");
	const lane = JSON.parse(readFileSync(path));
	lane.cluster.kubeSystemUid = uid;
	lane.standardTemplateRegistry = {
		repositories: ids.map((id) => "project/agent-infra/agent-runtime-" + id),
	};
	Object.assign(lane.images, {
		pullPrefix: prefix,
		releasePullPrefix: prefix + "/preview/p3",
		retainedTemplateReleases: [],
	});
	writeFileSync(path, JSON.stringify(lane));

	const context = {
		sourceCommit: p3Application,
		clusterUid: uid,
		namespace,
		namespaceUid: uid,
		installationId: uid,
	};
	const now = Date.now();
	const { prior, capacity } = installedFour(f, context, now, false);
	const scope = {
		schemaVersion: 1,
		namespace,
		source: p3Application,
		releaseRun: 32,
		attempt: 1,
		validUntil: now + 600_000,
		userIds: ["role-user"],
	};
	const target = {
		slot: "p3",
		clusterUid: uid,
		namespaceUid: uid,
		installationId: uid,
		agentId: "named-" + templateId,
		configurationRevision: 3,
		templateId,
		transport: "paseo-sdk-pod",
		imageDigest: images[templateId],
	};
	const browser = templateId === "claude" && {
		...scope,
		claudePaseo: { ...target, browserDeclarationSha256: hash("browser") },
	};
	const selection = {
		scope,
		target: {
			...target,
			runtimeRevision: 4,
			provider: templateId,
			paseoVersion: "0.17.4",
			sessionLayout: "session-sandbox",
			...(browser && {
				browserScopeSha256: claudePaseoScopeIdentityV1({
					scope,
					target: browser.claudePaseo,
				}).sha256,
			}),
		},
	};
	const chart = {
		values: { claudePaseoCandidate: browser, paseoStdioSelection: selection },
	};
	const [original] = unpack(
		installedArchive(
			{ slot, release, chart, env: { GITHUB_RUN_ID: "42" } },
			context,
			{},
			now - 120_000,
			templateId,
		),
	);
	// A previous withdrawal retained a content-addressed capacity receipt.
	const retained = Object.keys(prior.files).find((name) =>
		name.startsWith("evidence/capacity/"),
	);
	original.files[retained] = prior.files[retained];
	if (browserOnly) {
		for (const name of Object.keys(original.files)) {
			if (name.includes("paseo-stdio")) delete original.files[name];
		}
	}
	const archive = pack(original, []);
	const browserName = "claude-paseo-candidate-binding.json";
	const binding = original.files["api/" + browserName];
	const stdio = original.files["api/" + paseoStdioBindingFile];
	const parsed =
		binding &&
		parseClaudePaseoCandidateBindingV1(
			JSON.parse(Buffer.from(binding, "base64")),
		);
	const configuration = {
		api: {},
		worker: {
			"session-capacity.json": capacity,
			...(browser && { "browser-conformance-candidate.json": encode(browser) }),
		},
	};
	for (const [name, bytes] of Object.entries(original.files)) {
		const [role, key] = name.split("/");
		if (configuration[role]) configuration[role][key] = bytes;
	}
	const stdioCandidate =
		stdio &&
		parsePaseoStdioCandidateBindingV1(JSON.parse(Buffer.from(stdio, "base64")));
	const stdioInput = stdio && {
		binding: stdioCandidate,
		bindingSha256: hash(Buffer.from(stdio, "base64")),
	};
	const deployment = join(root, "deployment.mjs");
	writeFileSync(
		deployment,
		`
export const readPlatformClaudePaseoCoordinatorV1=()=>true;
export const readPlatformClaudePaseoCandidateV1=()=> (${JSON.stringify(parsed)});
export const readPlatformPaseoStdioCandidateV1=()=> (${JSON.stringify(stdioInput)});
export const createPlatformWorkloadWorkerOptionsV1=async()=>({
	claudePaseoCandidate: readPlatformClaudePaseoCandidateV1(),candidateAdoption:true,candidateDecisionApp:true,
	paseoStdioCandidate: readPlatformPaseoStdioCandidateV1()?.binding, paseoStdioBindingSha256: readPlatformPaseoStdioCandidateV1()?.bindingSha256,
	policy:{}
});
`,
	);
	const pods = {};
	const documents = [];
	for (const role of ["api", "worker"]) {
		const name = role + "-configuration";
		const component = "platform-" + role;
		configuration[role]["configuration.mjs"] = encode(role);
		const spec = {
			volumes: [{ name, secret: { secretName: name } }],
			containers: [
				{
					name: component,
					image:
						lane.images.releasePullPrefix +
						"/" +
						component +
						"@sha256:" +
						hash(component),
					volumeMounts: [
						{
							name,
							readOnly: true,
							mountPath:
								role === "api"
									? "/app/deployment"
									: "/var/run/agent-infra/deployment",
						},
					],
					env: [
						{
							name:
								role === "api"
									? "PLATFORM_API_NATIVE_METADATA_INSTANCE_UID"
									: "PLATFORM_WORKER_CANDIDATE_INSTANCE_UID",
							valueFrom: { fieldRef: { fieldPath: "metadata.uid" } },
						},
					],
				},
			],
		};
		documents.push(
			{
				apiVersion: "v1",
				kind: "Secret",
				metadata: { name },
				immutable: true,
				data: configuration[role],
			},
			{
				apiVersion: "apps/v1",
				kind: "Deployment",
				metadata: { name: "agent-infra-" + role },
				spec: { template: { spec } },
			},
		);
		pods[component] = [1, 2].map((index) => {
			const name = role + "-" + index;
			writeRoleMount(join(root, name), configuration[role]);
			return {
				metadata: { name, namespace },
				spec,
				status: { conditions: [{ type: "Ready", status: "True" }] },
			};
		});
		pods[component].push({
			metadata: { name: "finished", namespace },
			status: {
				phase: "Succeeded",
				containerStatuses: [
					{
						name: component,
						state: { terminated: { finishedAt: "2026-01-01T00:00:00Z" } },
					},
				],
			},
		});
	}
	const role = (name) => {
		const { image, assemblySha256 } = previewCandidateRoleAssemblyV1(
			pods[name][0],
			name,
		);
		return { image, assemblySha256, configurationUid: uid };
	};
	const roles = { api: role("platform-api"), worker: role("platform-worker") };
	const manifest = documents.map((row) => stringify(row)).join("---\n");
	const reads = [];
	const kube = (args, input) => {
		const [verb, kind, name, pod] = args;
		if (verb === "create") return f.kube(args, input);
		if (verb === "exec") {
			reads.push("exec " + pod);
			const mount = join(root, pod);
			const result = spawnSync(
				process.execPath,
				[
					"--import",
					new URL("./support/preview-candidate-role.mjs", import.meta.url).href,
					...args.slice(8),
				],
				{
					encoding: "utf8",
					timeout: 10000,
					env: {
						FIXTURE_ROLE_MOUNT: mount,
						PLATFORM_API_CONFIGURATION_MODULE: pathToFileURL(
							join(mount, "configuration.mjs"),
						).href,
						PLATFORM_API_DEPLOYMENT_MODULE: pathToFileURL(deployment).href,
						PLATFORM_WORKER_DEPLOYMENT_MODULE: pathToFileURL(deployment).href,
					},
				},
			);
			if (result.status !== 0)
				throw new Error(result.stderr || "role inspection failed");
			const report = JSON.parse(result.stdout);
			assert.deepEqual(Object.keys(report).sort(), ["digest", "files"]);
			assert.match(report.digest, /^[a-f0-9]{64}$/u);
			const keys = pod.startsWith("api-")
				? ids.map((id) => "template-validation-" + id + ".json")
				: ["execution-capacity-profiles.json"];
			assert.deepEqual(Object.keys(report.files).sort(), keys.sort());
			for (const digest of Object.values(report.files)) {
				assert.match(digest, /^[a-f0-9]{64}$/u);
				assert(!args.join(" ").includes(digest));
			}
			return result.stdout;
		}
		assert.equal(verb, "get");
		if (
			kind === "namespace" &&
			name === namespace &&
			args.at(-1) === "jsonpath={.metadata.uid}"
		) {
			reads.push("uid");
			return uid;
		}
		if (kind === "pods") {
			const role = args[args.indexOf("-l") + 1].split("component=")[1];
			reads.push(role);
			return JSON.stringify({ items: pods[role] });
		}
		if (kind === "secret" && name.endsWith("-configuration")) {
			reads.push(name);
			return JSON.stringify({
				kind: "Secret",
				metadata: { name, namespace, uid },
				immutable: true,
				data: configuration[name.split("-")[0]],
			});
		}
		if (name === "kube-system") return uid;
		return f.kube(args);
	};
	return {
		f,
		roles,
		stdioCandidate,
		uid,
		namespace,
		browser,
		selection,
		archive,
		original,
		binding,
		stdio,
		manifest,
		configuration,
		pods,
		reads,
		kube,
		hash,
		encode,
	};
}

const roleReads = [
	"uid",
	"platform-api",
	"exec api-1",
	"api-configuration",
	"exec api-2",
	"api-configuration",
	"platform-worker",
	"exec worker-1",
	"worker-configuration",
	"exec worker-2",
	"worker-configuration",
	"uid",
];

test("p3 candidate replicas compare each mounted and configured ordinary file with the same archive", async (t) => {
	for (const id of ["codex", "pi", "opencode"]) {
		await t.test(id, async (t) => {
			const { f, uid, original, stdio, kube, reads, roles } = candidateReplicas(
				t,
				id,
			);
			assert.deepEqual(
				await verifyLivePreviewPaseoStdio(
					f.slot,
					f.release,
					uid,
					stdio,
					kube,
					null,
					original,
				),
				roles,
			);
			assert.deepEqual(reads, roleReads);
		});
	}
	for (const [fault, limit] of [
		["second mount", 5],
		["shared Worker configuration", 9],
		["both ends", 3],
		["missing API file", 4],
		["read error", 3],
		["not ready", 4],
		["no original", 0],
		["other source", 0],
	]) {
		await t.test(fault, async (t) => {
			const { f, uid, original, binding, configuration, pods, reads, kube } =
				candidateReplicas(t);
			const key = "template-validation-opencode.json";
			const changed = Buffer.concat([
				Buffer.from(configuration.api[key], "base64"),
				Buffer.from("\n"),
			]);
			if (fault === "second mount")
				writeFileSync(join(f.slot.laneRoot, "api-2", key), changed);
			if (fault === "both ends") {
				writeFileSync(join(f.slot.laneRoot, "api-1", key), changed);
				configuration.api[key] = changed.toString("base64");
			}
			if (fault === "shared Worker configuration")
				configuration.worker["execution-capacity-profiles.json"] =
					Buffer.from("{}").toString("base64");
			if (fault === "missing API file")
				delete configuration.api["template-validation-pi.json"];
			if (fault === "read error")
				rmSync(
					join(f.slot.laneRoot, "api-1", "template-validation-claude.json"),
				);
			if (fault === "not ready")
				pods["platform-api"][1].status.conditions[0].status = "False";
			if (fault === "other source") original.source = "7".repeat(40);
			const verify = () =>
				verifyLivePreviewClaudePaseo(
					f.slot,
					f.release,
					uid,
					binding,
					kube,
					fault === "no original" ? undefined : original,
				);
			await assert.rejects(
				verify,
				fault === "read error"
					? /ENOENT/u
					: /PREVIEW_LIVE_CLAUDE_PASEO_MISMATCH/u,
			);
			assert.deepEqual(reads, roleReads.slice(0, limit));
		});
	}
});

test("p3 candidate writer selects the installed archive for adoption, withdrawal and actual rollback", async (t) => {
	for (const scenario of [
		"deployed",
		"Claude only",
		"wrong revision",
		"two snapshots",
		"wrong digest",
		"missing archive",
		"rollback",
		"rollback drift",
		"rollback mount changed",
	]) {
		await t.test(scenario, async (t) => {
			const browserOnly =
				scenario === "Claude only" || scenario === "wrong revision";
			const deployed = scenario === "deployed" || scenario === "Claude only";
			const {
				f,
				uid,
				namespace,
				browser,
				selection,
				binding,
				archive: candidateArchive,
				original,
				stdio,
				manifest,
				configuration,
				roles,
				reads: roleCalls,
				stdioCandidate,
				kube,
				hash,
				encode,
			} = candidateReplicas(t, "claude", browserOnly);
			const archive =
				scenario === "two snapshots"
					? pack(original, [{ ...original, capacity: hash("older") }])
					: candidateArchive;
			const withdraw = scenario.startsWith("rollback");
			const installed = { runId: "42", attempt: "1" };
			const origin = {
				...installed,
				sourceSha: p3Application,
				branch: "main",
				slot: "p3",
			};
			const values = {
				previewSlot: origin,
				deploymentRelease: f.release,
				configuration,
				deploymentPreflightResults: archive,
			};
			const receipt = {
				schemaVersion: 1,
				slot: "p3",
				namespace,
				namespaceUid: uid,
				installationId: uid,
				clusterUid: uid,
				markerUid: uid,
				release: "agent-infra",
				revision: scenario === "wrong revision" ? 2 : 3,
				source: p3Application,
				agentId: selection.target.agentId,
				configurationRevision: 3,
				runtimeRevision: 4,
				imageDigest: selection.target.imageDigest,
				scopeSha256: browserOnly
					? selection.target.browserScopeSha256
					: paseoStdioCandidateIdentityV1(stdioCandidate).sha256,
				validUntil: selection.scope.validUntil,
				bindingSha256: hash(
					Buffer.from(browserOnly ? binding : stdio, "base64"),
				),
				archiveSha256:
					scenario === "wrong digest" ? hash("other") : hash(archive),
				manifestSha256: hash(manifest.trimEnd()),
				plan: installed,
				installed,
				verified: installed,
				scopeRelease: { runId: "32", attempt: "1" },
				...roles,
			};
			if (scenario === "missing archive")
				delete values.deploymentPreflightResults;
			let revision = 3;

			const verified = [];
			const reads = [];
			let recorded;
			const run = f.run(
				{
					deployedPreviewRevision: () => revision,
					readPreviewClaudePaseoCandidate: () =>
						withdraw && revision === 3 ? undefined : browser,
					readPreviewPaseoStdioSelection: () =>
						browserOnly || (withdraw && revision === 3) ? undefined : selection,
					verifyPreviewCandidateRecordProtection() {},
					verifyPreviewClaudePaseoTarget: () => 4,
					verifyPreviewPaseoStdioTarget: () => 4,
					verifyLivePreviewClaudePaseo,
					verifyLivePreviewPaseoStdio,
					verifyPreviewWorkers() {},
					verifyPreviewPreflight(_slot, rev, path) {
						assert.equal(readFileSync(path, "utf8"), archive);
						verified.push(rev);
					},
					measurePreviewTemplatePreflight({
						work,
						installedWithdrawalArchive,
					}) {
						assert.equal(installedWithdrawalArchive, archive);
						const stripped = structuredClone(original);
						for (const name of Object.keys(stripped.files))
							if (name.includes("claude-paseo") || name.includes("paseo-stdio"))
								delete stripped.files[name];
						const path = join(work, "withdrawal-archive");
						writeFileSync(path, pack(stripped, []));
						return path;
					},
					captureClaudePaseoWithdrawal: ({ scope }) => ({ scope }),
					watchClaudePaseoSignerExit: () => ({
						result: Promise.resolve(),
						stop() {},
					}),
					updateSlot(
						phase,
						_namespace,
						_release,
						_env,
						_exec,
						_version,
						_verified,
						_site,
						evidence,
					) {
						if (phase === "values") return { previewSlot: origin };
						if (phase === "adoption-open" || phase === "reconcile")
							recorded = evidence;
						return phase;
					},
				},
				{
					assertCandidateMaterialsCurrent() {},
					kube(args, input) {
						if (args[0] === "get" && args[2] === "preview-slot-status")
							return JSON.stringify({
								metadata: {
									namespace,
									name: "preview-slot-status",
									uid,
									resourceVersion: "5",
								},
								data: {
									state: Buffer.from(
										revision === 3 ? "deployed" : "changing",
									).toString("base64"),
									namespaceUid: Buffer.from(uid).toString("base64"),
									[revision === 3
										? "claudePaseoAdoption"
										: "previousClaudePaseoAdoption"]: encode(receipt),
								},
							});
						return kube(args, input);
					},
					helm(args) {
						if (args[0] === "list") return "agent-infra";
						if (args[0] === "get") {
							const rev = args.includes("--revision")
								? args[args.indexOf("--revision") + 1]
								: "current";
							reads.push([args[1], rev]);
							if (args[1] === "manifest") return manifest;
							assert.equal(args[1], "values");
							return JSON.stringify(values);
						}
						assert.equal(args[0], "upgrade");
						revision = 5;
						if (scenario === "rollback drift")
							values.deploymentPreflightResults += "\n";
						if (scenario === "rollback mount changed")
							writeFileSync(
								join(
									f.slot.laneRoot,
									"api-2",
									"template-validation-codex.json",
								),
								"{}",
							);
						throw new Error("fixture atomic rollback");
					},
				},
			);
			if (withdraw) {
				await assert.rejects(run, /fixture atomic rollback/u);
				assert.deepEqual(reads, [
					["values", "current"],
					["values", "3"],
					["manifest", "3"],
					["values", "5"],
					...(scenario === "rollback drift" ? [] : [["manifest", "5"]]),
				]);
			} else if (scenario === "two snapshots") {
				await assert.rejects(run, /PREVIEW_PREFLIGHT_ARCHIVE_MISMATCH/u);
			} else if (browserOnly && deployed) {
				assert.equal((await run).revision, 3);
				assert.deepEqual(reads, [
					["values", "current"],
					["manifest", "3"],
				]);
			} else if (deployed) {
				assert.equal((await run).revision, 3);
				assert.deepEqual(reads, [
					["values", "current"],
					["values", "3"],
					["values", "3"],
					["manifest", "3"],
					["values", "3"],
				]);
			} else
				await assert.rejects(run, /PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE/u);
			const revisions =
				scenario === "rollback" ? [3, 5] : withdraw || deployed ? [3] : [];
			assert.deepEqual(verified, revisions);
			const expected = revisions.flatMap(() =>
				browserOnly ? roleReads : [...roleReads, ...roleReads],
			);
			if (scenario === "rollback mount changed")
				expected.push(...roleReads.slice(0, 5));
			assert.deepEqual(roleCalls, expected);
			if (deployed || scenario === "rollback") {
				assert.equal(recorded.revision, revision);
				assert.equal(recorded.archiveSha256, receipt.archiveSha256);
				assert.deepEqual(recorded.installed, installed);
			} else assert.equal(recorded, undefined);
		});
	}
});
