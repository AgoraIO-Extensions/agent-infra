import assert from "node:assert/strict";
import child from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { applyPreviewHelm } from "../../deploy/ack/preview-helm-write.ts";
import {
	p3Application,
	p3Deadline,
} from "../../deploy/ack/preview-p3-sequence.ts";
import { verifyRenderedPreviewRegistry } from "../../deploy/ack/preview-registry-bootstrap.ts";
import { updateSlot } from "../../deploy/ack/preview-slot-writer.ts";

const pull = {
	kind: "Secret",
	apiVersion: "v1",
	type: "kubernetes.io/dockerconfigjson",
	metadata: {
		name: "registry-reader",
		labels: { "app.kubernetes.io/managed-by": "Helm" },
	},
	data: {
		".dockerconfigjson": Buffer.from('{"synthetic":"node"}').toString("base64"),
	},
};
const namespace = "agent-infra-preview-p3";
const read = [
	"get",
	"secret",
	pull.metadata.name,
	"-n",
	namespace,
	"-o",
	"json",
];
const readFailed = /PREVIEW_REGISTRY_BOOTSTRAP_READ_FAILED/;
const changed = /PREVIEW_REGISTRY_BOOTSTRAP_READBACK_INVALID/;
const unordered = /PREVIEW_INITIAL_DISPATCH_ORDER_UNPROVEN/;
// The dispatch owner is external. These transitions are intentionally
// invisible to all local snapshots, including the last clock check.
const dispatchCases = [
	["no-revocation-observed", "none"],
	["missing-dispatch", "unknown"],
	["revoked", "before"],
	["cancelled", "before"],
	["terminated", "before"],
	["rebound", "before"],
	["revoked-after-check", "between"],
	["revoked-at-acceptance", "equal"],
	["offline", "unknown"],
];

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
		calls.push([tool, ...args.slice(2)]);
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

// Reuse the two network renders and the sealed package. Its fixture lacks
// separate registry inputs. Their sealed selection is tested independently.
export async function checkInitialWriteDeadline(t, input, candidates) {
	const time = Date.now();
	const evidence = JSON.parse(
		readFileSync(input.env.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE),
	);
	const end = Math.min(p3Deadline, Date.parse(evidence.expiresAt));
	const clock = t.mock.timers;
	const origin = { slot: "p3", branch: "main", sourceSha: p3Application };
	const stateError = /PREVIEW_STATE_UNAVAILABLE/;
	let firstSnapshot;
	for (const [boundary, blocked, failure, dispatch] of [
		...dispatchCases.map(([event, when]) => [
			event,
			"pending-gate",
			unordered,
			{ when },
		]),
		[
			"dispatch-deadline",
			"pending-gate",
			/PREVIEW_INITIAL_NETWORK_INVALID/,
			{ when: "deadline" },
		],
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
		["measure", "final-gate"],
		["final-gate", "changing"],
		["run-changed", "changing", /PREVIEW_HELM_TARGET_CHANGED/],
		["attempt-changed", "changing", /PREVIEW_INITIAL_NETWORK_INVALID/],
		["inventory", "changing"],
		["changing-order", "changing", stateError],
		["changing", "restore"],
		["certificate-read", "restore"],
		["certificate-order", "restore", unordered],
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
			const work = mkdtempSync(join(input.work, "window-"));
			const env = { ...input.env };
			let phase;
			const requests = [];
			const mutations = [];
			const markerCalls = [];
			const refusals = [];
			const sent = [];
			const owner = [];
			const advance = (point) => {
				if (dispatch?.when === point) owner.push([point, boundary]);
			};
			let selectionChecked = false;
			const early = ["invalid-selection", "missing-window"].includes(boundary);
			if (dispatch || early) {
				advance("before");
				advance("unknown");
				scenario.mock.method(globalThis, "fetch", () => {
					sent.push(owner.slice());
					throw new Error("unexpected request");
				});
			}
			const deploy = () =>
				applyPreviewHelm(
					{
						...input,
						env,
						initialWindow: dispatch
							? {
									deadline: input.initialWindow.deadline,
									check() {
										input.initialWindow.check();
										if (selectionChecked) {
											// An independent owner can revoke immediately after
											// this last check, even in the same clock tick.
											owner.push("checked");
											advance("between");
											advance("equal");
										}
									},
								}
							: input.initialWindow,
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
							if (args[1] === "secret" && args[2] === pull.metadata.name) {
								requests.push({ args, body });
								step(`${phase}-pull`);
								const live = structuredClone(pull);
								Object.assign(live.metadata, {
									namespace,
									uid: "99999999-1111-4111-8111-111111111111",
									resourceVersion: "38",
									annotations: {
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
								);
							}
							return `v${trace.length}`;
						},
						verifyPreviewPlatformAccess: () => true,
						verifyRenderedPreviewRegistry(
							slot,
							target,
							chart,
							_kube,
							selection,
						) {
							assert.deepEqual(selection, {
								name: pull.metadata.name,
								configurationSha256: input.initialConfigurationSha256,
								namespaceUid: input.namespaceUid,
							});
							if (!dispatch) return;
							const snapshot = {
								slot,
								target,
								selection,
								manifest: chart.manifest,
								run: env.GITHUB_RUN_ID,
								attempt: env.GITHUB_RUN_ATTEMPT,
								executor: env.GITHUB_SHA,
								source: env.PREVIEW_PRIVATE_SHA,
								version: env.PREVIEW_CONFIGURATION_VERSION,
								now: Date.now(),
							};
							firstSnapshot ??= structuredClone(snapshot);
							assert.deepEqual(snapshot, firstSnapshot);
							selectionChecked = true;
							step(boundary);
							if (dispatch.when === "deadline") clock.setTime(end);
						},
						// Keep the real outbound boundary in the dispatch comparison.
						// Other rows isolate the downstream stages with no image traffic.
						...(early ? { verifyRenderedPreviewRegistry } : {}),
						...(dispatch || early ? {} : { verifyPreviewPullImages: () => {} }),
						previewSingleAgentRelease: () => undefined,
						renderPreviewChart({ options }) {
							phase = options.pending ? "pending" : "final";
							if (early) step(boundary);
							const { candidate } = candidates.find(
								(c) => c.pending === options.pending,
							);
							// The network fixture renders only its own inputs. Supply the
							// node document here, leaving both bootstrap calls unmocked.
							return {
								...candidate,
								documents: [...candidate.documents, pull],
							};
						},
						runPreviewNetworkPolicy() {
							step(`${phase}-gate`);
						},
						measurePreviewTemplatePreflight({ initialDeadline, initialRelay }) {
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
							if (boundary === "certificate-order") step(boundary);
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
				if (dispatch) {
					const event = [dispatch.when, boundary];
					assert.deepEqual(
						owner,
						dispatch.when === "deadline"
							? []
							: dispatch.when === "none"
								? ["checked"]
								: ["before", "unknown"].includes(dispatch.when)
									? [event, "checked"]
									: ["checked", event],
					);
				}
				if (dispatch || early) {
					assert.deepEqual(trace, [boundary]);
					assert.deepEqual(sent, []);
					assert.deepEqual(requests, []);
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
					assert.deepEqual(markerCalls, expected);
					assert.deepEqual(refusals, [
						boundary === "unknown-application" || boundary === "handoff-expired"
							? "PREVIEW_INITIAL_NETWORK_INVALID"
							: "PREVIEW_INITIAL_DISPATCH_ORDER_UNPROVEN",
					]);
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
