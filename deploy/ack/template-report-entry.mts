import assert from "node:assert/strict";
import { createHash, createPublicKey, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import * as contracts from "../../packages/contracts/src/runtime/index.ts";
import { readReportAdmission } from "./template-report-admission.mts";
import { createWorkloadReadinessAuthorizationV1 } from "../../apps/platform-worker/src/workload-deployment.ts";
import { requestDigest } from "../../packages/agent-runtime/dist/index.mjs";
import { createWorkerRuntimeGrantSignerV2 } from "../../apps/platform-worker/src/runtime-grant-signer.ts";
import { createTemplateExecutionRenewal } from "./template-execution-renewal.mts";
import { templateReportKube } from "./template-report-kube.mjs";
import { runTemplateReport } from "./template-report-flow.mjs";

/** Runs within the existing managed sender. Model delivery only uses its first-party, Pod-bound submit endpoint. */
export async function runSdkReport(job: any, scope: any, sender: any) {
	const keySha = createHash("sha256")
		.update(
			createPublicKey(sender.signing.privateKey).export({
				type: "spki",
				format: "der",
			}),
		)
		.digest("hex");
	assert(
		keySha === scope.testSigningKeySha256 &&
			sender.signing.issuer === `sdk-report-${scope.owner}` &&
			job.originalModelConfigurationSha256 &&
			["claude", "opencode"].includes(job.templateId),
	);
	assert(
		scope.subjectId === undefined && /^[a-f0-9-]{36}$/.test(scope.executionId),
		"REPORT_APPLICATION_SCOPE_REQUIRED",
	);
	const kube = templateReportKube(job, scope);
	const signing = sender.signing;
	const principal = {
		kind: "application",
		id: `isolated-validation-${randomUUID()}`,
	};
	const fields = {
		requestId: randomUUID(),
		traceId: randomUUID(),
		principal,
		agentId: job.agentId,
		conversationId: job.containerName,
		executionId: scope.executionId,
		turnId: randomUUID(),
		sessionGeneration: 1,
		channelId: "isolated-template-validation",
		executionSource: "eval",
		hostSessionRef: null,
		operation: {
			kind: "execution",
			id: scope.executionId,
			deliveryFence: 1,
			executionDeliveryFence: 1,
		},
		keyBinding: {
			purpose: "agent-default",
			subjectId: job.agentId,
			ciphertextRef: `report-${scope.owner}`,
			version: 1,
		},
	};
	const authId = randomUUID();
	let unsigned: any,
		expiresAt = 0,
		originalDigest: string | undefined;
	const post = sender.post;
	const evidence = await runTemplateReport(scope, {
		...kube,
		file: (accepted: any, file: any) =>
			kube.file(accepted, file, fields.turnId),
		async probe(before: any) {
			kube.checkReceiver();
			const pod = before.items.find((item: any) => item.kind === "Pod");
			const hostEnv = (name: string) =>
				pod.spec.containers[0].env.find((entry: any) => entry.name === name);
			const fileService = `report-files-${scope.owner}`;
			assert.equal(pod.spec.restartPolicy, "Always");
			assert.equal(
				hostEnv("AGENT_INFRA_RUNTIME_FILE_EXCHANGE_ORIGIN").value,
				`http://${fileService}.${job.namespace}.svc:3000`,
			);
			assert.deepEqual(
				hostEnv("AGENT_INFRA_RUNTIME_FILE_EXCHANGE_SERVICE_TOKEN").valueFrom
					.secretKeyRef,
				{ name: fileService, key: "file-token" },
			);
			assert.equal(
				hostEnv("AGENT_INFRA_RUNTIME_GRANT_ISSUER").value,
				signing.issuer,
			);
			assert.equal(
				createHash("sha256")
					.update(
						createPublicKey(
							hostEnv("AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY").value,
						).export({ type: "spki", format: "der" }),
					)
					.digest("hex"),
				keySha,
			);
			const binding = JSON.parse(
				hostEnv("AGENT_INFRA_RUNTIME_READINESS_BINDING").value,
			);
			assert(
				binding.agentId === job.agentId &&
					binding.workerId === job.workerId &&
					binding.imageDigest === job.imageDigest,
			);
			const browserBinding = {
				agentId: job.agentId,
				sessionId: job.containerName,
				sessionGeneration: 1,
				resourceFence: binding.fence,
				workloadRevision: binding.workloadRevision,
				imageDigest: job.imageDigest,
			};
			const browserRelease = await readReportAdmission(
				job,
				scope,
				kube.readRole,
			);
			assert.deepEqual(
				browserRelease,
				scope.browserRelease,
				"REPORT_RELEASE_DRIFT",
			);
			const bound = {
				schemaVersion: 1,
				requestId: randomUUID(),
				traceId: randomUUID(),
				...binding,
				browserBinding,
				browserRelease,
				browserDeclaration: scope.browserDeclaration,
			};
			const ready = await createWorkloadReadinessAuthorizationV1({
				...signing,
				serviceToken: sender.serviceToken,
			}).authorize({ request: bound }, sender.signal);
			await sender.wait(ready.grant);
			const result = contracts.WorkloadReadinessResponseV1Schema.parse(
				await post("/internal/runtime/v1/readiness", {
					...bound,
					grant: ready.grant,
				}),
			);
			assert.equal(result.core, "passed");
			const browser = result.capabilities.browser;
			assert(
				browser?.status === "available" &&
					"operations" in browser &&
					browser.operations.includes("observe"),
			);
			assert.deepEqual(browser.binding, browserBinding);
			assert.deepEqual(result.browserDeclaration, scope.browserDeclaration);
		},
		async submit(input: any) {
			unsigned = contracts.RuntimeSubmitTurnRequestV4Schema.parse({
				schemaVersion: 4,
				...fields,
				input,
				selection: {
					schemaVersion: 1,
					modelOptionId: job.modelOptionId,
					reasoningLevel: job.reasoningLevel,
				},
				grant: {
					schemaVersion: 4,
					format: "runtime-execution-jws",
					token: "unsigned.unsigned.unsigned",
				},
			});
			const grant = sender.signer.sign(unsigned, authId),
				claims = sender.signer.verify(grant);
			expiresAt = claims.expiresAt;
			originalDigest = requestDigest(
				contracts.runtimeOperationDigestInputV4({ ...unsigned, grant }),
			);
			await writeFile(
				join(job.outputDirectory, "submit-intent.json"),
				JSON.stringify({
					sourceCommit: job.sourceCommit,
					executionId: scope.executionId,
					podUid: scope.podUid,
					requestDigest: originalDigest,
					fields,
					authId,
					fileGrantSha256: createHash("sha256")
						.update(grant.token)
						.digest("hex"),
				}),
				{ flag: "wx", mode: 0o600, flush: true },
			);
			kube.arm(createHash("sha256").update(grant.token).digest("hex"));
			await sender.wait(grant);
			try {
				return contracts.RuntimeOperationResponseV4Schema.parse(
					await sender.submit({ ...unsigned, grant }, fields, claims),
				);
			} catch {
				const { executionSource: _source, keyBinding: _key, ...base } = fields;
				const original = {
					...base,
					schemaVersion: 3,
					requestId: randomUUID(),
					originalOperationDigest: originalDigest,
				};
				const controlRecordId = randomUUID();
				const sign = createWorkerRuntimeGrantSignerV2({
					...signing,
					now: Date.now,
				});
				const control = sign(
					original,
					{ purpose: "control", reason: "recovery", controlRecordId },
					"session.status",
				);
				await sender.wait(control);
				const read = contracts.RuntimeStatusRequestV3Schema.parse({
					...original,
					grant: control,
				});
				const binding = contracts.RuntimeOriginalBindingResponseV3Schema.parse(
					await post("/internal/runtime/v3/original-binding", read),
				);
				assert(
					binding.executionId === scope.executionId && binding.hostSessionRef,
					"REPORT_SUBMIT_UNCONFIRMED",
				);
				return {
					schemaVersion: 4,
					operationId: scope.executionId,
					hostSessionRef: binding.hostSessionRef,
					result: { outcome: "accepted", status: "running" },
				};
			}
		},
		async events(accepted: any, recovery?: unknown) {
			let cursor: string | null = null;
			const all: any[] = [];
			const controlRecordId = recovery ? randomUUID() : undefined;
			if (recovery)
				await writeFile(
					join(job.outputDirectory, "recovery-intent.json"),
					JSON.stringify({
						sourceCommit: job.sourceCommit,
						executionId: scope.executionId,
						podUid: scope.podUid,
						requestDigest: originalDigest,
						controlRecordId,
					}),
					{ flag: "wx", mode: 0o600, flush: true },
				);
			const renew = createTemplateExecutionRenewal({
				request: unsigned,
				hostSessionRef: accepted.hostSessionRef,
				authorizationRecordId: authId,
				initialExpiresAt: expiresAt,
				signing: { ...signing, now: Date.now },
				signal: sender.signal,
				waitForHostGrant: sender.wait,
				post,
			});
			while (!sender.signal.aborted) {
				if (!recovery) await renew();
				const request = contracts.RuntimeEventReadRequestV4Schema.parse({
					...fields,
					schemaVersion: 4,
					requestId: randomUUID(),
					hostSessionRef: accepted.hostSessionRef,
					consumer: "platform_worker_persistence",
					afterCursor: cursor,
					grant: {
						schemaVersion: 2,
						format: "runtime-execution-jws",
						token: "unsigned.unsigned.unsigned",
					},
				});
				const grant = await sender.signer.signEvent(
					request,
					recovery
						? { purpose: "control", reason: "recovery", controlRecordId }
						: { purpose: "business", authorizationRecordId: authId },
				);
				await sender.wait(grant);
				const replay = contracts.validateRuntimeReplayResponseV4(
					await post("/internal/runtime/v4/events/read", { ...request, grant }),
					request,
				);
				for (const event of replay.events) {
					assert(
						event.executionId === scope.executionId && event.cursor !== cursor,
					);
					all.push(event);
					cursor = event.cursor;
				}
				if (all.some((e) => e.type === "completed")) {
					if (!recovery)
						await writeFile(
							join(job.outputDirectory, "report-terminal.json"),
							JSON.stringify({
								executionId: scope.executionId,
								podUid: scope.podUid,
								originalOperationDigest: originalDigest,
								hostSessionRef: accepted.hostSessionRef,
								status: all.at(-1)?.payload?.status,
							}),
							{ flag: "wx", mode: 0o600, flush: true },
						);
					return all;
				}
				await delay(250, undefined, { signal: sender.signal });
			}
			throw Error("REPORT_EVENT_TIMEOUT");
		},
	});
	await writeFile(
		join(job.outputDirectory, "sdk-report-recovery.json"),
		JSON.stringify({
			scope: "sdk-report-recovery",
			sourceCommit: job.sourceCommit,
			imageDigest: job.imageDigest,
			modelConfigurationSha256: job.originalModelConfigurationSha256,
			...evidence,
		}) + "\n",
		{ flag: "wx", mode: 0o600, flush: true },
	);
}
