import assert from "node:assert/strict";
import cp from "node:child_process";
import fs, {
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import {
	isolatedPath,
	logical,
	nativeAcl,
	openedRoot,
	physical,
} from "./support/pilot-authority-fs.mjs";
import { attach, mount } from "./support/pilot-control-boundary.mjs";
import { fixture } from "./support/pilot-control-fixture.mjs";
import "./support/pilot-initial-admission.mjs";
import "./support/pilot-initial-check.mjs";
import "./support/pilot-initial-direct.mjs";
import {
	privateScope,
	fixture as tree,
} from "./support/pilot-version-fixture.mjs";

const { initialControl } = await import(
	"../deploy/ack/runners/pilot-initial.ts"
);
const { pilotDigest } = await import("../deploy/ack/pilot-version.ts");
const { authorityText, readPilotAuthority } = await import(
	"../deploy/ack/pilot-authority.ts"
);
const { approvalName, journalName, controlClient } = await import(
	"../deploy/ack/runners/pilot-control.ts"
);
const { pilotRegistration } = await import(
	"../deploy/ack/runners/pilot-registration.ts"
);
const { measure } = await import("../deploy/ack/runners/pilot-measure.ts");
const { fourEntryAccess } = await import(
	"../deploy/ack/runners/four-entry-access.ts"
);
const { custody, approvedVersion, checkedHistory } = await import(
	"../deploy/ack/runners/pilot-custody.ts"
);
const digest = (value) => pilotDigest(JSON.stringify(value));
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const encoded = (value) =>
	Buffer.from(JSON.stringify(value)).toString("base64");

import {
	barred,
	change as initialChange,
	management,
	mountReview,
	oldBoundary,
	originFor,
	publishCurrent,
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

function setup(t, legacy = false, source = undefined, scenario = {}) {
	const f = fixture(t);
	const { control, state, objects, journal } = f;
	if (source) {
		control.installation = source.binding.installationId;
		control.namespaceUid = source.plan.namespaceUid;
		control.subjects.writer = source.plan.installer;
	}
	if (source || Object.keys(scenario).length)
		f.boundary = oldBoundary(control, "prod", scenario);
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
	const { dev: device, ino: inode } = statSync(directory);
	const config = read(join(directory, "independent", "client.json"));
	config.users[0].user = { token: "synthetic" };
	process.env.AGENT_INFRA_KUBECONFIG = join(directory, "manager");
	writeFileSync(process.env.AGENT_INFRA_KUBECONFIG, JSON.stringify(config), {
		mode: 0o600,
	});
	const plan = {
		version: 2,
		device,
		inode,
		manager: {
			binary: "/usr/local/bin/kubectl",
			context: "control",
			sha256: control.kubectlSha256,
		},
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
	if (boundary.original) mountReview(boundary, plan);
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
		const material = initialMaterial();
		attested.proposalSha256 = digest(material.proposal);
		const candidate = names(material)[attested.receipts.length];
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
			groups: management.groups,
			dryRun: false,
			proposalSha256: attested.proposalSha256,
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
				body.metadata.annotations?.["agent-infra.agora.io/pilot-initial"] ===
					"invalid" &&
				log.mode !== "unfenced"
			) {
				throw Object.assign(Error("synthetic-private"), {
					stderr: `The ${{ Secret: "secrets", Lease: "leases", ServiceAccount: "serviceaccounts", Role: "roles", RoleBinding: "rolebindings" }[body.kind]} "${body.metadata.name}" is invalid: : ValidatingAdmissionPolicy 'pilot-initial-records' with binding 'pilot-initial-records' denied request: PILOT_INITIAL_CREATE_DENIED\n`,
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
	function start({
		run = installInitial,
		prepare = initialControl,
		repeatPrepare = true,
	} = {}) {
		state.role = "installer";
		assert.equal(run("pool", undefined, api), "PILOT_SHARED_POOL_SETTLED");
		// The synthetic kubectl reads role on every call, including auth whoami.
		// Offline preparation uses the local directory owner, no cluster login.
		let calls = 0;
		attach({
			...state,
			get role() {
				calls++;
				return state.role;
			},
		});
		try {
			prepare("prepare");
			if (repeatPrepare)
				assert.throws(() => initialControl("prepare"), { code: "EEXIST" });
		} finally {
			attach(state);
		}
		assert.equal(calls, 0, "offline prepare invoked kubectl");
		const material = initialMaterial();
		assert.equal(
			statSync(join(directory, "pilot-initial.json")).mode & 0o777,
			0o600,
		);
		attest();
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
		audit,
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

test("pool and initial inspection require distinct logins and exact groups", (t) => {
	const f = setup(t);
	for (const login of [
		management,
		{
			username: f.control.subjects.installer,
			groups: [...f.control.groups.installer, "extra"],
		},
	]) {
		f.state.manager = login;
		assert.throws(
			() => installInitial("pool", undefined, f.api),
			/control\.subjects\.installer/,
		);
	}
	delete f.state.manager;
	const [first] = f.start();
	delete f.state.manager;
	assert.throws(() => installInitial("inspect"), /plan\.operator\.username/);
	f.state.manager = { ...management, groups: [...management.groups, "extra"] };
	assert.throws(() => installInitial("inspect"), /plan\.operator\.username/);
	f.state.manager = management;
	assert.equal(
		installInitial("inspect"),
		`PILOT_INITIAL_NOT_INSTALLED_NEXT ${slot(first)}`,
	);
	assert.deepEqual(f.attempts, []);
});

test("initial check: compare the legacy audit filter against all original 17 object declarations", async (t) => {
	const { stagingWorkloadAuditCovered, parseProductionBaselineAuditEvent } =
		await import("../deploy/ack/production-baseline-audit.ts");
	const { resources, collection } = await import(
		"../deploy/ack/runners/pilot-initial-records.ts"
	);
	const { legacyAuditFilter } = await import(
		"../deploy/ack/runners/pilot-initial-check.ts"
	);
	setup(t, false, undefined, { reviewed: true });
	const items = names(initialMaterial());
	const covered = items.filter((item) =>
		stagingWorkloadAuditCovered(
			namespace(item)
				? resources[item.kind]
				: `${resources[item.kind]}.${item.apiVersion.split("/")[0]}`,
			namespace(item),
		),
	);
	const missing = items.filter((item) => !covered.includes(item));
	assert.equal(legacyAuditFilter.total, items.length);
	assert.equal(legacyAuditFilter.maximum, covered.length);
	assert.equal(
		legacyAuditFilter.cluster,
		covered.filter((item) => !namespace(item)).length,
	);
	assert.equal(
		legacyAuditFilter.material,
		covered.filter((item) => namespace(item) === "agent-infra-deployer").length,
	);
	assert.equal(legacyAuditFilter.omitted.count, missing.length);
	for (const item of missing) {
		assert.equal(item.kind, legacyAuditFilter.omitted.kind);
		assert.equal(namespace(item), legacyAuditFilter.omitted.namespace);
	}
	for (const request of covered) {
		const objectRef = {
			namespace: namespace(request),
			resource: resources[request.kind],
		};
		const at = "2026-12-31T00:00:00Z";
		const event = parseProductionBaselineAuditEvent({
			auditID: slot(request),
			stage: "ResponseComplete",
			verb: "create",
			responseStatus: { code: 201 },
			requestURI: collection(request),
			user: { username: "synthetic" },
			objectRef,
			requestReceivedTimestamp: at,
			stageTimestamp: at,
			requestObject: request,
			responseObject: {
				...request,
				metadata: {
					...request.metadata,
					uid: "response-only",
					resourceVersion: "99",
				},
			},
		});
		assert.deepEqual(event.objectRef, objectRef);
		assert.equal(event.requestObject, undefined);
		assert.equal(event.responseObject, undefined);
		assert.equal(event.objectResponse, undefined);
	}
	t.diagnostic(
		JSON.stringify({ legacyAuditFilter, projected: covered.length }),
	);
});

test("zero inventory and permanently barred name, independently witnessed first reservation and live role readbacks", async (t) => {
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
	f.log.mode = "wide";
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
	const stages = { empty: structuredClone(objects) };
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
	stages.reserved = structuredClone(objects);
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
	stages.witnessed = structuredClone(objects);
	const target = fourTarget(control, reserve, next);
	const approved = approveFour(f, approval, reserve, target.plans);
	assert.equal(state.attempts, 3);
	stages.approved = structuredClone(objects);
	for (const [stage, snapshot] of Object.entries(stages)) {
		await t.test(`four-entry custody: ${stage}`, async (sub) => {
			await checkFourStage(sub, stage, snapshot, {
				control,
				target,
				reserve,
				approved,
			});
		});
	}
});

// Fixed fixture grants, independent of retained() and fourEntryRules().
const pilotOidcUser =
	"github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production";
const pilotNamespace = "agent-infra-deployer";
const business = "agent-infra";
const logs = "agent-infra-deploy-logs";
const postgres = "agent-infra-postgres-0";
const publication = "agent-infra-template-publication-authority";
const materialPatch = [
	"production-secret-baseline",
	"production-preflight-results",
];
const materialRead = ["production-deployer", ...materialPatch];
const expectedRules = [
	{
		apiGroups: [""],
		resources: ["secrets"],
		resourceNames: materialRead,
		verbs: ["get"],
	},
	{
		apiGroups: [""],
		resources: ["secrets"],
		resourceNames: materialPatch,
		verbs: ["patch"],
	},
];
// An absent name here denotes the exact unnamed review, never a wildcard.
const retainedGrants = [
	...["get", "list", "create", "update", "delete"].map((verb) => ({
		namespace: business,
		resource: "secrets",
		verb,
	})),
	...["get", "update"].map((verb) => ({
		namespace: business,
		resource: "secrets",
		verb,
		name: publication,
	})),
	{ namespace: business, resource: "pods", verb: "get", name: postgres },
	{
		namespace: business,
		resource: "pods",
		verb: "create",
		name: postgres,
		subresource: "exec",
	},
	{ namespace: business, resource: "pods", verb: "get", subresource: "log" },
	{ namespace: business, resource: "pods", verb: "list" },
	{ namespace: business, resource: "events", verb: "list" },
	{ namespace: business, group: "apps", resource: "deployments", verb: "list" },
	{ namespace: business, group: "batch", resource: "jobs", verb: "list" },
	{ namespace: "agent-infra-helm-history", resource: "secrets", verb: "list" },
	...["get", "list", "create", "patch", "delete"].map((verb) => ({
		namespace: logs,
		resource: "secrets",
		verb,
	})),
];

function permitsFour(spec, narrowed) {
	const a = spec?.resourceAttributes;
	if (
		!a ||
		!isDeepStrictEqual(spec, {
			user: pilotOidcUser,
			groups: ["system:authenticated"],
			resourceAttributes: a,
		})
	)
		return false;
	if (a.namespace !== pilotNamespace)
		return retainedGrants.some((grant) => isDeepStrictEqual(a, grant));
	// The initial unscoped Secret Role loses list and unrestricted get/patch.
	const { verb, name } = a;
	if (
		!isDeepStrictEqual(a, {
			namespace: pilotNamespace,
			resource: "secrets",
			verb,
			...(name && { name }),
		})
	)
		return false;
	if (!narrowed)
		return (
			["get", "list", "patch"].includes(verb) &&
			(name === undefined || typeof name === "string")
		);
	return (
		(verb === "get" && materialRead.includes(name)) ||
		(verb === "patch" && materialPatch.includes(name))
	);
}

function fourTarget(control, reserve, witness) {
	const apiGroup = "rbac.authorization.k8s.io";
	const metadata = (name) => ({
		name,
		namespace: pilotNamespace,
		uid: name + "-uid",
		resourceVersion: "1",
	});
	let role = {
		apiVersion: apiGroup + "/v1",
		kind: "Role",
		metadata: metadata("materials"),
		rules: [
			{
				apiGroups: [""],
				resources: ["secrets"],
				verbs: ["get", "list", "patch"],
			},
		],
	};
	const link = {
		metadata: metadata("binding"),
		roleRef: { apiGroup, kind: "Role", name: role.metadata.name },
		subjects: [{ apiGroup, kind: "User", name: pilotOidcUser }],
	};
	const pin = ({ name, uid, resourceVersion }) => ({
		name,
		uid,
		resourceVersion,
	});
	const { operation, version, notBefore, expires } = reserve;
	const plans = ["check", "install", "verify", "reconcile"].map((action) => ({
		operation,
		version,
		notBefore,
		expires,
		witness,
		action: "four-entry-" + action,
		installer: control.subjects.installer,
		clusterUid: control.clusterUid,
		materialUid: control.namespaceUid,
		businessUid: "prod",
		logUid: "logs",
		role: { ...pin(role.metadata), rulesSha256: digest(role.rules) },
		binding: pin(link.metadata),
		legacyLogs: [],
	}));
	const ok = (value) => ({ status: 0, stdout: JSON.stringify(value) });
	const namespaces = new Map([
		[pilotNamespace, control.namespaceUid],
		[business, "prod"],
		[logs, "logs"],
	]);
	function kubectl(argv, input, counts) {
		counts.requests++;
		const [command, kind, name] = argv;
		if (command === "get") {
			const materialScope = ["-n", pilotNamespace, "-o", "json"];
			if (kind === "rolebindings") {
				assert.deepEqual(argv, ["get", "rolebindings", ...materialScope]);
				return ok({ kind: "RoleBindingList", items: [link] });
			}
			if (kind === "role") {
				assert.deepEqual(argv, ["get", "role", "materials", ...materialScope]);
				return ok(role);
			}
			assert.deepEqual(argv, ["get", "namespace", name, "-o", "json"]);
			assert.ok(namespaces.has(name));
			return ok({
				metadata: {
					name,
					uid: namespaces.get(name),
					labels: {
						"agent-infra.agora.io/role": "deploy-executor-logs",
						"agent-infra.agora.io/log-owner": "production-deployer",
					},
				},
			});
		}
		const body = JSON.parse(input);
		if (command === "create") {
			assert.deepEqual(argv, [
				"create",
				"--raw",
				"/apis/authorization.k8s.io/v1/subjectaccessreviews",
				"-f",
				"-",
			]);
			assert.equal(body.apiVersion, "authorization.k8s.io/v1");
			assert.equal(body.kind, "SubjectAccessReview");
			const allowed = permitsFour(
				body.spec,
				role.metadata.resourceVersion !== "1",
			);
			return ok({ ...body, status: { allowed } });
		}
		const replace = ["replace", "-f", "-", "-o", "json"];
		assert.deepEqual(body, { ...role, rules: expectedRules });
		assert.equal(role.metadata.resourceVersion, "1");
		if (isDeepStrictEqual(argv, [...replace, "--dry-run=server"])) {
			counts.dry++;
			return ok(body);
		}
		assert.deepEqual(argv, replace);
		counts.writes++;
		role = { ...body, metadata: { ...body.metadata, resourceVersion: "2" } };
		return ok(role);
	}
	return { plans, kubectl };
}

test("four-entry target rejects unrelated reviews and reads", () => {
	const target = fourTarget({ subjects: {}, namespaceUid: "material" }, {}, {});
	const counts = { requests: 0, writes: 0, dry: 0 };
	const review = (resourceAttributes, identity = {}) => {
		const spec = {
			user: pilotOidcUser,
			groups: ["system:authenticated"],
			resourceAttributes,
			...identity,
		};
		const result = target.kubectl(
			[
				"create",
				"--raw",
				"/apis/authorization.k8s.io/v1/subjectaccessreviews",
				"-f",
				"-",
			],
			JSON.stringify({
				apiVersion: "authorization.k8s.io/v1",
				kind: "SubjectAccessReview",
				spec,
			}),
			counts,
		);
		return JSON.parse(result.stdout).status.allowed;
	};
	const list = {
		namespace: "agent-infra",
		group: "apps",
		resource: "deployments",
		verb: "list",
	};
	const exec = {
		namespace: "agent-infra",
		resource: "pods",
		verb: "create",
		subresource: "exec",
		name: "agent-infra-postgres-0",
	};
	assert.equal(review(list), true);
	assert.equal(review(exec), true);
	for (const wrong of [
		{ ...list, namespace: "unrelated" },
		{ ...list, namespace: undefined },
		{ ...list, group: "batch" },
		{ ...list, resource: "jobs" },
		{ ...list, verb: "get" },
		{ ...list, name: "other" },
		{ ...exec, name: "other" },
		{ ...exec, subresource: "log" },
		{ ...exec, subresource: undefined },
		{ resource: "namespaces", name: "unrelated", verb: "get" },
		{
			namespace: "agent-infra-deployer",
			resource: "secrets",
			verb: "get",
			group: "apps",
		},
		{
			namespace: "agent-infra-deployer",
			resource: "secrets",
			verb: "get",
			subresource: "status",
		},
	])
		assert.equal(review(wrong), false, JSON.stringify(wrong));
	assert.equal(review(list, { user: "other" }), false);
	assert.equal(
		review(list, { groups: ["system:authenticated", "extra"] }),
		false,
	);
	const get = (...args) =>
		target.kubectl(["get", ...args, "-o", "json"], undefined, counts);
	assert.equal(
		JSON.parse(get("namespace", "agent-infra").stdout).metadata.uid,
		"prod",
	);
	assert.throws(() => get("namespace", "unrelated"));
	assert.throws(() => get("role", "other", "-n", "agent-infra-deployer"));
	assert.throws(() => get("rolebindings", "-n", "unrelated"));
	const material = {
		namespace: "agent-infra-deployer",
		resource: "secrets",
		verb: "get",
		name: "other",
	};
	assert.equal(review(material), true);
	const role = JSON.parse(
		get("role", "materials", "-n", "agent-infra-deployer").stdout,
	);
	target.kubectl(
		["replace", "-f", "-", "-o", "json"],
		JSON.stringify({ ...role, rules: expectedRules }),
		counts,
	);
	assert.equal(review(material), false);
	assert.equal(review({ ...material, name: "production-deployer" }), true);
	assert.equal(
		review({ ...material, name: "production-deployer", verb: "patch" }),
		false,
	);
});

function approveFour(f, approval, reserve, plans) {
	const { operation, version, notBefore, expires } = reserve;
	const { sha256, scopeSha256, prefixSha256, planSha256 } = read(
		join(process.env.HOME, operation + ".writer.measured.json"),
	);
	const approved = {
		...reserve,
		state: "approved",
		permissions: plans.map((plan) => ({
			role: "installer",
			action: plan.action,
			records: { plan: digest(plan) },
		})),
		content: {
			sha256,
			scopeSha256,
			prefixSha256,
			planSha256,
			installer: f.control.subjects.writer,
			scope: {
				repository: "AgoraIO-Extensions/agent-infra",
				ref: "refs/heads/main",
				version,
			},
		},
	};
	const change = "98765432-0000-4000-8000-123456789003";
	const { uid, resourceVersion } = f.objects[approvalName].metadata;
	mount(change + ".change.json", {
		change,
		operation,
		kind: "approve",
		installation: f.control.installation,
		uid,
		resourceVersion,
		previousSha256: digest({ ...approval, approvals: [reserve] }),
		nextSha256: digest({ ...approval, approvals: [approved] }),
		notBefore,
		expires,
		approval: approved,
	});
	f.state.role = "custodian";
	custody("apply", change);
	return approved;
}

async function checkFourStage(
	t,
	stage,
	objects,
	{ control, target, reserve, approved },
) {
	const reads = [];
	let identity = 0;
	let ssar = 0;
	const state = {
		objects,
		control,
		role: "installer",
		attempts: 0,
		// The synthetic transport consults manager only for auth whoami.
		get manager() {
			identity++;
			return undefined;
		},
		override(cmd, kind, key) {
			if (kind === "--raw") ssar++;
			if (cmd === "get" && kind === "secret") reads.push(key);
		},
	};
	attach(state);
	const client = controlClient("installer");
	const snapshot = client.read(approvalName);
	const history = checkedHistory(client.read(journalName));
	const allowed = stage === "approved";
	const witnessed = allowed || stage === "witnessed";
	assert.equal(
		history.versions.get(reserve.version)?.state,
		witnessed ? "reserved" : undefined,
	);
	if (stage === "empty") assert.deepEqual(snapshot.value.approvals, []);
	else
		assert.deepEqual(
			approvedVersion(snapshot, reserve.operation),
			allowed ? approved : reserve,
		);
	const recordDirectory = join(process.env.HOME, stage);
	mkdirSync(recordDirectory, { mode: 0o700 });
	for (const original of target.plans) {
		const plan = { ...original, witness: history.location.tip };
		const { action, installer, clusterUid } = plan;
		const counts = { requests: 0, dry: 0, writes: 0 };
		const input = {
			username: installer,
			clusterUid,
			recordDirectory,
			readApproval: () => plan,
		};
		const io = { kubectl: (args, body) => target.kubectl(args, body, counts) };
		reads.length = 0;
		identity = 0;
		ssar = 0;
		if (!allowed) {
			assert.ok(
				!snapshot.value.approvals.some((item) =>
					item.permissions.some((p) => p.action === action),
				),
			);
			await assert.rejects(
				fourEntryAccess(action, input, io),
				action === "four-entry-reconcile"
					? /FOUR_ENTRY_RESULT_UNKNOWN/
					: /FOUR_ENTRY_REJECTED/,
			);
			assert.deepEqual(reads, [approvalName, journalName]);
			assert.deepEqual(counts, { requests: 0, dry: 0, writes: 0 });
		} else {
			assert.deepEqual(history.location.tip, original.witness);
			const result = await fourEntryAccess(action, input, io);
			assert.equal(
				result,
				action === "four-entry-check"
					? "RUNNER_FOUR_ENTRY_CHECKED\n"
					: "RUNNER_FOUR_ENTRY_VERIFIED\n",
			);
			assert.ok(counts.requests > 0 && reads.length > 0);
			assert.equal(
				counts.dry,
				Number(["four-entry-check", "four-entry-install"].includes(action)),
			);
			assert.equal(counts.writes, Number(action === "four-entry-install"));
		}
		assert.ok(identity > 0 && ssar > 0);
		assert.equal(state.attempts, 0);
		t.diagnostic(
			JSON.stringify({
				stage,
				action,
				identity,
				ssar,
				controlReads: reads.length,
				...counts,
			}),
		);
	}
}

const parties = ["custodian", "writer", "installer"];

function assertPrefix(f, list) {
	const keys = list.map(slot);
	assert.deepEqual(f.attempts, keys);
	assert.deepEqual([...f.items.keys()], keys);
	assert.deepEqual([...f.audit.keys()], keys);
	assert.deepEqual(
		f.attested.receipts.map((r) => r.slot),
		keys,
	);
}

// Observe the transport without replacing the initial client's permission checks.
function observe(f, intercept) {
	const original = f.state.override;
	f.state.override = (cmd, kind, key, args, input) => {
		const body = input && JSON.parse(input);
		return (
			intercept(cmd, kind, key, body) ?? original(cmd, kind, key, args, input)
		);
	};
}

// The reviewed path enters the same pool, offline proposal, management and
// handover functions. Count the transport separately from dry runs and intents.
function cutoverFixture(t, scenario = { reviewed: true }, withHistory = false) {
	const f = setup(t, withHistory, undefined, scenario);
	const reads = [];
	let awaiting;
	let positive = 0;
	let negative = 0;
	observe(f, (cmd, kind, key, body) => {
		if (cmd === "create" && kind === "--dry-run=server") {
			if (
				body.metadata.annotations?.["agent-infra.agora.io/pilot-initial"] ===
				"invalid"
			)
				negative++;
			else positive++;
		}
		if (cmd === "create" && kind === "-f") awaiting = slot(body);
		if (
			cmd === "get" &&
			awaiting === kind + "." + key &&
			readdirSync(f.plan.directory).includes("initial-" + awaiting + ".created")
		) {
			reads.push(awaiting);
			awaiting = undefined;
		}
	});
	const intents = () =>
		readdirSync(f.plan.directory).filter((name) => name.endsWith(".intent"))
			.length;
	function count(phase, expected = [0, 0, 0, 0]) {
		const sent = f.attempts.length;
		const result = [
			intents(),
			sent,
			reads.length,
			sent - new Set(f.attempts).size,
		];
		assert.deepEqual(result, expected);
		assert.equal(f.state.attempts, 0);
		t.diagnostic(
			JSON.stringify({
				phase,
				positive,
				negative,
				intents: result[0],
				sent,
				readback: result[2],
				resent: result[3],
			}),
		);
		return { positive, negative, reads };
	}
	function pool() {
		f.state.role = "installer";
		return installInitial("pool", undefined, f.api);
	}
	return { ...f, intents, count, pool };
}

// Mount the same originals once. Only the OS boundary and external transports
// change; the client reads the actual paths and bytes supplied by the program.
function intercept(t, target, method, replacement) {
	const mock = t.mock.method(target, method, replacement);
	syncBuiltinESMExports();
	t.after(() => {
		mock.mock.restore();
		syncBuiltinESMExports();
	});
}

function ordinaryDirectory(run) {
	const original = os.platform;
	try {
		os.platform = () => "linux";
		syncBuiltinESMExports();
		return run();
	} finally {
		os.platform = original;
		syncBuiltinESMExports();
	}
}

const nativeDarwin = { skip: process.platform !== "darwin" };
const unavailable = { message: "PILOT_AUTHORITY_UNAVAILABLE" };
function darwinMapping(t) {
	if (process.platform !== "darwin")
		intercept(t, os, "platform", () => "darwin");
}

test("control path: system hop, unchanged originals, consumers, receipts and three parties", (t) => {
	darwinMapping(t);
	const f = cutoverFixture(t, { reviewed: true }, true);
	const dir = f.plan.directory;
	const original = (name) =>
		readFileSync(join(dir, "independent", name), "utf8");
	const planBytes = original("initial.json");
	const ordinary = ordinaryDirectory(() => initialMaterial());
	assert.deepEqual(ordinary, initialMaterial());
	if (process.platform === "darwin") {
		assert.equal(fs.realpathSync(logical), physical);
		assert.equal(fs.lstatSync("/etc").isSymbolicLink(), true);
		assert.equal(fs.realpathSync("/etc"), "/private/etc");
	}
	assert.equal(authorityText("initial.json", logical), planBytes);
	const apiBytes = "synthetic-pool\n";
	writeFileSync(join(dir, "independent", "github"), apiBytes, { mode: 0o600 });
	const execute = cp.execFileSync;
	const open = fs.openSync;
	const opened = new Map();
	const clients = { darwin: 0, linux: 0 };
	let queries = 0;
	intercept(t, fs, "openSync", (path, flags, ...rest) => {
		if (typeof path === "string" && dirname(path) === physical) {
			assert.ok(flags & fs.constants.O_NOFOLLOW);
			assert.ok(flags & fs.constants.O_NONBLOCK);
			opened.set(path, (opened.get(path) ?? 0) + 1);
		}
		return open(path, flags, ...rest);
	});
	function consume(path) {
		const fd = open(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
		try {
			const actual = fs.fstatSync(fd);
			const expected = fs.lstatSync(isolatedPath(path));
			assert.equal(actual.ino, expected.ino);
			assert.equal(actual.dev, expected.dev);
			return fs.readFileSync(fd, "utf8");
		} finally {
			fs.closeSync(fd);
		}
	}
	intercept(t, cp, "execFileSync", (bin, args, opts) => {
		if (bin === "gh") {
			assert.equal(opts.env.GH_TOKEN, apiBytes.trim());
			assert.equal(opts.env.PATH, "/usr/local/bin:/usr/bin:/bin");
			assert.equal(opts.env.HOME, "/nonexistent");
			queries++;
			return Buffer.from(
				JSON.stringify(f.api.json(args.at(-1).split("agent-infra/")[1])),
			);
		}
		if (bin === "/usr/local/bin/kubectl" && args[2] !== "--context") {
			assert.equal(args[1], join(openedRoot(), "client.json"));
			const bytes = consume(args[1]);
			assert.equal(bytes, original("client.json"));
			const token = JSON.parse(bytes).users[0].user.tokenFile;
			assert.equal(token, join(logical, "token"));
			assert.equal(consume(token), original("token"));
			clients[os.platform()]++;
		}
		return execute(bin, args, opts);
	});
	const all = f.start({
		run: (action) => installInitial(action),
		prepare: (action) => {
			const child = cp.spawnSync(
				process.execPath,
				[join(import.meta.dirname, "support/pilot-initial-cli.mjs"), action],
				{
					env: { HOME: dir },
					encoding: "utf8",
					timeout: 15000,
				},
			);
			assert.equal(child.status, 0, child.stderr);
			assert.equal(child.stdout, "PILOT_INITIAL_PROPOSAL_ONLY\n");
		},
		repeatPrepare: false,
	});
	const proposal = JSON.stringify(ordinary.proposal);
	assert.equal(readFileSync(join(dir, "pilot-initial.json"), "utf8"), proposal);
	assert.equal(all.length, 17);
	assert.match(installInitial("inspect"), /NOT_INSTALLED_NEXT/);
	for (const item of all) {
		const key = slot(item);
		assert.equal(
			installInitial("create", key),
			"PILOT_INITIAL_AWAITING_ORIGINAL",
		);
		f.pin(item);
		const audit = f.audit.get(key);
		const basename = join(dir, `initial-${key}`);
		assert.equal(
			readFileSync(basename + ".intent", "utf8"),
			JSON.stringify({
				change: ordinary.plan.change,
				planSha256: digest(ordinary.plan),
				proposalSha256: pilotDigest(proposal),
				slot: key,
				body: digest(item),
			}),
		);
		assert.equal(
			readFileSync(basename + ".created", "utf8"),
			JSON.stringify({
				uid: audit.uid,
				resourceVersion: audit.resourceVersion,
			}),
		);
	}
	assert.equal(installInitial("verify"), "PILOT_INITIAL_RECORDS_CONFIRMED");
	assert.equal(
		ordinaryDirectory(() => installInitial("reconcile")),
		"PILOT_INITIAL_RECORDS_CONFIRMED",
	);
	f.handOver();
	for (const role of parties) {
		f.state.role = role;
		initialControl("verify");
		ordinaryDirectory(() => initialControl("verify"));
	}
	assert.equal(original("initial.json"), planBytes);
	assert.equal(original("initial-pins.json"), JSON.stringify(f.attested));
	assert.equal(queries, 9);
	assert.ok(clients.darwin > 0 && clients.linux > 0);
	for (const name of [
		"github",
		"initial.json",
		"initial-history.json",
		"initial-bar.json",
		"initial-cleanup.json",
		"cutover-current.json",
		"cutover-8217912612.json",
		"initial-pins.json",
		"control.json",
		"client.json",
		"token",
		"execution-clean.json",
	]) {
		assert.ok(opened.get(join(physical, name)) > 0, name);
	}
	f.count("native-control", [17, 17, 17, 0]);
	t.diagnostic(
		JSON.stringify({
			native: process.platform,
			system: fs.readlinkSync("/etc"),
			physicalFiles: opened.size,
			clients,
			queries,
			intentsCompared: all.length,
			receiptsCompared: all.length,
			roles: parties.length,
		}),
	);
});

test("control path: only the explicit control root accepts the exact system hop", (t) => {
	darwinMapping(t);
	const f = cutoverFixture(t);
	const load = () => readPilotAuthority("initial.json", logical);
	const readlink = fs.readlinkSync;
	let target = "private/etc";
	intercept(t, fs, "readlinkSync", (p, ...args) =>
		p === "/etc" ? target : readlink(p, ...args),
	);
	for (target of ["private/etc", "/private/etc"])
		assert.deepEqual(load(), f.plan);
	for (target of [
		"etc",
		"/etc",
		"other",
		"private/./etc",
		"/private/etc/",
		"/private//etc",
		"../private/etc",
		"private/extra/../etc",
	])
		assert.throws(load, unavailable);
	target = "private/etc";
	for (const root of [logical, physical]) {
		process.env.PILOT_AUTHORITY_DIR = root;
		assert.throws(() => readPilotAuthority("initial.json"), unavailable);
		assert.throws(() => authorityText("initial.json"), unavailable);
	}
	for (const name of ["../initial.json", "token/child", "/absolute", "..", ""])
		assert.throws(() => authorityText(name, logical), unavailable);
	process.env.PILOT_AUTHORITY_DIR = "/synthetic-authority";
	assert.deepEqual(readPilotAuthority("initial.json"), f.plan);
	assert.deepEqual(load(), f.plan);
	intercept(t, process, "geteuid", () => 0);
	assert.throws(load, unavailable);
	intercept(t, process, "getuid", () => 0);
	assert.throws(load, unavailable);
	f.count("target-and-source");
});

test("control path: reject replaceable or redirected components before opening files", (t) => {
	darwinMapping(t);
	const f = cutoverFixture(t);
	const stat = fs.lstatSync;
	const open = fs.openSync;
	let selected;
	let patch;
	let opens = 0;
	let rejected = 0;
	intercept(t, fs, "lstatSync", (p, ...args) => {
		const s = stat(p, ...args);
		return p === selected ? Object.assign(s, patch(s)) : s;
	});
	intercept(t, fs, "openSync", (path, ...args) => {
		if (dirname(path) === physical) opens++;
		return open(path, ...args);
	});
	for (selected of [
		"/etc",
		"/",
		"/private",
		"/private/etc",
		dirname(physical),
		physical,
		join(physical, "initial.json"),
	]) {
		for (patch of [
			() => ({ uid: 1n }),
			(s) => ({ mode: s.mode | 0o020n }),
			(s) => ({ mode: s.mode | 0o002n }),
			() => ({
				isDirectory: () => false,
				isFile: () => false,
				isSymbolicLink: () => false,
			}),
			...(selected === "/etc" ? [() => ({ nlink: 2n })] : []),
		]) {
			assert.throws(f.pool, unavailable);
			rejected++;
		}
	}
	assert.equal(opens, 0);
	f.count("components");
	t.diagnostic(JSON.stringify({ rejected, opens }));
});

test(
	"control path: native lower files, ACL evidence and the original descriptor",
	nativeDarwin,
	(t) => {
		const f = cutoverFixture(t);
		const dir = join(f.plan.directory, "independent");
		const name = join(dir, "initial.json");
		const read = () => authorityText("initial.json", logical);
		const spawn = cp.spawnSync;
		let badAcl = false;
		intercept(t, cp, "spawnSync", (bin, args, opts) => {
			if (bin !== "/bin/ls" || !args.includes(physical))
				return spawn(bin, args, opts);
			const result = nativeAcl(args, opts);
			if (badAcl) result.stdout += " 0: group:everyone allow delete_child\n";
			return result;
		});
		assert.equal(read(), JSON.stringify(f.plan));
		badAcl = true;
		assert.throws(read, unavailable);
		badAcl = false;
		linkSync(name, name + ".extra");
		assert.throws(read, unavailable);
		fs.unlinkSync(name + ".extra");
		fs.renameSync(name, name + ".original");
		symlinkSync(name + ".original", name);
		assert.throws(read, unavailable);
		fs.unlinkSync(name);
		for (const size of [0, 1048577]) {
			writeFileSync(name, Buffer.alloc(size), { flag: "wx", mode: 0o600 });
			assert.throws(read, unavailable);
			fs.unlinkSync(name);
		}
		fs.renameSync(name + ".original", name);
		const original = fs.readFileSync;
		let replaced = false;
		intercept(t, fs, "readFileSync", (fd, ...args) => {
			const raw = original(fd, ...args);
			if (typeof fd === "number" && !replaced) {
				replaced = true;
				replaceOriginal(name);
			}
			return raw;
		});
		assert.throws(read, unavailable);
		assert.ok(replaced);
		f.count("native-file");
	},
);

function replaceOriginal(file) {
	writeFileSync(file + ".new", fs.readFileSync(file), {
		flag: "wx",
		mode: 0o600,
	});
	fs.renameSync(file + ".new", file);
}

test("control path: sibling publication preserves the selected file and rechecks its parents", (t) => {
	darwinMapping(t);
	const f = cutoverFixture(t);
	const original = fs.readFileSync;
	const stat = fs.lstatSync;
	const spawn = cp.spawnSync;
	let action;
	let published;
	intercept(t, fs, "readFileSync", (fd, ...args) => {
		const value = original(fd, ...args);
		if (typeof fd === "number" && !published) {
			mount("sibling-" + action + ".json", {});
			published = true;
		}
		return value;
	});
	intercept(t, fs, "lstatSync", (path, ...args) => {
		const result = stat(path, ...args);
		if (published && path === physical) {
			result.ctimeNs += 1n;
			if (action === "replace") result.ino += 1n;
		}
		return result;
	});
	intercept(t, cp, "spawnSync", (bin, args, opts) => {
		const result = spawn(bin, args, opts);
		if (published && action === "acl" && bin === "/bin/ls")
			result.stdout += " 0: group:everyone allow delete_child\n";
		return result;
	});
	const read = () => readPilotAuthority("initial.json", logical);
	for (action of ["publish", "replace", "acl"]) {
		published = false;
		if (action === "publish") assert.deepEqual(read(), f.plan);
		else assert.throws(read, unavailable);
		assert.ok(published);
	}
});

test("control path: initial clients reject foreign token paths before authentication", (t) => {
	const f = cutoverFixture(t);
	const client = read(join(f.plan.directory, "independent", "client.json"));
	mount("control.json", f.control);
	client.users[0].user.tokenFile = "/run/pilot-observation/token";
	mount("client.json", client);
	f.state.role = "observer";
	assert.equal(
		ordinaryDirectory(() => controlClient("observer")).role,
		"observer",
	);
	const tokenRejected = (error) =>
		error.code === "ERR_ASSERTION" &&
		error.stack.includes("pinnedClient") &&
		error.message.includes("tokenFile");
	let calls = 0;
	intercept(t, cp, "execFileSync", () => {
		calls++;
		throw new Error("unexpected transport");
	});
	for (const tokenFile of [
		join(physical, "token"),
		"/run/pilot-observation/token",
		join(logical, "other"),
	]) {
		client.users[0].user.tokenFile = tokenFile;
		mount("client.json", client);
		assert.throws(f.pool, tokenRejected);
		assert.throws(() => initialControl("verify"), tokenRejected);
	}
	assert.equal(calls, 0);
	f.count("foreign-token");
});

for (const name of ["client.json", "token"]) {
	test(
		"control path: reject alias mismatch and replacement of " +
			name +
			" before client use",
		(t) => {
			darwinMapping(t);
			const f = cutoverFixture(t);
			const stat = fs.lstatSync;
			let different = true;
			intercept(t, fs, "lstatSync", (p, ...args) => {
				const s = stat(p, ...args);
				if (different && p === join(logical, name)) s.ino++;
				return s;
			});
			assert.throws(f.pool, unavailable);
			different = false;
			const exec = cp.execFileSync;
			let calls = 0;
			intercept(t, cp, "execFileSync", (bin, ...args) => {
				const result = exec(bin, ...args);
				if (bin === "/usr/local/bin/kubectl" && ++calls === 1)
					replaceOriginal(join(f.plan.directory, "independent", name));
				return result;
			});
			assert.throws(f.pool, unavailable);
			assert.equal(calls, 1);
			f.count("reopen-" + name);
		},
	);
}

for (const after of [false, true]) {
	for (const file of [
		"initial.json",
		"initial-history.json",
		"initial-bar.json",
		"initial-cleanup.json",
		"cutover-current.json",
		"cutover-8217912612.json",
		"initial-pins.json",
	]) {
		const phase = after ? "after intent" : "before intent";
		test("control path: same bytes replaced " + phase + " " + file, (t) => {
			darwinMapping(t);
			const f = cutoverFixture(t);
			const [first] = f.start({ repeatPrepare: false });
			let changed = false;
			const replace = () => {
				replaceOriginal(join(f.plan.directory, "independent", file));
				changed = true;
			};
			if (after)
				observe(f, () => {
					if (!changed && f.intents() === 1) replace();
				});
			else f.log.race = replace;
			const create = () => installInitial("create", slot(first));
			assert.throws(
				create,
				after ? /PILOT_INITIAL_RESULT_UNKNOWN/ : unavailable,
			);
			assert.ok(changed);
			if (after) {
				assert.throws(
					() => installInitial("reconcile"),
					/PILOT_INITIAL_RESULT_UNKNOWN/,
				);
				assert.throws(create, /PILOT_INITIAL_RESULT_UNKNOWN/);
			}
			f.count(phase + " " + file, [Number(after), 0, 0, 0]);
		});
	}
}

for (const [label, scenario, withHistory] of [
	["exact three without ephemeral UIDs", { reviewed: true }, false],
	["exact three with preserved history", { reviewed: true }, true],
	[
		"earlier ordinary job, separate authority",
		{ reviewed: true, fourth: "before" },
		false,
	],
	[
		"later ordinary job, original pool coverage",
		{ reviewed: true, fourth: "after", wholePool: true },
		false,
	],
	["ordinary three", {}, false],
	["ordinary four", { fourth: "after" }, false],
]) {
	test("cutover NEXT: " + label, (t) => {
		const f = cutoverFixture(t, scenario, withHistory);
		const before = structuredClone(f.boundary.scope);
		const all = f.start({ repeatPrepare: false });
		assert.equal(
			installInitial("inspect"),
			"PILOT_INITIAL_NOT_INSTALLED_NEXT " + slot(all[0]),
		);
		assert.deepEqual(
			read(join(f.plan.directory, "independent", "initial-cleanup.json")),
			before,
		);
		const history = JSON.parse(Buffer.from(all[2].data.record, "base64"));
		assert.deepEqual(history.events, withHistory ? f.journal.events : []);
		assert.deepEqual(history, f.history);
		if (scenario.reviewed) {
			const selected = before.attempts.filter((row) => row.access.failure);
			assert.equal(selected.length, 3);
			for (const r of selected) {
				assert.equal(r.conclusion, "failure");
				assert(!Object.hasOwn(r.access, "cleanupSha256"));
				assert.equal(r.access.failure.cleanup, "unknown");
				assert.equal(r.access.failure.withdrawal, "unknown");
			}
			assert.equal(
				Object.hasOwn(f.boundary.proof, "authorityClosedAt"),
				!!scenario.fourth,
			);
		}
		f.count("NEXT");
	});
}

// Mutate before originFor() so the plan, origin, history and current proof
// are all resealed. A stale outer digest must not explain these rejections.
function rejectPool(group, label, scenario, edit, withHistory = false) {
	test("cutover " + group + ": " + label, (t) => {
		const f = cutoverFixture(t, { reviewed: true, ...scenario }, withHistory);
		const { scope, proof } = f.boundary;
		if (edit) edit(f);
		assert.equal(f.plan.cleanupSha256, digest(scope));
		assert.equal(f.history.origin.cutoverSha256, digest(scope));
		assert.equal(f.plan.historySha256, digest(f.history));
		assert.equal(proof.scopeSha256, digest(scope));
		assert.throws(
			f.pool,
			(e) =>
				(e.code === "ERR_ASSERTION" ||
					e.message === "PILOT_AUTHORITY_UNAVAILABLE") &&
				/pilot-(?:cutover|current|initial|authority|origin|custody)\.ts:/.test(
					e.stack,
				),
		);
		assert(!readdirSync(f.plan.directory).includes("pilot-initial.json"));
		f.count(group);
	});
}

for (const i of [0, 1, 2]) {
	for (const key of ["run", "attempt", "job", "runnerId"]) {
		rejectPool("row", i + " wrong " + key, {
			alter: ({ scope }) => {
				scope.attempts[i][key]++;
			},
		});
	}
	for (const [label, alter] of [
		["omitted", ({ scope }) => scope.attempts.splice(i, 1)],
		[
			"duplicate",
			({ scope }) =>
				scope.attempts.splice(i, 0, structuredClone(scope.attempts[i])),
		],
		[
			"no assignment",
			({ original }) => {
				original.intervals[i].assignments = [];
			},
		],
		[
			"wrong owner",
			({ original }) => {
				original.intervals[i].ownerUid = "rebuilt";
			},
		],
	])
		rejectPool("row", i + " " + label, { alter });
}

for (const key of [
	"installation",
	"clusterUid",
	"namespaceUid",
	"businessUid",
	"runnerUid",
	"pool",
	"poolUid",
	"repository",
	"workflowId",
]) {
	rejectPool("set", "wrong original " + key, {
		alter: ({ original }) => {
			original.target[key] = key === "workflowId" ? 99 : "elsewhere";
		},
	});
}
rejectPool("set", "6582/6583 exchanged even in both identities", {
	alter: ({ scope, native, original }) => {
		for (const rows of [scope.attempts, native, original.registrations]) {
			[rows[0].runnerId, rows[1].runnerId] = [
				rows[1].runnerId,
				rows[0].runnerId,
			];
		}
	},
});
rejectPool("set", "fourth claims the exception", {
	fourth: "after",
	alter: ({ scope }) => {
		scope.attempts[3].access = structuredClone(scope.attempts[0].access);
	},
});
rejectPool("set", "different decision", {
	alter: ({ scope, original }) => {
		scope.review.decision = original.decision = 1;
	},
});

rejectPool("evidence", "fourth without cleanup", {
	fourth: "before",
	alter: ({ scope }) => {
		delete scope.attempts[0].access.cleanupSha256;
	},
});
rejectPool("evidence", "fourth without closure", { fourth: "after" }, (f) => {
	delete f.boundary.proof.authorityClosedAt;
	publishCurrent(f.boundary.proof);
});
rejectPool("evidence", "bad old record cannot fall back", {
	reviewed: false,
	alter: ({ scope }) => {
		delete scope.attempts[0].access.cleanupSha256;
	},
});
rejectPool("evidence", "mixed cleanup and exception", {
	alter: ({ scope }) => {
		scope.attempts[2].access.cleanupSha256 = digest("other");
	},
});
rejectPool("evidence", "wrong native step", {}, (f) => {
	const json = f.api.json;
	f.api.json = (path) => {
		const response = json(path);
		if (response.jobs) response.jobs[0].steps[0].number++;
		return response;
	};
});
rejectPool("evidence", "timeout is not a different job conclusion", {
	alter: ({ scope, native }) => {
		scope.attempts[2].conclusion = native[2].conclusion = "timed_out";
	},
});
for (const field of ["settledAt", "receiptSha256"]) {
	rejectPool("evidence", "missing " + field, {
		alter: ({ scope }) => {
			delete scope.attempts[0][field];
		},
	});
}
rejectPool(
	"evidence",
	"missing registration history page",
	{},
	(f) => {
		assert(f.history.events.pop());
		f.plan.historySha256 = digest(f.history);
		mountReview(f.boundary, f.plan);
		f.files();
	},
	true,
);
rejectPool("evidence", "unresolved registration", {}, (f) => {
	f.history.origin.unresolved = [{ operation: "pending" }];
	f.plan.control.initialTip.originSha256 = digest(f.history.origin);
	f.history.sha256 = f.plan.control.initialTip.sha256 = digest(
		f.history.origin,
	);
	f.plan.historySha256 = digest(f.history);
	mountReview(f.boundary, f.plan);
	f.files();
});

for (const index of ["all", 0, 1, 2]) {
	function current(label, alter) {
		rejectPool("current", index + " " + label, {}, (f) => {
			const { proof } = f.boundary;
			const { all, jobs } = proof.review;
			alter(index === "all" ? all : jobs[index]);
			publishCurrent(proof);
		});
	}
	for (const [key, conflict] of [
		[
			"destination",
			(v) => {
				v.poolUid = "another";
			},
		],
		["authority", (v) => v.tokens.push("active")],
		["activity", (v) => v.executors.push("still-running")],
		["writes", (v) => v.inFlight.push("request")],
		["history", (v) => v.initialTip.sequence++],
	]) {
		current(key + " missing", (row) => {
			delete row[key];
		});
		current(key + " expired", (row) => {
			row[key].expires = Date.now();
		});
		current(key + " conflict", (row) => conflict(row[key]));
	}
	for (const key of ["writes", "history"])
		current(key + " pending", (row) => row[key].pending.push("unknown"));
}

// Independently anchored records must survive more than matching hashes.
for (const [label, alter] of [
	[
		"listener switched",
		({ original }) => {
			original.intervals[0].listener.scaleSetId++;
		},
	],
	[
		"listener gap",
		({ original }) => original.intervals[1].listener.gaps.push("gap"),
	],
	[
		"unrelated interval",
		({ original }) => {
			original.intervals[0].listener.until -= 1500;
		},
	],
	[
		"two allocations",
		({ original }) => {
			const { assignments } = original.intervals[2];
			assignments.push(structuredClone(assignments[0]));
		},
	],
	[
		"runner name at the wrong attempt",
		({ original }) => {
			original.intervals[0].assignments[0].runnerName = "synthetic-runner-1";
		},
	],
	[
		"replayed binding",
		({ original, scope }) => {
			const [first, retry] = scope.attempts.filter((r) => r.access.failure);
			const sha = first.access.bindingSha256;
			original.intervals[1].assignments[0].bindingSha256 = sha;
			retry.access.bindingSha256 = sha;
		},
	],
	[
		"inferred historical time",
		({ scope }) => {
			const first = scope.attempts.find((r) => r.runnerId === 6582);
			first.access.failure.withdrawal = first.ended;
		},
	],
	[
		"invented Git subcommand",
		({ scope }) => {
			const retry = scope.attempts.find((r) => r.runnerId === 6583);
			retry.access.failure.cause = "git-fetch";
		},
	],
	[
		"reconstructed ordinary closure",
		({ original, scope }) => {
			original.closure.authorityClosedAt = scope.attempts[0].ended;
		},
	],
	["partial closure coverage", ({ original }) => original.closure.jobs.pop()],
	[
		"fourth reusing a registration",
		({ scope }) => {
			scope.attempts[0].runnerId = 6582;
		},
	],
]) {
	rejectPool("anchor", label, { fourth: "before", wholePool: true, alter });
}
rejectPool("anchor", "no independent original", {}, (f) => {
	rmSync(join(f.plan.directory, "independent", "cutover-8217912612.json"));
});
rejectPool(
	"anchor",
	"changing original pool coverage after sealing",
	{ fourth: "before", wholePool: true },
	(f) => {
		const { scope, original, proof } = f.boundary;
		original.closure.jobs = [scope.attempts[0].job];
		original.closure.authorityClosedAt = scope.attempts[0].settledAt;
		mount("cutover-8217912612.json", original);
		proof.authorityClosedAt = original.closure.authorityClosedAt;
		publishCurrent(proof);
	},
);
rejectPool("anchor", "native runner name disagrees", {}, (f) => {
	f.boundary.native[1].access.failure.runnerName = "unrelated";
});
for (const [label, alter] of [
	[
		"other change",
		(proof) => {
			proof.review.change = "11111111-2222-4444-8888-111111111111";
		},
	],
	[
		"other plan",
		(proof) => {
			proof.review.planSha256 = digest("other plan");
		},
	],
	[
		"other inventory",
		(proof) => {
			for (const row of [proof.review.all, ...proof.review.jobs])
				row.history.inventorySha256 = digest("other inventory");
		},
	],
	[
		"old observation inside a long window",
		(proof) => {
			proof.review.exclusive.notBefore = proof.observedThrough + 1;
		},
	],
	[
		"exclusive window ended",
		(proof) => {
			proof.review.exclusive.expires = Date.now();
		},
	],
	["incomplete native inventory", (proof) => proof.review.native.rows.pop()],
	[
		"no original per observation",
		(proof) => {
			delete proof.review.jobs[1].writes.sourceSha256;
		},
	],
	["current coverage missing a job", (proof) => proof.review.jobs.pop()],
	[
		"unrelated current assignment",
		(proof) => {
			proof.review.jobs[0].jobs = proof.review.jobs[1].jobs;
		},
	],
	[
		"list incomplete",
		(proof) => {
			proof.review.registry.totalCount++;
		},
	],
	[
		"old runner still present",
		(proof) => {
			const { all, jobs, registry } = proof.review;
			registry.runners[0].id = 6583;
			for (const row of [all, ...jobs])
				row.activity.registrySha256 = digest(registry);
		},
	],
	[
		"phantom closure time",
		(proof) => {
			proof.authorityClosedAt = proof.observedThrough;
		},
	],
]) {
	rejectPool("observation", label, {}, (f) => {
		alter(f.boundary.proof);
		publishCurrent(f.boundary.proof);
	});
}
rejectPool("observation", "unverified comparison hash", {}, (f) => {
	mount("cutover-current.json", {
		...f.boundary.proof,
		comparisonSha256: digest("unrelated"),
	});
});
rejectPool(
	"observation",
	"ordinary runner conflicts with the whole inventory",
	{ fourth: "after" },
	(f) => {
		const { proof, scope } = f.boundary;
		const { registry, all, jobs } = proof.review;
		registry.runners[0].id = scope.attempts.at(-1).runnerId;
		for (const row of [all, ...jobs])
			row.activity.registrySha256 = digest(registry);
		publishCurrent(proof);
	},
);
rejectPool(
	"ordinary",
	"legacy closure time still required",
	{ reviewed: false },
	(f) => {
		delete f.boundary.proof.authorityClosedAt;
		mount("cutover-current.json", f.boundary.proof);
	},
);

function changeObservation(f, change = "replace") {
	const proof = structuredClone(f.boundary.proof);
	if (change === "missing") {
		rmSync(join(f.plan.directory, "independent", "cutover-current.json"));
		return;
	}
	if (change === "replace") {
		if (proof.review)
			proof.review.native.sourceSha256 = digest("another native observation");
		else proof.comparisonSha256 = digest("another valid ordinary comparison");
	}
	if (change === "expired") proof.expires = Date.now();
	if (change === "conflict") proof.review.jobs[2].authority.tokens.push("live");
	if (change === "revision") {
		proof.revisionNow++;
		if (proof.review)
			for (const row of [proof.review.all, ...proof.review.jobs])
				row.destination.revision = proof.revisionNow;
	}
	publishCurrent(proof);
	if (change === "replace")
		assert.notEqual(proof.comparisonSha256, f.boundary.proof.comparisonSha256);
}

for (const stage of ["pool", "prepare", "inspect"]) {
	test("cutover replace: " + stage, (t) => {
		const f = cutoverFixture(t);
		if (stage === "prepare")
			assert.equal(f.pool(), "PILOT_SHARED_POOL_SETTLED");
		if (stage === "inspect") f.start();
		// Change only the source between the first two actual reads. Keep
		// the authority reader, window checks and CLI functions unmodified.
		const open = fs.openSync;
		let reads = 0;
		const mock = t.mock.method(fs, "openSync", (path, ...args) => {
			if (path === join(openedRoot(), "cutover-current.json") && ++reads === 2)
				changeObservation(f);
			return open(path, ...args);
		});
		syncBuiltinESMExports();
		try {
			const run = () =>
				stage === "pool"
					? f.pool()
					: stage === "prepare"
						? initialControl("prepare")
						: installInitial("inspect");
			assert.throws(
				run,
				process.platform === "darwin"
					? { message: "PILOT_AUTHORITY_UNAVAILABLE" }
					: { code: "ERR_ASSERTION" },
			);
			assert(reads >= 2);
			if (stage !== "inspect")
				assert(!readdirSync(f.plan.directory).includes("pilot-initial.json"));
		} finally {
			mock.mock.restore();
			syncBuiltinESMExports();
		}
		assert.doesNotThrow(() => initialMaterial());
		f.count("replace-" + stage);
	});
}

for (const reviewed of [true, false]) {
	for (const afterIntent of [false, true]) {
		for (const change of reviewed
			? ["replace", "missing", "expired", "conflict", "revision"]
			: ["replace", "revision"]) {
			const phase =
				(reviewed ? "reviewed" : "ordinary") +
				(afterIntent ? " post-intent" : " after-dry");
			test("cutover " + phase + ": " + change, (t) => {
				const f = cutoverFixture(t, { reviewed });
				const [item] = f.start();
				let changes = 0;
				const inject = () => {
					assert.equal(f.intents(), Number(afterIntent));
					changeObservation(f, change);
					changes++;
				};
				if (afterIntent) {
					observe(f, (_, kind, _name, body) => {
						if (
							kind === "--raw" &&
							body.spec.resourceAttributes.verb === "get" &&
							f.intents() === 1
						)
							inject();
					});
				} else f.log.race = inject;
				assert.throws(
					() => installInitial("create", slot(item)),
					(e) =>
						afterIntent
							? e.message === "PILOT_INITIAL_RESULT_UNKNOWN"
							: e.message !== "PILOT_INITIAL_RESULT_UNKNOWN",
				);
				assert.equal(changes, 1);
				if (afterIntent)
					assert.throws(() => installInitial("reconcile"), /RESULT_UNKNOWN/);
				if (change === "replace") assert.doesNotThrow(() => initialMaterial());
				assert.equal(
					f.count(phase, [Number(afterIntent), 0, 0, 0]).positive,
					1,
				);
			});
		}
	}
}

// Learn the last clock sample before each observable boundary from a successful
// call. No dependency on the number of reads inside a particular checkpoint.
for (const reviewed of [true, false]) {
	test(`final window intersection: ${reviewed ? "reviewed" : "ordinary"}`, async (t) => {
		const start = Date.now();
		const reference = {};
		function run(t, stage, limit) {
			let now = start;
			let running = false;
			const last = {};
			t.mock.method(Date, "now", () => {
				if (running) {
					now++;
					if (!f.attempts.length) last[f.intents() ? "send" : "intent"] = now;
				}
				return now;
			});
			const f = cutoverFixture(t, { reviewed });
			const proof = structuredClone(f.boundary.proof);
			const deadline = reference[stage];
			if (limit === "plan") {
				f.plan.expires = deadline;
				f.files();
				f.attested.planSha256 = digest(f.plan);
				if (reviewed) proof.review.planSha256 = digest(f.plan);
			}
			if (limit === "pins") f.attested.expires = deadline;
			if (limit === "summary") proof.expires = deadline;
			if (limit === "exclusive") proof.review.exclusive.expires = deadline;
			if (limit === "source") proof.review.jobs[1].writes.expires = deadline;
			publishCurrent(proof);
			const [item] = f.start({ repeatPrepare: false });
			const create = () => installInitial("create", slot(item));
			running = true;
			if (!limit || stage === "inside") {
				assert.equal(create(), "PILOT_INITIAL_AWAITING_ORIGINAL");
				running = false;
				if (!limit) {
					assert(last.intent < last.send);
					Object.assign(reference, last, { inside: now + 1 });
				} else assert(now < deadline);
				f.count("in-window", [1, 1, 1, 0]);
				return;
			}
			const reserved = stage === "send";
			assert.throws(
				create,
				reserved ? /PILOT_INITIAL_RESULT_UNKNOWN/ : /PILOT_WINDOW_INVALID/,
			);
			running = false;
			assert.equal(last[stage], deadline);
			if (reserved) {
				const reconcile = () => installInitial("reconcile");
				assert.throws(create, /PILOT_WINDOW_INVALID/);
				if (limit === "pins") {
					assert.throws(reconcile, /PILOT_WINDOW_INVALID/);
					f.attested.expires = f.plan.expires;
					f.attest();
				}
				assert.throws(reconcile, /PILOT_INITIAL_RESULT_UNKNOWN/);
				// Fresh observations cannot erase a durable intent. Never change
				// the plan itself to get back inside an expired installation.
				if (limit !== "plan") {
					publishCurrent(f.boundary.proof);
					assert.throws(create, /PILOT_INITIAL_RESULT_UNKNOWN/);
				}
			}
			assert.equal(f.count(stage, [Number(reserved), 0, 0, 0]).positive, 1);
		}
		await t.test("observe both boundaries", (t) => run(t));
		const limits = ["plan", "pins", "summary"];
		if (reviewed) limits.push("exclusive", "source");
		for (const limit of limits) {
			for (const stage of ["intent", "send", "inside"])
				await t.test(`${limit} first: ${stage}`, (t) => run(t, stage, limit));
		}
	});
}

test("cutover re-observation between commands preserves durable bytes", (t) => {
	const f = cutoverFixture(t);
	const [first] = f.start();
	const previous = read(join(f.plan.directory, "pilot-initial.json"));
	changeObservation(f);
	assert.equal(
		installInitial("inspect"),
		"PILOT_INITIAL_NOT_INSTALLED_NEXT " + slot(first),
	);
	assert.deepEqual(initialMaterial().proposal, previous);
	assert.deepEqual(
		read(join(f.plan.directory, "pilot-initial.json")),
		previous,
	);
	f.count("renewed");
});

test("cutover lost reply only reconciles the original intent", (t) => {
	const f = cutoverFixture(t);
	const [first, second] = f.start();
	f.log.mode = "lost";
	assert.throws(() => installInitial("create", slot(first)), /RESULT_UNKNOWN/);
	assert.throws(() => installInitial("reconcile"), /RESULT_UNKNOWN/);
	f.pin(first);
	assert.equal(
		installInitial("reconcile"),
		"PILOT_INITIAL_PARTIAL_NEXT " + slot(second),
	);
	assertPrefix(f, [first]);
	f.count("lost-reply", [1, 1, 0, 0]);
});

for (const problem of ["proposal", "namespace", "groups", "pins"]) {
	test("cutover later: " + problem, (t) => {
		const f = cutoverFixture(t);
		f.start();
		if (problem === "proposal") {
			f.attested.proposalSha256 = digest("different proposal");
			mount("initial-pins.json", f.attested);
		}
		if (problem === "namespace")
			observe(f, (cmd, kind, key) => {
				if (
					cmd === "get" &&
					kind === "namespace" &&
					key === "agent-infra-runners"
				)
					return { metadata: { name: key, uid: "substitute" } };
			});
		if (problem === "groups")
			f.state.manager = {
				...management,
				groups: [...management.groups, "extra"],
			};
		if (problem === "pins") {
			f.attested.unsettled = [f.attested.next];
			f.attest();
		}
		assert.throws(() => installInitial("inspect"), { code: "ERR_ASSERTION" });
		f.count("later");
	});
}

test("cutover P03: a timed_out fixture is not a failure receipt", (t) => {
	const f = cutoverFixture(t, {
		alter: ({ scope }) => {
			scope.attempts[2].conclusion = "failure";
		},
	});
	assert.equal(f.boundary.native[2].conclusion, "timed_out");
	const pages = [];
	const json = f.api.json;
	f.api.json = (path) => {
		pages.push(path);
		return json(path);
	};
	assert.throws(
		f.pool,
		(e) => e.code === "ERR_ASSERTION" && e.stack.includes("verifySharedPool"),
	);
	assert.equal(pages.at(-1), "actions/runs/83/attempts/1/jobs?per_page=100");
	f.count("P03");
});

for (const reviewed of [false, true]) {
	test(
		reviewed
			? "cutover later use: fresh observations outlive only the initial plan"
			: "cutover P07: prior dedicated use and queued successor are not a first installation",
		async (t) => {
			const { verifySharedPool } = await import(
				"../deploy/ack/runners/pilot-cutover.ts"
			);
			const previous = [
				{
					run: "93",
					attempt: "1",
					operation: "12345678-1234-4321-8123-abc123123123",
					authorization: "not-issued",
					podUid: "unit",
					removedPodUid: "unit",
					scaleUid: "scale",
					removedScaleUid: "scale",
					conclusion: "failure",
				},
			];
			const queued = {
				run: "94",
				attempt: "1",
				binding: { namespaceUid: "prod" },
			};
			const f = cutoverFixture(t, {
				reviewed,
				alter: ({ scope, native }) => {
					if (reviewed) return;
					scope.attempts[2].conclusion = native[2].conclusion = "failure";
					scope.previous = previous;
				},
			});
			const { scope, proof, target, api } = f.boundary;
			proof.revisionNow = 26;
			if (reviewed) {
				const now = f.plan.expires + 10000;
				t.mock.method(Date, "now", () => now);
				const { exclusive, native, registry, all, jobs } = proof.review;
				exclusive.notBefore = now - 5000;
				exclusive.expires = now + 10000;
				proof.observedThrough = now - 1000;
				const fresh = { observedAt: now - 500, expires: now + 10000 };
				for (const item of [proof, native, registry])
					Object.assign(item, fresh);
				for (const item of [all, ...jobs]) {
					item.activity.registrySha256 = digest(registry);
					item.destination.revision = 26;
					for (const key of [
						"destination",
						"authority",
						"activity",
						"writes",
						"history",
					])
						Object.assign(item[key], fresh);
				}
			}
			publishCurrent(proof);
			assert.throws(f.pool, reviewed ? /WINDOW_INVALID/ : /scope.previous/);
			const result = verifySharedPool(
				{ config: f.control, get: () => target },
				{ json: (path) => api(path, previous, queued) },
				digest(scope),
				previous,
				queued,
			);
			assert.equal(result.revisionNow, 26);
			f.count(reviewed ? "later-use" : "P07");
		},
	);
}

for (const scenario of [
	"original",
	"strict",
	"hypothetical double read",
	"reviewed",
]) {
	test(`initial handover: ${scenario}`, (t) => {
		const reviewed = scenario === "reviewed";
		const path = reviewed ? "strict" : scenario;
		const f = cutoverFixture(t, { reviewed });
		const reviews = { manager: 0, custodian: 0, writer: 0, installer: 0 };
		const dry = [];
		const reads = new Set();
		observe(f, (cmd, kind, key, body) => {
			if (kind === "--raw")
				reviews[f.state.manager ? "manager" : f.state.role]++;
			if (kind === "--dry-run=server") dry.push(body);
			if (
				cmd === "get" &&
				!f.state.manager &&
				f.state.role === "installer" &&
				kind !== "namespace"
			)
				reads.add(kind + "." + key);
		});
		const actions = [];
		const track =
			(fn) =>
			(action, ...args) => {
				actions.push(action);
				return fn(action, ...args);
			};
		const run = track(installInitial);
		const control = track(initialControl);
		const all = f.start({ run, prepare: control, repeatPrepare: false });
		assert.equal(all.length, 17);
		assert.equal(
			run("inspect"),
			"PILOT_INITIAL_NOT_INSTALLED_NEXT " + slot(all[0]),
		);
		for (const [i, item] of all.entries()) {
			assert.equal(
				run("create", slot(item)),
				"PILOT_INITIAL_AWAITING_ORIGINAL",
			);
			assert.equal(dry.length, namespace(item) ? 2 : 1);
			const [valid, invalid] = dry.splice(0);
			assert.deepEqual(valid, item);
			if (namespace(item))
				assert.equal(
					invalid.metadata.annotations["agent-infra.agora.io/pilot-initial"],
					"invalid",
				);
			if (namespace(item))
				assert.deepEqual(invalid, {
					...item,
					metadata: {
						...item.metadata,
						annotations: {
							...item.metadata.annotations,
							"agent-infra.agora.io/pilot-initial": "invalid",
						},
					},
				});
			f.pin(item);
			const next = all[i + 1];
			const expected = next
				? "PILOT_INITIAL_PARTIAL_NEXT " + slot(next)
				: "PILOT_INITIAL_RECORDS_CONFIRMED";
			if (path !== "strict") assert.equal(run("reconcile"), expected);
			if (path !== "original")
				assert.equal(
					run(path === "strict" && next ? "inspect" : "verify"),
					expected,
				);
		}
		f.handOver();
		for (const role of parties) {
			f.state.role = role;
			control("verify");
		}
		assertPrefix(f, all);
		assert.deepEqual(
			new Set([...reads].filter((key) => f.items.has(key))),
			new Set(all.map(slot)),
		);
		assert.deepEqual(reviews, {
			manager: all.length * 2 * 3,
			custodian: 20,
			writer: 20,
			installer: 18,
		});
		assert.equal(actions.length, path === "hypothetical double read" ? 57 : 40);
		t.diagnostic(
			JSON.stringify({
				entries: actions.length,
				reviews,
				sent: f.attempts.length,
				stored: f.items.size,
				audited: f.audit.size,
			}),
		);
		if (path === "strict") {
			const count = f.count("handover-" + scenario, [17, 17, 17, 0]);
			assert.equal(count.positive, 17);
			assert.equal(count.negative, 13);
			assert.deepEqual(count.reads, all.map(slot));
			checkInstallerReads(f, all);
		}
	});
}

function checkInstallerReads(f, all) {
	let missing;
	const denied = new Error("installer named GET denied");
	observe(f, (cmd, kind, key) => {
		if (cmd === "get" && kind + "." + key === missing) throw denied;
	});
	const extra = all.filter((item) => !["Secret", "Lease"].includes(item.kind));
	assert.equal(extra.length, 14);
	for (const item of extra) {
		missing = slot(item);
		assert.throws(
			() => initialControl("verify"),
			(error) => error === denied,
		);
	}
	assertPrefix(f, all);
	assert.equal(f.state.attempts, 0);
}

function confirmed(f, list) {
	for (const item of list) {
		installInitial("create", slot(item));
		f.pin(item);
		assert.match(installInitial("inspect"), /PARTIAL_NEXT/);
	}
	assertPrefix(f, list);
}

for (const [number, kind] of [
	[1, "ValidatingAdmissionPolicy"],
	[10, "Role"],
	[11, "Role"],
	[14, "RoleBinding"],
	[15, "RoleBinding"],
]) {
	test(`positive dry run refused at item ${number} despite create/get`, (t) => {
		const f = setup(t);
		const all = f.start();
		const prefix = all.slice(0, number - 1);
		confirmed(f, prefix);
		const item = all[number - 1];
		assert.equal(item.kind, kind);
		const denied = new Error("content refused");
		const reviews = [];
		observe(f, (_, mode, _key, body) => {
			if (mode === "--raw") reviews.push(body.spec.resourceAttributes.verb);
			if (mode === "--dry-run=server") {
				assert.deepEqual(body, item);
				throw denied;
			}
		});
		assert.throws(
			() => installInitial("create", slot(item)),
			(error) => error === denied,
		);
		assert.deepEqual(reviews.slice(0, 2), ["create", "get"]);
		assertPrefix(f, prefix);
	});
}

for (const [number, resource] of [
	[1, "validatingadmissionpolicies"],
	[2, "validatingadmissionpolicybindings"],
]) {
	test(`item ${number} stops on loss of required permission after dry run`, (t) => {
		const f = setup(t);
		const all = f.start();
		const prefix = all.slice(0, number - 1);
		confirmed(f, prefix);
		const item = all[number - 1];
		let verb;
		let matches;
		observe(f, (_, mode, _key, body) => {
			if (mode !== "--raw") return;
			const a = body.spec.resourceAttributes;
			if (
				(verb === "create" || a.name === item.metadata.name) &&
				a.resource === resource &&
				a.verb === verb &&
				++matches === 2
			)
				return { ...body, status: { allowed: false } };
		});
		for (verb of ["create", "get"]) {
			matches = 0;
			assert.throws(
				() => installInitial("create", slot(item)),
				/PERMISSION_DENIED/,
			);
			assert.equal(matches, 2);
			assertPrefix(f, prefix);
		}
	});
}

test("sixteen receipts cannot release any party", (t) => {
	const f = setup(t);
	const prefix = f.start().slice(0, 16);
	confirmed(f, prefix);
	f.handOver();
	for (const role of parties) {
		f.state.role = role;
		assert.throws(() => initialControl("verify"), /anchored.receipts.length/);
	}
	assertPrefix(f, prefix);
});

test("expired change permits only original accounting with a fresh observation", (t) => {
	const f = setup(t);
	const [first, second] = f.start();
	confirmed(f, [first]);
	t.mock.method(Date, "now", () => f.plan.expires + 1);
	assert.throws(() => installInitial("reconcile"), /WINDOW_INVALID/);
	mount("initial-pins.json", {
		...f.attested,
		observedAt: Date.now(),
		expires: Date.now() + 10000,
	});
	assert.equal(
		installInitial("reconcile"),
		"PILOT_INITIAL_PARTIAL_NEXT " + slot(second),
	);
	for (const action of ["inspect", "verify", "create"])
		assert.throws(
			() =>
				installInitial(action, action === "create" ? slot(second) : undefined),
			/WINDOW_INVALID/,
		);
	assertPrefix(f, [first]);
});

for (const mode of ["lost", "before"]) {
	test(`each interrupted creation reconciles once without replay or accepting a replacement: ${mode}`, (t) => {
		const f = setup(t);
		const all = f.start();
		f.log.mode = mode;
		for (const [i, item] of all.entries()) {
			const key = slot(item);
			assert.throws(() => installInitial("create", key), /RESULT_UNKNOWN/);
			assert.throws(() => installInitial("create", key), /RESULT_UNKNOWN/);
			if (mode === "before") {
				assert.equal(f.items.has(key), false);
				assert.throws(() => installInitial("reconcile"), /RESULT_UNKNOWN/);
				f.late();
			}
			assert.throws(() => installInitial("reconcile"), /RESULT_UNKNOWN/);
			f.pin(item);
			const original = f.items.get(key);
			const uid = original.metadata.uid;
			original.metadata.uid = "replacement";
			assert.throws(() => installInitial("reconcile"));
			original.metadata.uid = uid;
			assert.equal(
				installInitial("reconcile"),
				all[i + 1]
					? "PILOT_INITIAL_PARTIAL_NEXT " + slot(all[i + 1])
					: "PILOT_INITIAL_RECORDS_CONFIRMED",
			);
			assertPrefix(f, all.slice(0, i + 1));
		}
		f.handOver();
		f.state.role = "installer";
		initialControl("verify");
	});
}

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
	for (const wrong of [
		{ bodySha256: "0".repeat(64) },
		{ slot: slot(second) },
		{ groups: ["other"] },
		{ groups: undefined },
		{ user: "other" },
		{ code: 200 },
		{ dryRun: true },
		{ dryRun: undefined },
		{ proposalSha256: digest({}) },
		{ stage: "RequestReceived" },
		{ createdAt: f.plan.expires },
	]) {
		f.attested.receipts = [{ ...proof, ...wrong }];
		f.attest();
		assert.throws(() => installInitial("reconcile"));
		assert.throws(() => installInitial("create", slot(second)));
	}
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

test("two concurrent command executions reserve one durable intent and send once", async (t) => {
	const { Worker } = await import("node:worker_threads");
	const { once } = await import("node:events");
	const f = setup(t);
	const [first] = f.start();
	const barrier = new Int32Array(new SharedArrayBuffer(4));
	const compete = async () => {
		const worker = new Worker(
			new URL("./support/pilot-initial-race.mjs", import.meta.url),
			{
				env: process.env,
				workerData: {
					plan: f.plan,
					slot: slot(first),
					target: f.boundary.target,
					barrier,
				},
			},
		);
		const [message] = await once(worker, "message");
		return message;
	};
	const results = await Promise.all([compete(), compete()]);
	assert.equal(barrier[0], 2);
	assert.deepEqual(results.map((r) => r.sends).sort(), [0, 1]);
	assert.deepEqual(results.map((r) => r.result).sort(), [
		"EEXIST",
		"PILOT_INITIAL_AWAITING_ORIGINAL",
	]);
	assert.throws(() => installInitial("create", slot(first)), /RESULT_UNKNOWN/);
	assert.equal(f.attempts.length, 0);
});

test("post-fsync interruption before transport leaves an unrepeatable unknown", (t) => {
	const f = setup(t);
	const [first] = f.start();
	const key = slot(first);
	let stop = true;
	observe(f, () => {
		if (
			stop &&
			readdirSync(f.plan.directory).includes("initial-" + key + ".intent")
		) {
			stop = false;
			throw Error("interrupted after durable intent");
		}
	});
	for (const action of ["create", "reconcile", "create"]) {
		assert.throws(
			() => installInitial(action, action === "create" ? key : undefined),
			/RESULT_UNKNOWN/,
		);
	}
	assert.equal(stop, false);
	assertPrefix(f, []);
});

test("a successful negative probe, other rule, binding, object or generic refusal is inconclusive", (t) => {
	const f = setup(t);
	const all = f.start();
	confirmed(f, all.slice(0, 2));
	const item = all[2];
	const reason = `The secrets "${item.metadata.name}" is invalid: : ValidatingAdmissionPolicy 'pilot-initial-records' with binding 'pilot-initial-records' denied request: PILOT_INITIAL_CREATE_DENIED\n`;
	let detail;
	observe(f, (_, mode, _key, body) => {
		if (
			mode !== "--dry-run=server" ||
			body.metadata.annotations["agent-infra.agora.io/pilot-initial"] !==
				"invalid"
		)
			return;
		if (!detail) return body;
		throw Object.assign(Error("synthetic"), { stderr: detail });
	});
	for (detail of [
		"",
		"Forbidden",
		reason.replace("Policy 'pilot", "Policy 'other"),
		reason.replace("binding 'pilot", "binding 'other"),
		reason.replace("CREATE_DENIED", "OPERATION_DENIED"),
		reason.replace(item.metadata.name, "other"),
		reason + reason,
	]) {
		assert.throws(() => installInitial("create", slot(item)));
		assertPrefix(f, all.slice(0, 2));
		assert.equal(
			readdirSync(f.plan.directory).filter((n) => n.endsWith(".intent")).length,
			2,
		);
	}
});

test("management accepts only the two reviewed kubectl releases", (t) => {
	const f = setup(t);
	f.start();
	for (const version of ["v1.33.4", "v1.36.1"]) {
		f.state.gitVersion = version;
		assert.match(installInitial("inspect"), /NOT_INSTALLED/);
	}
	for (const version of [
		"v1.33.5",
		"v1.33.4+local",
		"v1.36.0",
		"v1.36.2",
		"v1.36.1-rc.1",
		"v1.36.1+local",
	]) {
		f.state.gitVersion = version;
		assert.throws(
			() => installInitial("inspect"),
			/PILOT_INITIAL_TOOL_UNAVAILABLE/,
		);
	}
	assertPrefix(f, []);
});

test("ownership, mode and physical single-link path are checked before YAML parsing", async (t) => {
	const { managerClient } = await import(
		"../deploy/ack/runners/pilot-initial-manager.ts"
	);
	const f = setup(t);
	const material = initialMaterial();
	const file = process.env.AGENT_INFRA_KUBECONFIG;
	const malformed = "invalid: [";
	writeFileSync(file, malformed);
	const check = (path) => {
		process.env.AGENT_INFRA_KUBECONFIG = path;
		assert.throws(
			() => managerClient(material),
			/RUNNER_INSTALL_PILOT_RECORD_UNKNOWN/,
		);
	};
	assert.throws(() => managerClient(material), { name: "YAMLParseError" });
	check(relative(process.cwd(), file));
	const alias = join(f.plan.directory, "alias");
	symlinkSync(file, alias);
	check(alias);
	const wrongMode = join(f.plan.directory, "readonly");
	writeFileSync(wrongMode, malformed, { mode: 0o400 });
	check(wrongMode);
	const other = process.getuid() + 1;
	const uid = t.mock.method(process, "getuid", () => other);
	check(file);
	uid.mock.restore();
	linkSync(file, join(f.plan.directory, "hardlink"));
	check(file);
	assertPrefix(f, []);
});

test("management uses only the pinned context, original file, static login and TLS target", (t) => {
	const f = setup(t);
	const [item] = f.start();
	const path = process.env.AGENT_INFRA_KUBECONFIG;
	const original = read(path);
	const attempt = () => installInitial("create", slot(item));
	for (const code of ["ENOENT", "EACCES"]) {
		f.state.toolError = code;
		assert.throws(attempt, /PILOT_INITIAL_TOOL_UNAVAILABLE/);
	}
	delete f.state.toolError;
	mount("initial.json", {
		...f.plan,
		manager: { ...f.plan.manager, sha256: "0".repeat(64) },
	});
	assert.throws(attempt, /digest===sha256/);
	f.files();
	process.env.KUBECONFIG = path;
	delete process.env.AGENT_INFRA_KUBECONFIG;
	assert.throws(attempt);
	process.env.AGENT_INFRA_KUBECONFIG = path;
	for (const mutate of [
		(c) => {
			c["current-context"] = "other";
		},
		(c) => {
			c.clusters[0].cluster.server = "https://other.invalid";
		},
		(c) => {
			c.clusters[0].cluster["certificate-authority-data"] = "wrong";
		},
		(c) => {
			c.users[0].user.as = "other";
		},
		(c) => {
			c.users[0].user.exec = { command: "ignored" };
		},
		(c) => {
			c.clusters[0].cluster["insecure-skip-tls-verify"] = true;
		},
	]) {
		const config = structuredClone(original);
		mutate(config);
		writeFileSync(path, JSON.stringify(config));
		assert.throws(attempt);
	}
	writeFileSync(path, JSON.stringify(original));
	f.log.race = () => writeFileSync(path, JSON.stringify(original) + " ");
	assert.throws(attempt);
	assertPrefix(f, []);
});

test("unversioned original bytes and intent permit only original-number reconciliation", (t) => {
	const f = setup(t);
	const { version, manager, device, inode, ...plan } = f.plan;
	mount("initial.json", plan);
	const { proposal } = initialMaterial();
	const [first, second] = proposal.items;
	const text = JSON.stringify(proposal);
	// Golden bytes of the old renderer with only the variable plan hash normalized.
	assert.equal(
		pilotDigest(
			JSON.stringify(proposal.items.slice(0, 2)).replaceAll(
				digest(plan),
				"0".repeat(64),
			),
		),
		"23cd19f141b17576e70358256b60e604ab42f0bdfb109388a11e576c70a11aca",
	);
	assert(!text.includes("PILOT_INITIAL_OPERATION_DENIED"));
	const save = (path, text) =>
		writeFileSync(join(plan.directory, path), text, { mode: 0o600 });
	save("pilot-initial.json", text);
	const planSha256 = digest(plan);
	const key = slot(first);
	save(
		"initial-" + key + ".intent",
		JSON.stringify({
			change: plan.change,
			planSha256,
			slot: key,
			body: digest(first),
		}),
	);
	const live = structuredClone(first);
	Object.assign(live.metadata, {
		uid: "original",
		resourceVersion: "7",
		generation: 1,
	});
	live.status = { observedGeneration: 1, typeChecking: {} };
	f.items.set(key, live);
	const receipt = {
		auditId: initialChange,
		uid: "original",
		resourceVersion: "7",
		createdAt: Date.now(),
		stage: "ResponseComplete",
		verb: "create",
		code: 201,
		change: plan.change,
		clusterUid: plan.control.clusterUid,
		installation: plan.control.installation,
		namespaceUid: "",
		slot: key,
		bodySha256: digest(first),
		user: plan.operator.username,
	};
	const pins = {
		...f.attested,
		planSha256,
		receipts: [receipt],
		observedAt: Date.now(),
		unsettled: [],
		next: slot(second),
	};
	mount("initial-pins.json", pins);
	f.state.manager = management;
	assert.match(installInitial("reconcile"), /PARTIAL_NEXT/);
	for (const action of ["inspect", "verify", "create"])
		assert.throws(() =>
			installInitial(action, action === "create" ? slot(second) : undefined),
		);
	for (const action of ["prepare", "verify"])
		assert.throws(() => initialControl(action));
	mount("initial-pins.json", { ...pins, change: "other" });
	assert.throws(() => installInitial("reconcile"));
	mount("initial-pins.json", pins);
	save("pilot-initial.json", text + " ");
	assert.throws(() => installInitial("reconcile"));
	assert.equal(f.attempts.length, 0);
});

test("a different physical directory or substituted full proposal cannot start", (t) => {
	const f = setup(t);
	const [first] = f.start();
	const create = () => installInitial("create", slot(first));
	mount("initial.json", { ...f.plan, inode: f.plan.inode + 1 });
	assert.throws(create, /stat.ino/);
	f.files();
	mount("initial-pins.json", { ...f.attested, proposalSha256: digest([]) });
	assert.throws(create);
	f.attest();
	const path = join(f.plan.directory, "pilot-initial.json");
	const proposal = read(path);
	proposal.items.at(-1).metadata.name = "other";
	writeFileSync(path, JSON.stringify(proposal));
	assert.throws(create);
	assertPrefix(f, []);
});

test("last permission change after intent never reaches create", (t) => {
	const f = setup(t);
	const [first] = f.start();
	const create = () => installInitial("create", slot(first));
	observe(f, (_, mode, _key, body) => {
		if (
			mode === "--raw" &&
			body.spec.resourceAttributes.verb === "get" &&
			readdirSync(f.plan.directory).some((n) => n.endsWith(".intent"))
		) {
			return { ...body, status: { allowed: false } };
		}
	});
	assert.throws(create, /RESULT_UNKNOWN/);
	assert.throws(create, /RESULT_UNKNOWN/);
	assertPrefix(f, []);
});

test("a change crossing midnight expires on the final pre-send check", (t) => {
	let now = Date.parse("2026-12-29T23:59:30+08:00");
	t.mock.method(Date, "now", () => now);
	const f = setup(t);
	const [first] = f.start();
	observe(f, (_, mode, _key, body) => {
		if (
			mode === "--raw" &&
			body.spec.resourceAttributes.verb === "get" &&
			readdirSync(f.plan.directory).some((n) => n.endsWith(".intent"))
		)
			now = f.plan.expires;
	});
	assert.throws(() => installInitial("create", slot(first)), /RESULT_UNKNOWN/);
	assert.equal(now, f.plan.expires);
	assertPrefix(f, []);
});

test("pinned Homebrew client and embedded certificate config remain management-only", (t) => {
	const f = setup(t);
	f.plan.manager.binary = "/opt/homebrew/bin/kubectl";
	f.attested.planSha256 = digest(f.plan);
	f.files();
	f.state.brew = true;
	const config = read(process.env.AGENT_INFRA_KUBECONFIG);
	config.users[0].user = {
		"client-certificate-data": encoded("synthetic-public"),
		"client-key-data": encoded("synthetic-private"),
	};
	writeFileSync(process.env.AGENT_INFRA_KUBECONFIG, JSON.stringify(config));
	const [first] = f.start();
	assert.match(installInitial("inspect"), /NOT_INSTALLED/);
	f.log.race = () => {
		f.state.manager = {
			...management,
			groups: [...management.groups, "changed"],
		};
	};
	assert.throws(
		() => installInitial("create", slot(first)),
		/plan.operator.groups/,
	);
	assertPrefix(f, []);
});

const privateRelease = process.env.PILOT_TEST_ARM64_KUBECTL;
const privateSha =
	"9092778abaef3079449da4cd70ded0e4be112480c93efcdeace3155968d1d133";
const privateSuffix =
	".local/state/agent-infra/tools/pilot-initial/kubectl-v1.36.1";
function privatePlan(t) {
	const f = setup(t);
	const home = mkdtempSync(join(dirname(f.plan.directory), "private-account-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const binary = join(home, privateSuffix);
	Object.assign(f.plan.manager, { binary, sha256: privateSha });
	f.attested.planSha256 = digest(f.plan);
	f.files();
	return { f, home, binary };
}

test("shared readers accept only a canonical private plan without opening the manager's file", (t) => {
	const { f, binary } = privatePlan(t);
	for (const path of [
		privateSuffix,
		"/" + privateSuffix,
		binary + "/",
		binary + "-copy",
		binary.replace("/.local/", "/../.local/"),
		binary.replace("/tools/", "//tools/"),
	]) {
		mount("initial.json", {
			...f.plan,
			manager: { ...f.plan.manager, binary: path },
		});
		assert.throws(() => initialMaterial());
	}
	f.files();
	const [item] = f.start();
	assert.throws(
		() => installInitial("create", slot(item)),
		/PILOT_INITIAL_TOOL_UNAVAILABLE/,
	);
	assertPrefix(f, []);
});

if (privateRelease) {
	const fs = (await import("node:fs")).default;
	const os = (await import("node:os")).default;
	const cp = (await import("node:child_process")).default;
	const { syncBuiltinESMExports } = await import("node:module");
	const { managerClient } = await import(
		"../deploy/ack/runners/pilot-initial-manager.ts"
	);
	const bytes = readFileSync(privateRelease);
	assert.equal(pilotDigest(bytes), privateSha);

	function privateFixture(t) {
		const { f, home, binary } = privatePlan(t);
		const account = { uid: process.getuid(), homedir: home };
		const host = {
			arch: "arm64",
			account,
			executions: 0,
			version: {
				platform: "darwin/arm64",
				gitVersion: "v1.36.1",
				gitTreeState: "clean",
				gitCommit: "756939600b9a7180fc2df6550a4585b638875e67",
			},
		};
		// Model the account database, platform and trusted system ancestors
		// above the sandbox. The home, directories, file, hashes and ACLs are real.
		const stat = fs.lstatSync;
		const exec = cp.execFileSync;
		const mocks = [
			t.mock.method(os, "arch", () => host.arch),
			t.mock.method(os, "userInfo", () => host.account),
			t.mock.method(fs, "lstatSync", (path, ...args) => {
				const s = stat(path, ...args);
				if (typeof path === "string" && home.startsWith(path + "/") && s) {
					s.uid = 0;
					s.mode &= ~0o022;
				}
				return s;
			}),
			t.mock.method(cp, "execFileSync", (tool, args, opts) => {
				if (tool !== binary) return exec(tool, args, opts);
				host.executions++;
				if (args[5] === "version")
					return JSON.stringify({ clientVersion: host.version });
				return exec("/usr/local/bin/kubectl", args, opts);
			}),
		];
		syncBuiltinESMExports();
		t.after(() => {
			for (const mock of mocks) mock.mock.restore();
			syncBuiltinESMExports();
		});
		const all = f.start();
		mkdirSync(dirname(binary), { recursive: true, mode: 0o700 });
		const put = () => writeFileSync(binary, bytes, { mode: 0o700, flag: "wx" });
		put();
		process.env.PATH = f.plan.directory;
		return { f, host, account, binary, all, put };
	}

	test("private release checks the real filesystem and exact official build before login", (t) => {
		const { f, host, account, binary, put } = privateFixture(t);
		const open = () => managerClient(initialMaterial());
		const reject = () => assert.throws(open, /PILOT_INITIAL_TOOL_UNAVAILABLE/);
		host.arch = "x64";
		reject();
		host.arch = "arm64";
		host.account = { ...account, uid: 0 };
		reject();
		host.account = { ...account, uid: account.uid + 1 };
		reject();
		host.account = { ...account, homedir: process.env.HOME };
		reject();
		host.account = account;
		const material = initialMaterial();
		const euid = t.mock.method(process, "geteuid", () => account.uid + 1);
		assert.throws(
			() => managerClient(material),
			/PILOT_INITIAL_TOOL_UNAVAILABLE/,
		);
		euid.mock.restore();
		const parent = dirname(binary);
		const ancestor = dirname(parent);
		for (const [path, mode] of [
			[ancestor, 0o722],
			[binary, 0o600],
			[binary, 0o722],
		]) {
			fs.chmodSync(path, mode);
			reject();
			fs.chmodSync(path, 0o700);
		}
		for (const path of [binary, parent]) {
			fs.renameSync(path, path + ".original");
			symlinkSync(path + ".original", path);
			reject();
			fs.unlinkSync(path);
			fs.renameSync(path + ".original", path);
		}
		linkSync(binary, binary + ".other");
		reject();
		fs.unlinkSync(binary + ".other");
		const acl = (path, rule) =>
			cp.execFileSync("/bin/chmod", ["+a", rule, path], { stdio: "pipe" });
		const clear = (path) =>
			cp.execFileSync("/bin/chmod", ["-N", path], { stdio: "pipe" });
		for (const [path, rule] of [
			[ancestor, "everyone allow delete_child"],
			[binary, "everyone allow write"],
		]) {
			acl(path, rule);
			try {
				reject();
			} finally {
				clear(path);
			}
		}
		rmSync(binary);
		writeFileSync(binary, "unapproved", { mode: 0o700 });
		reject();
		f.plan.manager.sha256 = pilotDigest("unapproved");
		f.files();
		reject();
		f.plan.manager.sha256 = privateSha;
		f.files();
		rmSync(binary);
		put();
		assert.equal(host.executions, 0);
		const version = host.version;
		for (const patch of [
			{ gitVersion: "v1.33.4" },
			{ gitTreeState: "dirty" },
			{ gitCommit: "other" },
			{ platform: "darwin/amd64" },
		]) {
			host.version = { ...version, ...patch };
			reject();
		}
		assert.equal(host.executions, 4);
		host.version = version;
		acl(parent, "everyone deny delete");
		try {
			open();
		} finally {
			clear(parent);
		}
		assert.equal(host.executions, 5);
		assertPrefix(f, []);
	});

	test("private replacement before intent or at the last permission review never sends", (t) => {
		const { f, binary, all, put } = privateFixture(t);
		const create = () => installInitial("create", slot(all[0]));
		const swap = () => {
			rmSync(binary);
			put();
		};
		f.log.race = swap;
		assert.throws(create);
		assert(!readdirSync(f.plan.directory).some((n) => n.endsWith(".intent")));
		let replaced = false;
		observe(f, (_, mode, _key, body) => {
			if (
				!replaced &&
				mode === "--raw" &&
				body.spec.resourceAttributes.verb === "get" &&
				readdirSync(f.plan.directory).some((n) => n.endsWith(".intent"))
			) {
				replaced = true;
				swap();
			}
		});
		assert.throws(create, /RESULT_UNKNOWN/);
		assert(replaced);
		assert.throws(create, /RESULT_UNKNOWN/);
		assert.throws(() => installInitial("reconcile"), /RESULT_UNKNOWN/);
		assertPrefix(f, []);
	});

	test("private management covers all four actions without a tool on the verifying accounts", (t) => {
		const { f, host, binary, all } = privateFixture(t);
		assert.match(installInitial("inspect"), /NOT_INSTALLED/);
		for (const item of all) {
			assert.equal(
				installInitial("create", slot(item)),
				"PILOT_INITIAL_AWAITING_ORIGINAL",
			);
			f.pin(item);
		}
		for (const action of ["verify", "reconcile"])
			assert.equal(installInitial(action), "PILOT_INITIAL_RECORDS_CONFIRMED");
		assertPrefix(f, all);
		rmSync(binary);
		f.handOver();
		for (const role of parties) {
			host.account = {
				uid: process.getuid() + 1,
				homedir: join(f.plan.directory, role),
			};
			f.state.role = role;
			initialControl("verify");
		}
	});
}
