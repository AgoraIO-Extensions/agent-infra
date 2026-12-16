import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { parseAllDocuments } from "yaml";
import {
	ordinaryManifestRevision,
	readOrdinaryProductionReplicas,
	readOrdinaryProductionTls,
} from "../deploy/ack/ordinary-production-readback.ts";
import {
	HttpFailure,
	WrongReplica,
} from "../deploy/ack/ordinary-production-readback-tls.ts";
import { openArtifactEnvironment } from "../deploy/ack/production-action/artifact-environment.ts";
import { stepErrorCodes } from "../deploy/ack/step-error-codes.ts";
import { ordinaryReadbackScopeNameV1 } from "../packages/contracts/src/pilot/ordinary-production-readback.ts";

const entry = new URL(
	"../deploy/ack/ordinary-production-readback.ts",
	import.meta.url,
);
const unavailable = "DEPLOY_ORDINARY_READBACK_UNAVAILABLE";

test("the gate CLI preserves its fixed rejection and identifies failure reading the active release", () => {
	const preload = `data:text/javascript,${encodeURIComponent(`
		import { syncBuiltinESMExports } from "node:module";
		process.getBuiltinModule("node:child_process").spawnSync = () => ({
			status: 1, stdout: "", stderr: "PRIVATE_SYNTHETIC_STDERR"
		});
		syncBuiltinESMExports();
	`)}`;
	const result = spawnSync(
		process.execPath,
		["--import", preload, entry.pathname, "gate", "/synthetic/rendered", "12"],
		{
			encoding: "utf8",
			env: {
				KUBECONFIG: "/synthetic/kubeconfig",
				AGENT_INFRA_HELM_HISTORY_NAMESPACE: "agent-infra-helm-history",
				AGENT_INFRA_RELEASE_FILE: "/synthetic/candidate",
				AGENT_INFRA_PRODUCTION_PHASE: "apply",
				GITHUB_SHA: "a".repeat(40),
				GITHUB_RUN_ID: "100",
				GITHUB_RUN_ATTEMPT: "1",
			},
		},
	);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(
		result.stderr,
		`${unavailable}\nORDINARY_READBACK_RELEASE_READ\n`,
	);
	assert.deepEqual(stepErrorCodes(result.stderr), [
		unavailable,
		"ORDINARY_READBACK_RELEASE_READ",
	]);
});

test("ordinary readback proves active rollback revisions against the archived Worker manifest", () => {
	const sourceSha = "a".repeat(40);
	const release = (
		version: number,
		description: string,
		manifest = "revision-10-manifest",
	) => ({
		version,
		info: { description },
		manifest,
		values: { deploymentRelease: { source: { sha: sourceSha } } },
	});
	const archives = new Map([
		[10, release(10, "Upgrade complete")],
		[12, release(12, "Rollback to 10")],
	]);
	const readArchive = (revision: number) => archives.get(revision);
	assert.equal(
		ordinaryManifestRevision(release(11, "Upgrade complete"), readArchive),
		11,
	);
	assert.equal(
		ordinaryManifestRevision(release(12, "Rollback to 10"), readArchive),
		10,
	);
	assert.equal(
		ordinaryManifestRevision(release(14, "Rollback to 12"), readArchive),
		10,
	);
	assert.throws(
		() =>
			ordinaryManifestRevision(
				release(12, "Rollback to 10", "unrelated-manifest"),
				readArchive,
			),
		/DEPLOY_ORDINARY_READBACK_UNAVAILABLE/u,
	);
	assert.throws(
		() => ordinaryManifestRevision(release(12, "Rollback to 12"), readArchive),
		/DEPLOY_ORDINARY_READBACK_UNAVAILABLE/u,
	);
	assert.throws(
		() => ordinaryManifestRevision(release(12, "Rollback to 9"), readArchive),
		/DEPLOY_ORDINARY_READBACK_UNAVAILABLE/u,
	);
});

async function fixtureTls(t: TestContext) {
	const directory = await mkdtemp(join(tmpdir(), "ordinary-production-tls-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const domain = "agent-infra-template-publication.agent-infra.svc";
	const keyFile = join(directory, "server.key");
	const certFile = join(directory, "server.crt");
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
			`/CN=${domain}`,
			"-addext",
			`subjectAltName=DNS:${domain}`,
			"-keyout",
			keyFile,
			"-out",
			certFile,
		],
		{ stdio: "ignore" },
	);
	const [key, cert] = await Promise.all([
		readFile(keyFile),
		readFile(certFile, "utf8"),
	]);
	return { directory, domain, key, cert };
}

test("ordinary production readback sends only its fixed request over the pinned TLS service identity", async (t) => {
	const { domain, key, cert } = await fixtureTls(t);
	const received: unknown[] = [];
	let response = JSON.stringify({ schemaVersion: 1 });
	const server = createServer({ key, cert }, async (req, res) => {
		let body = "";
		for await (const part of req) body += part;
		received.push({
			method: req.method,
			path: req.url,
			headers: req.headers,
			body,
		});
		res.end(response);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(
		() =>
			new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			),
	);
	const { port } = server.address() as AddressInfo;
	let hostname = "";
	const read = (ca: string) =>
		readOrdinaryProductionTls(
			ca,
			"{}",
			"synthetic-token",
			AbortSignal.timeout(3_000),
			{
				port,
				lookup(host, options, callback) {
					hostname = host;
					if (options.all)
						callback(null, [{ address: "127.0.0.1", family: 4 }], 4);
					else callback(null, "127.0.0.1", 4);
				},
			},
		);
	await assert.rejects(read(""));
	assert.deepEqual(JSON.parse(await read(cert)), { schemaVersion: 1 });
	assert.equal(received.length, 1);
	assert.equal(hostname, domain);
	assert.partialDeepStrictEqual(received[0], {
		method: "POST",
		path: "/internal/ops/session-compute-recovery",
		headers: {
			host: `${domain}:4443`,
			authorization: "Bearer synthetic-token",
			"content-type": "application/vnd.agent-infra.ordinary-readback.v1+json",
		},
		body: "{}",
	});
	const allWorkers = Array.from({ length: 64 }, (_, index) => ({
		uid: `aabbccdd-dddd-4ddd-8ddd-${String(index).padStart(12, "0")}`,
		capacitySha256: "a".repeat(64),
	}));
	response = JSON.stringify({
		schemaVersion: 1,
		requestSha256: "b".repeat(64),
		workers: allWorkers,
	});
	assert(Buffer.byteLength(response) > 4_096);
	assert.deepEqual(JSON.parse(await read(cert)).workers, allWorkers);
	response = "€".repeat(16_384);
	await assert.rejects(read(cert), /DEPLOY_ORDINARY_READBACK_UNAVAILABLE/u);
});

const sentinel = "PRIVATE_SYNTHETIC_DETAIL";
const sha256 = (value: string) =>
	createHash("sha256").update(value).digest("hex");
const uid = (index: number) =>
	`aabbccdd-dddd-4ddd-8ddd-${String(index).padStart(12, "0")}`;

function challengeResponse(body: string, index: number) {
	return JSON.stringify({
		schemaVersion: 1,
		requestSha256: sha256(body),
		challenge: { apiPodUid: uid(index), nonce: uid(index + 10) },
	});
}

test("a redemption failure stops discovery and preserves the first readback error", async (t) => {
	for (const order of [
		"duplicate",
		"http-error",
		"new-replica",
		"discovery-first",
	]) {
		await t.test(order, async () => {
			const firstRedemption = Promise.withResolvers<string>();
			const secondDiscovery = Promise.withResolvers<string>();
			const secondDiscoveryStarted = Promise.withResolvers<string>();
			let tokens = 0;
			let discoveries = 0;
			let redemptions = 0;
			const failure = readOrdinaryProductionReplicas(
				{ purpose: "gate" },
				[uid(1), uid(2)],
				"synthetic-ca",
				new AbortController().signal,
				async () => {
					tokens++;
					return "synthetic-token";
				},
				async (_ca, body) => {
					if (JSON.parse(body).challenge) {
						redemptions++;
						return firstRedemption.promise;
					}
					discoveries++;
					if (discoveries === 2) {
						secondDiscoveryStarted.resolve(body);
						return secondDiscovery.promise;
					}
					return challengeResponse(body, 1);
				},
			).then(
				() => assert.fail("readback accepted a terminal redemption failure"),
				({ message, stage, httpStatus }) => ({ message, stage, httpStatus }),
			);

			const body = await secondDiscoveryStarted.promise;
			const discoveryFirst = order === "discovery-first";
			const httpStatus = order === "duplicate" ? 503 : 403;
			if (discoveryFirst) {
				secondDiscovery.reject(new HttpFailure(500));
				await setImmediate();
				firstRedemption.reject(new WrongReplica(421));
			} else {
				firstRedemption.reject(new HttpFailure(httpStatus));
				await setImmediate();
				if (order === "http-error")
					secondDiscovery.reject(new HttpFailure(500));
				else
					secondDiscovery.resolve(
						challengeResponse(body, order === "duplicate" ? 1 : 2),
					);
			}
			const error = await failure;
			await setImmediate();
			assert.deepEqual(
				{ error, tokens, discoveries, redemptions },
				{
					error: {
						message: unavailable,
						stage: discoveryFirst ? "DISCOVER_HTTP" : "REDEEM_HTTP",
						httpStatus: discoveryFirst ? 500 : httpStatus,
					},
					tokens: 3,
					discoveries: 2,
					redemptions: 1,
				},
			);
		});
	}
});

test("a discovery token already in flight does not start a request after redemption fails", async () => {
	const redemption = Promise.withResolvers<string>();
	const discoveryToken = Promise.withResolvers<string>();
	const discoveryTokenStarted = Promise.withResolvers<void>();
	const signal = new AbortController().signal;
	let tokens = 0;
	let discoveries = 0;
	let redemptions = 0;
	const result = readOrdinaryProductionReplicas(
		{ purpose: "gate" },
		[uid(1), uid(2)],
		"synthetic-ca",
		signal,
		async (_audience, suppliedSignal) => {
			assert.equal(suppliedSignal, signal);
			if (++tokens === 3) {
				discoveryTokenStarted.resolve();
				return discoveryToken.promise;
			}
			return "synthetic-token";
		},
		async (_ca, body, _token, suppliedSignal) => {
			assert.equal(suppliedSignal, signal);
			if (JSON.parse(body).challenge) {
				redemptions++;
				return redemption.promise;
			}
			return challengeResponse(body, ++discoveries);
		},
	);
	const rejected = assert.rejects(result, {
		message: unavailable,
		stage: "REDEEM_HTTP",
		httpStatus: 503,
	});
	await discoveryTokenStarted.promise;
	redemption.reject(new HttpFailure(503));
	await rejected;
	discoveryToken.resolve("synthetic-token");
	await setImmediate();
	assert.deepEqual(
		{ tokens, discoveries, redemptions },
		{
			tokens: 3,
			discoveries: 1,
			redemptions: 1,
		},
	);
});

test("ordinary gate CLI distinguishes bounded failures and keeps its request and registration contract", async (t) => {
	const { directory, domain, key, cert } = await fixtureTls(t);
	const rendered = join(directory, "rendered.yaml");
	const candidate = join(directory, "candidate.json");
	const fixtures = join(directory, "cluster.json");
	const trace = join(directory, "trace.jsonl");
	const verifyInput = join(directory, "capacity.json");
	const verifyOutput = join(directory, "verify.json");
	const preload = join(directory, "preload.mjs");
	const ns = "agent-infra";
	const sourceSha = "a".repeat(40);
	const candidateSha = "c".repeat(40);
	const annotation = "agent-infra.agora.io/ordinary-readback-installation";
	const install = { namespaceUid: uid(1), revision: 12, sourceSha };
	const publication = {
		enabled: true,
		origin: `https://${domain}`,
		secretRef: { name: "publication-authority", key: "data" },
		clusterTLS: { deployerPort: true, caConfigMapName: "publication-ca" },
	};
	const replicas = 2;
	const apiName = "agent-infra-api";
	const rsName = `${apiName}-fixture`;
	const image = `fixture.invalid/platform-api@sha256:${"b".repeat(64)}`;
	const podSpec = {
		containers: [
			{
				name: "platform-api",
				image,
				env: [
					{
						name: "AGENT_INFRA_ORDINARY_READBACK_INSTALLATION",
						value: JSON.stringify({
							...install,
							namespace: ns,
							release: ns,
							workerReplicas: 1,
						}),
					},
					{ name: "AGENT_INFRA_NETWORK_MOUNTS_MANIFEST_REVISION", value: "12" },
				],
			},
		],
	};
	const api = {
		kind: "Deployment",
		metadata: { name: apiName, namespace: ns, uid: uid(2), generation: 1 },
		spec: { replicas, template: { spec: podSpec } },
		status: {
			observedGeneration: 1,
			replicas,
			readyReplicas: replicas,
			updatedReplicas: replicas,
		},
	};
	const workerSpec = {
		containers: [
			{
				name: "platform-worker",
				image,
				env: [
					{
						name: "PLATFORM_WORKER_DEPLOYMENT_MODULE",
						value: "file:///fixture/deployment.mjs",
					},
				],
				volumeMounts: [
					{ name: "worker-config", mountPath: "/fixture", readOnly: true },
				],
			},
		],
		volumes: [
			{ name: "worker-config", secret: { secretName: "worker-config" } },
		],
	};
	const worker = {
		...api,
		spec: { replicas: 1, template: { spec: workerSpec } },
		status: {
			observedGeneration: 1,
			replicas: 1,
			readyReplicas: 1,
			updatedReplicas: 1,
		},
		metadata: {
			...api.metadata,
			name: "agent-infra-worker",
			uid: uid(10),
			annotations: { [annotation]: JSON.stringify(install) },
		},
	};
	const pods = [uid(4), uid(5)].map((podUid, index) => ({
		metadata: {
			name: `${rsName}-${index}`,
			namespace: ns,
			uid: podUid,
			ownerReferences: [
				{ kind: "ReplicaSet", name: rsName, uid: uid(3), controller: true },
			],
		},
		spec: podSpec,
		status: {
			podIP: "127.0.0.1",
			conditions: [{ type: "Ready", status: "True" }],
			containerStatuses: [
				{
					name: "platform-api",
					ready: true,
					imageID: image,
					containerID: sentinel,
					restartCount: 0,
					state: { running: { startedAt: "2026-01-01T00:00:00Z" } },
				},
			],
		},
	}));
	const workerReplicaSetName = "agent-infra-worker-fixture";
	const workerReplicaSet = {
		metadata: {
			name: workerReplicaSetName,
			namespace: ns,
			uid: uid(11),
			ownerReferences: [
				{
					kind: "Deployment",
					name: "agent-infra-worker",
					uid: uid(10),
					controller: true,
				},
			],
		},
	};
	const workerPod = {
		...pods[0],
		spec: workerSpec,
		metadata: {
			...pods[0].metadata,
			uid: uid(12),
			ownerReferences: [
				{
					kind: "ReplicaSet",
					name: workerReplicaSetName,
					uid: uid(11),
					controller: true,
				},
			],
		},
		status: {
			...pods[0].status,
			containerStatuses: [
				{ ...pods[0].status.containerStatuses[0], name: "platform-worker" },
			],
		},
	};
	const secret = {
		kind: "Secret",
		metadata: { name: "worker-config" },
		immutable: true,
		data: { "configuration.mjs": Buffer.from(sentinel).toString("base64") },
	};
	const manifest = [
		"kind: ConfigMap\nmetadata:\n  name: publication-policy\n  annotations:",
		`    agent-infra.agora.io/template-publication-config: "${Buffer.from(JSON.stringify(publication)).toString("base64")}"`,
		"---",
		JSON.stringify(api),
		"---",
		JSON.stringify(worker),
		"---",
		JSON.stringify(secret),
		"",
	].join("\n");
	const archiveManifest = manifest + "\n# stored rollback input\n";
	const cluster = {
		manifest,
		archiveManifest,
		values: {
			deploymentRelease: { source: { sha: sourceSha } },
			automaticTemplatePublication: publication,
		},
		cert,
		api,
		worker,
		workerPod,
		workerReplicaSet,
		secret,
		namespace: { metadata: { name: ns, uid: uid(1) } },
		pods: { items: pods },
		replicaSets: {
			items: [
				{
					metadata: {
						name: rsName,
						namespace: ns,
						uid: uid(3),
						ownerReferences: [
							{
								kind: "Deployment",
								name: apiName,
								uid: uid(2),
								controller: true,
							},
						],
					},
				},
			],
		},
	};
	await Promise.all([
		writeFile(rendered, manifest),
		writeFile(
			candidate,
			JSON.stringify({
				source: { sha: candidateSha },
				version: "v1.2.3",
				fixture: sentinel,
			}),
		),
		writeFile(fixtures, JSON.stringify(cluster)),
		writeFile(
			verifyInput,
			JSON.stringify({
				policy: {
					namespace: ns,
					resourceProfileRef: "fixture",
					resources: {
						requests: { cpu: "1", memory: "1Gi" },
						limits: { cpu: "1", memory: "1Gi" },
					},
				},
				profiles: [],
			}),
		),
		writeFile(
			preload,
			String.raw`
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
const { MODE: mode, FIXTURE: fixtureFile, TRACE: trace, PORT: port } = process.env;
const fixture = JSON.parse(readFileSync(fixtureFile, 'utf8'));
const record = (value) => appendFileSync(trace, JSON.stringify(value) + '\n');
const ok = (data) => ({ status: 0, stdout: JSON.stringify(data) });
const failed = { status: 1, stderr: 'PRIVATE_SYNTHETIC_DETAIL' };
let releaseReads = 0;
const spawn = process.getBuiltinModule('node:child_process').spawnSync;
const registrationProcess = process.argv[1]?.endsWith('/production-action/register.ts');
if (registrationProcess) {
 const setTimer = globalThis.setTimeout;
 globalThis.setTimeout = (callback, ms, ...args) => {
   record(['visibility-timeout', ms]);
   return setTimer(callback, ms, ...args);
 };
 const sdk = 'data:text/javascript,' + encodeURIComponent('export class DefaultArtifactClient { uploadArtifact(...args) { return globalThis.uploadFixture(...args); } }');
 const clock = 'data:text/javascript,' + encodeURIComponent('export const setTimeout = globalThis.fixtureDelay;');
 registerHooks({ resolve(specifier, context, next) {
   if (specifier === '@actions/artifact') return { url: sdk, shortCircuit: true };
   if (specifier === 'node:timers/promises' && context.parentURL.endsWith('/production-action/register.ts'))
     return { url: clock, shortCircuit: true };
   return next(specifier, context);
 }});
 let readSignal;
 globalThis.fixtureDelay = async (ms, _value, { signal }) => {
   assert.equal(signal, readSignal);
   signal.throwIfAborted();
   record(['wait', ms]);
 };
 let uploaded;
 let lists = 0;
 globalThis.uploadFixture = async (name, [file]) => {
   assert.equal(process.env.ACTIONS_RUNTIME_TOKEN, 'synthetic-artifact-token');
   assert.equal(readFileSync(file, 'utf8'), name + '\n');
   uploaded = {
     id: Number(process.env.UPLOAD_ID), name, expired: false, size_in_bytes: 128,
     digest: 'sha256:' + 'a'.repeat(64), created_at: new Date().toISOString(),
     workflow_run: { id: 100, head_sha: 'a'.repeat(40), head_branch: 'main',
       repository_id: 1316991471, head_repository_id: 1316991471 },
   };
   record(['upload', uploaded]);
   if (mode === 'artifact-timeout' || mode === 'artifact-pending') Object.defineProperty(performance, 'now', { value: () => 43_900 });
   if (mode === 'artifact-budget-used') Object.defineProperty(performance, 'now', { value: () => 44_000 });
   return { id: uploaded.id };
 };
 globalThis.fetch = async (url, options) => {
   assert.equal(String(url), 'https://api.github.com/repos/AgoraIO-Extensions/agent-infra/actions/runs/100/artifacts?per_page=100');
   assert.deepEqual(new Headers(options.headers).get('authorization'), 'Bearer synthetic-github-token');
   assert.equal(options.redirect, 'error');
   assert.equal(options.cache, 'no-store');
   readSignal ??= options.signal;
   assert.equal(options.signal, readSignal);
   const old = JSON.parse(process.env.OLD_ARTIFACT);
   lists++;
   const missing = mode === 'artifact-missing' || (mode === 'artifact-lag' && lists === 1);
   const current = structuredClone(uploaded);
   if (mode === 'artifact-wrong-source') current.workflow_run.head_repository_id++;
   if (mode === 'artifact-wrong-id') current.id += 100;
   if (mode === 'artifact-wrong-name') current.name = old.name;
   const artifacts = [...(old ? [old] : []), ...(missing ? [] : [current])];
   if (mode === 'artifact-ambiguous') artifacts.push({ ...current, id: current.id + 100 });
   record(['list', artifacts.map(({ id }) => id)]);
   if (mode === 'artifact-read-error') throw new Error('PRIVATE_SYNTHETIC_DETAIL');
   if (mode === 'artifact-http-error') return new Response('PRIVATE_SYNTHETIC_DETAIL', { status: 503 });
   if (mode === 'artifact-invalid') return new Response('PRIVATE_SYNTHETIC_DETAIL');
   if (mode === 'artifact-incomplete') return Response.json({ total_count: artifacts.length + 1, artifacts });
   if (mode === 'artifact-pending') return new Promise(() => {});
   if (mode === 'artifact-timeout') {
     await new Promise((_, reject) => {
       const keepAlive = setTimer(() => reject(new Error('Visibility deadline did not abort')), 1000);
       options.signal.addEventListener('abort', () => {
         clearTimeout(keepAlive);
         record(['visibility-aborted']);
         reject(options.signal.reason);
       }, { once: true });
     });
   }
   return Response.json({ total_count: artifacts.length, artifacts });
 };
}
process.getBuiltinModule('node:child_process').spawnSync = (bin, args, options) => {
 if (bin === process.execPath && args[0].endsWith('/production-action/register.ts')) {
   assert.equal(options.env.ACTIONS_RUNTIME_TOKEN, 'synthetic-artifact-token');
   record(['register', options.timeout, JSON.parse(options.input)]);
   if (options.env.UPLOAD_ID)
     return spawn(bin, ['--import', import.meta.url, ...args], options);
   return { status: mode === 'registration' ? 2 : 0 };
 }
 if (bin === 'helm') {
   if (args.includes('history')) {
     assert.equal(options.timeout, 30000);
     return ok([{ revision: 11, status: 'superseded' }, { revision: 12, status: 'deployed' }]);
   }
   assert.equal(options.timeout, 130000);
   if (mode.startsWith('network-')) {
     const revision = Number(args[args.indexOf('--revision') + 1]);
     if (args.includes('status')) return ok({ version: revision, info: { status: revision === 12 ? 'deployed' : 'superseded' } });
     if (args.includes('manifest')) return { status: 0, stdout: revision === 12 ? fixture.manifest : fixture.archiveManifest };
   }
   if (args.includes('status')) {
     releaseReads++; record(['release', releaseReads]);
     if (releaseReads === 2 && mode === 'final-read') return failed;
     return ok({ version: releaseReads === 2 && mode === 'final-revision' ? 13 : 12, info: { status: 'deployed' } });
   }
   if (args.includes('manifest')) return { status: 0, stdout: fixture.manifest };
   if (args.includes('values')) return ok(fixture.values);
 }
 if (bin === 'kubectl') {
   const kind = args[args.indexOf('get') + 1];
   assert.equal(options.timeout, ['namespace', 'pods', 'replicasets'].includes(kind) ? 30000 : 130000);
   if (kind === 'namespace') return ok(fixture.namespace);
   if (kind === 'ConfigMap') return ok({ data: { 'ca.crt': fixture.cert } });
   if (kind === 'Deployment') return ok(args.includes('agent-infra-api') ? fixture.api : fixture.worker);
   const worker = args.some((arg) => arg.endsWith('component=platform-worker'));
   if (kind === 'Secret') return ok(fixture.secret);
   if (kind === 'replicasets') return ok(worker ? { items: [fixture.workerReplicaSet] } : fixture.replicaSets);
   if (kind === 'pods') {
     if (worker) return ok({ items: [fixture.workerPod] });
     if (mode === 'target-read') return failed;
     if (mode === 'final-replica' && releaseReads === 2) fixture.pods.items[0].status.containerStatuses[0].restartCount++;
     return ok(fixture.pods);
   }
 }
 throw new Error('PRIVATE_SYNTHETIC_DETAIL');
};
const timeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = (ms) => {
 record(['timeout', ms]);
 return timeout(mode === 'timeout' ? 1000 : ms);
};
let budget;
const shared = (signal) => { budget ??= signal; assert.equal(signal, budget); };
if (!registrationProcess) globalThis.fetch = async (url, { headers, signal }) => {
 shared(signal);
 assert.equal(headers.Authorization, 'Bearer PRIVATE_SYNTHETIC_DETAIL');
 record(['oidc', url.searchParams.get('audience').split(':').at(-1)]);
 if (mode === 'oidc') throw new Error('PRIVATE_SYNTHETIC_DETAIL');
 return Response.json({ value: 'PRIVATE_SYNTHETIC_DETAIL' });
};
const tls = process.getBuiltinModule('node:https');
const request = tls.request;
tls.request = ({ signal, ...options }, callback) => {
 shared(signal);
 return request({ ...options, signal, port: Number(port),
   ...(mode === 'tls' ? { ca: '' } : {}),
   lookup: (_host, _opts, done) => done(null, [{ address: '127.0.0.1', family: 4 }]) }, callback);
};
syncBuiltinESMExports();
`,
		),
	]);

	let mode: string;
	let previousArtifact: { id: number; name: string } | null = null;
	let uploadId = 9;
	let requestBodies: Array<{
		text: string;
		challenge?: { apiPodUid: string; nonce: string };
	}>;
	let discoveries: number;
	let bothRedemptionsStarted: PromiseWithResolvers<void>;
	const gate = {
		platformMigrationTime: 8,
		directoryMigrationTime: 9,
		activeExecutions: 3,
	};
	const server = createServer({ key, cert }, async (req, res) => {
		let text = "";
		for await (const part of req) text += part;
		const { challenge, purpose, workerSetSha256 } = JSON.parse(text);
		requestBodies.push({ text, challenge });
		assert.equal(req.headers.authorization, `Bearer ${sentinel}`);
		if (mode === "timeout") return;
		if (mode === "interrupted") {
			res.setHeader("content-length", 4096);
			res.write(sentinel, () => res.destroy());
			return;
		}
		if (mode === "forbidden" || mode === "network-unsupported")
			return res.writeHead(403).end(sentinel);
		if (mode === "huge") return res.end(sentinel.repeat(2_000));
		if (mode === "malformed") return res.end(`{"data":${sentinel}`);
		if (mode === "wrong-hash")
			return res.end(
				JSON.stringify({ schemaVersion: 1, requestSha256: sentinel }),
			);
		if (mode === "bad-challenge")
			return res.end(
				JSON.stringify({
					schemaVersion: 1,
					requestSha256: sha256(text),
					challenge: { apiPodUid: uid(4), nonce: sentinel },
				}),
			);
		const bound = { schemaVersion: 1, requestSha256: sha256(text) };
		if (!challenge) {
			const index = mode === "missing-discovery" ? 0 : discoveries++;
			return res.end(
				JSON.stringify({
					...bound,
					challenge: { apiPodUid: uid(index + 4), nonce: uid(index + 6) },
				}),
			);
		}
		if (mode.startsWith("artifact-")) {
			const events = (await readFile(trace, "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			const { challenge: _challenge, ...scope } = JSON.parse(text);
			const name = await ordinaryReadbackScopeNameV1(scope);
			const [, artifact] = events.find(([event]) => event === "upload") ?? [];
			const reads = events.filter(([event]) => event === "list").length;
			const visible =
				mode === "artifact-visible" || (mode === "artifact-lag" && reads === 2);
			if (!visible || artifact?.name !== name) {
				if (challenge.apiPodUid === uid(5)) bothRedemptionsStarted.resolve();
				await bothRedemptionsStarted.promise;
				return res
					.writeHead(mode === "artifact-http-error" ? 503 : 403)
					.end(sentinel);
			}
		}
		if (mode === "proof-unavailable" || mode === "wrong-replica") {
			if (challenge.apiPodUid === uid(5)) bothRedemptionsStarted.resolve();
			await bothRedemptionsStarted.promise;
			if (mode === "proof-unavailable") return res.writeHead(503).end(sentinel);
			if (challenge.apiPodUid === uid(4))
				return res.writeHead(421).end(sentinel);
		}
		if (
			mode === "wrong-replica-recovered" &&
			challenge.apiPodUid === uid(4) &&
			requestBodies.filter(({ challenge }) => challenge?.apiPodUid === uid(4))
				.length === 1
		)
			return res.writeHead(421).end(sentinel);
		if (mode === "verify-proof")
			return res.end(
				JSON.stringify({
					...bound,
					apiPodUid: challenge.apiPodUid,
					workers: [{ uid: uid(12), capacitySha256: sentinel }],
				}),
			);
		if (purpose === "network-mounts")
			return res.end(
				JSON.stringify({
					...bound,
					apiPodUid: challenge.apiPodUid,
					networkMounts: {
						workerSetSha256,
						processesSha256: "c".repeat(64),
						observedAt: Date.now(),
					},
				}),
			);

		const facts =
			mode === "different-proof" && challenge.apiPodUid === uid(5)
				? { ...gate, platformMigrationTime: 32 }
				: gate;
		res.end(
			JSON.stringify({ ...bound, apiPodUid: challenge.apiPodUid, gate: facts }),
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

	const artifactFailures = [
		{ mode: "artifact-server-forbidden", lists: 1 },
		{ mode: "artifact-missing", lists: 4, waits: [250, 500, 1_000] },
		{ mode: "artifact-timeout", lists: 1, visibilityBudget: 100 },
		{ mode: "artifact-pending", lists: 1, visibilityBudget: 100 },
		{ mode: "artifact-budget-used", lists: 0, visibilityBudget: 0 },
		{ mode: "artifact-read-error", lists: 1 },
		{ mode: "artifact-http-error", lists: 1, status: 503 },
		{ mode: "artifact-invalid", lists: 1 },
		{ mode: "artifact-incomplete", lists: 1 },
		{ mode: "artifact-wrong-source", lists: 1 },
		{ mode: "artifact-wrong-id", lists: 1 },
		{ mode: "artifact-wrong-name", lists: 1 },
		{ mode: "artifact-ambiguous", lists: 1 },
	];
	const cases = [
		{
			mode: "artifact-visible",
			requests: 4,
			oidc: 4,
			releaseReads: 2,
			lists: 1,
			waits: [],
		},
		{
			mode: "artifact-lag",
			requests: 4,
			oidc: 4,
			releaseReads: 2,
			lists: 2,
			waits: [250],
		},
		...artifactFailures.map((failure) => ({
			...failure,
			stage: `REDEEM_HTTP: HTTP ${failure.status ?? 403}`,
			requests: 4,
			oidc: 4,
			releaseReads: 1,
		})),
		{ mode: "network-upgrade", requests: 4, oidc: 4 },
		{ mode: "network-atomic-recovery", requests: 4, oidc: 4 },
		{ mode: "network-rollback", requests: 4, oidc: 4 },
		{
			mode: "network-unsupported",
			stage: "DISCOVER_HTTP: HTTP 403",
			requests: 1,
			oidc: 1,
		},

		{ mode: "success", requests: 4, oidc: 4, releaseReads: 2 },
		{
			mode: "verify-proof",
			stage: "PROOF",
			requests: 4,
			oidc: 4,
			releaseReads: 2,
		},
		{ mode: "interrupted", stage: "DISCOVER_TRANSPORT", requests: 1, oidc: 1 },
		{ mode: "target-read", stage: "TARGET", requests: 0, oidc: 0 },
		{ mode: "registration", stage: "REGISTRATION", requests: 0, oidc: 0 },
		{ mode: "oidc", stage: "DISCOVER_OIDC", requests: 0, oidc: 1 },
		{ mode: "tls", stage: "DISCOVER_TRANSPORT", requests: 0, oidc: 1 },
		{ mode: "timeout", stage: "DISCOVER_TRANSPORT", requests: 1, oidc: 1 },
		{
			mode: "forbidden",
			stage: "DISCOVER_HTTP: HTTP 403",
			requests: 1,
			oidc: 1,
		},
		{ mode: "huge", stage: "DISCOVER_RESPONSE", requests: 1, oidc: 1 },
		{ mode: "malformed", stage: "DISCOVER_RESPONSE", requests: 1, oidc: 1 },
		{ mode: "wrong-hash", stage: "DISCOVER_RESPONSE", requests: 1, oidc: 1 },
		{ mode: "bad-challenge", stage: "DISCOVER_RESPONSE", requests: 1, oidc: 1 },
		{
			mode: "proof-unavailable",
			stage: "REDEEM_HTTP: HTTP 503",
			requests: 4,
			oidc: 4,
		},
		{
			mode: "wrong-replica",
			stage: "REDEEM_REPLICAS: HTTP 421",
			requests: 19,
			oidc: 4,
		},
		{
			mode: "wrong-replica-recovered",
			requests: 5,
			oidc: 4,
			releaseReads: 2,
		},
		{
			mode: "missing-discovery",
			stage: "DISCOVER_REPLICAS",
			requests: 17,
			oidc: 17,
		},
		{
			mode: "final-read",
			stage: "FINAL_READ",
			requests: 4,
			oidc: 4,
			releaseReads: 2,
		},
		{
			mode: "final-revision",
			stage: "FINAL_TARGET",
			requests: 4,
			oidc: 4,
			releaseReads: 2,
		},
		{
			mode: "final-replica",
			stage: "FINAL_TARGET",
			requests: 4,
			oidc: 4,
			releaseReads: 2,
		},
		{
			mode: "different-proof",
			stage: "PROOF",
			requests: 4,
			oidc: 4,
			releaseReads: 2,
		},
	];
	for (const expected of cases) {
		await t.test(expected.mode, async () => {
			mode = expected.mode;
			const network = mode.startsWith("network-");
			const runRegistration =
				mode.startsWith("artifact-") || network || mode === "verify-proof";
			const direction =
				mode === "network-unsupported"
					? "upgrade"
					: mode.slice("network-".length);
			const requestedCandidate = sha256(manifest + "\n# candidate template\n");
			const primarySha256 =
				direction === "rollback"
					? sha256(archiveManifest)
					: direction === "atomic-recovery"
						? sha256(manifest)
						: requestedCandidate;
			const peerSha256 =
				direction === "atomic-recovery" ? requestedCandidate : sha256(manifest);
			requestBodies = [];
			discoveries = 0;
			bothRedemptionsStarted = Promise.withResolvers();
			await writeFile(trace, "");
			const fd = openArtifactEnvironment(directory, {
				ACTIONS_RESULTS_URL: "http://localhost/",
				ACTIONS_RUNTIME_TOKEN: "synthetic-artifact-token",
			});
			const result = await new Promise<{
				exit: number | null;
				stdout: string;
				stderr: string;
			}>((resolve, reject) => {
				const args = network
					? ["network-mounts"]
					: mode === "verify-proof"
						? ["verify", rendered, "12", verifyInput]
						: ["gate", rendered, "12"];
				const child = spawn(
					process.execPath,
					["--import", preload, entry.pathname, ...args],
					{
						env: {
							KUBECONFIG: join(directory, "kubeconfig"),
							AGENT_INFRA_HELM_HISTORY_NAMESPACE: "agent-infra-helm-history",
							AGENT_INFRA_RELEASE_FILE: candidate,
							AGENT_INFRA_ORDINARY_READBACK_VERIFY_OUTPUT: verifyOutput,
							AGENT_INFRA_PRODUCTION_PHASE: "apply",
							AGENT_INFRA_NETWORK_MOUNTS_COMMAND:
								direction === "rollback" ? "rollback" : "deploy",
							AGENT_INFRA_NETWORK_MOUNTS_HELM_COMMIT: "1".repeat(40),
							AGENT_INFRA_NETWORK_MOUNTS_HISTORY: "12",
							AGENT_INFRA_NETWORK_MOUNTS_ROLLBACK_TARGET: "11",
							AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: "2".repeat(40),
							GITHUB_SHA: sourceSha,
							GITHUB_RUN_ID: "100",
							GITHUB_RUN_ATTEMPT: "1",
							ACTIONS_ID_TOKEN_REQUEST_URL: `https://fixture.actions.githubusercontent.com/${sentinel}`,
							ACTIONS_ID_TOKEN_REQUEST_TOKEN: sentinel,
							...(runRegistration && {
								GH_TOKEN: "synthetic-github-token",
								UPLOAD_ID: String(++uploadId),
								OLD_ARTIFACT: JSON.stringify(previousArtifact),
							}),
							MODE: mode,
							FIXTURE: fixtures,
							TRACE: trace,
							PORT: String((server.address() as AddressInfo).port),
						},
						timeout: 8_000,
						stdio: [network ? "pipe" : "ignore", "pipe", "pipe", fd],
					},
				);
				if (network)
					child.stdin!.end(
						JSON.stringify({
							direction,
							namespaceUid: uid(1),
							inventorySha256: "1".repeat(64),
							primarySha256,
							peerSha256,
							workers: [
								{
									uid: uid(12),
									mount: {
										sourceSha,
										containerId: "d".repeat(64),
										manifestRevision: 12,
										assemblySha256: "e".repeat(64),
										files: { "configuration.mjs": sha256(sentinel) },
									},
								},
							],
						}),
					);
				let stdout = "";
				let stderr = "";
				child.stdout.setEncoding("utf8").on("data", (chunk) => {
					stdout += chunk;
				});
				child.stderr.setEncoding("utf8").on("data", (chunk) => {
					stderr += chunk;
				});
				child.once("error", reject);
				child.once("close", (exit) => resolve({ exit, stdout, stderr }));
			}).finally(() => closeSync(fd));
			const events: [string, ...unknown[]][] = (await readFile(trace, "utf8"))
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line));
			if (expected.stage) {
				const registration =
					mode === "registration"
						? "ORDINARY_READBACK_PLAN_CANDIDATE_CHANGED\n"
						: "";
				assert.deepEqual(result, {
					exit: 1,
					stdout: "",
					stderr: `${registration + unavailable}\nORDINARY_READBACK_${expected.stage}\n`,
				});
				assert.deepEqual(stepErrorCodes(result.stderr), [
					...(registration ? [registration.trim()] : []),
					unavailable,
					`ORDINARY_READBACK_${expected.stage.split(":")[0]}`,
				]);
			} else if (network) {
				assert.equal(result.exit, 0, result.stderr);
				assert.equal(result.stderr, "");
				const response = JSON.parse(result.stdout);
				assert.deepEqual(Object.keys(response), ["observedAt"]);
				assert(Number.isSafeInteger(response.observedAt));
			} else {
				assert.deepEqual(result, {
					exit: 0,
					stdout: `${JSON.stringify(gate)}\n`,
					stderr: "",
				});
			}
			if ("lists" in expected) {
				const uploads = events.filter(([event]) => event === "upload");
				assert.equal(uploads.length, 1);
				const current = uploads[0][1] as { id: number; name: string };
				assert.notEqual(current.name, previousArtifact?.name);
				assert.equal(current.id, uploadId);
				const lists = events.filter(([event]) => event === "list");
				const requestOrder = events
					.filter(([event]) => event === "list" || event === "oidc")
					.map(([event]) => event);
				assert.deepEqual(requestOrder, [
					...Array(expected.lists).fill("list"),
					...Array(4).fill("oidc"),
				]);
				if (mode === "artifact-visible")
					assert.deepEqual(lists, [["list", [current.id]]]);
				if (mode === "artifact-lag")
					assert.deepEqual(lists, [
						["list", [previousArtifact?.id]],
						["list", [previousArtifact?.id, current.id]],
					]);
				const budget =
					("visibilityBudget" in expected
						? expected.visibilityBudget
						: undefined) ?? 5_000;
				assert.deepEqual(
					events.filter(([event]) => event === "visibility-timeout"),
					budget ? [["visibility-timeout", budget]] : [],
				);
				assert.equal(
					events.filter(([event]) => event === "visibility-aborted").length,
					mode === "artifact-timeout" ? 1 : 0,
				);
				assert.deepEqual(
					events.filter(([event]) => event === "wait").map(([, ms]) => ms),
					expected.waits ?? [],
				);
				if (!expected.stage) previousArtifact = current;
			}
			if (network || mode === "verify-proof") {
				assert.equal(events.filter(([event]) => event === "upload").length, 1);
				assert.deepEqual(
					events.filter(
						([event]) => event === "list" || event === "visibility-timeout",
					),
					[],
				);
			}
			assert.equal(requestBodies.length, expected.requests);
			assert.equal(
				events.filter(([event]) => event === "release").length,
				network ? 0 : (expected.releaseReads ?? 1),
			);
			const audiences = events
				.filter(([event]) => event === "oidc")
				.map(([, digest]) => digest);
			assert.equal(audiences.length, expected.oidc);
			const registrations = events.filter(([event]) => event === "register");
			assert.equal(registrations.length, mode === "target-read" ? 0 : 1);
			assert.deepEqual(
				events.filter(([event]) => event === "timeout"),
				["target-read", "registration"].includes(mode)
					? []
					: [["timeout", 45_000]],
			);
			if (!registrations.length) return;
			const [, timeout, binding] = registrations[0];
			assert.equal(timeout, 45_000);
			assert(binding && typeof binding === "object");
			if (network) {
				assert.partialDeepStrictEqual(binding, {
					purpose: "network-mounts",
					command: direction === "rollback" ? "rollback" : "deploy",
					direction,
					inventorySha256: "1".repeat(64),
					history: { revision: 12, sha256: sha256(manifest) },
					recovery:
						direction === "rollback"
							? { revision: 11, sha256: sha256(archiveManifest) }
							: { revision: 12, sha256: sha256(manifest) },
					...(direction !== "rollback" && {
						candidate: {
							sourceSha: candidateSha,
							version: "v1.2.3",
							renderSha256: requestedCandidate,
						},
					}),
				});
				for (const { text, challenge } of requestBodies) {
					assert.deepEqual(
						JSON.parse(text),
						challenge ? { ...binding, challenge } : binding,
					);
					assert.ok(audiences.includes(sha256(text)));
					assert(!text.includes(sentinel));
					assert(!text.includes(uid(12)));
				}
				return;
			}

			assert.partialDeepStrictEqual(binding, {
				schemaVersion: 1,
				phase: "apply",
				purpose: mode === "verify-proof" ? "verify" : "gate",
				dispatchSha: sourceSha,
				run: "100",
				attempt: "1",
				target: {
					...install,
					manifestRevision: 12,
					namespace: ns,
					release: ns,
				},
				...(mode === "verify-proof"
					? { workerUids: [uid(12)] }
					: {
							candidate: {
								sourceSha: candidateSha,
								version: "v1.2.3",
								renderSha256: sha256(manifest),
							},
						}),
			});
			for (const { text, challenge } of requestBodies) {
				assert.deepEqual(
					JSON.parse(text),
					challenge ? { ...binding, challenge } : binding,
				);
				assert.ok(audiences.includes(sha256(text)));
			}
		});
	}
});

test("ordinary readback adoption preserves Helm resource names, permissions and proxy configuration", () => {
	const deploymentRelease = { source: { sha: "a".repeat(40) } };
	const automaticTemplatePublication = {
		enabled: true,
		origin: "https://agent-infra-template-publication.agent-infra.svc",
		secretRef: { name: "publication-authority", key: "bindings" },
		clusterTLS: {
			deployerPort: true,
			caConfigMapName: "publication-ca",
			serverSecretName: "publication-server",
		},
	};
	const render = (enabled: boolean) =>
		parseAllDocuments(
			execFileSync(
				"helm",
				[
					"template",
					"agent-infra",
					"deploy/ack/chart",
					"-n",
					"agent-infra",
					"--kube-version",
					"1.36.1",
					"-f",
					"-",
				],
				{
					input: JSON.stringify({
						deploymentRelease,
						automaticTemplatePublication,
						configuration: {
							enabled: true,
							api: { "configuration.mjs": "ZXhwb3J0IHt9Ow==" },
							worker: { "configuration.mjs": "ZXhwb3J0IHt9Ow==" },
						},
						...(enabled && {
							ordinaryProductionReadback: {
								enabled: true,
								namespaceUid: "aabbccdd-dddd-4ddd-8ddd-000000000001",
								directoryTokenSecretName: "ordinary-directory-fixture",
							},
						}),
					}),
					encoding: "utf8",
				},
			),
		).map((doc) => doc.toJSON());
	const previous = render(false);
	const candidate = render(true);
	assert.deepEqual(
		candidate.map((o) => [o.kind, o.metadata.name]),
		previous.map((o) => [o.kind, o.metadata.name]),
	);
	const unaffected = (objects: typeof candidate) =>
		objects.filter((o) =>
			["ConfigMap", "Role", "RoleBinding", "Service", "NetworkPolicy"].includes(
				o.kind,
			),
		);
	assert.deepEqual(unaffected(candidate), unaffected(previous));
	const api = candidate.find(
		(o) => o.kind === "Deployment" && o.metadata.name === "agent-infra-api",
	);
	const apiEnv = api.spec.template.spec.containers.find(
		(o: { name: string }) => o.name === "platform-api",
	).env;
	const ordinaryInstallation = apiEnv.find(
		(o: { name: string }) =>
			o.name === "AGENT_INFRA_ORDINARY_READBACK_INSTALLATION",
	);
	assert.deepEqual(JSON.parse(ordinaryInstallation.value), {
		namespace: "agent-infra",
		release: "agent-infra",
		namespaceUid: "aabbccdd-dddd-4ddd-8ddd-000000000001",
		sourceSha: deploymentRelease.source.sha,
		workerReplicas: 1,
	});
	assert.equal(
		apiEnv.find(
			(o: { name: string }) =>
				o.name === "AGENT_INFRA_NETWORK_MOUNTS_MANIFEST_REVISION",
		).value,
		"1",
	);
	const owner = candidate.find(
		(o) => o.kind === "Deployment" && o.metadata.name === "agent-infra-worker",
	);
	assert.ok(
		owner.metadata.annotations[
			"agent-infra.agora.io/ordinary-readback-installation"
		],
	);
	assert.equal(
		owner.spec.template.metadata.annotations?.[
			"agent-infra.agora.io/ordinary-readback-installation"
		],
		undefined,
	);
});
