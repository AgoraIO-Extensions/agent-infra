import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { eventually, localApi } from "./ack-review-runners/local-api.mjs";
import { mount } from "./support/pilot-control-boundary.mjs";
import { fixture } from "./support/pilot-control-fixture.mjs";
import {
	change,
	hash,
	oldBoundary,
	originFor,
} from "./support/pilot-cutover-fixture.mjs";

const { pilotDigest, pilotNamespace } = await import(
	"../deploy/ack/pilot-version.ts"
);
const { initialControl, initialMaterial } = await import(
	"../deploy/ack/runners/pilot-initial.ts"
);
const { installInitial } = await import(
	"../deploy/ack/runners/pilot-initial-install.ts"
);
const { slot, namespace } = await import(
	"../deploy/ack/runners/pilot-initial-records.ts"
);

const assets = process.env.KUBEBUILDER_ASSETS;
const binary = process.env.PILOT_TEST_KUBECTL;
const runner = "agent-infra-runners";
const rbac = "/apis/rbac.authorization.k8s.io/v1";

const observer = `system:serviceaccount:${runner}:pilot-execution-observer`;
// Match independently decoded audit values, then put fields back in the
// approved byte order. Kubernetes reorders object keys on serialization.
function ordered(original, observed) {
	if (Array.isArray(original))
		return original.map((entry, index) => ordered(entry, observed[index]));
	if (original && typeof original === "object")
		return Object.fromEntries(
			Object.keys(original).map((key) => [
				key,
				ordered(original[key], observed[key]),
			]),
		);
	return observed;
}
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
function cli(args, exit = 0) {
	const file = fileURLToPath(
		new URL("./support/pilot-initial-cli.mjs", import.meta.url),
	);
	const result = spawnSync(process.execPath, [file, ...args], {
		env: {
			HOME: process.env.HOME,
			AGENT_INFRA_KUBECONFIG: process.env.AGENT_INFRA_KUBECONFIG,
			PILOT_TEST_KUBECTL: binary,
		},
		encoding: "utf8",
		timeout: 90000,
	});
	assert.equal(result.status, exit, args.join(" "));
	assert.equal(exit ? result.stdout : result.stderr, "");
	return (exit ? result.stderr : result.stdout).trim();
}
const options = { skip: !binary && !process.env.PILOT_NATIVE_VERIFY };
async function environment(t) {
	assert(assets && binary);
	const call = await localApi(t, assets, [
		"reviewer",
		"executor",
		observer,
		"limited",
	]);
	const { control, state } = fixture(t);
	const get = async (path) => {
		const result = await call(path);
		assert.equal(result.status, 200);
		return JSON.parse(result.text);
	};
	const create = async (path, body) => {
		const result = await call(path, body);
		assert.equal(result.status, 201);
		return JSON.parse(result.text);
	};
	const space = async (name) =>
		(
			await create("/api/v1/namespaces", {
				apiVersion: "v1",
				kind: "Namespace",
				metadata: {
					name,
					labels: {
						"agent-infra.agora.io/environment": "prod",
						"agent-infra.agora.io/bootstrap-id": control.installation,
					},
				},
			})
		).metadata.uid;
	control.clusterUid = (
		await get("/api/v1/namespaces/kube-system")
	).metadata.uid;
	control.namespaceUid = await space(pilotNamespace);
	const runnerUid = await space(runner);
	const businessUid = await space("agent-infra");
	control.subjects.observer = observer;
	const config = read(call.kubeconfig);
	const target = config.clusters[0].cluster;
	control.server = target.server;
	control.caSha256 = pilotDigest(
		Buffer.from(target["certificate-authority-data"], "base64"),
	);
	const boundary = oldBoundary(control, businessUid);
	const origin = originFor(control, boundary);
	const history = {
		installation: control.installation,
		namespaceUid: control.namespaceUid,
		clusterUid: control.clusterUid,
		custodian: control.subjects.custodian,
		origin,
		events: [],
		sequence: 0,
		sha256: control.initialTip.sha256,
	};
	const { approvalUid, journalUid, ...principals } = control;
	const directory = process.env.HOME;
	const { dev: device, ino: inode } = statSync(directory);
	const operator = {
		username: "fixture-admin",
		groups: ["system:masters", "system:authenticated"],
	};
	const plan = {
		version: 2,
		device,
		inode,
		manager: {
			binary: "/usr/local/bin/kubectl",
			context: "local",
			sha256: pilotDigest(readFileSync(binary)),
		},
		control: principals,
		directory,
		operator,
		change,
		runnerUid,
		notBefore: Date.now() - 1000,
		expires: Date.now() + 1800000,
		historySha256: hash(history),
		cleanupSha256: hash(boundary.scope),
	};
	mount("initial.json", plan);
	mount("initial-history.json", history);
	mount("cutover-current.json", { ...boundary.proof, expires: plan.expires });
	return {
		plan,
		call,
		state,
		config,
		control,
		get,
		create,
		operator,
		runnerUid,
	};
}

async function grant(call, name, user, rules) {
	const apiGroup = "rbac.authorization.k8s.io";
	const apiVersion = `${apiGroup}/v1`;
	const metadata = { name };
	assert.equal(
		(
			await call(`${rbac}/clusterroles`, {
				apiVersion,
				kind: "ClusterRole",
				metadata,
				rules,
			})
		).status,
		201,
	);
	assert.equal(
		(
			await call(`${rbac}/clusterrolebindings`, {
				apiVersion,
				kind: "ClusterRoleBinding",
				metadata,
				roleRef: { kind: "ClusterRole", name, apiGroup },
				subjects: [{ kind: "User", name: user, apiGroup }],
			})
		).status,
		201,
	);
}

async function certificateCheck(call) {
	const path =
		"/apis/certificates.k8s.io/v1/certificatesigningrequests?dryRun=All";
	await grant(call, "observer-request", observer, [
		{
			apiGroups: ["certificates.k8s.io"],
			resources: ["certificatesigningrequests"],
			verbs: ["create"],
		},
	]);
	const request = execFileSync(
		"openssl",
		[
			"req",
			"-new",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			join(process.env.HOME, "fixture.key"),
			"-subj",
			"/CN=synthetic",
		],
		{ stdio: ["ignore", "pipe", "ignore"] },
	).toString("base64");
	const csr = {
		apiVersion: "certificates.k8s.io/v1",
		kind: "CertificateSigningRequest",
		metadata: { name: "unrelated-request" },
		spec: {
			request,
			signerName: "kubernetes.io/kube-apiserver-client",
			usages: ["client auth"],
			expirationSeconds: 600,
		},
	};
	assert.equal((await call(path, csr)).status, 201);
	await eventually(async () => {
		const denial = await call(path, csr, observer);
		return (
			denial.status === 422 && denial.text.includes("PILOT_CSR_SCOPE_DENIED")
		);
	}, "observer CSR outside the Lease was not rejected");
}

test(
	"the existing CSR policy still scopes the observer to the Lease",
	options,
	async (t) => {
		const { call, create } = await environment(t);
		const { proposal } = initialMaterial();
		const api = "/apis/admissionregistration.k8s.io/v1";
		await create(
			`/apis/coordination.k8s.io/v1/namespaces/${pilotNamespace}/leases`,
			proposal.items[4],
		);
		await create(`${api}/validatingadmissionpolicies`, proposal.items[7]);
		await create(`${api}/validatingadmissionpolicybindings`, proposal.items[8]);
		await certificateCheck(call);
	},
);

test(
	"native login, all groups, target and missing create stop before intent",
	options,
	async (t) => {
		const { call, plan, config, state } = await environment(t);
		await grant(call, "limited-read", "limited", [
			{ apiGroups: ["*"], resources: ["*"], verbs: ["get"] },
		]);
		const user = {
			username: "limited",
			groups: ["fixture-users", "system:authenticated"],
		};
		plan.operator = user;
		const path = join(plan.directory, "limited");
		process.env.AGENT_INFRA_KUBECONFIG = path;
		state.native = binary;
		const login = (name) =>
			writeFileSync(
				path,
				JSON.stringify({
					...config,
					users: [{ name: "local", user: { token: call.tokens.get(name) } }],
				}),
				{ mode: 0o600 },
			);
		login("limited");
		mount("initial.json", plan);
		initialControl("prepare");
		const { proposal } = initialMaterial();
		const next = slot(proposal.items[0]);
		mount("initial-pins.json", {
			change,
			planSha256: hash(plan),
			proposalSha256: hash(proposal),
			receipts: [],
			observedAt: Date.now(),
			expires: plan.expires,
			next,
			unsettled: [],
		});
		const create = () => installInitial("create", next);
		assert.equal(cli(["create", next], 1), "PILOT_INITIAL_PERMISSION_DENIED");
		login("reviewer");
		assert.throws(create, /plan.operator.username/);
		login("limited");
		mount("initial.json", {
			...plan,
			operator: { ...user, groups: ["system:authenticated"] },
		});
		assert.throws(create, /plan.operator.groups/);
		// A different cluster UID must fail at the namespace read itself.
		const { managerClient } = await import(
			"../deploy/ack/runners/pilot-initial-manager.ts"
		);
		const wrong = { ...plan.control, clusterUid: "different" };
		assert.throws(
			() => managerClient({ plan, control: wrong, legacy: false }).identify(),
			/meta.uid/,
		);
		assert(
			!readdirSync(plan.directory).some((name) => name.endsWith(".intent")),
		);
		assert(!readFileSync(call.audit, "utf8").includes("pilot-initial-records"));
	},
);

test(
	"isolated pilot management against real admission and creation audit",
	options,
	async (t) => {
		const { plan, call, control, get, create, operator, runnerUid } =
			await environment(t);
		initialControl("prepare");
		const { proposal } = initialMaterial();
		const receipts = [];
		const protectedPaths = new Map();
		const proposalSha256 = hash(proposal);
		function attest() {
			const next = proposal.items[receipts.length];
			mount("initial-pins.json", {
				change,
				planSha256: hash(plan),
				proposalSha256,
				receipts,
				observedAt: Date.now(),
				expires: plan.expires,
				next: next ? slot(next) : null,
				unsettled: [],
			});
		}
		attest();
		process.env.AGENT_INFRA_KUBECONFIG = realpathSync(call.kubeconfig);
		const events = () =>
			readFileSync(call.audit, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
		const run = (...args) => cli(args);
		assert.match(run("inspect"), /NOT_INSTALLED/);
		for (const [i, item] of proposal.items.entries()) {
			assert.equal(
				run("create", slot(item)),
				"PILOT_INITIAL_AWAITING_ORIGINAL",
			);
			const records = events().filter(
				(e) =>
					e.stage === "ResponseComplete" &&
					e.verb === "create" &&
					e.objectRef.name === item.metadata.name &&
					e.responseObject?.kind === item.kind &&
					!new URL(e.requestURI, "https://localhost").searchParams.has(
						"dryRun",
					),
			);
			assert.equal(records.length, 1);
			const [event] = records;
			assert.equal(event.responseStatus.code, 201);
			assert.equal(event.user.username, operator.username);
			assert.deepEqual(event.user.groups, operator.groups);
			const collection = event.requestURI.split("?")[0];
			const path = `${collection}/${item.metadata.name}`;
			if (namespace(item)) protectedPaths.set(item, { collection, path });
			let live = await get(path);
			assert.equal(event.responseObject.metadata.uid, live.metadata.uid);
			assert.equal(
				event.responseObject.metadata.resourceVersion,
				live.metadata.resourceVersion,
			);
			const { metadata, status, ...body } = event.requestObject;
			if (status) assert.deepEqual(status, {});
			const { metadata: expected, ...rest } = item;
			assert.deepEqual(Object.keys(body).sort(), Object.keys(rest).sort());
			assert(isDeepStrictEqual(body, rest));
			assert(
				!metadata.labels &&
					!metadata.ownerReferences &&
					!metadata.finalizers &&
					!metadata.generateName,
			);
			assert.equal(metadata.name, expected.name);
			assert.equal(metadata.namespace, expected.namespace);
			assert(isDeepStrictEqual(metadata.annotations, expected.annotations));
			let statusUpdate;
			if (item.kind === "ValidatingAdmissionPolicy") {
				// envtest runs no controller manager. Simulate only the status controller.
				const statusPath = `${path}/status`;
				const response = await call(
					statusPath,
					{
						...live,
						status: {
							observedGeneration: live.metadata.generation,
							typeChecking: {},
						},
					},
					undefined,
					"PUT",
				);
				assert.equal(response.status, 200);
				const update = events().find(
					(e) => e.requestURI === statusPath && e.responseStatus.code === 200,
				);
				assert(update);
				statusUpdate = {
					createdResourceVersion: live.metadata.resourceVersion,
					auditSha256: hash(update),
				};
				live = await get(path);
			}
			const { uid, resourceVersion } = live.metadata;
			receipts.push({
				auditId: event.auditID,
				uid,
				resourceVersion,
				createdAt: Date.parse(event.requestReceivedTimestamp),
				stage: event.stage,
				verb: event.verb,
				code: event.responseStatus.code,
				change,
				clusterUid: control.clusterUid,
				installation: control.installation,
				namespaceUid:
					namespace(item) === runner
						? runnerUid
						: namespace(item)
							? control.namespaceUid
							: "",
				slot: slot(item),
				bodySha256: hash(ordered(item, event.requestObject)),
				user: event.user.username,
				groups: event.user.groups,
				dryRun: new URL(event.requestURI, "https://localhost").searchParams.has(
					"dryRun",
				),
				proposalSha256,
				...(statusUpdate && { statusUpdate }),
			});
			attest();
			assert.match(
				run(i === 16 ? "verify" : "inspect"),
				i === 16 ? /CONFIRMED/ : /PARTIAL_NEXT/,
			);
			t.diagnostic(`confirmed ${i + 1}`);
		}
		assert.match(run("reconcile"), /CONFIRMED/);
		const dry = events().filter(
			(e) =>
				e.verb === "create" &&
				e.requestURI.includes("dryRun=All") &&
				e.objectRef.name?.startsWith("pilot-"),
		);
		assert.equal(dry.filter((e) => e.responseStatus.code === 201).length, 17);
		assert.equal(
			dry.filter(
				(e) =>
					e.responseStatus.code === 422 &&
					e.responseStatus.message.includes("PILOT_INITIAL_CREATE_DENIED"),
			).length,
			13,
		);
		const seen = new Set();
		for (const [item, { collection, path }] of protectedPaths) {
			const deletion = await call(path, undefined, undefined, "DELETE");
			assert.equal(deletion.status, 422);
			assert(deletion.text.includes("PILOT_INITIAL_OPERATION_DENIED"));
			if (!seen.has(collection)) {
				seen.add(collection);
				const name = "unrelated";
				const created = await create(collection, {
					...item,
					metadata: { namespace: namespace(item), name },
				});
				created.metadata.labels = { check: "updated" };
				assert.equal(
					(await call(`${collection}/${name}`, created, undefined, "PUT"))
						.status,
					200,
				);
				assert.equal(
					(await call(`${collection}/${name}`, undefined, undefined, "DELETE"))
						.status,
					200,
				);
			}
			if (["Secret", "Lease"].includes(item.kind)) {
				const live = await get(path);
				live.metadata.annotations.check = "updated";
				assert.equal((await call(path, live, undefined, "PUT")).status, 422);
				assert.equal(
					(
						await call(
							path,
							live,
							item.kind === "Lease" ? "executor" : "reviewer",
							"PUT",
						)
					).status,
					200,
				);
			}
		}
		assert.equal(seen.size, 5);

		t.diagnostic(
			"17 positive, 13 marker denials, 13 delete denials, 15 unrelated writes, 3 owner updates",
		);
	},
);
