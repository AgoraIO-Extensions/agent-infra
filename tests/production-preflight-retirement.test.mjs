import assert from "node:assert/strict";
import test from "node:test";
import { parseInputs, writes } from "../deploy/ack/production-deploy.ts";

test("retirement Plan is read-only and an independent Apply dispatch requires its native artifact", () => {
	assert.equal(
		writes(parseInputs({ DEPLOY_COMMAND: "retirement-plan" }).command),
		false,
	);
	assert.equal(
		writes(
			parseInputs({
				DEPLOY_COMMAND: "retirement-apply",
				DEPLOY_RETIREMENT_PLAN: `12/1/34/${"a".repeat(64)}`,
			}).command,
		),
		true,
	);
	assert.throws(
		() => parseInputs({ DEPLOY_COMMAND: "retirement-apply" }),
		/DEPLOY_INPUT_INVALID/u,
	);
	assert.throws(
		() =>
			parseInputs({
				DEPLOY_COMMAND: "deploy",
				DEPLOY_RETIREMENT_PLAN: `12/1/34/${"a".repeat(64)}`,
			}),
		/DEPLOY_INPUT_INVALID/u,
	);
});

test("a lost DELETE result reads the original name once and leaves a replacement alone", async () => {
	const { deletePlannedLegacyReceiver } = await import(
		"../deploy/ack/production-preflight-retirement.ts"
	);
	const original = { name: "fixture", uid: "original", resourceVersion: "42" };
	const calls = [];
	const result = deletePlannedLegacyReceiver(
		"agent-infra",
		original,
		(args, body) => {
			calls.push(args[0] === "-n" ? args[2] : args[0]);
			if (args[0] === "delete") {
				assert.deepEqual(JSON.parse(body), {
					apiVersion: "v1",
					kind: "DeleteOptions",
					propagationPolicy: "Orphan",
					preconditions: { uid: "original", resourceVersion: "42" },
				});
				throw Error("response lost");
			}
			return JSON.stringify({ metadata: { uid: "replacement" } });
		},
	);
	assert.equal(result, "replacement");
	assert.deepEqual(calls, ["delete", "get"]);
});

test("an Apply checks the reviewed Plan and delete permission before crossing the write boundary", async () => {
	const { applyLegacyRetirement } = await import(
		"../deploy/ack/production-preflight-retirement.ts"
	);
	const plan = {
		targets: [
			{
				name: "ack-preflight-opencode-cb3df379",
				uid: "47d9b405-5897-4340-9419-c7e81b54108c",
			},
		],
	};
	const kube = (args) => {
		assert.deepEqual(args, [
			"-n",
			"agent-infra",
			"auth",
			"can-i",
			"delete",
			"pods/ack-preflight-opencode-cb3df379",
		]);
		return "no";
	};
	const calls = [];
	const store = {
		reserveLegacyReceiverRetirement: () => calls.push("reserve"),
	};
	const current = { ...plan, identitySha256: "changed" };
	await assert.rejects(
		applyLegacyRetirement(
			plan,
			async () => current,
			kube,
			store,
			{},
			"2",
			() => {},
			[],
		),
		/RETIREMENT_PLAN_CHANGED/u,
	);
	await assert.rejects(
		applyLegacyRetirement(
			plan,
			async () => plan,
			kube,
			store,
			{},
			"2",
			() => {},
			[],
		),
		/RETIREMENT_PERMISSION_DENIED/u,
	);
	assert.deepEqual(calls, []);
});

test("Kubernetes enforces retirement preconditions and preserves dependencies and protected evidence", {
	skip:
		!process.env.AGENT_INFRA_PREFLIGHT_CAS_KUBECONFIG &&
		"requires the isolated kind-agent-infra-5192 kubeconfig",
	timeout: 45_000,
}, async (t) => {
	const { execFileSync } = await import("node:child_process");
	const { randomUUID } = await import("node:crypto");
	const { createPreflightAttemptStore } = await import(
		"../deploy/ack/preflight-attempts.ts"
	);
	const { deletePlannedLegacyReceiver } = await import(
		"../deploy/ack/production-preflight-retirement.ts"
	);
	const namespace = `retirement-test-${randomUUID().slice(0, 12)}`;
	const name = "legacy-receiver";
	const kubectl = (args, input) =>
		execFileSync(
			"kubectl",
			[
				"--kubeconfig",
				process.env.AGENT_INFRA_PREFLIGHT_CAS_KUBECONFIG,
				"--context",
				"kind-agent-infra-5192",
				"--request-timeout=5s",
				...args,
			],
			{
				input,
				encoding: "utf8",
				stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
			},
		);
	const kube = (args, input) => kubectl(["-n", namespace, ...args], input);
	const create = (kind, objectName, fields = {}) =>
		JSON.parse(
			kube(
				["create", "-f", "-", "-o", "json"],
				JSON.stringify({
					apiVersion: kind === "NetworkPolicy" ? "networking.k8s.io/v1" : "v1",
					kind,
					metadata: { name: objectName },
					...fields,
				}),
			),
		);
	const get = (kind, objectName) =>
		JSON.parse(kube(["get", kind, objectName, "-o", "json"]));
	kubectl(["create", "namespace", namespace]);
	t.after(() => {
		kubectl([
			"delete",
			"namespace",
			namespace,
			"--wait=false",
			"--ignore-not-found",
		]);
		kubectl(["delete", "pv", namespace, "--wait=false", "--ignore-not-found"]);
	});
	create("PersistentVolume", namespace, {
		spec: {
			capacity: { storage: "1Gi" },
			accessModes: ["ReadWriteOnce"],
			storageClassName: "",
			persistentVolumeReclaimPolicy: "Delete",
			hostPath: { path: `/tmp/${namespace}` },
		},
	});
	create("PersistentVolumeClaim", name, {
		spec: {
			accessModes: ["ReadWriteOnce"],
			storageClassName: "",
			volumeName: namespace,
			resources: { requests: { storage: "1Gi" } },
		},
	});
	create("Secret", name, { data: { "service-token": "dGVzdA==" } });
	create("Secret", "production-preflight-results", {
		data: { protectedLegacyEvidence: "dGVzdC1hcmNoaXZl" },
	});
	create("ServiceAccount", name);
	create("NetworkPolicy", name, {
		spec: { podSelector: {}, policyTypes: ["Ingress"] },
	});
	const podSpec = {
		nodeSelector: { "retirement-test/unschedulable": "true" },
		restartPolicy: "Never",
		serviceAccountName: name,
		automountServiceAccountToken: false,
		containers: [
			{
				name: "runtime",
				image: "registry.k8s.io/pause:3.10",
				volumeMounts: [{ name: "data", mountPath: "/data" }],
			},
		],
		volumes: [{ name: "data", persistentVolumeClaim: { claimName: name } }],
	};
	create("Pod", name, { spec: podSpec });
	kube([
		"wait",
		`pvc/${name}`,
		"--for=jsonpath={.status.phase}=Bound",
		"--timeout=10s",
	]);
	const original = get("pod", name).metadata;
	const dependencies = [
		["pvc", name],
		["pv", namespace],
		["secret", name],
		["serviceaccount", name],
		["networkpolicy", name],
	];
	const preserved = () =>
		dependencies.map(([kind, key]) => {
			const object = get(kind, key);
			return [
				object.metadata.uid,
				object.spec ?? object.data ?? object.secrets,
			];
		});
	const before = preserved();
	kube(["annotate", `pod/${name}`, "retirement-test=drift"]);
	assert.equal(
		deletePlannedLegacyReceiver(namespace, original, kubectl),
		"unknown",
	);
	assert.equal(get("pod", name).metadata.uid, original.uid);

	const store = createPreflightAttemptStore(kube);
	const tuple = {
		schemaVersion: 1,
		clusterUid: "cluster",
		namespaceUid: "namespace",
		installationId: "installation",
		appSource: "a".repeat(40),
		templateId: "opencode",
		imageDigest: `sha256:${"b".repeat(64)}`,
		purpose: "test",
		driver: "acp",
		protocol: "v1",
		transport: "acp",
		agentCompute: "eci",
		sessionCompute: "eci",
		resourceHash: "a".repeat(64),
		budgetHash: "b".repeat(64),
		configurationHash: "c".repeat(64),
	};
	const {
		clusterUid,
		namespaceUid,
		installationId,
		appSource,
		imageDigest,
		templateId,
	} = tuple;
	const scope = {
		clusterUid,
		namespaceUid,
		installationId,
		appSource,
		imageDigest,
		templateId,
	};
	const plan = {
		run: "1",
		attempt: "1",
		executorSha: "c".repeat(40),
		id: "2",
		digest: `sha256:${"d".repeat(64)}`,
	};
	const recorded = {
		boundaryRef: "receiver",
		evidenceSha256: "e".repeat(64),
		history: [plan],
	};
	const evidence = await store.legacyRetirementEvidence([original.uid]);
	await assert.rejects(
		store.reserveLegacyReceiverRetirement(
			scope,
			{ podUid: original.uid, plan, applyRun: "3" },
			recorded,
			{ ...evidence, uid: "replaced" },
		),
		/PREFLIGHT_ATTEMPT_STORE_MOVED/u,
	);
	assert.equal((await store.read(tuple)).status, "legacy-unverified");
	await store.reserveLegacyReceiverRetirement(
		scope,
		{ podUid: original.uid, plan, applyRun: "3" },
		recorded,
		evidence,
	);
	const retained = get("secret", "production-preflight-results").data;
	assert.equal(retained.protectedLegacyEvidence, "dGVzdC1hcmNoaXZl");
	let deletes = 0;
	assert.equal(
		deletePlannedLegacyReceiver(
			namespace,
			get("pod", name).metadata,
			(args, input) => {
				const result = kubectl(args, input);
				if (args[0] === "delete") {
					deletes++;
					throw Error("DELETE accepted, response lost");
				}
				return result;
			},
		),
		"original-absent",
	);
	assert.equal(deletes, 1);
	const replacement = create("Pod", name, { spec: podSpec });
	assert.equal(
		deletePlannedLegacyReceiver(
			namespace,
			{ ...original, resourceVersion: replacement.metadata.resourceVersion },
			kubectl,
		),
		"replacement",
	);
	assert.equal(get("pod", name).metadata.uid, replacement.metadata.uid);
	assert.deepEqual(preserved(), before);
	assert.deepEqual(
		get("secret", "production-preflight-results").data,
		retained,
	);
	assert.equal((await store.read(tuple)).status, "legacy-unknown");
	await assert.rejects(
		store.reserveLegacyReceiverRetirement(
			scope,
			{ podUid: original.uid, plan, applyRun: "4" },
			recorded,
			evidence,
		),
		/ALREADY_RESERVED/u,
	);
});
