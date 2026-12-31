import assert from "node:assert/strict";
import cp, { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	copyFileSync,
	globSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { oldBoundary } from "./pilot-cutover-fixture.mjs";
import {
	approved,
	freeze,
	independentOwners,
	invoke,
} from "./pilot-initial-external.mjs";
import {
	certificate,
	githubReply,
	grants,
	loopback,
	reader,
	repo,
	serve,
} from "./pilot-initial-network.mjs";

const entry = fileURLToPath(
	new URL("../../deploy/ack/runners/pilot-initial-run.ts", import.meta.url),
);
const change = "98765432-1234-4321-8123-abc123123123";
const hash = (raw) => createHash("sha256").update(raw).digest("hex");

test("direct initial: no independent evidence stops before any file or client", (t) => {
	const home = mkdtempSync(join(tmpdir(), "initial-empty-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	for (const action of [
		"pool",
		"prepare",
		"inspect",
		"create",
		"verify",
		"reconcile",
		"readback",
	]) {
		const args = [
			entry,
			action,
			change,
			...(action === "create"
				? ["validatingadmissionpolicy.pilot-initial-records"]
				: []),
		];
		const run = spawnSync(process.execPath, args, {
			cwd: home,
			env: { HOME: home },
			encoding: "utf8",
			timeout: 5000,
		});
		assert.equal(run.status, 1);
		assert.equal(run.stdout, "");
		assert.equal(run.stderr, "PILOT_INITIAL_AUTHORITY_UNAVAILABLE\n");
		assert.deepEqual(readdirSync(home), []);
	}
});

test("direct initial: bound TLS pool login uses the original bytes and only named reads", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "pool-transport-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const host = "control.invalid";
	const pair = certificate(home, host);
	const token = "test-installer";
	const trace = [];
	const groups = ["system:authenticated"];
	const api = await serve(pair, (req, body) => {
		trace.push([req.method, req.url]);
		assert.equal(req.headers.host, host);
		assert.equal(req.headers.authorization, "Bearer " + token);
		if (body) {
			assert.deepEqual(body, {
				apiVersion: "authentication.k8s.io/v1",
				kind: "SelfSubjectReview",
			});
			return {
				status: 201,
				value: {
					...body,
					status: { userInfo: { username: "executor", groups } },
				},
			};
		}
		const name = req.url.split("/").at(-1);
		return {
			value: {
				kind: "Namespace",
				apiVersion: "v1",
				metadata: { name, uid: name },
			},
		};
	});
	t.after(() => api.close());
	t.after(loopback({ [host]: api.address().port }));
	const { poolIdentity } = await import(
		"../../deploy/ack/runners/pilot-initial-https.ts"
	);
	const control = {
		server: "https://" + host,
		caSha256: hash(pair.cert),
		clusterUid: "kube-system",
		namespaceUid: "agent-infra-deployer",
		subjects: { installer: "executor" },
		groups: { installer: groups },
	};
	const source = {
		role: "installer",
		token,
		ca: pair.cert,
		tokenSha256: hash(token),
		notBefore: Date.now() - 1000,
		expires: Date.now() + 60000,
	};
	const target = await poolIdentity(control, source);
	assert.equal(target.metadata.name, "agent-infra");
	assert.deepEqual(trace, [
		["POST", "/apis/authentication.k8s.io/v1/selfsubjectreviews"],
		["GET", "/api/v1/namespaces/kube-system"],
		["GET", "/api/v1/namespaces/agent-infra-deployer"],
		["GET", "/api/v1/namespaces/agent-infra"],
	]);
	for (const invalid of [
		{ token: "changed" },
		{ ca: "changed" },
		{ role: "writer" },
	]) {
		await assert.rejects(poolIdentity(control, { ...source, ...invalid }));
	}
	assert.equal(trace.length, 4);
	const other = certificate(home, host);
	await assert.rejects(
		poolIdentity(
			{ ...control, caSha256: hash(other.cert) },
			{ ...source, ca: other.cert },
		),
	);
	assert.equal(trace.length, 4);
});

test("direct initial: full and per-object GitHub readbacks bind identity and both passes", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "pool-readback-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const pair = certificate(home, "api.github.com");
	const token = "synthetic-read-only";
	const authority = {
		token,
		tokenSha256: hash(token),
		ca: pair.cert,
		caSha256: hash(pair.cert),
		subject: reader,
		permissions: grants,
		repositoryId: 1316991471,
		notBefore: Date.now() - 5000,
		expires: Date.now() + 120000,
	};
	const boundary = oldBoundary(
		{ subjects: { installer: "executor" } },
		"prod",
		{ reviewed: true },
		() => {},
	);
	const runners = Array.from({ length: 101 }, (_, i) => ({
		id: 900 + i,
		name: "retained-" + i,
	}));
	const trace = new Map();
	let fault;
	const server = await serve(pair, (req) => {
		assert.equal(req.method, "GET");
		assert.equal(req.headers.authorization, "Bearer " + token);
		const url = req.url;
		const count = (trace.get(url) ?? 0) + 1;
		trace.set(url, count);
		const result = structuredClone(githubReply(url, boundary, runners));
		const value = result.value;
		if (fault === "partial" && value.runners?.length === 100)
			value.runners.pop();
		if (fault === "swap" && count === 2 && value.runners?.length === 1)
			value.runners[0].name = "swapped";
		if (fault === "detail" && count === 2 && url.includes("actions/jobs/"))
			value.steps[0].name = "other";
		if (fault === "user" && url === "/user") value.id++;
		if (fault === "duplicate" && value.runners?.length === 1)
			value.runners[0] = runners[0];
		if (fault === "404" && url.includes("actions/runners?"))
			return { status: 404, value: { message: "Not Found" } };
		return result;
	});
	t.after(() => server.close());
	t.after(loopback({ "api.github.com": server.address().port }));
	const { poolInventory } = await import(
		"../../deploy/ack/runners/pilot-initial-https.ts"
	);
	const read = () => poolInventory(authority, boundary.scope.attempts, runners);
	for (const permissions of [
		{ ...grants, contents: "read" },
		{ ...grants, actions: "write" },
		undefined,
	]) {
		await assert.rejects(
			poolInventory(
				{ ...authority, permissions },
				boundary.scope.attempts,
				runners,
			),
		);
	}
	assert.equal(trace.size, 0);
	await read();
	assert.ok([...trace.values()].every((n) => n === 2));
	assert.equal(
		trace.get("/repos/" + repo + "/actions/runners?per_page=100&page=2"),
		2,
	);
	for (const row of boundary.scope.attempts)
		for (const suffix of [
			"runs/" + row.run + "/attempts/" + row.attempt,
			"jobs/" + row.job,
			"runners/" + row.runnerId,
		])
			assert.equal(trace.get("/repos/" + repo + "/actions/" + suffix), 2);
	t.diagnostic(
		JSON.stringify({ twoPassQueries: trace.size * 2, runners: runners.length }),
	);
	for (fault of ["user", "partial", "duplicate", "detail", "swap", "404"]) {
		trace.clear();
		await assert.rejects(read(), fault);
	}
});

test("direct initial: an expected denial needs a real matching access review", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "role-transport-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const pair = certificate(home, "control.invalid");
	let mode;
	const requests = [];
	const groups = ["system:authenticated"];
	const config = {
		server: "https://control.invalid",
		caSha256: hash(pair.cert),
		clusterUid: "kube-system",
		namespaceUid: "agent-infra-deployer",
		subjects: {
			writer: "maintainer",
			installer: "executor",
			custodian: "reviewer",
			observer: "observer",
		},
		groups: { writer: groups },
	};
	const access = {
		role: "writer",
		token: "synthetic-writer",
		tokenSha256: hash("synthetic-writer"),
		ca: pair.cert,
		notBefore: Date.now() - 1000,
		expires: Date.now() + 60000,
	};
	const server = await serve(pair, (req, body) => {
		requests.push([req.url, structuredClone(body)]);
		if (req.method === "GET") {
			const name = req.url.split("/").at(-1);
			return {
				value: {
					kind: "Namespace",
					apiVersion: "v1",
					metadata: { name, uid: name },
				},
			};
		}
		if (body.kind === "SelfSubjectReview")
			return {
				status: 201,
				value: {
					...body,
					status: { userInfo: { username: "maintainer", groups } },
				},
			};
		const a = body.spec.resourceAttributes;
		if (a.verb === "get")
			return { status: 201, value: { ...body, status: { allowed: true } } };
		assert.equal(
			req.url,
			"/apis/authorization.k8s.io/v1/selfsubjectaccessreviews",
		);
		if (mode === "403") return { status: 403, value: { message: "denied" } };
		if (mode === "wrong-name") a.name = "changed";
		const status = { allowed: false };
		if (mode === "evaluation") status.evaluationError = "unknown";
		if (mode === "conditional") status.conditionalDecision = {};
		if (mode === "unknown") delete status.allowed;
		if (mode === "granted") status.allowed = true;
		return { status: 201, value: { ...body, status } };
	});
	t.after(() => server.close());
	t.after(loopback({ "control.invalid": server.address().port }));
	const { readInitialRole } = await import(
		"../../deploy/ack/runners/pilot-initial-https.ts"
	);
	for (mode of [
		"403",
		"wrong-name",
		"evaluation",
		"conditional",
		"unknown",
		"granted",
	]) {
		requests.length = 0;
		await assert.rejects(readInitialRole(config, access, {}));
		assert.equal(requests.length, 5, mode);
		assert.deepEqual(requests.at(-1)[1].spec, {
			resourceAttributes: {
				verb: "patch",
				resource: "secrets",
				namespace: "agent-infra-deployer",
				name: "pilot-version-approvals",
			},
		});
	}
});

test("direct initial: a forced authorization binds host, actor, program and purpose before a challenge", async (t) => {
	const owners = await independentOwners(t);
	const grant = approved(owners);
	const fixed = await owners.owners.authority.send({
		type: "bind",
		raw: grant,
	});
	let wire = fixed;
	const transport = t.mock.method(cp, "execFileSync", (bin, args, options) => {
		assert.equal(bin, "/usr/bin/osascript");
		assert.deepEqual(args.slice(0, 3), ["-l", "JavaScript", "-e"]);
		assert.ok(args[3].includes("CFPreferencesAppValueIsForced"));
		assert.equal(options.cwd, "/");
		return Buffer.from(wire);
	});
	syncBuiltinESMExports();
	t.after(() => {
		transport.mock.restore();
		syncBuiltinESMExports();
	});
	const { managedGrant } = await import(
		"../../deploy/ack/runners/pilot-initial-auth.ts"
	);
	assert.deepEqual(managedGrant({ action: "pool", change }), {
		grant,
		rawSha256: hash(fixed),
	});
	assert.throws(() => managedGrant({ action: "prepare", change }));
	assert.throws(() =>
		managedGrant({ action: "pool", change: change.replace("98", "38") }),
	);
	for (const mutation of [
		"pin",
		"trailing",
		"revoked",
		"sequence",
		"authorization",
	]) {
		const [a, b] = JSON.parse(fixed);
		const anchor = JSON.parse(a);
		const signed = JSON.parse(b);
		if (mutation === "pin") anchor.owner = owners.owners.other.pin;
		if (mutation === "revoked")
			anchor.revoked.push(grant.issuers.installer.certificateSha256);
		if (mutation === "sequence") anchor.sequence++;
		if (mutation === "authorization") {
			signed.body = JSON.stringify({ ...grant, uid: grant.uid + 1 });
			anchor.authorizationSha256 = hash(signed.body);
		}
		wire =
			JSON.stringify([JSON.stringify(anchor), JSON.stringify(signed)]) +
			"\n" +
			(mutation === "trailing" ? "extra" : "");
		assert.throws(() => managedGrant({ action: "pool", change }), mutation);
	}
});

const native = {
	skip:
		process.platform !== "darwin" ||
		process.arch !== "arm64" ||
		!process.getuid(),
};
test(
	"direct initial: an independent start rejects a jointly replaced certificate, key and signature",
	native,
	async (t) => {
		const env = await independentOwners(t);
		const grant = approved(env);
		const fixed = await freeze(env, grant, {
			audit: {},
			installer: {},
			custodian: {},
		});
		const result = await invoke(
			env,
			grant,
			fixed,
			{ action: "pool" },
			{ replace: "client" },
		);
		assert.equal(result.code, 1);
		assert.equal(result.stderr, "PILOT_INITIAL_AUTHORITY_UNAVAILABLE\n");
		assert.equal(result.requests.length, 1);
		assert.equal(result.requests[0].process, "client");
		assert.equal(
			result.queries.filter((row) => row.call === "managed").length,
			1,
		);
	},
);

test(
	"direct initial: CLI pool uses independent originals without a mounted control root",
	native,
	async (t) => {
		const { station } = await import("./pilot-initial-fixture.mjs");
		const f = await station(t);
		const result = await f.run("installer", "pool");
		assert.equal(result.stdout, "PILOT_SHARED_POOL_SETTLED\n", result.stderr);
		assert.equal(result.code, 0);
		assert.equal(result.requests.length, 2);
		assert.equal(new Set(result.requests.map((r) => r.nonce)).size, 2);
		assert.equal(f.trace.length, 4);
		assert.equal(f.github.filter((path) => path === "/user").length, 2);
		assert.deepEqual(readdirSync(f.directory), []);
		t.diagnostic(
			JSON.stringify({
				pool: f.trace.length,
				repository: f.github.length,
				sources: result.requests.length,
			}),
		);
	},
);

test(
	"direct initial: prepare independently authenticates in the offline process and writes once",
	native,
	async (t) => {
		const { station } = await import("./pilot-initial-fixture.mjs");
		const f = await station(t);
		assert.equal((await f.run("installer", "pool")).code, 0);
		const before = f.trace.length;
		const result = await f.run("operator", "prepare");
		assert.equal(result.stdout, "PILOT_INITIAL_PROPOSAL_ONLY\n", result.stderr);
		assert.equal(result.code, 0);
		assert.equal(f.trace.length, before);
		assert.deepEqual(
			result.requests.map((r) => [r.process, r.phase]),
			[
				["client", "open"],
				["offline", "open"],
				["offline", "seal"],
				["offline", "completed"],
			],
		);
		assert.equal(new Set(result.requests.map((r) => r.nonce)).size, 4);
		assert.deepEqual(
			new Set(
				result.queries
					.filter((row) => row.call === "managed")
					.map((row) => row.process),
			),
			new Set(["client", "offline"]),
		);
		const path = join(f.directory, "pilot-initial.json");
		assert.equal(statSync(path).mode & 0o777, 0o600);
		const original = readFileSync(path);
		assert.equal(JSON.parse(original).items.length, 17);
		assert.equal((await f.run("operator", "prepare")).code, 1);
		assert.deepEqual(readFileSync(path), original);
		t.diagnostic(
			JSON.stringify({
				prepareChallenges: result.requests.length,
				proposalBytes: original.length,
			}),
		);
	},
);

test(
	"direct initial: original management CLI reads the same proposal, intents and independent 201 audit",
	native,
	async (t) => {
		const { station, itemName } = await import("./pilot-initial-fixture.mjs");
		const f = await station(t);
		for (const [role, action] of [
			["installer", "pool"],
			["operator", "prepare"],
		])
			assert.equal((await f.run(role, action)).code, 0);
		const status = await f.run("operator", "inspect");
		assert.equal(
			status.stdout,
			"PILOT_INITIAL_NOT_INSTALLED_NEXT " + f.next + "\n",
			status.stderr,
		);
		const slot = itemName(f.items[0]);
		const created = await f.run("operator", "create", { slot });
		assert.equal(
			created.stdout,
			"PILOT_INITIAL_AWAITING_ORIGINAL\n",
			created.stderr,
		);
		assert.deepEqual(f.sends, [slot]);
		const posted = await f.run("operator", "reconcile");
		assert.equal(
			posted.stdout,
			"PILOT_INITIAL_PARTIAL_NEXT " + f.next + "\n",
			posted.stderr,
		);
		for (const edit of [
			(r) => {
				r.audit.receipts.events[0].code = 200;
			},
			(r) => {
				r.audit.receipts.events[0].dryRun = true;
			},
			(r) => {
				r.audit.receipts.events[0].requestURI += "?dryRun=All";
			},
			(r) => {
				r.audit.receipts.events[0].requestURI +=
					"?fieldManager=kubectl&%44ryRun=All";
			},
			(r) => {
				r.audit.receipts.events[0].request = "{}";
			},
			(r) => {
				r.audit.receipts.events = [];
			},
		]) {
			const stopped = await f.run("operator", "create", { slot: f.next, edit });
			assert.equal(stopped.code, 1);
			assert.deepEqual(f.sends, [slot]);
		}
	},
);

test(
	"direct initial: 17 original serial requests and three independently authorized CLI readbacks",
	native,
	async (t) => {
		const { station, itemName } = await import("./pilot-initial-fixture.mjs");
		const f = await station(t);
		const originalPlan = JSON.stringify(f.plan);
		const issue = async (role, action, expected, options) => {
			const reply = await f.run(role, action, options);
			assert.equal(reply.code, 0, role + " " + action + " " + reply.stderr);
			assert.equal(reply.stdout, expected + "\n");
			assert.equal(reply.stderr, "");
			return reply;
		};
		await issue("installer", "pool", "PILOT_SHARED_POOL_SETTLED");
		await issue("operator", "prepare", "PILOT_INITIAL_PROPOSAL_ONLY");
		const ids = f.items.map(itemName);
		const roles = ["custodian", "installer", "writer", "observer"];
		assert.deepEqual(ids, [
			"validatingadmissionpolicy.pilot-initial-records",
			"validatingadmissionpolicybinding.pilot-initial-records",
			"secret.pilot-installation-witness",
			"secret.pilot-version-approvals",
			"lease.pilot-deployment-execution",
			"serviceaccount.pilot-execution-observer",
			"serviceaccount.pilot-dispatch-bridge",
			"validatingadmissionpolicy.pilot-client-request",
			"validatingadmissionpolicybinding.pilot-client-request",
			...roles.map((role) => "role.pilot-control-" + role),
			...roles.map((role) => "rolebinding.pilot-control-" + role),
		]);
		await issue(
			"operator",
			"inspect",
			"PILOT_INITIAL_NOT_INSTALLED_NEXT " + ids[0],
		);
		for (const [i, slot] of ids.entries()) {
			const result = await issue(
				"operator",
				"create",
				"PILOT_INITIAL_AWAITING_ORIGINAL",
				{ slot },
			);
			assert.deepEqual(
				result.requests.map((r) => r.phase),
				["open", "seal", "send", "completed"],
			);
			const event = f.events[i];
			assert.equal(event.request, JSON.stringify(f.items[i]));
			const { uid, resourceVersion } = JSON.parse(event.response).metadata;
			const prefix = join(f.directory, "initial-" + slot);
			assert.equal(
				readFileSync(prefix + ".intent", "utf8"),
				JSON.stringify({
					change,
					planSha256: hash(originalPlan),
					proposalSha256: hash(f.proposal),
					slot,
					body: hash(event.request),
				}),
			);
			assert.equal(
				readFileSync(prefix + ".created", "utf8"),
				JSON.stringify({ uid, resourceVersion }),
			);
			if (i < 16)
				await issue(
					"operator",
					"inspect",
					"PILOT_INITIAL_PARTIAL_NEXT " + ids[i + 1],
				);
		}
		await issue("operator", "verify", "PILOT_INITIAL_RECORDS_CONFIRMED");
		await issue("operator", "reconcile", "PILOT_INITIAL_RECORDS_CONFIRMED");
		assert.equal(
			f.proposal,
			JSON.stringify({
				apiVersion: "v1",
				kind: "List",
				items: f.events.map((e) => JSON.parse(e.request)),
			}),
		);
		assert.equal(
			readFileSync(join(f.directory, "pilot-initial.json"), "utf8"),
			f.proposal,
		);
		assert.deepEqual(f.sends, ids);
		assert.equal(f.positive, 17);
		assert.equal(f.negative, 13);
		const counts = {};
		for (const role of ["custodian", "writer", "installer"]) {
			const start = f.trace.length;
			await issue(role, "readback", "PILOT_INITIAL_ROLE_VERIFIED");
			const calls = f.trace.slice(start);
			assert(calls.every((row) => row.role === role));
			const reviews = calls.filter(
				(row) => row.body?.kind === "SelfSubjectAccessReview",
			);
			const objects = calls.filter(
				(row) =>
					row.method === "GET" &&
					!/^\/api\/v1\/namespaces\/[^/]+$/u.test(row.path),
			);
			const distinct = new Set(objects.map((row) => row.path));
			counts[role] = {
				reviews: reviews.length,
				reads: objects.length,
				distinct: distinct.size,
			};
			assert.equal(reviews.length, role === "installer" ? 18 : 20);
			assert.equal(distinct.size, role === "installer" ? 17 : 2);
			assert(
				calls
					.filter((row) => row.method === "POST")
					.every((row) =>
						["SelfSubjectReview", "SelfSubjectAccessReview"].includes(
							row.body.kind,
						),
					),
			);
		}
		assert.equal(f.github.length, 40);
		assert.equal(f.events.length, 17);
		for (const [role, opts] of [
			[
				"writer",
				{
					edit: (r) => {
						r.audit.receipts.events.pop();
					},
				},
			],
			[
				"custodian",
				{
					edit: (r) => {
						r.audit.access.role = "writer";
					},
				},
			],
			[
				"installer",
				{
					edit: (r) => {
						r.installer.clean = null;
					},
				},
			],
			[
				"installer",
				{
					edit: (r) => {
						r.installer.clean = "{}";
					},
				},
			],
			[
				"writer",
				{
					edit: (r) => {
						r.audit.repository = { token: "unapproved" };
					},
				},
			],
			[
				"custodian",
				{
					edit: (r) => {
						r.installer.clean = JSON.stringify({ unapproved: true });
					},
				},
			],
		]) {
			const result = await f.run(role, "readback", opts);
			assert.equal(result.code, 1, role + " " + result.stdout);
		}
		f.denySlot = ids[16];
		assert.equal((await f.run("installer", "readback")).code, 1);
		f.denySlot = undefined;
		f.reviewFailure = true;
		assert.equal((await f.run("custodian", "readback")).code, 1);
		f.reviewFailure = false;
		assert.deepEqual(f.sends, ids);
		t.diagnostic(
			JSON.stringify({
				positive: f.positive,
				negative: f.negative,
				attempts: f.sends.length,
				receiptEvents: f.events.length,
				resent: f.sends.length - new Set(f.sends).size,
				github: f.github.length,
				counts,
				originalPlan: hash(originalPlan),
				proposal: hash(f.proposal),
			}),
		);
	},
);

test(
	"direct initial: identical independent starting record, joint key replacement denied at both consumers",
	native,
	async (t) => {
		const { station } = await import("./pilot-initial-fixture.mjs");
		const f = await station(t);
		assert.equal((await f.run("installer", "pool")).code, 0);
		const { grant, records } = f.material("operator", "prepare");
		const fixed = await freeze(f.owners, grant, records);
		const fingerprint = hash(fixed);
		const attempts = [];
		for (const replace of ["client", "offline"]) {
			const result = await invoke(
				f.owners,
				grant,
				fixed,
				{ action: "prepare" },
				{ replace },
			);
			assert.equal(result.code, 1);
			assert.equal(result.stderr, "PILOT_INITIAL_AUTHORITY_UNAVAILABLE\n");
			assert.equal(result.requests.at(-1).process, replace);
			assert.ok(result.queries.some((row) => row.process === replace));
			assert.deepEqual(readdirSync(f.directory), []);
			attempts.push(result.requests.map((r) => r.process));
			const missing = await invoke(
				f.owners,
				grant,
				fixed,
				{ action: "prepare" },
				{ unmanaged: replace },
			);
			assert.equal(missing.code, 1);
			assert(!missing.requests.some((r) => r.process === replace));
			assert.deepEqual(readdirSync(f.directory), []);
		}
		const actual = await invoke(f.owners, grant, fixed, { action: "prepare" });
		assert.equal(actual.code, 0, actual.stderr);
		assert(actual.requests.every((r) => r.grantSha256 === fingerprint));
		assert.equal(hash(fixed), fingerprint);
		assert.equal(f.sends.length, 0);
		t.diagnostic(
			JSON.stringify({
				fixed: fingerprint,
				denied: attempts,
				admitted: actual.requests.map((r) => r.process),
			}),
		);
	},
);

test(
	"direct initial: neither old bytes nor matching snapshots authorize an offline write",
	native,
	async (t) => {
		const { station } = await import("./pilot-initial-fixture.mjs");
		const f = await station(t);
		assert.equal((await f.run("installer", "pool")).code, 0);
		const cases = {
			"no inventory": {
				edit: (r) => {
					delete r.custodian.history;
				},
			},
			"no bar": {
				edit: (r) => {
					delete r.custodian.barred;
				},
			},
			unsettled: {
				edit: (r) => {
					r.audit.pending = ["earlier"];
				},
			},
			"no original assignment": {
				edit: (r) => {
					delete r.audit.assignment;
				},
			},
			"no pool": {
				edit: (r) => {
					r.installer.pool = null;
				},
			},
			"replacement directory": {
				edit: (r) => {
					r.audit.authorization.inode++;
				},
			},
			"other change": {
				edit: (r) => {
					r.audit.authorization.change = "88765432-1234-4321-8123-abc123123123";
				},
			},
			"other host": {
				edit: (_, g) => {
					g.host = "unapproved.invalid";
				},
			},
			"wrong actor": {
				edit: (_, g) => {
					g.actor = "wrong";
				},
			},
			"changed code": {
				edit: (_, g) => {
					g.codeSha256 = hash("different release");
				},
			},
			expired: {
				edit: (_, g) => {
					g.expires = Date.now() - 1;
				},
			},
			"no exclusive coverage": {
				edit: (r) => {
					r.audit.hold = null;
				},
			},
			"short coverage": {
				edit: (r) => {
					r.audit.hold.through = Date.now() + 1000;
				},
			},
			releasable: {
				edit: (r) => {
					r.audit.hold.release = "on-request";
				},
			},
			"rollback between checks": { aba: "seal" },
			"revoked after last challenge": { revoke: "seal" },
			truncated: { truncate: "seal" },
			extra: { extra: "seal" },
			"short frame": { lengthMismatch: "seal" },
			"trailing frame": { trailingFrame: "seal" },
			"handoff interrupted": { interrupt: "seal" },
			replay: { replay: "seal" },
		};
		for (const [name, opts] of Object.entries(cases)) {
			const result = await f.run("operator", "prepare", opts);
			assert.equal(result.code, 1, name);
			assert.equal(result.stdout, "", name);
			assert.deepEqual(readdirSync(f.directory), [], name);
			if (Object.values(opts).includes("seal")) {
				assert.deepEqual(
					result.requests.map((r) => r.phase),
					["open", "open", "seal"],
					name,
				);
			}
		}
		const { grant, records } = f.material("operator", "prepare");
		const fixed = await freeze(f.owners, grant, records);
		const older = structuredClone(records);
		older.audit.sequence--;
		older.audit.authorization.notBefore--;
		for (const role of ["custodian", "installer", "audit"])
			await f.owners.owners[role].send({
				type: "bind",
				raw: JSON.stringify(older[role]),
			});
		const rollback = await invoke(f.owners, grant, fixed, {
			action: "prepare",
		});
		assert.equal(rollback.code, 1);
		assert.equal(rollback.requests.length, 1);
		assert.deepEqual(readdirSync(f.directory), []);
		assert.equal(f.sends.length, 0);
		assert.equal(
			(await f.run("operator", "prepare")).code,
			0,
			"the unchanged control must still succeed",
		);
		t.diagnostic(
			JSON.stringify({
				prewrite: Object.keys(cases).length + 1,
				writes: 0,
				sends: 0,
			}),
		);
	},
);

test(
	"direct initial: lost durable-close evidence is unknown and never recreates or releases",
	native,
	async (t) => {
		const { station } = await import("./pilot-initial-fixture.mjs");
		const f = await station(t);
		assert.equal((await f.run("installer", "pool")).code, 0);
		const result = await f.run("operator", "prepare", {
			interrupt: "completed",
		});
		assert.equal(result.stderr, "PILOT_INITIAL_PROPOSAL_UNKNOWN\n");
		const path = join(f.directory, "pilot-initial.json");
		const inode = statSync(path).ino;
		const body = readFileSync(path);
		assert.equal((await f.run("operator", "prepare")).code, 1);
		assert.equal((await f.run("operator", "inspect")).code, 1);
		assert.equal(statSync(path).ino, inode);
		assert.deepEqual(readFileSync(path), body);
		assert.equal(f.sends.length, 0);
	},
);

for (const when of ["seal", "send", "lost"]) {
	test(
		"direct initial: preserve single intent and zero resend at " + when,
		native,
		async (t) => {
			const { station } = await import("./pilot-initial-fixture.mjs");
			const f = await station(t);
			assert.equal((await f.run("installer", "pool")).code, 0);
			assert.equal((await f.run("operator", "prepare")).code, 0);
			const slot = f.next;
			f.lose = when === "lost";
			const reply = await f.run("operator", "create", { slot, revoke: when });
			assert.equal(reply.code, 1);
			const intents = () =>
				readdirSync(f.directory).filter((n) => n.endsWith(".intent"));
			const expected = Number(when !== "seal");
			assert.equal(intents().length, expected);
			if (expected) {
				assert.equal(reply.stderr, "PILOT_INITIAL_RESULT_UNKNOWN\n");
				const evidence = f.events.splice(0);
				f.pending = [slot];
				f.next = null;
				assert.equal((await f.run("operator", "create", { slot })).code, 1);
				assert.equal((await f.run("operator", "reconcile")).code, 1);
				if (evidence.length) {
					f.pending = [];
					f.events.push(...evidence);
					f.next = "validatingadmissionpolicybinding.pilot-initial-records";
					assert.equal((await f.run("operator", "reconcile")).code, 0);
					assert.equal((await f.run("operator", "create", { slot })).code, 1);
				}
				assert.equal(intents().length, 1);
			}
			assert.equal(f.sends.length, Number(f.lose));
			t.diagnostic(
				JSON.stringify({
					when,
					intents: intents().length,
					sends: f.sends.length,
					resent: 0,
				}),
			);
		},
	);
}

test(
	"direct initial: signed routing, source and role errors stop before a disallowed query",
	native,
	async (t) => {
		const { station } = await import("./pilot-initial-fixture.mjs");
		const f = await station(t);
		const cases = {
			"unselected transport": (_, g) => {
				g.route = "try-https";
			},
			"old client eligibility unproved": (_, g) => {
				delete g.unavailable;
			},
			"changed Node": (_, g) => {
				g.nodeSha256 = hash("other");
			},
			"unexpected role": (_, g) => {
				g.role = "custodian";
			},
			"other reader": (_, g) => {
				g.uid++;
			},
			"wrong issue purpose": (_, g) => {
				g.purpose = "other";
			},
			"source timestamp": (r) => {
				r.audit.access.expires = 1;
			},
			"changed token": (r) => {
				r.audit.access.token = "replaced";
			},
			"wrong CA": (r) => {
				r.audit.access.ca = "other";
			},
			"wrong endpoint": (_, g) => {
				g.target.server = "https://other.invalid";
			},
			"missing authorization": (r) => {
				delete r.audit.authorization;
			},
			"old history": (r) => {
				r.custodian.history = "{}";
			},
			"other installation": (_, g) => {
				g.target.installation = "other";
			},
			"old observation": (r) => {
				r.audit.current = "{}";
			},
			"credential attachment": (r) => {
				r.audit.access.plugin = "injected";
			},
			"role carries unrelated credential": (r) => {
				r.audit.extraCredential = "unexpected";
			},
		};
		for (const [name, edit] of Object.entries(cases)) {
			const result = await f.run("installer", "pool", { edit });
			assert.equal(result.code, 1, name);
			assert.equal(f.trace.length, 0, name);
			assert.equal(f.github.length, 0, name);
		}
		for (const edit of [
			(r) => {
				r.audit.repository.permissions.actions = "write";
			},
			(r) => {
				delete r.audit.repository.permissions;
			},
			(r) => {
				r.audit.repository.caSha256 = hash("other");
			},
			(r) => {
				r.audit.repository.token = "changed";
			},
		]) {
			assert.equal((await f.run("installer", "pool", { edit })).code, 1);
			assert.equal(f.github.length, 0);
		}
		assert.equal(f.sends.length, 0);
		for (const field of ["wrongUser", "wrongGroups"]) {
			f[field] = true;
			const before = f.trace.length;
			assert.equal((await f.run("installer", "pool")).code, 1);
			assert.equal(f.trace.length, before + 1);
			assert.equal(f.github.length, 0);
			f[field] = false;
		}
		t.diagnostic(
			JSON.stringify({
				beforeCluster: Object.keys(cases).length,
				beforeRepository: 4,
			}),
		);
	},
);

test(
	"direct initial: a change to measured source bytes stops the selected process before its first challenge",
	native,
	async (t) => {
		const { station } = await import("./pilot-initial-fixture.mjs");
		const f = await station(t);
		assert.equal((await f.run("installer", "pool")).code, 0);
		const { grant, records } = f.material("operator", "prepare");
		const fixed = await freeze(f.owners, grant, records);
		// Private copy of public source only. No worktree, home image, source
		// replacement hook, copied dependencies or alternate deployment selector.
		const root = fileURLToPath(new URL("../../", import.meta.url));
		const snapshot = mkdtempSync(join(root, ".tmp-6210-measure-"));
		t.after(() => rmSync(snapshot, { recursive: true, force: true }));
		for (const rel of globSync(
			[
				"deploy/ack/**/*.{ts,mjs}",
				"deploy/release/**/*.{ts,mjs}",
				"packages/contracts/src/**/*.ts",
				"packages/image-registry/src/**/*.ts",
				"package.json",
				"pnpm-lock.yaml",
				"tests/support/pilot-initial-{external,transport,network}.mjs",
			],
			{ cwd: root },
		)) {
			mkdirSync(dirname(join(snapshot, rel)), { recursive: true });
			copyFileSync(join(root, rel), join(snapshot, rel));
		}
		const copy = await import(
			pathToFileURL(join(snapshot, "tests/support/pilot-initial-external.mjs"))
				.href
		);
		assert.equal(copy.measuredProgram(), grant.codeSha256);
		const file = join(snapshot, "deploy/ack/runners/pilot-initial-https.ts");
		const original = readFileSync(file);
		for (const processName of ["client", "offline"]) {
			const result = await copy.invoke(
				f.owners,
				grant,
				fixed,
				{ action: "prepare" },
				{
					onStart: (who) => {
						if (who === processName) appendFileSync(file, "\n// replaced\n");
					},
				},
			);
			assert.equal(result.code, 1);
			assert.ok(result.queries.some((q) => q.process === processName));
			assert(!result.requests.some((q) => q.process === processName));
			assert.deepEqual(readdirSync(f.directory), []);
			writeFileSync(file, original);
		}
		assert.equal(
			(await copy.invoke(f.owners, grant, fixed, { action: "prepare" })).code,
			0,
		);
	},
);

test(
	"direct initial: after the seal challenge a different directory or prior intent still prevents preparation",
	native,
	async (t) => {
		const { station } = await import("./pilot-initial-fixture.mjs");
		const f = await station(t);
		assert.equal((await f.run("installer", "pool")).code, 0);
		for (const kind of ["directory", "intent"]) {
			const old = f.directory + ".old";
			let changed = false;
			const result = await f.run("operator", "prepare", {
				observe: (request) => {
					if (request.phase !== "seal") return;
					changed = true;
					if (kind === "directory") {
						renameSync(f.directory, old);
						mkdirSync(f.directory, { mode: 0o700 });
					} else
						writeFileSync(join(f.directory, "initial-prior.intent"), "prior", {
							mode: 0o600,
							flag: "wx",
						});
				},
			});
			assert.ok(changed);
			assert.equal(result.code, 1);
			assert(!readdirSync(f.directory).includes("pilot-initial.json"));
			if (kind === "directory") {
				assert.deepEqual(readdirSync(old), []);
				rmSync(f.directory, { recursive: true });
				renameSync(old, f.directory);
			}
		}
		assert.equal(f.sends.length, 0);
	},
);

test(
	"direct initial: a sealed intent cannot be exchanged on the last challenge",
	native,
	async (t) => {
		const { station } = await import("./pilot-initial-fixture.mjs");
		const f = await station(t);
		assert.equal((await f.run("installer", "pool")).code, 0);
		assert.equal((await f.run("operator", "prepare")).code, 0);
		const slot = f.next;
		const intent = join(f.directory, "initial-" + slot + ".intent");
		let replaced = false;
		const result = await f.run("operator", "create", {
			slot,
			observe: (request) => {
				if (request.phase !== "send") return;
				const bytes = readFileSync(intent);
				renameSync(intent, intent + ".retained");
				writeFileSync(intent, bytes, { mode: 0o600, flag: "wx" });
				replaced = true;
			},
		});
		assert.ok(replaced);
		assert.equal(result.stderr, "PILOT_INITIAL_RESULT_UNKNOWN\n");
		assert.equal(f.sends.length, 0);
		assert.equal((await f.run("operator", "create", { slot })).code, 1);
		assert.equal(f.sends.length, 0);
	},
);

test(
	"direct initial: an earlier pool deadline expiring during the last independent exchange blocks the send",
	native,
	async (t) => {
		const { station } = await import("./pilot-initial-fixture.mjs");
		const f = await station(t);
		assert.equal((await f.run("installer", "pool")).code, 0);
		assert.equal((await f.run("operator", "prepare")).code, 0);
		const deadline = Date.now() + 2400;
		let delayed = false;
		const result = await f.run("operator", "create", {
			slot: f.next,
			edit: (records) => {
				records.installer.pool.expires = deadline;
			},
			observe: (request) => {
				if (request.phase === "send") {
					delayed = true;
					Atomics.wait(
						new Int32Array(new SharedArrayBuffer(4)),
						0,
						0,
						Math.max(deadline - Date.now() + 20, 0),
					);
				}
			},
		});
		assert.ok(delayed);
		assert.equal(result.stderr, "PILOT_INITIAL_RESULT_UNKNOWN\n");
		assert.equal(f.sends.length, 0);
		assert.equal(
			readdirSync(f.directory).filter((n) => n.endsWith(".intent")).length,
			1,
		);
	},
);

test(
	"direct initial: CLI rejects changed second-page or job facts even at constant totals",
	native,
	async (t) => {
		const { station } = await import("./pilot-initial-fixture.mjs");
		const f = await station(t, 101);
		for (const kind of [
			"changed-page",
			"removed-row",
			"wrong-step",
			"changed-registration",
			"unproven-404",
			"redirect",
		]) {
			let pass = 0;
			let changed = false;
			f.repositoryFault = (path, reply) => {
				if (path === "/user") pass++;
				if (pass !== 2 || changed) return reply;
				if (kind === "wrong-step" && reply.value.jobs) {
					reply.value.jobs[0].steps[0].number++;
				} else if (kind === "changed-page" && path.endsWith("&page=2")) {
					reply.value.runners[0].name = "different";
				} else if (kind === "removed-row" && reply.value.runners) {
					reply.value.runners.pop();
				} else if (
					kind === "changed-registration" &&
					path.endsWith("/runners/900")
				) {
					reply.value.name = "wrong";
				} else if (
					kind === "unproven-404" &&
					path.includes("actions/runners?")
				) {
					reply.status = 404;
				} else if (kind === "redirect" && path.endsWith("/runners/6582")) {
					reply.status = 302;
				} else return reply;
				changed = true;
				return reply;
			};
			const result = await f.run("installer", "pool");
			assert.ok(changed, kind);
			assert.equal(result.stderr, "PILOT_INITIAL_QUERY_UNCONFIRMED\n");
			assert.deepEqual(readdirSync(f.directory), []);
		}
		assert.equal(f.pool, undefined);
		assert.equal(f.sends.length, 0);
	},
);

test(
	"direct initial: a conflicting intent during the final readback keeps the durable proposal unknown",
	native,
	async (t) => {
		const { station } = await import("./pilot-initial-fixture.mjs");
		const f = await station(t);
		assert.equal((await f.run("installer", "pool")).code, 0);
		const result = await f.run("operator", "prepare", {
			observe: (request) => {
				if (request.phase === "completed")
					writeFileSync(join(f.directory, "initial-conflict.intent"), "other", {
						mode: 0o600,
						flag: "wx",
					});
			},
		});
		assert.equal(result.stderr, "PILOT_INITIAL_PROPOSAL_UNKNOWN\n");
		assert.ok(statSync(join(f.directory, "pilot-initial.json")).isFile());
		assert.equal(f.sends.length, 0);
	},
);
