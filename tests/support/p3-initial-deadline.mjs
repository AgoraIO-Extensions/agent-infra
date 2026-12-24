import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyPreviewHelm } from "../../deploy/ack/preview-helm-write.ts";
import {
	p3Application,
	p3Deadline,
} from "../../deploy/ack/preview-p3-sequence.ts";
import { bootstrapPreviewRegistryPull } from "../../deploy/ack/preview-registry-bootstrap.ts";

// Keep the two distinct real renders and the sealed package. Each run reopens
// both mounts through the writer. Only the external effects are simulated.
export async function checkInitialWriteDeadline(t, input, candidates) {
	const time = Date.now();
	const evidence = JSON.parse(
		readFileSync(input.env.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE),
	);
	const end = Math.min(p3Deadline, Date.parse(evidence.expiresAt));
	const clock = t.mock.timers;
	const origin = { slot: "p3", branch: "main", sourceSha: p3Application };
	for (const [boundary, blocked] of [
		["at-start", "pending-gate"],
		["pending-gate", "pending-pull"],
		["pending-pull", "measure"],
		["registry-read", "registry-create"],
		["registry-unknown", "measure"],
		["measure", "final-gate"],
		["final-gate", "changing"],
		["inventory", "changing"],
		["changing", "restore"],
		["certificate-read", "restore"],
		["restore", "final-pull"],
		["final-pull", "helm-start"],
		["helm-start", "database"],
		["database", "application"],
		["application", "smoke"],
		["unknown-application", "smoke"],
		["smoke", null],
		["before-deadline", null],
	]) {
		await t.test("p3 install window at " + boundary, async () => {
			clock.setTime(end - (boundary === "at-start" ? 0 : 1));
			const trace = [];
			const step = (name) => {
				trace.push(name);
				if (name === boundary) clock.setTime(end);
			};
			const work = mkdtempSync(join(input.work, "window-"));
			let phase;
			let created = false;
			const deploy = () =>
				applyPreviewHelm(
					{
						...input,
						kube(args, body) {
							if (
								boundary.startsWith("registry-") &&
								args.some((arg) => arg.startsWith("go-template="))
							) {
								step(created ? "registry-readback" : "registry-read");
								return created
									? "kubernetes.io/dockerconfigjson|Helm|agent-infra|agent-infra-preview-p3"
									: "";
							}
							if (args[0] === "create") {
								step("registry-create");
								created = true;
								step("registry-unknown");
								throw Error("lost response");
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
									if (boundary === "unknown-application") {
										clock.setTime(end + 1);
										throw new Error("unknown Helm response");
									}
								}
								return "";
							}
							if (args[0] === "test") {
								step("smoke");
								return "";
							}
							assert.deepEqual(args.slice(0, 2), ["get", "manifest"]);
							step("manifest-readback");
							return candidates[1].candidate.manifest;
						},
					},
					{
						updateSlot(action, _ns, _release, env, writer, _version, revision) {
							if (action === "values") return { previewSlot: origin };
							assert.equal(env.GITHUB_RUN_ID, input.env.GITHUB_RUN_ID);
							if (action === "reconcile") {
								assert.equal(writer, undefined);
								assert.equal(revision, blocked ? undefined : 2);
							} else assert.equal(typeof writer, "function");
							step(action);
							return "v" + trace.length;
						},
						verifyPreviewPlatformAccess: () => true,
						verifyRenderedPreviewRegistry: () => {},
						verifyPreviewPullImages: () => {},
						previewSingleAgentRelease: () => undefined,
						renderPreviewChart({ options }) {
							phase = options.pending ? "pending" : "final";
							return candidates.find((c) => c.pending === options.pending)
								.candidate;
						},
						runPreviewNetworkPolicy() {
							step(phase + "-gate");
						},
						bootstrapPreviewRegistryPull(target, _documents, client) {
							step(phase + "-pull");
							if (boundary.startsWith("registry-"))
								bootstrapPreviewRegistryPull(
									target,
									[
										{
											kind: "Secret",
											apiVersion: "v1",
											type: "kubernetes.io/dockerconfigjson",
											metadata: {
												name: target.name,
												labels: { "app.kubernetes.io/managed-by": "Helm" },
											},
											data: { ".dockerconfigjson": "e30=" },
										},
									],
									client,
								);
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
							return join(work, "archive");
						},
						previewClusterInventory() {
							step("inventory");
							return { objects: [] };
						},
						runPreviewCertificate(_args, _env, beforeCreate) {
							step("certificate-read");
							beforeCreate();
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
						boundary === "unknown-application"
							? /unknown Helm response/
							: boundary === "registry-read"
								? /PREVIEW_REGISTRY_BOOTSTRAP_CREATE_FAILED/
								: /PREVIEW_INITIAL_NETWORK_INVALID/,
					);
					assert(!trace.includes(blocked), trace.join(","));
					if (boundary === "registry-unknown")
						assert.deepEqual(trace.slice(-3), [
							"registry-create",
							"registry-unknown",
							"registry-readback",
						]);
					if (boundary !== "at-start")
						assert(
							trace.includes(
								boundary === "unknown-application" ? "application" : boundary,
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
			} finally {
				clock.setTime(time);
			}
		});
	}
}
