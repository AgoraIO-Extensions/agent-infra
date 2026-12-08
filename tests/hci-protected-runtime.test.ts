import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { openSupplierJournal } from "../deploy/hci/journal.ts";
import { digest, target } from "../deploy/hci/portal.ts";
import { verifySupplierEnvironment } from "../deploy/hci/preflight.ts";
import {
	parseSupplierAuthorization,
	supplierEnvironment,
	supplierRepository,
	supplierWorkflow,
	verifySupplierAuthorizationUnchanged,
} from "../deploy/hci/protected-inputs.ts";
import { verifyProtectedNativeWrite } from "../deploy/hci/protected-runtime.ts";
import type { PlanRecord } from "../deploy/hci/publisher.ts";
import {
	readInstalledRelease,
	readNativeWorkloads,
	verifySupplierWorkloads,
} from "../deploy/hci/site.ts";

test("the protected journal permits one writer per version and reopens the same commit intent", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hci-journal-"));
	try {
		const one = openSupplierJournal(directory, { run: "12", attempt: "1" });
		const another = openSupplierJournal(directory, { run: "13", attempt: "1" });
		const plan: PlanRecord = {
			schemaVersion: 2,
			candidate: "a".repeat(64),
			executor: "b".repeat(40),
			taskId: "ae3deed6-adba-4ad7-a992-b4828e807aa2",
			phase: "reserved",
			namespaceUid: "namespace-uid",
			baseRevision: 23,
			siteDigest: "c".repeat(64),
		};
		assert.equal(await one.read(plan.candidate), null);
		assert.deepEqual(
			(
				await Promise.all([
					one.compareAndSet(null, plan),
					another.compareAndSet(null, plan),
				])
			).sort(),
			[false, true],
		);
		const reservation = await one.read(plan.candidate);
		assert(reservation);
		const intent = { ...plan, phase: "committing" as const };
		assert.equal(
			await another.compareAndSet(reservation.version, intent),
			true,
		);
		assert.equal(await one.compareAndSet(reservation.version, plan), false);
		assert.deepEqual(
			(
				await openSupplierJournal(directory, { run: "14", attempt: "1" }).read(
					plan.candidate,
				)
			)?.plan,
			intent,
		);
		await assert.rejects(one.read("../elsewhere"), {
			message: "SUPPLIER_JOURNAL_INVALID",
		});
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

function releaseSecret(revision: number, status: string) {
	const record = {
		name: "agents-anywhere-prod",
		namespace: "sh3-static-spaces-prod",
		version: revision,
		info: { status },
		chart: { metadata: { name: "agents-anywhere", version: "0.2.5" } },
		config: { native: "fixture" },
		manifest: "fixture",
	};
	const release = Buffer.from(
		gzipSync(JSON.stringify(record)).toString("base64"),
	).toString("base64");
	return {
		type: "helm.sh/release.v1",
		metadata: {
			name: `sh.helm.release.v1.agents-anywhere-prod.v${revision}`,
			namespace: record.namespace,
			labels: {
				owner: "helm",
				name: record.name,
				version: String(revision),
				status,
			},
		},
		data: { release },
	};
}

test("Helm readback binds the highest release revision and refuses a pending upgrade", async () => {
	async function readWith(items: unknown[]) {
		return readInstalledRelease(async (path, request) => {
			assert.equal(request.method, "GET");
			assert.match(path, /\/secrets\?labelSelector=/);
			return Response.json({ kind: "SecretList", metadata: {}, items });
		});
	}
	assert.equal(
		(
			await readWith([
				releaseSecret(23, "deployed"),
				releaseSecret(22, "superseded"),
			])
		).revision,
		23,
	);
	await assert.rejects(
		readWith([
			releaseSecret(23, "deployed"),
			releaseSecret(24, "pending-upgrade"),
		]),
		{ message: "HCI_RELEASE_UNCONFIRMED" },
	);
});

test("protected material is scoped to the approved repository, target, command and run attempt", () => {
	const input = {
		privateCommit: "a".repeat(40),
		executor: "b".repeat(40),
		candidateDigest: "c".repeat(64),
	};
	const now = Date.parse("2026-12-05T01:00:00Z");
	const authorization = {
		...input,
		repository: supplierRepository,
		workflow: supplierWorkflow,
		environment: supplierEnvironment,
		run: "15",
		attempt: "1",
		command: "prepare",
		expiresAt: "2026-12-05T01:05:00Z",
		target,
		supplierOwner: "fixture-owner",
		site: {
			kubernetesOrigin: "https://cluster.example.test",
			namespaceUid: "ns-fixture",
			nativeConfig: "d".repeat(64),
			versionRef: "e".repeat(64),
			storage: {
				size: "1Gi",
				storageClassName: "fixture",
				accessMode: "ReadWriteOnce",
				volumeMode: "Filesystem",
			},
		},
		deployment: {
			origin: "https://adapter.example.test",
			manifestDigest: "f".repeat(64),
			instanceId: "fixture-adapter",
			subjectId: "fixture-subject",
		},
	};
	const env = {
		RUNNER_ENVIRONMENT: "self-hosted",
		GITHUB_RUN_ID: "15",
		GITHUB_RUN_ATTEMPT: "1",
	};
	assert.equal(
		parseSupplierAuthorization(authorization, input, "prepare", env, now)
			.material.namespaceUid,
		"ns-fixture",
	);
	for (const [approved, request, runtime, timestamp] of [
		[authorization, input, { ...env, GITHUB_RUN_ATTEMPT: "2" }, now],
		[authorization, { ...input, candidateDigest: "0".repeat(64) }, env, now],
		[
			{ ...authorization, target: { ...target, namespace: "different" } },
			input,
			env,
			now,
		],
		[
			authorization,
			input,
			{ ...env, RUNNER_ENVIRONMENT: "github-hosted" },
			now,
		],
		[authorization, input, env, Date.parse("2026-12-05T01:05:00Z")],
	] as const) {
		assert.throws(
			() =>
				parseSupplierAuthorization(
					approved,
					request,
					"prepare",
					runtime,
					timestamp,
				),
			{ message: "SUPPLIER_AUTHORIZATION_MISMATCH" },
		);
	}
	assert.throws(
		() => parseSupplierAuthorization(authorization, input, "apply", env, now),
		{ message: "SUPPLIER_AUTHORIZATION_MISMATCH" },
	);

	const approved = parseSupplierAuthorization(
		authorization,
		input,
		"prepare",
		env,
		now,
	);
	verifySupplierAuthorizationUnchanged(
		approved,
		parseSupplierAuthorization(authorization, input, "prepare", env, now),
	);
	for (const changed of [
		{
			...authorization,
			site: {
				...authorization.site,
				kubernetesOrigin: "https://other-cluster.example.test",
			},
		},
		{
			...authorization,
			deployment: {
				...authorization.deployment,
				origin: "https://other-adapter.example.test",
			},
		},
		{ ...authorization, expiresAt: "2026-12-05T01:06:00Z" },
	]) {
		assert.throws(
			() =>
				verifySupplierAuthorizationUnchanged(
					approved,
					parseSupplierAuthorization(changed, input, "prepare", env, now),
				),
			{ message: "SUPPLIER_AUTHORIZATION_MISMATCH" },
		);
	}
});

test("supplier digests refuse non-JSON inputs before a write comparison", () => {
	assert.equal(
		digest({ b: [null, true], a: "fixture" }),
		digest({ a: "fixture", b: [null, true] }),
	);
	for (const nonJson of [
		new URL("https://fixture.example.test"),
		new Date(0),
		new Map(),
		Number.POSITIVE_INFINITY,
		undefined,
	]) {
		assert.throws(
			() => digest({ nested: nonJson }),
			/INVALID_SUPPLIER_DIGEST_INPUT/,
		);
	}
});

test("GitHub preflight requires an existing environment restricted to one main branch policy", async () => {
	const env = {
		name: supplierEnvironment,
		id: 1,
		deployment_branch_policy: {
			protected_branches: false,
			custom_branch_policies: true,
		},
	};
	const branch = { name: "main", type: "branch" };
	const call = (environment: Response, policies: Response) =>
		verifySupplierEnvironment("fixture", async (url, request) => {
			assert.equal(request?.redirect, "error");
			const path = new URL(String(url)).pathname;
			if (path.endsWith(`/environments/${supplierEnvironment}`))
				return environment;
			assert(path.endsWith("/deployment-branch-policies"));
			return policies;
		});
	await call(
		Response.json(env),
		Response.json({ total_count: 1, branch_policies: [branch] }),
	);
	for (const permission of [401, 403, 404]) {
		await assert.rejects(
			call(
				Response.json({}, { status: permission }),
				Response.json({ total_count: 1, branch_policies: [branch] }),
			),
			/SUPPLIER_EXECUTION_UNAVAILABLE/,
		);
	}
	for (const second of [
		{
			total_count: 2,
			branch_policies: [branch, { name: "release/*", type: "branch" }],
		},
		{ total_count: 1, branch_policies: [{ name: "main", type: "tag" }] },
	]) {
		await assert.rejects(
			call(Response.json(env), Response.json(second)),
			/SUPPLIER_EXECUTION_UNAVAILABLE/,
		);
	}
});

const adapterName = "agents-anywhere-prod-adapter";
const adapterImage =
	"ghcr.io/agoraio-extensions/agent-infra/agents-anywhere-adapter@sha256:c5df85a90ba4e84110e7e444c127126e9807cd30a459ad0cefd2d8091dada6ab";
const releasedImageId =
	"docker-pullable://ghcr.io/agoraio-extensions/agent-infra/agents-anywhere-adapter@sha256:17ca1b3358b59c4afd311d631f408a700c84da43fdb48f6c6660d968f960732a";

type AdapterFixtureVolume = {
	name: string;
	secret?: { secretName: string; defaultMode: number };
	emptyDir?: Record<string, never>;
	persistentVolumeClaim?: { claimName: string; readOnly?: boolean };
};

type AdapterFixtureMount = {
	name: string;
	mountPath: string;
	readOnly?: boolean;
	subPath?: string;
	subPathExpr?: string;
};

function adapterSpec() {
	const accounts: AdapterFixtureVolume = {
		name: "accounts",
		secret: {
			secretName: "agents-anywhere-adapter-accounts",
			defaultMode: 0o440,
		},
	};
	const operations: AdapterFixtureVolume = {
		name: "operations",
		persistentVolumeClaim: { claimName: "agents-anywhere-adapter-operations" },
	};
	return {
		automountServiceAccountToken: false,
		containers: [
			{
				name: "adapter",
				image: adapterImage,
				volumeMounts: [
					{
						name: "accounts",
						mountPath: "/run/agents-anywhere",
						readOnly: true,
					},
					{ name: "operations", mountPath: "/var/lib/agents-anywhere-adapter" },
				] as AdapterFixtureMount[],
			},
		],
		volumes: [accounts, operations],
	};
}

async function verifyAdapterReadback(
	pod = adapterSpec(),
	imageID = releasedImageId,
	template = adapterSpec(),
) {
	const name = adapterName;
	return verifySupplierWorkloads(async (path) => {
		const meta = { namespace: target.namespace, generation: 2 };
		if (path.includes("/deployments/")) {
			const adapter = path.endsWith(name);
			return Response.json({
				kind: "Deployment",
				metadata: {
					...meta,
					name: path.split("/").at(-1),
					uid: "deployment",
				},
				spec: {
					replicas: adapter ? 1 : 3,
					strategy: { type: "Recreate" },
					selector: { matchLabels: { app: "adapter" } },
					template: { spec: template },
				},
				status: {
					observedGeneration: 2,
					replicas: adapter ? 1 : 3,
					readyReplicas: adapter ? 1 : 3,
					updatedReplicas: adapter ? 1 : 3,
					availableReplicas: adapter ? 1 : 3,
				},
			});
		}
		if (path.includes("/pods?"))
			return Response.json({
				kind: "PodList",
				metadata: {},
				items: [
					{
						metadata: {
							...meta,
							ownerReferences: [
								{
									controller: true,
									kind: "ReplicaSet",
									name: `${name}-42`,
									uid: "replicaset",
								},
							],
						},
						kind: "Pod",
						spec: pod,
						status: {
							phase: "Running",
							containerStatuses: [{ ready: true, name: "adapter", imageID }],
						},
					},
				],
			});
		assert(path.endsWith(`/replicasets/${name}-42`));
		return Response.json({
			kind: "ReplicaSet",
			metadata: {
				uid: "replicaset",
				ownerReferences: [
					{ controller: true, kind: "Deployment", name, uid: "deployment" },
				],
			},
		});
	}, adapterImage);
}
test("release verification binds the Pod to its approved image index and published linux/amd64 child", async () => {
	await verifyAdapterReadback();
	await assert.rejects(
		verifyAdapterReadback(
			adapterSpec(),
			`ghcr.io/agoraio-extensions/agent-infra/agents-anywhere-adapter@sha256:${"0".repeat(64)}`,
		),
		/HCI_ADAPTER_MISMATCH/,
	);
});

test("release verification accepts omitted and explicit Kubernetes mount defaults", async () => {
	const pod = adapterSpec();
	Object.assign(pod.containers[0].volumeMounts[1], {
		readOnly: false,
		subPath: "",
		subPathExpr: "",
	});
	const pvc = pod.volumes[1].persistentVolumeClaim;
	assert(pvc);
	Object.assign(pvc, { readOnly: false });
	await verifyAdapterReadback(pod);
});

test("release verification rejects live Pod mount drift with a correct Deployment template", async (context) => {
	const cases: Record<string, (pod: ReturnType<typeof adapterSpec>) => void> = {
		"missing mounts": (pod) => {
			pod.containers[0].volumeMounts = [];
		},
		"missing volumes": (pod) => {
			pod.volumes = [];
		},
		"wrong Secret path": (pod) => {
			pod.containers[0].volumeMounts[0].mountPath = "/run/wrong";
		},
		"wrong operations path": (pod) => {
			pod.containers[0].volumeMounts[1].mountPath = "/var/lib/wrong";
		},
		"wrong Secret source": (pod) => {
			Object.assign(pod.volumes[0].secret ?? {}, {
				secretName: "other-accounts",
			});
		},
		"wrong PVC source": (pod) => {
			Object.assign(pod.volumes[1].persistentVolumeClaim ?? {}, {
				claimName: "other-claim",
			});
		},
		"mount wired to a different volume": (pod) => {
			pod.containers[0].volumeMounts[0].name = "operations";
		},
		"writable Secret mount": (pod) => {
			pod.containers[0].volumeMounts[0].readOnly = false;
		},
		"read-only operations mount": (pod) => {
			pod.containers[0].volumeMounts[1].readOnly = true;
		},
		"read-only PVC source": (pod) => {
			Object.assign(pod.volumes[1].persistentVolumeClaim ?? {}, {
				readOnly: true,
			});
		},
		"Secret mount uses subPath": (pod) => {
			Object.assign(pod.containers[0].volumeMounts[0], {
				subPath: "credentials",
			});
		},
		"live Pod automounts its ServiceAccount token": (pod) => {
			pod.automountServiceAccountToken = true;
		},
		"live Pod omits ServiceAccount token protection": (pod) => {
			Reflect.deleteProperty(pod, "automountServiceAccountToken");
		},
		"extra volume shadows an accounts file": (pod) => {
			pod.volumes.push({ name: "cover", emptyDir: {} });
			pod.containers[0].volumeMounts.push({
				name: "cover",
				mountPath: "/run/agents-anywhere/accounts.json",
			});
		},
		"extra subPath mount covers an operations file after path normalization": (
			pod,
		) => {
			pod.volumes.push({ name: "cover", emptyDir: {} });
			pod.containers[0].volumeMounts.push({
				name: "cover",
				mountPath: "/var/lib/agents-anywhere-adapter//./operations.sqlite",
				subPath: "other-file",
			});
		},
		"extra mount aliases the entire operations directory": (pod) => {
			pod.volumes.push({ name: "cover", emptyDir: {} });
			pod.containers[0].volumeMounts.push({
				name: "cover",
				mountPath: "/var/lib/agents-anywhere-adapter/",
			});
		},
		"operations mount uses subPathExpr": (pod) => {
			Object.assign(pod.containers[0].volumeMounts[1], {
				subPathExpr: "$(POD_NAME)",
			});
		},
	};
	for (const [name, mutate] of Object.entries(cases)) {
		await context.test(name, async () => {
			const pod = adapterSpec();
			mutate(pod);
			await assert.rejects(verifyAdapterReadback(pod), /HCI_ADAPTER_MISMATCH/);
		});
	}
});

test("release verification allows an unrelated mount outside the approved directories", async () => {
	const pod = adapterSpec();
	pod.volumes.push({ name: "logs", emptyDir: {} });
	pod.containers[0].volumeMounts.push({
		name: "logs",
		mountPath: "/var/lib/agents-anywhere-adapter-logs",
	});
	await verifyAdapterReadback(pod);
});

test("release verification also requires mounts in the approved Deployment template", async () => {
	const template = adapterSpec();
	template.containers[0].volumeMounts = [];
	await assert.rejects(
		verifyAdapterReadback(adapterSpec(), releasedImageId, template),
		/HCI_ADAPTER_MISMATCH/,
	);
});

test("native workload evidence requests only the fixed workloads with GET", async () => {
	const reads: string[] = [];
	const observed = await readNativeWorkloads(async (path, request) => {
		assert.equal(request.method, "GET");
		reads.push(path);
		return Response.json({ path });
	});
	const namespace = `/apis/apps/v1/namespaces/${target.namespace}`;
	assert.deepEqual(reads, [
		`${namespace}/deployments/${target.release}-api`,
		`${namespace}/statefulsets/${target.release}-postgresql`,
		`${namespace}/statefulsets/${target.release}-redis`,
	]);
	assert.equal(observed.length, 3);
});

test("the protected runtime refuses a Portal preview even with verified live and Helm readbacks", async () => {
	const namespaceUid = "native-fixture-namespace";
	const reservation = "native-fixture-window";
	const namespace = `/api/v1/namespaces/${target.namespace}`;
	const reads: string[] = [];
	let windows = 0;
	await assert.rejects(
		verifyProtectedNativeWrite(
			async (path, request) => {
				assert.equal(request.method, "GET");
				reads.push(path);
				if (path === "/version")
					return Response.json({ gitVersion: "v1.16.14" });
				if (path === namespace)
					return Response.json({
						kind: "Namespace",
						metadata: { name: target.namespace, uid: namespaceUid },
					});
				if (path.startsWith(`${namespace}/secrets?`))
					return Response.json({
						kind: "SecretList",
						metadata: {},
						items: [releaseSecret(23, "deployed")],
					});
				assert.match(
					path,
					new RegExp(`^/apis/apps/v1/namespaces/${target.namespace}/`),
				);
				return Response.json({ fixtureWorkload: path });
			},
			{
				candidate: "a".repeat(64),
				taskId: "ae3deed6-adba-4ad7-a992-b4828e807aa2",
				site: {
					namespaceUid,
					reservation,
					revision: 23,
					nativeConfig: digest({ native: "fixture" }),
					materials: "b".repeat(64),
				},
				changes: {
					manifests: "preview fixture",
					updates: "historic-to-target fixture",
				},
			},
			async () => {
				windows++;
				return reservation;
			},
		),
		{ message: "HCI_NATIVE_PROPOSED_WRITE_UNAVAILABLE" },
	);
	assert.equal(windows, 2);
	assert.equal(reads.length, 6);
});
