import assert from "node:assert/strict";
import child from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPreviewHelm } from "../../deploy/ack/preview-helm-write.ts";
import {
	p3Application,
	p3Deadline,
} from "../../deploy/ack/preview-p3-sequence.ts";
import { verifyRenderedPreviewRegistry } from "../../deploy/ack/preview-registry-bootstrap.ts";
import { updateSlot } from "../../deploy/ack/preview-slot-writer.ts";
import { measurePreviewTemplatePreflight as measure } from "../../deploy/ack/preview-template-preflight.ts";
import { fixedP3App, p3AppSource } from "./p3-model-egress.mjs";

const nodeName = "registry-reader";
const namespace = "agent-infra-preview-p3";
const read = ["get", "secret", nodeName, "-n", namespace, "-o", "json"];
const readFailed = /PREVIEW_REGISTRY_BOOTSTRAP_READ_FAILED/;
const changed = /PREVIEW_REGISTRY_BOOTSTRAP_READBACK_INVALID/;
const expired = /PREVIEW_INITIAL_NETWORK_INVALID/;
const unreadable = /PREVIEW_RELEASE_IMAGES_UNAVAILABLE/;

// Use the actual marker reader, conditional patch and writer. Record only
// commands that would have reached the client, including any accidental write.
function checkMarker(
	scenario,
	calls,
	refusals,
	phase,
	env,
	writer,
	version,
	revision,
	afterRead,
) {
	const marker = {
		state: phase === "changing" ? "initializing" : "changing",
		runId: env.GITHUB_RUN_ID,
		attempt: env.GITHUB_RUN_ATTEMPT,
		freshDestroy: "true",
		namespaceUid: env.AGENT_INFRA_PREVIEW_NAMESPACE_UID,
		slot: "p3",
	};
	const run = scenario.mock.method(child, "spawnSync", (tool, args) => {
		if (tool === "git" && args[0] === "check-ref-format") return { status: 0 };
		const [, , verb, kind] = args;
		if (verb === "patch") {
			const patch = JSON.parse(
				readFileSync(args[args.indexOf("--patch-file") + 1]),
			);
			assert.deepEqual(patch.metadata, {
				uid: "marker",
				resourceVersion: version ?? "7",
			});
			assert.equal(patch.stringData.runId, marker.runId);
			assert.equal(patch.stringData.attempt, marker.attempt);
			assert.equal(patch.stringData.namespaceUid, marker.namespaceUid);
			calls.push([tool, verb, phase, patch.stringData.state]);
			return { status: 0, stdout: "8" };
		}
		calls.push([tool, ...args.slice(2)]);
		if (
			verb === "get" &&
			kind === (phase === "reconcile" ? "values" : "namespace")
		)
			afterRead();
		const result = (value) => ({ status: 0, stdout: JSON.stringify(value) });
		if (verb === "get" && kind === "secret")
			return result({
				metadata: {
					resourceVersion: version ?? "7",
					uid: "marker",
					namespace,
					name: "preview-slot-status",
				},
				data: Object.fromEntries(
					Object.entries(marker).map(([k, v]) => [
						k,
						Buffer.from(v).toString("base64"),
					]),
				),
			});
		if (verb === "get" && kind === "namespace")
			return result({
				metadata: {
					uid: marker.namespaceUid,
					name: namespace,
					labels: {
						"agent-infra.agora.io/environment": "p3",
						"agent-infra.agora.io/preview-status": "ready",
					},
				},
			});
		if (verb === "history")
			return result([
				{ revision: 2, status: revision ? "deployed" : "pending-install" },
			]);
		if (verb === "get" && kind === "values")
			return result({
				previewSlot: {
					slot: "p3",
					branch: "main",
					sourceSha: p3Application,
					runId: marker.runId,
					attempt: marker.attempt,
				},
			});
		throw new Error("unexpected command");
	});
	syncBuiltinESMExports();
	try {
		return updateSlot(
			phase,
			namespace,
			"agent-infra",
			{ ...env, AGENT_INFRA_KUBECONFIG: "fixture" },
			(...args) => {
				try {
					return writer(...args);
				} catch (error) {
					refusals.push(error.message);
					throw error;
				}
			},
			version,
			revision,
		);
	} finally {
		run.mock.restore();
		syncBuiltinESMExports();
	}
}

// The pending and final renders use the sealed fixture's separate application
// and node inputs. Intercept the registry at fetch, including token requests.
export async function checkInitialWriteDeadline(t, input, candidates) {
	const time = Date.now();
	const evidence = JSON.parse(
		readFileSync(input.env.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE),
	);
	const end = Math.min(p3Deadline, Date.parse(evidence.expiresAt));
	const clock = t.mock.timers;
	const origin = { slot: "p3", branch: "main", sourceSha: p3Application };
	const stateError = /PREVIEW_STATE_UNAVAILABLE/;
	const pull = candidates[0].candidate.documents.find(
		(doc) => doc.kind === "Secret" && doc.metadata.name === nodeName,
	);
	assert(pull);
	// This fixture starts with projected inputs. The installer's synthetic
	// answer is fixed independently of both later GETs and their faults.
	const { realpathSync } = await import("node:fs");
	const { retainInitialRegistryCreation, initialRegistryComparison } =
		await import("../../deploy/ack/registry-bootstrap.ts");
	const { networkPolicySpecSha256V1 } = await import(
		"../../packages/platform-core/src/workload-network-policy.ts"
	);
	const { version, installationId } = JSON.parse(
		readFileSync(
			join(input.slot.laneRoot, "environments/p3/deploy-materials.json"),
		),
	);
	const installation = {
		clusterUid: evidence.cluster.kubeSystemNamespaceUid,
		namespaceUid: input.namespaceUid,
		installationId,
	};
	const source = { ...installation, version, name: nodeName };
	const created = structuredClone(pull);
	Object.assign(created.metadata, {
		namespace,
		uid: "99999999-1111-4111-8111-111111111111",
		resourceVersion: "38",
		annotations: {
			...created.metadata.annotations,
			"meta.helm.sh/release-name": "agent-infra",
			"meta.helm.sh/release-namespace": namespace,
		},
	});
	for (const [boundary, blocked, failure] of [
		["registry-selection", "pending-gate", expired],
		["registry-challenge", "pending-gate", expired],
		["registry-token", "pending-gate", expired],
		["registry-head", "pending-gate", expired],
		["registry-unavailable", "pending-gate", unreadable],
		["registry-mismatch", "pending-gate", unreadable],
		["at-start", "pending-gate"],
		[
			"missing-window",
			"pending-gate",
			/PREVIEW_NETWORKPOLICY_ADMISSION_INVALID/,
		],
		["invalid-selection", "pending-gate", /PREVIEW_INITIAL_REGISTRY_INVALID/],
		["pending-gate", "pending-pull"],
		["pending-pull", "measure"],
		["pending-missing", "measure", readFailed],
		["pending-unknown", "measure", readFailed],
		["pending-mismatch", "measure", changed],
		["job-swapped", "final-gate", /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/],
		["measure", "final-gate"],
		["final-gate", "changing"],
		["run-changed", "changing", /PREVIEW_HELM_TARGET_CHANGED/],
		["attempt-changed", "changing", /PREVIEW_INITIAL_NETWORK_INVALID/],
		["inventory", "changing"],
		["changing-order", "changing", stateError],
		["changing", "restore"],
		["certificate-read", "restore"],
		["certificate-order", "restore", expired],
		["restore", "final-pull"],
		["final-pull", "helm-start"],
		["final-missing", "helm-start", readFailed],
		["final-unknown", "helm-start", readFailed],
		["final-mismatch", "helm-start", changed],
		["final-replaced", "helm-start", changed],
		["final-updated", "helm-start", changed],
		["helm-start-order", "helm-start", stateError],
		["helm-start", "database"],
		["database", "application"],
		["application", "smoke"],
		["unknown-application", "smoke", /unknown Helm response/],
		["unknown-before-deadline", "smoke", /unknown Helm response/],
		["handoff-order", "handoff-accepted", stateError],
		["handoff-expired", "handoff-accepted", stateError],
		["smoke", null],
		["before-deadline", null],
	]) {
		await t.test(`p3 install window at ${boundary}`, async (scenario) => {
			clock.setTime(end - (boundary === "at-start" ? 0 : 1));
			const trace = [];
			const step = (name) => {
				trace.push(name);
				if (name === boundary && !failure) clock.setTime(end);
			};
			const handoff = boundary === "job-swapped";
			const work = mkdtempSync(
				join(handoff ? tmpdir() : input.work, "window-"),
			);
			const env = { ...input.env };
			const stage = join(work, "preview-template-preflight-p3");
			const slot = { ...input.slot };
			let fork;
			if (handoff) {
				scenario.after(() => rmSync(work, { recursive: true, force: true }));
				const app = await fixedP3App(work);
				if (!app) {
					clock.setTime(time);
					return scenario.skip(
						"fixed p3 App source absent from shallow checkout",
					);
				}
				env.GITHUB_WORKSPACE = p3AppSource;
				env.AGENT_INFRA_SOURCE_WORKTREE = app;
				slot.kubeconfig = join(work, "synthetic-cluster");
				writeFileSync(slot.kubeconfig, "{}", { mode: 0o600 });
				fork = scenario.mock.method(child, "fork", () =>
					assert.fail("unexpected launch"),
				);
				syncBuiltinESMExports();
				scenario.after(() => {
					fork.mock.restore();
					syncBuiltinESMExports();
				});
			}
			let phase;
			const requests = [];
			const mutations = [];
			const markerCalls = [];
			const refusals = [];
			const sent = [];
			const late = [];
			const early = ["invalid-selection", "missing-window"].includes(boundary);
			const registry =
				handoff ||
				early ||
				boundary.startsWith("registry-") ||
				boundary === "before-deadline";
			scenario.mock.method(globalThis, "fetch", async (input, init) => {
				const url = new URL(input);
				const request =
					url.pathname === "/v2/"
						? "challenge"
						: url.pathname === "/token"
							? "token"
							: "head";
				sent.push([phase, request, url.pathname]);
				if (Date.now() >= end) late.push(request);
				assert.equal(url.origin, "https://registry.example");
				assert.equal(init.redirect, "error");
				if (boundary === "registry-" + request) {
					step(boundary);
					clock.setTime(end);
				}
				if (request === "challenge") {
					if (boundary === "registry-unavailable") {
						step(boundary);
						throw Error("interrupted");
					}
					return new Response(null, {
						status: 401,
						headers: {
							"www-authenticate":
								'Bearer realm="https://registry.example/token",service="fixture"',
						},
					});
				}
				if (request === "token") {
					assert.equal(url.searchParams.get("service"), "fixture");
					assert.match(
						url.searchParams.get("scope"),
						/^repository:project\/agent-infra\/preview\/p3\/[\w.-]+:pull$/,
					);
					return Response.json({ token: "synthetic" });
				}
				assert.equal(init.method, "HEAD");
				assert.match(
					url.pathname,
					/^\/v2\/project\/agent-infra\/preview\/p3\/[\w.-]+\/manifests\/sha256:[\da-f]{64}$/,
				);
				if (boundary === "registry-mismatch") step(boundary);
				return new Response(null, {
					headers: {
						"docker-content-digest":
							boundary === "registry-mismatch"
								? "changed"
								: url.pathname.split("/").at(-1),
					},
				});
			});
			const held = retainInitialRegistryCreation(
				realpathSync(work),
				{ ...source, operation: boundary },
				[pull],
				() => JSON.stringify(created),
			);
			const initialRegistry = initialRegistryComparison(
				held,
				source,
				Buffer.from(pull.data[".dockerconfigjson"], "base64"),
				{
					runId: env.GITHUB_RUN_ID,
					attempt: env.GITHUB_RUN_ATTEMPT,
					installationSha256: networkPolicySpecSha256V1({
						...installation,
						namespace,
						sourceCommit: p3Application,
					}),
				},
			);
			const apply = (options, services) => {
				Object.assign(options.assertMaterialsCurrent, { initialRegistry });
				return applyPreviewHelm(options, services);
			};
			const deploy = () =>
				apply(
					{
						...input,
						env,
						slot,
						// Change the already checked first job precisely at the
						// last materials read. The real launch must reject it.
						assertMaterialsCurrent() {
							if (!handoff || !existsSync(join(stage, "jobs.json"))) return;
							const { jobs } = JSON.parse(
								readFileSync(join(stage, "jobs.json")),
							);
							const ids = ["codex", "claude", "opencode", "pi"];
							assert.deepEqual(
								jobs.map((file) => JSON.parse(readFileSync(file)).templateId),
								ids,
							);
							const evidence = join(stage, "evidence");
							const [batch] = readdirSync(evidence).filter((name) =>
								name.startsWith("template-run-"),
							);
							const first = join(evidence, batch, "codex.job.json");
							const job = JSON.parse(readFileSync(first));
							assert.equal(job.transport, "paseo-sdk-pod");
							writeFileSync(
								first,
								JSON.stringify({ ...job, modelId: "changed" }) + "\n",
							);
							step(boundary);
						},
						...(boundary === "missing-window"
							? {
									initialWindow: undefined,
									initialConfigurationSha256: undefined,
								}
							: {}),
						kube(args, body) {
							if (
								args[0] !== "get" &&
								args[0] !== "version" &&
								args[0] !== "--namespace"
							) {
								mutations.push(args[0]);
								assert.fail("unexpected mutation");
							}
							if (handoff && args[1] === "validatingadmissionpolicy") return "";
							if (args[1] === "secret" && args[2] === nodeName) {
								requests.push({ args, body });
								step(`${phase}-pull`);
								const live = structuredClone(pull);
								Object.assign(live.metadata, {
									namespace,
									uid: "99999999-1111-4111-8111-111111111111",
									resourceVersion: "38",
									annotations: {
										...live.metadata.annotations,
										"meta.helm.sh/release-name": "agent-infra",
										"meta.helm.sh/release-namespace": namespace,
									},
								});
								if (failure && boundary.startsWith(`${phase}-`)) {
									step(boundary);
									if (boundary.endsWith("-missing")) return "";
									if (boundary.endsWith("-unknown"))
										throw Error("private-marker");
									if (boundary.endsWith("-mismatch"))
										live.data[".dockerconfigjson"] = "e30K";
									if (boundary === "final-replaced")
										live.metadata.uid = "88888888-1111-4111-8111-111111111111";
									if (boundary === "final-updated")
										live.metadata.resourceVersion = "39";
								}
								return JSON.stringify(live);
							}
							return input.kube(args, body);
						},
						work,
						log: join(work, "phase.log"),
						approved: {
							ingressClassName: "fixture-nginx",
							skillHubEnabled: false,
						},
						helm(args) {
							if (args[0] === "list") return "";
							if (args[0] === "upgrade") {
								if (args.includes("bootstrap.databaseOnly=true"))
									step("database");
								else {
									step("application");
									if (boundary.startsWith("unknown-")) {
										if (boundary === "unknown-application")
											clock.setTime(end + 1);
										throw new Error("unknown Helm response");
									}
								}
								return "";
							}
							if (args[0] === "test") {
								step("smoke");
								if (boundary === "handoff-expired") clock.setTime(end);
								return "";
							}
							assert.deepEqual(args.slice(0, 2), ["get", "manifest"]);
							step("manifest-readback");
							return candidates[1].candidate.manifest;
						},
					},
					{
						updateSlot(action, _ns, _release, env, writer, version, revision) {
							if (action === "values") return { previewSlot: origin };
							assert.equal(env.GITHUB_RUN_ID, input.env.GITHUB_RUN_ID);
							assert.equal(typeof writer, "function");
							const checkOrder = boundary === `${action}-order`;
							if (action === "reconcile") {
								assert.equal(
									env.GITHUB_RUN_ATTEMPT,
									input.env.GITHUB_RUN_ATTEMPT,
								);
								assert.equal(
									revision,
									blocked && !boundary.startsWith("handoff-") ? undefined : 2,
								);
							}
							step(checkOrder ? boundary : action);
							if (
								boundary === "before-deadline" ||
								checkOrder ||
								(action === "reconcile" &&
									(boundary.startsWith("unknown-") ||
										boundary.startsWith("handoff-")))
							) {
								if (boundary.startsWith("handoff-")) step(boundary);
								return checkMarker(
									scenario,
									markerCalls,
									refusals,
									action,
									env,
									writer,
									version,
									revision,
									() => {
										if (checkOrder || boundary === "handoff-order")
											clock.setTime(end);
									},
								);
							}
							return `v${trace.length}`;
						},
						verifyPreviewPlatformAccess: () => true,
						...(registry
							? {
									async verifyRenderedPreviewRegistry(...args) {
										await verifyRenderedPreviewRegistry(...args);
										if (boundary === "registry-selection") {
											step(boundary);
											clock.setTime(end);
										}
									},
								}
							: {
									verifyRenderedPreviewRegistry: () => {},
									verifyPreviewPullImages: () => {},
								}),
						previewSingleAgentRelease: () => undefined,
						renderPreviewChart({ options }) {
							phase = options.pending ? "pending" : "final";
							if (early) step(boundary);
							const { candidate } = candidates.find(
								(c) => c.pending === options.pending,
							);
							if (boundary === "invalid-selection")
								return {
									...candidate,
									documents: candidate.documents.filter(
										(doc) => doc.metadata?.name !== nodeName,
									),
								};
							return candidate;
						},
						runPreviewNetworkPolicy() {
							step(`${phase}-gate`);
						},
						measurePreviewTemplatePreflight(args) {
							const { initialDeadline, initialRelay } = args;
							assert.equal(initialDeadline, end);
							assert.equal(phase, "pending");
							assert.equal(initialRelay.pendingAt, end - 1);
							assert.equal(initialRelay.runId, input.env.GITHUB_RUN_ID);
							assert.equal(initialRelay.attempt, "1");
							assert.equal(initialRelay.executorSha, input.env.GITHUB_SHA);
							assert.equal(
								initialRelay.configurationSha256,
								input.initialConfigurationSha256,
							);
							assert.equal(
								initialRelay.networkSha256,
								evidence.namespace.initialNetwork.networkSha256,
							);
							assert.match(initialRelay.targetSha256, /^[a-f0-9]{64}$/);
							step("measure");
							if (handoff) return measure(args);
							if (boundary === "run-changed") {
								step(boundary);
								env.GITHUB_RUN_ID = String(Number(env.GITHUB_RUN_ID) + 1);
							}
							if (boundary === "attempt-changed") {
								step(boundary);
								env.GITHUB_RUN_ATTEMPT = "2";
							}
							return join(work, "archive");
						},
						previewClusterInventory() {
							step("inventory");
							return { objects: [] };
						},
						runPreviewCertificate(_args, _env, beforeCreate) {
							step("certificate-read");
							// Only a missing certificate with a backup needs a create.
							if (boundary === "certificate-order") {
								step(boundary);
								clock.setTime(end);
							}
							if (boundary.startsWith("certificate-")) beforeCreate();
							step("restore");
						},
						deployedPreviewRevision() {
							step("revision-readback");
							return 2;
						},
						verifyPreviewWorkers() {
							step("workers-readback");
						},
						verifyPreviewPreflight() {
							step("preflight-readback");
						},
					},
				);
			try {
				if (blocked) {
					await assert.rejects(
						deploy(),
						failure ?? /PREVIEW_INITIAL_NETWORK_INVALID/,
					);
					assert(!trace.includes(blocked), trace.join(","));
					if (boundary !== "at-start")
						assert(
							trace.includes(
								boundary.startsWith("unknown-") ? "application" : boundary,
							),
							trace.join(","),
						);
				} else {
					assert.equal((await deploy()).revision, 2);
					assert.deepEqual(trace.slice(-5), [
						"revision-readback",
						"manifest-readback",
						"workers-readback",
						"preflight-readback",
						"reconcile",
					]);
				}
				assert.equal(
					trace.filter((x) => x === "reconcile").length,
					Number(trace.includes("changing")),
				);
				assert(trace.filter((x) => x === "application").length <= 1);
				assert.deepEqual(mutations, []);
				assert.deepEqual(late, []);
				if (handoff) {
					assert.deepEqual(trace, [
						"pending-gate",
						"pending-pull",
						"measure",
						boundary,
					]);
					assert.equal(fork.mock.callCount(), 0);
					assert(
						sent.some(
							([stage, verb]) => stage === "pending" && verb === "head",
						),
					);
					for (const name of [
						"grant.pem",
						"service-token",
						"codex-r1.json",
						"preflight-results",
					])
						assert.equal(existsSync(join(stage, name)), false);
				}
				if (early || boundary === "registry-selection") {
					assert.deepEqual(trace, [boundary]);
					assert.deepEqual(sent, []);
					assert.deepEqual(requests, []);
				}
				if (
					boundary.startsWith("registry-") &&
					boundary !== "registry-selection"
				) {
					const expected = ["challenge"];
					if (
						!["registry-challenge", "registry-unavailable"].includes(boundary)
					)
						expected.push("token");
					if (["registry-head", "registry-mismatch"].includes(boundary))
						expected.push("head");
					assert.deepEqual([...new Set(sent.map((item) => item[1]))], expected);
					// Eight parallel token requests precede the first HEAD.
					// Expiring there must block every other HEAD and the next token.
					if (boundary === "registry-head") {
						assert.deepEqual(
							sent.map((item) => item[1]),
							["challenge", ...Array(8).fill("token"), "head"],
						);
					} else if (failure === expired)
						assert.equal(sent.length, expected.length);
					assert.deepEqual(requests, []);
				}
				if (boundary === "before-deadline") {
					for (const stage of ["pending", "final"]) {
						const group = sent.filter((item) => item[0] === stage);
						assert.equal(
							group.filter((item) => item[1] === "challenge").length,
							1,
						);
						const heads = group.filter((item) => item[1] === "head");
						assert(heads.length >= 10);
						assert.equal(
							new Set(heads.map((item) => item[2])).size,
							heads.length,
						);
						assert.equal(
							group.filter((item) => item[1] === "token").length,
							heads.length,
						);
					}
					assert.deepEqual(
						markerCalls.filter((call) => call[1] === "patch"),
						[
							["kubectl", "patch", "changing", "changing"],
							["kubectl", "patch", "helm-start", "changing"],
							["kubectl", "patch", "reconcile", "deployed"],
						],
					);
					assert.deepEqual(refusals, []);
				}
				if (
					["changing-order", "helm-start-order"].includes(boundary) ||
					boundary.startsWith("handoff-") ||
					boundary.startsWith("unknown-")
				) {
					const expected = [
						[
							"kubectl",
							"get",
							"secret",
							"preview-slot-status",
							"-n",
							namespace,
							"-o",
							"json",
						],
						["kubectl", "get", "namespace", namespace, "-o", "json"],
					];
					if (
						boundary.startsWith("handoff-") ||
						boundary.startsWith("unknown-")
					)
						expected.push([
							"helm",
							"history",
							"agent-infra",
							"-n",
							namespace,
							"--max",
							"10",
							"-o",
							"json",
						]);
					if (boundary.startsWith("handoff-"))
						expected.push([
							"helm",
							"get",
							"values",
							"agent-infra",
							"-n",
							namespace,
							"--revision",
							"2",
							"-o",
							"json",
						]);
					const marked = boundary === "unknown-before-deadline";
					if (marked)
						expected.push(["kubectl", "patch", "reconcile", "changing"]);
					assert.deepEqual(markerCalls, expected);
					assert.deepEqual(
						refusals,
						marked ? [] : ["PREVIEW_INITIAL_NETWORK_INVALID"],
					);
				}
				if (boundary.startsWith("unknown-")) {
					assert.deepEqual(trace.slice(trace.indexOf("changing")), [
						"changing",
						"certificate-read",
						"restore",
						"final-pull",
						"helm-start",
						"database",
						"application",
						"reconcile",
					]);
				}
				const phases = trace.filter((name) => name.endsWith("-pull"));
				assert.deepEqual(
					phases,
					["pending-pull", "final-pull"].slice(0, phases.length),
				);
				assert.deepEqual(
					requests,
					Array(phases.length).fill({ args: read, body: undefined }),
				);
				if (trace.includes("measure"))
					assert(
						trace.indexOf("pending-pull") >= 0 &&
							trace.indexOf("pending-pull") < trace.indexOf("measure"),
					);
				if (trace.includes("helm-start"))
					assert(
						trace.indexOf("final-pull") >= 0 &&
							trace.indexOf("final-pull") < trace.indexOf("helm-start"),
					);
			} finally {
				clock.setTime(time);
			}
		});
	}
}
