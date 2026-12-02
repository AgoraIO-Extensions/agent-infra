import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTemplateReportFileReceiver } from "../deploy/ack/template-report-file-receiver.mjs";
import { runTemplateReport } from "../deploy/ack/template-report-flow.mjs";
import { createReportReceiver } from "../deploy/ack/template-report-resources.mjs";

const sha = (x) => createHash("sha256").update(x).digest("hex");
for (const template of ["claude", "opencode"])
	test(`SDK report mode sends once, publishes bytes and replays the same ${template} execution`, async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "sdk-report-test-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const owner = randomUUID();
		const executionId = randomUUID();
		const marker = `report-${randomUUID()}`;
		const token = `test-file-token-${owner}`;
		const grant = `test-execution-${owner}`;
		const scope = {
			owner,
			issuer: `sdk-report-${owner}`,
			agentId: "test-agent",
			conversationId: "test-session",
			executionId,
			marker,
			hostHeader: "127.0.0.1",
		};
		let receipt;
		let submitted = 0;
		let restarts = 0;
		let readCount = 0;
		const receiver = createTemplateReportFileReceiver({
			scope,
			token,
			readGrantHash: () => sha(grant),
			persist: async (r) => {
				receipt = r;
			},
		});
		receiver.server.listen(0, "127.0.0.1");
		await once(receiver.server, "listening");
		t.after(() => receiver.server.close());
		const origin = `http://127.0.0.1:${receiver.server.address().port}`;
		scope.hostHeader = new URL(origin).host;
		// The fixture pins the request Host at construction. Use its explicit test Host header.
		const headers = { authorization: `Bearer ${token}` };
		const result = await runTemplateReport(scope, {
			observeHost: async () => ({ restart: restarts }),
			probe: async () => {},
			async submit(input) {
				assert.equal(submitted++, 0);
				assert(input.text.includes(marker));
				await writeFile(join(dir, "report.txt"), marker, { flag: "wx" });
				const descriptor = {
					name: "report.txt",
					mediaType: "text/plain",
					sizeBytes: Buffer.byteLength(marker),
					sha256: sha(marker),
				};
				const request = {
					schemaVersion: 2,
					operation: "result",
					idempotencyKey: "one-report",
					descriptor,
					workspaceReference: "report.txt",
					executionGrant: {
						schemaVersion: 4,
						format: "runtime-execution-jws",
						token: grant,
					},
				};
				const exchange = await fetch(
					`${origin}/internal/v1/files/runtime-exchange`,
					{
						method: "POST",
						headers: {
							...headers,
							"content-type": "application/json",
							"idempotency-key": "one-report",
						},
						body: JSON.stringify(request),
					},
				);
				assert.equal(exchange.status, 200);
				const access = await exchange.json();
				const h = { ...headers, "x-platform-file-grant": access.grant.token };
				assert.equal(
					(
						await fetch(origin + access.path, {
							method: "PUT",
							headers: { ...h, "content-type": "text/plain" },
							body: await readFile(join(dir, "report.txt")),
						})
					).status,
					204,
				);
				assert.equal(
					(
						await fetch(origin + access.path.replace(/content$/, "complete"), {
							method: "POST",
							headers: { ...h, "content-type": "application/json" },
							body: JSON.stringify({
								schemaVersion: 1,
								accessId: access.accessId,
							}),
						})
					).status,
					200,
				);
				await receiver.flushed();
				const stages = [
					"workspace:write_report",
					"workspace.publish_result_file",
				].flatMap((toolId) =>
					["intent", "started", "completed"].map((phase) => ({
						type: "operation",
						payload: { kind: "tool", toolId, phase },
					})),
				);
				const events = [
					...stages,
					{ type: "text", payload: { delta: "[Report](sandbox:report.txt)" } },
					{
						type: "file",
						payload: {
							name: "report.txt",
							workspaceReference: "report.txt",
							fileId: access.file.fileId,
							mimeType: "text/plain",
							sizeBytes: descriptor.sizeBytes,
						},
					},
					{ type: "completed", payload: { status: "completed" } },
				].map((e, i) => ({
					...e,
					schemaVersion: 2,
					cursor: String(i + 1),
					executionId,
				}));
				await writeFile(join(dir, "original.json"), JSON.stringify(events), {
					flag: "wx",
				});
				return {
					operationId: executionId,
					hostSessionRef: "accepted-original",
					result: { outcome: "accepted" },
				};
			},
			events: async (accepted, recovery) => {
				assert.equal(accepted.hostSessionRef, "accepted-original");
				assert.equal(!!recovery, readCount++ === 1);
				return JSON.parse(await readFile(join(dir, "original.json")));
			},
			file: async () => {
				assert.equal(
					sha(await readFile(join(dir, "report.txt"))),
					receipt.sha256,
				);
				return { ...receipt, modelOperationCount: 1 };
			},
			restartHost: async () => {
				restarts++;
			},
			verifyRestart: (before, after) => {
				assert.equal(before.restart, 0);
				assert.equal(after.restart, 1);
				return "verified";
			},
		});
		assert.equal(result.fileSha256, sha(marker));
		assert.deepEqual([submitted, restarts, readCount], [1, 1, 2]);
	});

for (const observed of ["owned", "uncertain", "foreign"])
	test(`receiver cleanup after lost Pod create response: ${observed}`, async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "sdk-report-cleanup-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const owner = randomUUID();
		const name = "test-receiver";
		const metadata = {
			name,
			namespace: "dedicated",
			labels: {
				"agent-infra.validation-owner": owner,
				"agent-infra.validation-source": "fixture",
			},
		};
		const objs = ["NetworkPolicy", "Pod"].map((kind) => ({ kind, metadata }));
		const saved = new Map();
		const deleted = [];
		const fake = (args, body) => {
			if (args[0] === "create") {
				const obj = JSON.parse(body);
				obj.metadata.uid = obj.kind;
				obj.metadata.resourceVersion = "1";
				saved.set(obj.kind, obj);
				if (obj.kind === "Pod") throw Error("lost reply");
				return JSON.stringify(obj);
			}
			if (args[0] === "get") {
				const kind = args[1] === "pods" ? "Pod" : "NetworkPolicy";
				if (kind === "Pod" && observed === "uncertain") return "";
				const obj = structuredClone(saved.get(kind));
				if (kind === "Pod" && observed === "foreign")
					obj.metadata.labels["agent-infra.validation-owner"] = "other";
				return JSON.stringify(obj);
			}
			if (args[0] === "delete") {
				const p = JSON.parse(body).preconditions;
				deleted.push(p.uid);
				return "";
			}
			assert.equal(args[0], "wait");
			return "";
		};
		await assert.rejects(createReportReceiver(objs, fake, dir));
		assert.deepEqual(
			deleted,
			observed === "owned" ? ["Pod", "NetworkPolicy"] : [],
		);
	});

test("wrong Host rejects the result exchange before granting file access", async (t) => {
	const { request } = await import("node:http");
	const owner = randomUUID();
	const token = `test-${owner}`;
	const grant = `test-grant-${owner}`;
	let writes = 0;
	const receiver = createTemplateReportFileReceiver({
		scope: {
			owner,
			issuer: `sdk-report-${owner}`,
			marker: `report-${randomUUID()}`,
			agentId: "agent",
			conversationId: "session",
			executionId: randomUUID(),
			hostHeader: "approved-files.test:3000",
		},
		token,
		readGrantHash: () => sha(grant),
		persist: async () => {
			writes++;
		},
	});
	receiver.server.listen(0, "127.0.0.1");
	await once(receiver.server, "listening");
	t.after(() => receiver.server.close());
	const status = await new Promise((resolve, reject) => {
		const req = request(
			{
				host: "127.0.0.1",
				port: receiver.server.address().port,
				path: "/internal/v1/files/runtime-exchange",
				method: "POST",
				headers: {
					host: "other.test",
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					"idempotency-key": "one",
				},
			},
			(res) => {
				res.resume();
				resolve(res.statusCode);
			},
		);
		req.once("error", reject);
		req.end(
			JSON.stringify({
				schemaVersion: 2,
				operation: "result",
				idempotencyKey: "one",
				executionGrant: {
					schemaVersion: 4,
					format: "runtime-execution-jws",
					token: grant,
				},
			}),
		);
	});
	assert.equal(status, 404);
	await receiver.flushed();
	assert.equal(writes, 0);
});

test("employee UUID cannot grant an application a candidate-only release", async () => {
	const { readReportAdmission } = await import(
		"../deploy/ack/template-report-admission.mts"
	);
	const subjectId = randomUUID();
	let reads = 0;
	const job = { namespace: "dedicated" };
	function kube(args) {
		reads++;
		switch (args[1]) {
			case "deployments":
				return JSON.stringify({
					items: [
						{
							metadata: { namespace: "dedicated", uid: "dep" },
							status: { readyReplicas: 1 },
							spec: {
								template: {
									spec: {
										containers: [{ name: "platform-worker", image: "worker" }],
									},
								},
							},
						},
					],
				});
			case "replicasets":
				return JSON.stringify({
					items: [
						{
							metadata: {
								uid: "rs",
								ownerReferences: [
									{ controller: true, kind: "Deployment", uid: "dep" },
								],
							},
						},
					],
				});
			case "pods":
				return JSON.stringify({
					items: [
						{
							metadata: {
								uid: "pod",
								name: "worker",
								ownerReferences: [
									{ controller: true, kind: "ReplicaSet", uid: "rs" },
								],
							},
							status: {
								containerStatuses: [{ name: "platform-worker", ready: true }],
							},
							spec: {
								containers: [
									{
										name: "platform-worker",
										image: "worker",
										volumeMounts: [
											{
												name: "worker-configuration",
												mountPath: "/var/run/agent-infra/deployment",
												readOnly: true,
											},
										],
									},
								],
							},
						},
					],
				});
			case "pod":
				return JSON.stringify({ metadata: { uid: "pod" } });
			default:
				assert.equal(args[0], "exec");
				return JSON.stringify({
					"browser-conformance-candidate.json": Buffer.from(
						JSON.stringify({ userIds: [subjectId] }),
					).toString("base64"),
				});
		}
	}
	await assert.rejects(
		readReportAdmission(job, { subjectId }, kube),
		/REPORT_APPLICATION_SCOPE_REQUIRED/,
	);
	assert.equal(reads, 0);
	await assert.rejects(
		readReportAdmission(job, {}, kube),
		/REPORT_APPLICATION_RELEASE_UNAVAILABLE/,
	);
});

test("registered SDK sender rejects caller identity and changed job bytes before delivery", async (t) => {
	const { qualifyRegisteredSdkReport } = await import(
		"../deploy/ack/runtime-inputs.ts"
	);
	const directory = await mkdtemp(join(tmpdir(), "registered-sdk-report-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const jobFile = join(directory, "job.json");
	await writeFile(jobFile, "{}\n", { flag: "wx", mode: 0o600 });
	const binding = {
		revision: "release-revision",
		releaseId: "dedicated-release",
		agentId: "test-agent",
		expectedConfigurationRevision: 1,
		jobFile,
		jobFileSha256: sha("original registered bytes"),
		expected: {
			context: {
				sourceCommit: "a".repeat(40),
				namespace: "dedicated",
				namespaceUid: "namespace-test",
				clusterUid: "cluster-test",
				installationId: "installation-test",
			},
		},
	};
	let reads = 0;
	const deployment = {
		async readBinding() {
			reads++;
			return binding;
		},
	};
	const report = { browserDeclaration: {}, modelBinding: {} };
	await assert.rejects(
		qualifyRegisteredSdkReport(deployment, directory, {
			...report,
			subjectId: randomUUID(),
		}),
		/REPORT_APPLICATION_SCOPE_REQUIRED/,
	);
	assert.equal(reads, 0);
	await assert.rejects(
		qualifyRegisteredSdkReport(deployment, directory, report),
		/PREFLIGHT_JOB_HASH_INVALID/,
	);
	assert.equal(reads, 2);
});
