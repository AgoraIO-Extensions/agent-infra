import assert from "node:assert/strict";
import { test } from "node:test";
import { requireRecoveryProjectionAgreement } from "../deploy/ack/session-compute-projection.ts";

test("a split Ready API fleet cannot establish a recovery conclusion", () => {
	const observedAt = new Date().toISOString();
	const first = {
		schemaVersion: 1 as const,
		requestSha256: "a".repeat(64),
		configurationSha256: "b".repeat(64),
		observationSha256: "c".repeat(64),
		observedAt,
		writerObservedFrom: new Date(Date.parse(observedAt) - 10).toISOString(),
		writerObservedThrough: observedAt,
		bindings: [
			{
				resourceConfigurationHash: "d".repeat(64),
				compute: "acs" as const,
				sourceSha: "e".repeat(40),
				imageDigest: `sha256:${"f".repeat(64)}`,
				allocation: "absent" as const,
				writer: "absent" as const,
			},
		],
	};
	assert.equal(requireRecoveryProjectionAgreement([first, first]), first);
	assert.throws(
		() =>
			requireRecoveryProjectionAgreement([
				first,
				{ ...first, bindings: [{ ...first.bindings[0], writer: "present" }] },
			]),
		/RECOVERY_PROJECTION_UNAVAILABLE/,
	);
	assert.throws(
		() =>
			requireRecoveryProjectionAgreement([
				first,
				{ ...first, observationSha256: "1".repeat(64) },
			]),
		/RECOVERY_PROJECTION_UNAVAILABLE/,
	);
});

test("each Ready API is contacted on 8444 with the fixed service certificate", async (context) => {
	const { execFileSync } = await import("node:child_process");
	const { createHash, randomUUID } = await import("node:crypto");
	const { mkdtemp, readFile, rm } = await import("node:fs/promises");
	const { createServer } = await import("node:https");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { readSessionComputeRecoveryV1, recoveryQueryPlanSha256 } =
		await import("../deploy/ack/session-compute-projection.ts");
	const folder = await mkdtemp(join(tmpdir(), "recovery-projection-tls-"));
	context.after(() => rm(folder, { recursive: true, force: true }));
	const hostname = "agent-infra-template-publication.agent-infra.svc";
	const keyFile = join(folder, "test.key");
	const certFile = join(folder, "test.crt");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-days",
			"1",
			"-subj",
			`/CN=${hostname}`,
			"-addext",
			`subjectAltName=DNS:${hostname}`,
			"-keyout",
			keyFile,
			"-out",
			certFile,
		],
		{ stdio: "ignore" },
	);
	const [key, cert] = await Promise.all([
		readFile(keyFile, "utf8"),
		readFile(certFile, "utf8"),
	]);
	const bindings = [
		{
			resourceConfigurationHash: "a".repeat(64),
			compute: "acs" as const,
			sourceSha: "b".repeat(40),
			imageDigest: `sha256:${"c".repeat(64)}`,
		},
	];
	const release = {
		revision: 10,
		receiptSha256: "d".repeat(64),
		sourceSha: "e".repeat(40),
	};
	const plan = {
		run: "1000",
		attempt: "1",
		clusterUid: randomUUID(),
		namespaceUid: randomUUID(),
		executorSha: "f".repeat(40),
		deploymentIdentity:
			"system:serviceaccount:agent-infra-deployer:production-deployer" as const,
		command: "deploy" as const,
		deployed: release,
		target: { ...release, revision: 11 },
		bindings,
		approvalReasons: [],
	};
	const query = {
		schemaVersion: 1 as const,
		phase: "plan" as const,
		plan,
		planSha256: recoveryQueryPlanSha256(plan),
	};
	let next = "absent";
	let status = 200;
	let useIndependentObservationSamples = false;
	const contacted = new Set<string>();
	for (const address of ["127.0.0.1", "::1"]) {
		const server = createServer({ key, cert }, async (incoming, outgoing) => {
			contacted.add(address);
			if (
				incoming.url !== "/internal/ops/session-compute-recovery" ||
				incoming.headers.host !== `${hostname}:4443` ||
				incoming.headers.authorization !== "Bearer test-token"
			) {
				outgoing.writeHead(403).end();
				return;
			}
			const sha = createHash("sha256");
			for await (const chunk of incoming) sha.update(chunk);
			// Independent reads cross millisecond boundaries without changing the client clock.
			let time = Date.now();
			const now = () => time++;
			const observed = now();
			const writerFrom = useIndependentObservationSamples ? now() : observed;
			const writerThrough = useIndependentObservationSamples ? now() : observed;
			outgoing.writeHead(address === "::1" ? status : 200).end(
				JSON.stringify({
					schemaVersion: 1,
					requestSha256: sha.digest("hex"),
					configurationSha256: "1".repeat(64),
					observationSha256: "2".repeat(64),
					observedAt: new Date(observed).toISOString(),
					writerObservedFrom: new Date(writerFrom - 1).toISOString(),
					writerObservedThrough: new Date(writerThrough).toISOString(),
					bindings: [
						{
							...bindings[0],
							allocation: "absent",
							writer: address === "::1" ? next : "absent",
						},
					],
				}),
			);
		});
		context.after(
			() => new Promise<void>((resolve) => server.close(() => resolve())),
		);
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(8444, address, resolve);
		});
	}
	const inventory = [
		{ uid: "api-1", podIP: "127.0.0.1" },
		{ uid: "api-2", podIP: "::1" },
	];
	const input = {
		query,
		ca: cert,
		readReadyApis: () => inventory,
		getOidcToken: async (audience: string) => {
			assert.match(
				audience,
				/^urn:agent-infra:session-compute-recovery:v1:[a-f0-9]{64}$/,
			);
			return "test-token";
		},
	};
	assert.equal(
		(await readSessionComputeRecoveryV1(input)).bindings[0]?.writer,
		"absent",
	);
	assert.deepEqual(contacted, new Set(["127.0.0.1", "::1"]));
	contacted.clear();
	// Three independent reads can end the writer window after observedAt.
	useIndependentObservationSamples = true;
	await assert.rejects(
		readSessionComputeRecoveryV1(input),
		/RECOVERY_PROJECTION_UNAVAILABLE/,
	);
	assert.deepEqual(contacted, new Set(["127.0.0.1", "::1"]));
	useIndependentObservationSamples = false;
	next = "present";
	await assert.rejects(
		readSessionComputeRecoveryV1(input),
		/RECOVERY_PROJECTION_UNAVAILABLE/,
	);
	next = "absent";
	status = 404;
	await assert.rejects(
		readSessionComputeRecoveryV1(input),
		/RECOVERY_PROJECTION_UNAVAILABLE/,
	);
	status = 200;
	let reads = 0;
	await assert.rejects(
		readSessionComputeRecoveryV1({
			...input,
			readReadyApis: () => (++reads === 1 ? inventory : inventory.slice(1)),
		}),
		/RECOVERY_PROJECTION_UNAVAILABLE/,
	);
	const currentWriters = [
		{ component: "platform-api" as const, sha256: "a".repeat(64) },
		{ component: "platform-worker" as const, sha256: "b".repeat(64) },
	];
	const writerReadback = {
		observedAt: new Date().toISOString(),
		boundarySha256: "c".repeat(64),
		clusterUid: plan.clusterUid,
		namespaceUid: plan.namespaceUid,
		deployed: plan.deployed,
		live: currentWriters,
		target: currentWriters,
		atomicPeer: currentWriters,
	};
	const writerQuery = { ...query, writerReadback };
	contacted.clear();
	await assert.rejects(
		readSessionComputeRecoveryV1({ ...input, query: writerQuery }),
	);
	assert.equal(contacted.size, 0);
	let writerReads = 0;
	await assert.rejects(
		readSessionComputeRecoveryV1({
			...input,
			query: writerQuery,
			readWriterReadback: async () => {
				if (++writerReads === 1) return writerReadback;
				assert.equal(contacted.size, 2);
				return { ...writerReadback, boundarySha256: "e".repeat(64) };
			},
		}),
		/RECOVERY_PROJECTION_UNAVAILABLE/,
	);
	assert.equal(writerReads, 2);
	assert.equal(
		(
			await readSessionComputeRecoveryV1({
				...input,
				query: writerQuery,
				readWriterReadback: async () => ({
					...writerReadback,
					observedAt: new Date().toISOString(),
				}),
			})
		).bindings[0]?.writer,
		"absent",
	);
});
