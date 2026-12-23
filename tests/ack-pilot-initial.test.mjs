import assert from "node:assert/strict";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { mount } from "./support/pilot-control-boundary.mjs";
import { fixture } from "./support/pilot-control-fixture.mjs";
import {
	privateScope,
	fixture as tree,
} from "./support/pilot-version-fixture.mjs";

const { initialControl } = await import(
	"../deploy/ack/runners/pilot-initial.ts"
);
const { pilotDigest } = await import("../deploy/ack/pilot-version.ts");
const { approvalName, journalName } = await import(
	"../deploy/ack/runners/pilot-control.ts"
);
const { pilotRegistration } = await import(
	"../deploy/ack/runners/pilot-registration.ts"
);
const { measure } = await import("../deploy/ack/runners/pilot-measure.ts");
const { custody } = await import("../deploy/ack/runners/pilot-custody.ts");
const digest = (value) => pilotDigest(JSON.stringify(value));
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const encoded = (value) =>
	Buffer.from(JSON.stringify(value)).toString("base64");

import {
	barred,
	change as initialChange,
	management,
	oldBoundary,
	originFor,
} from "./support/pilot-cutover-fixture.mjs";

const { installInitial } = await import(
	"../deploy/ack/runners/pilot-initial-install.ts"
);
const { initialMaterial } = await import(
	"../deploy/ack/runners/pilot-initial.ts"
);
const { slot, namespace, names } = await import(
	"../deploy/ack/runners/pilot-initial-records.ts"
);

test("two independent measurements start with the reserved inventory, no application or expected H/D, and cannot authorize their own output", (t) => {
	const { state, objects, control, approval, journal } = fixture(t);
	const source = tree(t);
	rmSync(source.app, { recursive: true });
	const { sha256, scopeSha256, ...plan } = source.plan;
	const { operation, binding } = plan;
	binding.version = "pv1-" + "9".repeat(32);
	const version = binding.version;
	const expected = pilotDigest(source.reference());
	control.namespaceUid = plan.namespaceUid;
	control.installation = binding.installationId;
	control.subjects.writer = plan.installer;
	mount("control.json", control);
	const common = {
		namespaceUid: control.namespaceUid,
		installation: control.installation,
	};
	objects[approvalName].metadata.namespace = "agent-infra-deployer";
	const inventory = digest(plan);
	const permissions = ["writer", "custodian"].map((role) => ({
		action: "calculate",
		role,
		records: { inventory },
	}));
	permissions.push(
		...["migrate", "reserved", "status"].map((action) => ({
			action,
			role: "writer",
			records: {},
		})),
	);
	const candidate = {
		version,
		operation,
		state: "reserved",
		notBefore: plan.notBefore,
		expires: plan.expires,
		permissions,
	};
	const reserved = { ...approval, ...common, approvals: [candidate] };
	objects[approvalName].data.record = encoded(reserved);
	const origin = originFor(control, oldBoundary(control), {
		sequence: journal.sequence,
		sha256: journal.sha256,
	});
	mount("control.json", control);
	const history = { ...journal, ...common, origin };
	objects[journalName].data.record = encoded(history);
	const root = join(process.env.HOME, "history");
	mkdirSync(root, { mode: 0o700 });
	mkdirSync(join(root, operation), { mode: 0o700 });
	const witness = () => ({
		sequence: history.sequence,
		sha256: history.sha256,
	});
	const ledger = pilotRegistration(root, version, operation, witness);
	state.role = "writer";
	ledger.migrate(history.events.map((s) => JSON.parse(s).event));
	assert.throws(() => ledger.migrate([]));
	ledger.reserve();
	const request = { plan, root: source.root, directory: process.env.HOME };
	mount(operation + ".inventory.json", request);
	assert.throws(() => measure(operation));
	const row = readFileSync(
		join(root, "pilot-history-000000000003.json"),
		"utf8",
	);
	history.events.push(row);
	history.sequence++;
	history.sha256 = pilotDigest(row);
	objects[journalName].data.record = encoded(history);
	const before = readdirSync(process.env.HOME);
	for (const modified of [
		{ ...plan, sha256, scopeSha256 },
		{ ...plan, files: plan.files.slice(1) },
		{ ...plan, helmMain: "a".repeat(40) },
	]) {
		mount(operation + ".inventory.json", { ...request, plan: modified });
		assert.throws(() => measure(operation));
	}
	mount(operation + ".inventory.json", request);
	state.role = "installer";
	assert.throws(() => measure(operation));
	assert.deepEqual(readdirSync(process.env.HOME), before);
	const proofs = {};
	for (const role of ["writer", "custodian"]) {
		state.role = role;
		measure(operation);
		assert.throws(() => measure(operation));
		const name = `${operation}.${role}.measured.json`;
		const file = join(process.env.HOME, name);
		const proof = read(file);
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.equal(proof.sha256, expected);
		assert.equal(
			proof.scopeSha256,
			privateScope({ ...plan, sha256: expected }),
		);
		assert.equal(proof.subject, control.subjects[role]);
		assert.doesNotMatch(
			JSON.stringify(proof),
			/fixture\.invalid|synthetic-private|material\/|\.secrets/,
		);
		proofs[role] = proof;
		mount(name, proof);
	}
	assert.equal(state.attempts, 0);
	const { subject, ...left } = proofs.writer;
	assert.deepEqual(
		{ ...left, subject: control.subjects.custodian },
		proofs.custodian,
	);
	const { planSha256, prefixSha256 } = left;
	const approved = {
		...candidate,
		state: "approved",
		permissions: [],
		content: {
			sha256: expected,
			scopeSha256: left.scopeSha256,
			installer: plan.installer,
			scope: { sourceSha: "a".repeat(40) },
			planSha256,
			prefixSha256,
		},
	};
	const change = "99999999-0000-4000-8000-000000000002";
	const proposal = {
		operation,
		change,
		kind: "approve",
		approval: approved,
		installation: control.installation,
		uid: control.approvalUid,
		resourceVersion: "10",
		previousSha256: digest(reserved),
		nextSha256: digest({ ...reserved, approvals: [approved] }),
		notBefore: plan.notBefore,
		expires: plan.expires,
	};
	mount(change + ".change.json", proposal);
	custody("check", change);
	assert.equal(state.attempts, 0);
	mount(operation + ".custodian.measured.json", {
		...proofs.custodian,
		scopeSha256: "f".repeat(64),
	});
	assert.throws(() => custody("apply", change));
	assert.equal(state.attempts, 0);
});

function setup(t, legacy = false, source = undefined) {
	const f = fixture(t);
	const { control, state, objects, journal } = f;
	if (source) {
		control.installation = source.binding.installationId;
		control.namespaceUid = source.plan.namespaceUid;
		control.subjects.writer = source.plan.installer;
		f.boundary = oldBoundary(control);
	}
	const { boundary } = f;
	const directory = process.env.HOME;
	control.subjects.observer =
		"system:serviceaccount:agent-infra-runners:pilot-execution-observer";
	const origin = originFor(control, boundary, legacy ? f.tip : undefined);
	const history = {
		installation: control.installation,
		namespaceUid: control.namespaceUid,
		clusterUid: control.clusterUid,
		custodian: control.subjects.custodian,
		origin,
		events: legacy ? journal.events : [],
		sequence: origin.count,
		sha256: control.initialTip.sha256,
	};
	const { approvalUid, journalUid, ...principals } = control;
	const plan = {
		control: principals,
		operator: management,
		change: initialChange,
		runnerUid: "runner-space",
		directory,
		notBefore: Date.now() - 60000,
		expires: Date.now() + 300000,
		historySha256: digest(history),
		cleanupSha256: digest(boundary.scope),
	};
	const files = () => {
		mount("initial-history.json", history);
		mount("initial.json", plan);
	};
	files();
	mount("control.json", {});
	const api = { json: (path) => boundary.api(path) };
	const items = new Map();
	const attempts = [];
	let late;
	const log = { mode: "", uid: 0 };
	const attested = {
		change: initialChange,
		planSha256: digest(plan),
		receipts: [],
		observedAt: Date.now(),
		expires: plan.expires,
	};
	const audit = new Map();
	function attest() {
		const candidate = names(initialMaterial())[attested.receipts.length];
		attested.unsettled ??= [];
		attested.next =
			candidate && !attested.unsettled.length ? slot(candidate) : null;
		attested.observedAt = Date.now();
		mount("initial-pins.json", attested);
	}
	function add(item) {
		const key = slot(item);
		assert.equal(items.has(key), false);
		const live = structuredClone(item);
		const serial = ++log.uid;
		Object.assign(live.metadata, {
			uid: `uid-${serial}`,
			resourceVersion: String(100 + serial),
			generation: 1,
		});
		if (live.kind === "ValidatingAdmissionPolicy")
			live.status = { observedGeneration: 1, typeChecking: {} };
		items.set(key, live);
		audit.set(key, {
			auditId: `12345678-0000-4000-8000-${String(serial).padStart(12, "0")}`,
			uid: live.metadata.uid,
			resourceVersion: live.metadata.resourceVersion,
			createdAt: Date.now(),
			stage: "ResponseComplete",
			verb: "create",
			code: 201,
			change: initialChange,
			clusterUid: control.clusterUid,
			installation: control.installation,
			namespaceUid:
				namespace(item) === "agent-infra-runners"
					? plan.runnerUid
					: namespace(item)
						? control.namespaceUid
						: "",
			slot: key,
			bodySha256: digest(item),
			user: management.username,
		});
		return live;
	}
	const liveSlot = (resource, name) =>
		items.get(`${resource.toLowerCase()}.${name}`);
	state.override = (cmd, kind, key, args, input) => {
		if (cmd === "get" && kind === "namespace") {
			if (key === "agent-infra") return boundary.target;
			if (key === "agent-infra-runners")
				return { metadata: { name: key, uid: plan.runnerUid } };
			return;
		}
		if (cmd === "get") {
			if (
				!state.manager &&
				kind === "secret" &&
				!args.includes("--ignore-not-found")
			)
				return;
			return liveSlot(kind, key) ?? "";
		}
		if (cmd === "create" && kind === "--raw" && state.manager) {
			const review = JSON.parse(input);
			const { verb } = review.spec.resourceAttributes;
			return {
				...review,
				status: {
					allowed: log.mode === "wide" || ["get", "create"].includes(verb),
				},
			};
		}
		if (cmd === "create" && kind === "--dry-run=server") {
			const body = JSON.parse(input);
			if (
				body.metadata.name.endsWith("-scope-probe") &&
				log.mode !== "unfenced"
			) {
				throw Object.assign(Error("synthetic-private"), {
					stderr: body.metadata.name + " is forbidden",
				});
			}
			if (
				body.metadata.annotations?.["agent-infra.agora.io/pilot-initial"] ===
					"invalid" &&
				log.mode !== "unfenced"
			) {
				throw Object.assign(Error("synthetic-private"), {
					stderr:
						"ValidatingAdmissionPolicy 'pilot-initial-records' denied request: PILOT_INITIAL_CREATE_DENIED",
				});
			}
			if (log.race) {
				const run = log.race;
				log.race = undefined;
				run();
			}
			return body;
		}
		if (cmd === "create" && kind === "-f") {
			const item = JSON.parse(input);
			const id = slot(item);
			assert.equal(state.manager?.username, management.username);
			attempts.push(id);
			if (log.mode === "before") {
				late = () => add(item);
				throw Error("synthetic-private");
			}
			const result = add(item);
			if (log.mode === "lost") throw Error("lost");
			return result;
		}
	};
	function start() {
		initialControl("prepare");
		const material = initialMaterial();
		assert.equal(
			statSync(join(directory, "pilot-initial.json")).mode & 0o777,
			0o600,
		);
		assert.throws(() => initialControl("prepare"));
		attest();
		state.role = "installer";
		assert.equal(
			installInitial("pool", undefined, api),
			"PILOT_SHARED_POOL_SETTLED",
		);
		state.manager = management;
		return names(material);
	}
	function pin(item) {
		attested.receipts.push(audit.get(slot(item)));
		attest();
	}
	function handOver() {
		delete state.manager;
		for (const name of [approvalName, journalName])
			objects[name] = liveSlot("secret", name);
		control.approvalUid = objects[approvalName].metadata.uid;
		control.journalUid = objects[journalName].metadata.uid;
		mount("control.json", control);
		const lease = liveSlot("lease", "pilot-deployment-execution");
		mount("execution-clean.json", {
			installation: control.installation,
			issuer: control.subjects.installer,
			cutoverSha256: plan.cleanupSha256,
			uid: lease.metadata.uid,
			resourceVersion: lease.metadata.resourceVersion,
			previousSha256: digest([]),
			observedAt: Date.now() - 1,
			expires: plan.expires,
		});
	}
	return {
		...f,
		history,
		plan,
		files,
		items,
		log,
		attempts,
		attested,
		api,
		attest,
		pin,
		start,
		handOver,
		late: () => late(),
	};
}

test("zero inventory and permanently barred name, independently witnessed first reservation and live role readbacks", (t) => {
	const source = tree(t);
	rmSync(source.app, { recursive: true });
	const f = setup(t, false, source);
	const { attested, history, plan, state, attempts, objects, control } = f;
	const all = f.start();
	assert.equal(all.length, 17);
	assert.deepEqual(
		all.slice(2, 5).map((r) => r.metadata.name),
		[journalName, approvalName, "pilot-deployment-execution"],
	);
	assert.equal(history.events.length, 0);
	assert.equal(history.sequence, 0);
	assert.notEqual(history.sha256, "0".repeat(64));
	assert.ok(!JSON.stringify(history).includes(barred));
	assert.doesNotMatch(
		JSON.stringify(all),
		/tokenFile|private.key|AutoscalingRunnerSet/i,
	);
	assert.match(installInitial("inspect"), /NOT_INSTALLED/);
	assert.throws(() => installInitial("create", slot(all[1])));
	for (const mode of ["wide", "unfenced"]) {
		f.log.mode = mode;
		assert.throws(() => installInitial("create", slot(all[0])));
	}
	assert.equal(attempts.length, 0);
	f.log.mode = "";
	for (const [i, item] of all.entries()) {
		const key = slot(item);
		assert.equal(
			installInitial("create", key),
			"PILOT_INITIAL_AWAITING_ORIGINAL",
		);
		assert.throws(() => installInitial("create", key));
		assert.throws(() => installInitial("reconcile"));
		f.pin(item);
		const status = installInitial("reconcile");
		if (i + 1 === all.length)
			assert.equal(status, "PILOT_INITIAL_RECORDS_CONFIRMED");
		else assert.equal(status, `PILOT_INITIAL_PARTIAL_NEXT ${slot(all[i + 1])}`);
	}
	assert.deepEqual(attempts, all.map(slot));
	f.handOver();
	for (const role of ["installer", "writer", "custodian"]) {
		state.role = role;
		initialControl("verify");
		state.wide = true;
		assert.throws(() => initialControl("verify"));
		state.wide = false;
	}
	state.role = "installer";
	for (const proof of attested.receipts) {
		const value = proof.resourceVersion;
		proof.resourceVersion = "other";
		f.attest();
		assert.throws(() => initialControl("verify"));
		proof.resourceVersion = value;
		f.attest();
	}
	initialControl("verify");
	const approval = JSON.parse(
		Buffer.from(objects[approvalName].data.record, "base64"),
	);
	const {
		sha256: ignoredH,
		scopeSha256: ignoredD,
		...inventoryPlan
	} = source.plan;
	const { operation } = inventoryPlan;
	inventoryPlan.binding.version = `pv1-${"8".repeat(32)}`;
	const inventory = digest(inventoryPlan);
	const change = "98765432-0000-4000-8000-123456789001";
	const reserve = {
		operation,
		version: barred,
		state: "reserved",
		notBefore: plan.notBefore,
		expires: plan.expires,
		permissions: ["status", "reserved"].map((action) => ({
			action,
			role: "writer",
			records: {},
		})),
	};
	for (const role of ["writer", "custodian"])
		reserve.permissions.push({
			role,
			action: "calculate",
			records: { inventory },
		});
	const propose = () =>
		mount(change + ".change.json", {
			change,
			operation,
			kind: "reserve",
			installation: control.installation,
			uid: control.approvalUid,
			resourceVersion: objects[approvalName].metadata.resourceVersion,
			previousSha256: digest(approval),
			nextSha256: digest({ ...approval, approvals: [reserve] }),
			notBefore: plan.notBefore,
			expires: plan.expires,
			approval: reserve,
		});
	state.role = "custodian";
	propose();
	assert.throws(() => custody("apply", change), /PERMANENTLY_BARRED/);
	assert.equal(state.attempts, 0);
	reserve.version = `pv1-${"8".repeat(32)}`;
	propose();
	custody("apply", change);
	const root = join(process.env.HOME, "writer");
	mkdirSync(root, { mode: 0o700 });
	mkdirSync(join(root, operation), { mode: 0o700 });
	state.role = "writer";
	let tip = { sequence: 0, sha256: history.sha256 };
	const ledger = pilotRegistration(root, reserve.version, operation, () =>
		structuredClone(tip),
	);
	assert.throws(() => ledger.migrate([]));
	assert.throws(() =>
		pilotRegistration(root, barred, operation, () => tip).reserve(),
	);
	assert.equal(readdirSync(root).length, 1);
	const next = ledger.reserve();
	const record = readFileSync(
		join(root, "pilot-history-000000000001.json"),
		"utf8",
	);
	assert.equal(JSON.parse(record).sha256, history.sha256);
	assert.equal(next.sequence, 1);
	assert.throws(ledger.status);
	const event = "98765432-0000-4000-8000-123456789002";
	const after = { ...history, ...next, events: [record] };
	mount(event + ".change.json", {
		change: event,
		operation,
		kind: "event",
		installation: control.installation,
		uid: control.journalUid,
		resourceVersion: objects[journalName].metadata.resourceVersion,
		previousSha256: digest(history),
		nextSha256: digest(after),
		notBefore: plan.notBefore,
		expires: plan.expires,
		record,
	});
	state.role = "custodian";
	custody("apply", event);
	state.role = "writer";
	tip = next;
	assert.equal(ledger.status(), "reserved");
	assert.equal(state.attempts, 2);
	mount(operation + ".inventory.json", {
		plan: inventoryPlan,
		root: source.root,
		directory: process.env.HOME,
	});
	for (const role of ["writer", "custodian"]) {
		state.role = role;
		measure(operation);
		const file = `${operation}.${role}.measured.json`;
		const measured = read(join(process.env.HOME, file));
		assert.equal(measured.sha256, pilotDigest(source.reference()));
		assert.deepEqual(measured.witness, next);
		mount(file, measured);
	}
	assert.equal(attempts.length, all.length);
});

test("each interrupted creation and late result reconciles once, without replay or accepting a replacement", (t) => {
	const f = setup(t);
	const all = f.start();
	for (const [i, item] of all.entries()) {
		const key = slot(item);
		f.log.mode = i % 2 ? "lost" : "before";
		assert.throws(() => installInitial("create", key), /RESULT_UNKNOWN/);
		assert.throws(() => installInitial("create", key));
		if (i % 2 === 0) f.late();
		assert.throws(() => installInitial("reconcile"));
		f.pin(item);
		const original = f.items.get(key);
		const uid = original.metadata.uid;
		original.metadata.uid = "replacement";
		assert.throws(() => installInitial("reconcile"));
		original.metadata.uid = uid;
		assert.ok(installInitial("reconcile"));
		assert.equal(f.attempts.length, i + 1);
	}
	f.handOver();
	f.state.role = "installer";
	initialControl("verify");
});

test("a genuine registered chain remains byte-identical; missing evidence, failed old-pool closure and orphaned output never bootstrap", (t) => {
	const f = setup(t, true);
	const { scope, proof } = f.boundary;
	const { history, plan } = f;
	const copy = structuredClone(plan);
	for (const patch of [
		{ historySha256: "0".repeat(64) },
		{
			operator: {
				username: f.control.subjects.writer,
				groups: ["system:authenticated"],
			},
		},
		{
			control: {
				...plan.control,
				initialTip: { sequence: 0, sha256: "0".repeat(64) },
			},
		},
		{ expires: 1 },
	]) {
		mount("initial.json", { ...plan, ...patch });
		assert.throws(() => initialControl("prepare"));
	}
	f.files();
	for (const patch of [
		{ unsettled: [{ run: 81 }] },
		{ observedThrough: 1 },
		{ expires: 1 },
	]) {
		mount("cutover-current.json", { ...proof, ...patch });
		assert.throws(() => initialControl("prepare"));
	}
	mount("cutover-current.json", proof);
	for (const invalid of [
		[],
		"unknown",
		[{ ...scope.attempts[0], outcome: "unknown" }],
		[
			{
				...scope.attempts[0],
				access: { ...scope.attempts[0].access, pending: ["late"] },
			},
		],
	]) {
		const wrong = { ...scope, attempts: invalid };
		mount("initial-cleanup.json", wrong);
		assert.throws(() => initialControl("prepare"));
	}
	mount("initial-cleanup.json", scope);
	f.files();
	assert.deepEqual(copy, plan);
	const all = f.start();
	const first = all[2];
	const data = JSON.parse(Buffer.from(first.data.record, "base64"));
	assert.deepEqual(data.events, history.events);
	f.items.set(slot(first), first);
	assert.throws(() => installInitial("inspect"));
	assert.throws(() => installInitial("create", slot(first)));
	assert.equal(f.attempts.length, 0);
});

test("a racing manager cannot create twice, repeat an unresolved intent, or advance on a stale pin", (t) => {
	const f = setup(t);
	const [first, second] = f.start();
	const create = () => installInitial("create", slot(first));
	f.attested.unsettled = [slot(first)];
	f.attest();
	assert.throws(create);
	assert.equal(f.attempts.length, 0);
	f.attested.unsettled = [];
	f.attest();
	f.log.race = () => assert.equal(create(), "PILOT_INITIAL_AWAITING_ORIGINAL");
	assert.throws(create);
	assert.throws(() => installInitial("create", slot(second)));
	f.pin(first);
	const proof = f.attested.receipts[0];
	f.attested.receipts = [];
	f.attest();
	assert.throws(() => installInitial("verify"));
	f.attested.receipts = [{ ...proof, bodySha256: "0".repeat(64) }];
	f.attest();
	assert.throws(() => installInitial("create", slot(second)));
	assert.deepEqual(f.attempts, [slot(first)]);
});

test("old shared attempts must match native attempts, target, registration and closed writes even with freshly matched scope hashes", async (t) => {
	const { cutover } = await import("../deploy/ack/runners/pilot-cutover.ts");
	const f = setup(t);
	const { scope, proof, target, api } = f.boundary;
	for (const mutate of [
		(x) => {
			x.attempts = [];
		},
		(x) => {
			x.attempts[0].access.pending = ["delayed"];
		},
		(x) => {
			x.attempts[0].access.inFlight = ["late"];
		},
		(x) => {
			x.attempts[0].outcome = "unknown";
		},
		(x) => {
			x.attempts[0].access.namespaceUid = "other";
		},
		(x) => {
			x.attempts[0].access.dedicated = "unknown";
		},
		(x) => {
			delete x.attempts[0].access.registrationSha256;
		},
		(x) => {
			delete x.attempts[0].access.bindingSha256;
		},
		(x) => {
			x.attempts[0].settledAt = x.through + 1;
		},
		(x) => {
			delete x.previous;
		},
		(x) => {
			x.previous = "unknown";
		},
	]) {
		const changed = structuredClone(scope);
		mutate(changed);
		mount("initial-cleanup.json", changed);
		mount("cutover-current.json", { ...proof, scopeSha256: digest(changed) });
		assert.throws(() => cutover(f.control, digest(changed)));
	}
	f.boundary.refresh();
	f.state.role = "installer";
	for (const [path, replace] of [
		[
			"runs?per_page=100",
			(r) => {
				r.total_count++;
			},
		],
		[
			"runs?per_page=100",
			(r) => {
				r.workflow_runs[0].run_attempt++;
			},
		],
		[
			"attempts/1",
			(r) => {
				r.status = "in_progress";
			},
		],
		[
			"jobs?per_page=100",
			(r) => {
				r.jobs[0].labels = ["agent-infra-pilot"];
			},
		],
		[
			"jobs?per_page=100",
			(r) => {
				r.jobs[0].runner_id++;
			},
		],
		[
			"jobs?per_page=100",
			(r) => {
				r.jobs[0].id++;
			},
		],
	]) {
		assert.throws(() =>
			installInitial("pool", undefined, {
				json(key) {
					const value = api(key);
					if (key.endsWith(path)) replace(value);
					return value;
				},
			}),
		);
	}
	target.metadata.uid = "replacement";
	assert.throws(() => installInitial("pool", undefined, f.api));
	assert.deepEqual(f.attempts, []);
});

test("two old dispatches require three distinct attempts and proof beyond checkout failure, unknown Git subcommand and timeout", async (t) => {
	const f = setup(t);
	const { verifySharedPool } = await import(
		"../deploy/ack/runners/pilot-cutover.ts"
	);
	const { scope, proof, target, api, cases } = f.boundary;
	const [first, retry, second] = scope.attempts;
	const io = { config: f.control, get: () => target };
	assert.deepEqual(
		cases.map((c) => [c.run, c.attempt]),
		[
			[81, 1],
			[81, 2],
			[83, 1],
		],
	);
	assert.match(cases[1].result, /subcommand unknown/);
	const paths = [];
	const check = (attempts, update = {}) => {
		const data = { ...scope, attempts };
		mount("initial-cleanup.json", data);
		mount("cutover-current.json", {
			...proof,
			scopeSha256: digest(data),
			...update,
		});
		return verifySharedPool(
			io,
			{
				json(path) {
					paths.push(path);
					return api(path);
				},
			},
			digest(data),
			[],
		);
	};
	check(scope.attempts);
	for (const c of cases)
		assert.ok(
			paths.includes(
				`actions/runs/${c.run}/attempts/${c.attempt}/jobs?per_page=100`,
			),
		);
	for (const rows of [
		[retry, second],
		[first, first, second],
		[first, second],
		[second],
		[first, retry],
		[first, second, retry],
		[first, { ...retry, receiptSha256: second.receiptSha256 }, second],
		[first, { ...retry, outcome: "unknown" }, second],
		[
			first,
			{ ...retry, access: { ...retry.access, cleanupSha256: undefined } },
			second,
		],
		[
			first,
			retry,
			{ ...second, access: { ...second.access, inFlight: ["late"] } },
		],
	])
		assert.throws(() => check(rows));
	assert.throws(() =>
		check(scope.attempts, { unsettled: [{ run: 81, attempt: 2 }] }),
	);
	assert.throws(() => check(scope.attempts, { revisionNow: 24 }));
	assert.deepEqual(f.attempts, []);
});
