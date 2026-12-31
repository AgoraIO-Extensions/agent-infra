// The original, independent records are kept outside the command's home and
// never mounted. No production module is imported to construct expected facts.
import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
	change,
	hash,
	management,
	mountReview,
	oldBoundary,
	originFor,
	publishCurrent,
} from "./pilot-cutover-fixture.mjs";
import {
	approved,
	freeze,
	independentOwners,
	invoke,
	sha,
} from "./pilot-initial-external.mjs";
import {
	certificate,
	githubReply,
	grants,
	reader,
	serve,
} from "./pilot-initial-network.mjs";

export async function station(t, runnerCount = 1) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "initial-station-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const directory = join(home, "operation");
	mkdirSync(directory, { mode: 0o700 });
	const { dev: device, ino: inode } = statSync(directory);
	const owners = await independentOwners(t);
	const kube = certificate(home, "control.invalid");
	const gh = certificate(home, "api.github.com");
	const subjects = {
		installer: "executor",
		writer: "maintainer",
		custodian: "reviewer",
		observer:
			"system:serviceaccount:agent-infra-runners:pilot-execution-observer",
	};
	const groups = Object.fromEntries(
		Object.keys(subjects).map((role) => [role, ["system:authenticated"]]),
	);
	const control = {
		subjects,
		groups,
		clusterUid: "cluster",
		namespaceUid: "material",
		installation: "install",
		server: "https://control.invalid",
		caSha256: sha(kube.cert),
		kubectlSha256: sha("original-control-client"),
	};
	const originals = {};
	const save = (key, value) => {
		originals[key] = JSON.stringify(value);
	};
	const boundary = oldBoundary(control, "prod", { reviewed: true }, save);
	const origin = originFor(control, boundary, undefined, save);
	const history = {
		installation: control.installation,
		namespaceUid: control.namespaceUid,
		clusterUid: control.clusterUid,
		custodian: subjects.custodian,
		origin,
		events: [],
		sequence: 0,
		sha256: control.initialTip.sha256,
	};
	// The public program is read and measured, never executed against a cluster.
	const binary = "/opt/homebrew/bin/kubectl";
	const manager = {
		binary,
		context: "control",
		sha256: sha(readFileSync(binary)),
	};
	const plan = {
		version: 2,
		device,
		inode,
		manager,
		control,
		operator: management,
		change,
		runnerUid: "runner-space",
		directory,
		notBefore: Date.now() - 60000,
		expires: Date.now() + 240000,
		historySha256: hash(history),
		cleanupSha256: hash(boundary.scope),
	};
	mountReview(boundary, plan, save);
	if (runnerCount > 1) {
		const { registry, all, jobs } = boundary.proof.review;
		registry.runners = Array.from({ length: runnerCount }, (_, i) => ({
			id: 900 + i,
			name: "active-" + i,
		}));
		registry.totalCount = runnerCount;
		for (const row of [all, ...jobs])
			row.activity.registrySha256 = hash(registry);
		publishCurrent(boundary.proof, save);
	}
	const { initialTip, ...targetControl } = control;
	const authorization = {
		change,
		operator: management,
		control: targetControl,
		manager,
		runnerUid: plan.runnerUid,
		directory,
		device,
		inode,
		host: hostname(),
		uid: process.getuid(),
		notBefore: plan.notBefore,
		expires: plan.expires,
		planSha256: hash(plan),
		initialTip,
		inventorySha256: origin.inventorySha256,
	};
	const config = {
		apiVersion: "v1",
		kind: "Config",
		"current-context": "control",
		clusters: [
			{
				name: "control",
				cluster: {
					server: control.server,
					"certificate-authority-data": Buffer.from(kube.cert).toString(
						"base64",
					),
				},
			},
		],
		contexts: [
			{ name: "control", context: { cluster: "control", user: "control" } },
		],
		users: [{ name: "control", user: { token: "isolated-manager" } }],
	};
	const managerFile = join(home, "manager");
	writeFileSync(managerFile, JSON.stringify(config), { mode: 0o600 });
	const state = {
		home,
		directory,
		plan,
		history,
		owners,
		boundary,
		originals,
		authorization,
		managerFile,
		sequence: 61,
		trace: [],
		github: [],
		sends: [],
		pending: [],
		live: new Map(),
		events: [],
		management: [],
		positive: 0,
		negative: 0,
		configSha256: sha(JSON.stringify(config)),
	};
	const location = {
		host: hostname(),
		uid: process.getuid(),
		device,
		inode,
		directory,
	};
	function poolReceipt() {
		return {
			change,
			planSha256: hash(plan),
			scopeSha256: plan.cleanupSha256,
			subject: subjects.installer,
			comparisonSha256: boundary.proof.comparisonSha256,
			installation: control.installation,
			observedAt: Date.now(),
			expires: plan.expires,
			sourceSha256: sha("independent pool verification"),
		};
	}
	const cluster = await serve(kube, (req, body) => {
		const role = Object.keys(subjects).find(
			(r) => req.headers.authorization === "Bearer isolated-" + r,
		);
		assert(role);
		state.trace.push({ role, method: req.method, path: req.url, body });
		if (
			req.url === "/apis/authentication.k8s.io/v1/selfsubjectreviews" &&
			req.method === "POST"
		)
			return {
				status: 201,
				value: {
					...body,
					status: {
						userInfo: {
							username: state.wrongUser ? "other" : subjects[role],
							groups: state.wrongGroups
								? ["system:authenticated", "extra"]
								: groups[role],
						},
					},
				},
			};
		if (
			req.method === "GET" &&
			/^\/api\/v1\/namespaces\/[^/]+$/u.test(req.url)
		) {
			const name = req.url.split("/").at(-1);
			const metadata =
				name === "agent-infra"
					? boundary.target.metadata
					: { name, uid: name === "kube-system" ? "cluster" : "material" };
			return { value: { apiVersion: "v1", kind: "Namespace", metadata } };
		}
		return roleTransport(state, role, req, body);
	});
	const remote = await serve(gh, (req) => {
		assert.equal(req.headers.authorization, "Bearer isolated-repository");
		assert.equal(req.method, "GET");
		state.github.push(req.url);
		const reply = githubReply(
			req.url,
			boundary,
			boundary.proof.review.registry.runners,
		);
		if (!state.repositoryFault) return reply;
		return state.repositoryFault(req.url, structuredClone(reply));
	});
	t.after(() => {
		cluster.close();
		remote.close();
	});
	const ports = {
		"control.invalid": cluster.address().port,
		"api.github.com": remote.address().port,
	};
	function material(role, action) {
		const grant = approved(owners, role, action);
		Object.assign(grant, {
			sequence: state.sequence,
			target: { ...grant.target, caSha256: control.caSha256 },
			expires: plan.expires,
		});
		const access =
			role === "operator"
				? null
				: {
						role,
						ca: kube.cert,
						token: "isolated-" + role,
						tokenSha256: sha("isolated-" + role),
						notBefore: plan.notBefore,
						expires: plan.expires,
					};
		const repository =
			action !== "pool"
				? null
				: {
						ca: gh.cert,
						caSha256: sha(gh.cert),
						token: "isolated-repository",
						tokenSha256: sha("isolated-repository"),
						repositoryId: 1316991471,
						subject: reader,
						permissions: grants,
						notBefore: plan.notBefore,
						expires: plan.expires,
					};
		const hold =
			action === "prepare" || action === "create"
				? {
						sequence: state.sequence,
						change,
						location,
						action,
						slot: action === "prepare" ? null : state.next,
						owner: management.username,
						planSha256: hash(plan),
						from: plan.notBefore,
						through: plan.expires,
						exclusiveSha256: boundary.proof.review.exclusive.sourceSha256,
						leaseId: "83e02a92-b873-46fb-a707-c26a63c316f8",
						release: "after-durable-completion",
					}
				: null;
		const receipts = state.prepared
			? {
					observedAt: Date.now(),
					expires: plan.expires,
					events: state.events,
					next: state.next,
					unsettled: state.pending,
					proposalSha256: sha(state.proposal),
					planSha256: hash(plan),
					change,
				}
			: null;
		const records = {
			custodian: {
				history: JSON.stringify(history),
				barred: originals["initial-bar.json"],
			},
			installer: {
				cleanup: originals["initial-cleanup.json"],
				pool: state.pool ?? null,
				clean:
					role === "installer" && action === "readback" ? state.clean : null,
			},
			audit: {
				sequence: state.sequence,
				authorization,
				assignment: originals["cutover-8217912612.json"],
				current: originals["cutover-current.json"],
				oldPlan: state.prepared ? JSON.stringify(plan) : null,
				access,
				repository,
				stage: state.stage ?? "unstarted",
				pending: state.pending,
				receipts,
				hold,
				prepared: state.prepared ?? null,
			},
		};
		return { grant, records };
	}
	async function run(role, action, options = {}) {
		const { grant, records } = structuredClone(material(role, action));
		const prior = state.sends.length;
		options.edit?.(records, grant);
		const domain = await freeze(owners, grant, records);
		const manager =
			role === "operator" && action !== "prepare" ? managerFile : undefined;
		const result = await invoke(
			owners,
			grant,
			domain,
			{ action, slot: options.slot },
			{ ports, manager, kubectl: (event) => manage(state, event), ...options },
		);
		if (action === "pool" && result.code === 0) {
			assert.equal(state.github.filter((path) => path === "/user").length, 2);
			assert.equal(
				state.trace.filter(
					(event) => event.path === "/api/v1/namespaces/agent-infra",
				).length,
				1,
			);
			state.pool = poolReceipt();
		}
		if (action === "prepare" && result.code === 0) {
			state.proposal = readFileSync(
				join(directory, "pilot-initial.json"),
				"utf8",
			);
			state.items = JSON.parse(state.proposal).items;
			state.stage = "prepared";
			state.sequence++;
			state.prepared = {
				change,
				planSha256: hash(plan),
				proposalSha256: sha(state.proposal),
				location,
				leaseId: records.audit.hold.leaseId,
				completedAt: Date.now(),
				sourceSha256: sha("completed proposal"),
			};
			state.next = itemName(state.items[0]);
		}
		if (action === "create" && state.sends.length > prior) {
			const successor = state.items[state.events.length];
			state.next = successor ? itemName(successor) : null;
			state.sequence++;
			const lease = state.live.get("lease.pilot-deployment-execution");
			if (lease)
				state.clean = JSON.stringify({
					installation: control.installation,
					issuer: subjects.installer,
					cutoverSha256: plan.cleanupSha256,
					uid: lease.metadata.uid,
					resourceVersion: lease.metadata.resourceVersion,
					previousSha256: hash([]),
					observedAt: Date.now(),
					expires: plan.expires,
				});
		}
		return result;
	}
	return Object.assign(state, { run, material, poolReceipt });
}

export const itemName = (item) =>
	item.kind.toLowerCase() + "." + item.metadata.name;
const plural = (kind) =>
	kind.endsWith("Policy")
		? kind.toLowerCase().slice(0, -1) + "ies"
		: kind.toLowerCase() + "s";
const collection = (item) =>
	(item.apiVersion === "v1" ? "/api/v1" : "/apis/" + item.apiVersion) +
	(item.metadata.namespace ? "/namespaces/" + item.metadata.namespace : "") +
	"/" +
	plural(item.kind);

function manage(state, event) {
	const { args, input, configSha256, bin } = event;
	assert.equal(configSha256, state.configSha256);
	assert.equal(bin, realpathSync(state.plan.manager.binary));
	const [cmd, kind, name] = args;
	state.management.push(args);
	const output = (value) => ({ output: JSON.stringify(value) });
	if (cmd === "version")
		return output({ clientVersion: { gitVersion: "v1.33.4" } });
	if (cmd === "auth")
		return output({
			kind: "SelfSubjectReview",
			apiVersion: "authentication.k8s.io/v1",
			status: { userInfo: management },
		});
	if (cmd === "get") {
		if (kind === "namespace") {
			if (name === "agent-infra") return output(state.boundary.target);
			return output({
				metadata: {
					name,
					uid: {
						"kube-system": "cluster",
						"agent-infra-deployer": "material",
						"agent-infra-runners": "runner-space",
					}[name],
				},
			});
		}
		const object = state.live.get(kind + "." + name);
		return object ? output(object) : { output: "" };
	}
	assert.equal(cmd, "create");
	const body = JSON.parse(input);
	if (kind === "--raw") {
		assert.equal(
			name,
			"/apis/authorization.k8s.io/v1/selfsubjectaccessreviews",
		);
		return output({ ...body, status: { allowed: true } });
	}
	if (kind === "--dry-run=server") {
		if (
			body.metadata.annotations?.["agent-infra.agora.io/pilot-initial"] ===
			"invalid"
		) {
			state.negative++;
			return {
				error:
					"The " +
					plural(body.kind) +
					' "' +
					body.metadata.name +
					"\" is invalid: : ValidatingAdmissionPolicy 'pilot-initial-records' with binding 'pilot-initial-records' denied request: PILOT_INITIAL_CREATE_DENIED\n",
			};
		}
		state.positive++;
		return output(body);
	}
	assert.equal(kind, "-f");
	const key = itemName(body);
	assert.equal(key, state.next);
	assert.equal(state.live.has(key), false);
	state.sends.push(key);
	const object = structuredClone(body);
	const index = state.sends.length;
	Object.assign(object.metadata, {
		uid: "uid-" + index,
		resourceVersion: String(100 + index),
		generation: 1,
	});
	if (body.kind === "ValidatingAdmissionPolicy")
		object.status = { observedGeneration: 1, typeChecking: {} };
	state.live.set(key, object);
	state.events.push({
		auditId: "12345678-0000-4000-8000-" + String(index).padStart(12, "0"),
		createdAt: Date.now(),
		stage: "ResponseComplete",
		code: 201,
		verb: "create",
		dryRun: false,
		user: management,
		change,
		clusterUid: "cluster",
		namespaceUid:
			body.metadata.namespace === "agent-infra-runners"
				? "runner-space"
				: body.metadata.namespace
					? "material"
					: "",
		requestURI: collection(body),
		request: input,
		response: JSON.stringify(object),
	});
	return state.lose ? { error: "lost" } : output(object);
}

function roleTransport(state, role, req, body) {
	if (body) {
		assert.equal(req.method, "POST");
		assert.equal(
			req.url,
			"/apis/authorization.k8s.io/v1/selfsubjectaccessreviews",
		);
		const a = body.spec.resourceAttributes;
		if (state.reviewFailure && a.verb === "patch")
			return { status: 403, value: { message: "forbidden" } };
		const allowed =
			(a.resource === "secrets" &&
				!!a.name &&
				(a.verb === "get" || (role === "custodian" && a.verb === "update"))) ||
			(a.resource === "leases" && role === "installer" && a.verb === "update");
		return {
			status: 201,
			value: { ...body, status: { allowed, denied: !allowed } },
		};
	}
	assert.equal(req.method, "GET");
	const item = state.items.find(
		(item) => collection(item) + "/" + item.metadata.name === req.url,
	);
	assert.ok(item && (role === "installer" || item.kind === "Secret"));
	if (state.denySlot === itemName(item))
		return { status: 403, value: { message: "forbidden" } };
	return { value: state.live.get(itemName(item)) };
}
