import assert from "node:assert/strict";
import cp from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import {
	pilotDigest,
	pilotKey,
	pilotNamespace,
} from "../../deploy/ack/pilot-version.ts";
import { creationIntent } from "../../deploy/ack/runners/pilot-creation.ts";
import { pilotAdmission } from "../../deploy/ack/runners/pilot-input-policy.ts";
import { measurePilotInput } from "../../deploy/ack/runners/pilot-version-source.ts";
import { fixture, privateScope } from "./pilot-input-fixture.mjs";
import { issuedGrant, readAuthority, service } from "./pilot-service.mjs";

const read = (path) => JSON.parse(fs.readFileSync(path, "utf8"));
const put = (path, value) => {
	fs.writeFileSync(`${path}.next`, JSON.stringify(value), { mode: 0o600 });
	fs.renameSync(`${path}.next`, path);
};
const file = (root, n) =>
	join(root, `pilot-history-${String(n).padStart(12, "0")}.json`);
const hash = (value) => pilotDigest(JSON.stringify(value));
const encode = (data) => Buffer.from(data).toString("base64");
const preload = ["--import", import.meta.filename];

// Preload only inside isolated CLI processes. Replace transports and OS-owned
// mounts, leaving controlClient, queryPilotCustodian and the CLI unchanged.
if (process.execArgv.includes(import.meta.filename)) {
	process.execArgv.splice(0, 2);
	const { attach } = await import("./pilot-control-boundary.mjs");
	const home = process.env.HOME;
	const path = (name) => join(home, "independent", name);
	const statePath = join(home, "service.json");
	const clock = Date.now;
	Date.now = () => clock() + Number(fs.readFileSync(path("offset"), "utf8"));
	const control = read(path("control.json"));
	attach({
		role: "writer",
		control,
		override(command, resource, name) {
			if (command === "get" && resource === "secret") {
				const journal = name === "pilot-installation-witness";
				const value = read(path(journal ? "journal" : "approval"));
				return {
					apiVersion: "v1",
					kind: "Secret",
					type: "Opaque",
					metadata: {
						name,
						namespace: pilotNamespace,
						uid: journal ? "journal" : "approval",
						resourceVersion: String(value.sequence ?? 1),
					},
					data: { record: encode(JSON.stringify(value)) },
				};
			}
		},
	});
	const stat = fs.lstatSync;
	fs.lstatSync = (p, ...args) =>
		stat(
			typeof p === "string" && p.startsWith("/etc/agent-infra/pilot-control/")
				? path(p.split("/").at(-1))
				: p,
			...args,
		);
	const spawn = cp.spawnSync;
	cp.spawnSync = (bin, args, opts) => {
		if (bin === process.execPath) {
			const child = spawn(bin, [...preload, ...args], opts);
			if (
				args[1] === "pilot-submit" &&
				read(statePath).scenario === "invalid-receipt" &&
				child.status === 0
			)
				child.stdout = "unexpected fixture receipt\n";
			return child;
		}
		assert.ok(["git", "/usr/bin/python3"].includes(bin));
		return spawn(bin, args, opts);
	};
	const exec = cp.execFileSync;
	// Move a real synthetic Git ref at a transport boundary, leaving the
	// protected API view and the originally approved commit untouched.
	function drift(phase) {
		const move = read(path("app")).move;
		if (move?.phase === phase)
			exec("git", ["-C", join(home, "app"), "update-ref", "HEAD", move.sha], {
				stdio: "pipe",
			});
	}
	cp.execFileSync = (bin, args, opts) => {
		if (bin === "gh") {
			const endpoint = args.at(-1).split("agent-infra/").at(-1);
			const { main, selection, protectedBranch } = read(path("app"));
			if (endpoint === "branches/main")
				return Buffer.from(
					JSON.stringify({
						name: "main",
						protected: protectedBranch,
						commit: { sha: main },
					}),
				);
			if (endpoint.startsWith("compare/")) {
				const [from, to] = endpoint.slice(8).split("...");
				exec(
					"git",
					["-C", join(home, "app"), "merge-base", "--is-ancestor", from, to],
					{ stdio: "pipe" },
				);
				return Buffer.from(
					JSON.stringify({ status: from === to ? "identical" : "ahead" }),
				);
			}
			assert.equal(
				endpoint,
				`contents/deploy/ack/pilot-selection.json?ref=${main}`,
			);
			drift("contents");
			const body = JSON.stringify(selection);
			return Buffer.from(
				JSON.stringify({
					type: "file",
					path: "deploy/ack/pilot-selection.json",
					encoding: "base64",
					size: body.length,
					content: encode(body),
				}),
			);
		}
		assert.ok(["git", "/usr/local/bin/kubectl"].includes(bin));
		if (bin === "git" && args.includes("fetch")) {
			assert.equal(args.at(-2), "ssh://git@fixture.invalid/ai/helm.git");
			return exec(
				bin,
				[...args.slice(0, -2), join(home, "source"), args.at(-1)],
				{ ...opts, env: { ...opts.env, GIT_ALLOW_PROTOCOL: "file" } },
			);
		}
		return exec(bin, args, opts);
	};
	cp.execFile = (bin, args, _opts, callback) => {
		assert.equal(bin, "kubectl");
		return {
			stdin: {
				on() {},
				end(input) {
					const argv = args.slice(args.includes("--server") ? 7 : 3);
					const state = read(statePath);
					const before = state.trace.length;
					if (argv.includes("--ignore-not-found")) state.trace.push("precheck");
					if (
						argv[2]?.endsWith("/secrets") &&
						state.scenario === "after-attempt"
					)
						process.exit(12);
					// The server enforces the pre-issued query window independently
					// of the grant file read by the installation CLI.
					const client =
						state.queryWindow && state.role === "pilot-status"
							? {
									...state,
									authority: { ...state.authority, ...state.queryWindow },
								}
							: state;
					const result = service(client, "writer", argv, input);
					if (state.trace.length > before) {
						if (state.creation && state.role === "pilot-create") {
							// Independent, preconfigured one-shot create closes on server success.
							state.role = "pilot-status";
							if (!state.queryWindow && state.scenario !== "late-audit")
								put(
									path(`${state.creation.operation}.creation.json`),
									state.creation,
								);
						}
						put(statePath, state);
						drift(state.trace.at(-1));
					}
					callback(
						result.status ? { code: result.status } : null,
						result.stdout,
						result.stderr,
					);
				},
			},
		};
	};
	syncBuiltinESMExports();
}

export function setup(
	t,
	{
		start = true,
		scenario = "normal",
		later = false,
		unrelated = false,
		separateWindows = false,
	} = {},
) {
	const f = fixture(t);
	const { git, plan, binding, records, state, app, dir } = f;
	const path = (name) => join(f.independent, name);
	const mount = (name, value) => put(path(name), value);
	mount("offset", 0);
	const { version } = binding;
	const { operation } = plan;
	const a = state.authority;
	state.scenario = scenario;
	const tree = git("rev-parse", `${binding.helmCommit}^{tree}`);
	git("read-tree", tree);
	const target = `agent-infra/${plan.aliasTargets[0]}`;
	git("update-index", "--chmod=+x", target);
	const previous = git("write-tree");
	const commit = (tree, parent, message) =>
		git("commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message);
	const base = commit(previous, null, "start");
	const A = commit(previous, base, "unrelated A");
	const B = commit(tree, A, "alias mode B");
	const C = commit(tree, B, "unrelated C");
	const D = commit(previous, C, "later D");
	git("update-ref", "refs/heads/main", unrelated ? A : later ? D : C);
	git("update-ref", "refs/remotes/origin/main", C);
	binding.helmCommit = B;
	plan.helmMain = C;
	const bytes = f.reference();
	plan.sha256 = pilotDigest(bytes);
	plan.scopeSha256 = privateScope(plan);
	const day = 86400000;
	if (separateWindows) {
		state.queryWindow = {
			notBefore: plan.notBefore + day,
			expires: plan.expires + day,
		};
	} else plan.expires += 2 * day;
	a.expires = plan.expires;
	const { sha256, scopeSha256, ...inventory } = plan;
	const frozen = { ...inventory, sha256, scopeSha256 };
	put(f.planPath, frozen);
	const selection = { version, sha256 };
	f.sourceSha = f.publish(JSON.stringify(selection));
	git("-C", app, "update-ref", "refs/remotes/origin/main", f.sourceSha);
	mount("app", { main: f.sourceSha, selection, protectedBranch: true });
	mount("github", "synthetic");
	const release = {
		operation,
		approvedAppSha: f.sourceSha,
		approvedMainSha: f.sourceSha,
		...selection,
	};
	mount(`${operation}.selection.json`, release);
	mount(`${operation}.inventory.json`, {
		root: f.root,
		directory: f.store,
		plan: inventory,
	});
	const scope = {
		repository: "AgoraIO-Extensions/agent-infra",
		ref: "refs/heads/main",
		version,
	};
	Object.assign(a, {
		approvedAppSha: f.sourceSha,
		scope,
		selection,
		binding,
		planSha256: hash(frozen),
		scopeSha256,
		policies: pilotAdmission(version, plan.installer, operation, hash(frozen)),
	});
	const control = {
		...readAuthority(state, "control.json"),
		server: "https://control.invalid",
		caSha256: pilotDigest("synthetic ca"),
		kubectlSha256: pilotDigest("synthetic kubectl"),
		approvalUid: "approval",
		journalUid: "journal",
	};
	const identity = {
		clusterUid: "cluster",
		namespaceUid: plan.namespaceUid,
		installation: "installation",
		custodian: "reviewer",
	};
	const origin = {
		...identity,
		count: 0,
		head: null,
		unresolved: [],
		...Object.fromEntries(
			["inventory", "cutover", "barred", "check", "review", "decision"].map(
				(name) => [`${name}Sha256`, pilotDigest(name)],
			),
		),
	};
	const journal = {
		...identity,
		origin,
		sequence: 0,
		sha256: hash(origin),
		events: [],
	};
	control.initialTip = {
		sequence: 0,
		sha256: hash(origin),
		originSha256: hash(origin),
	};
	mount("control.json", control);
	mount("client.json", {
		apiVersion: "v1",
		kind: "Config",
		"current-context": "control",
		clusters: [
			{
				name: "control",
				cluster: {
					server: control.server,
					"certificate-authority-data": encode("synthetic ca"),
				},
			},
		],
		contexts: [
			{ name: "control", context: { cluster: "control", user: "control" } },
		],
		users: [
			{
				name: "control",
				user: { tokenFile: "/etc/agent-infra/pilot-control/token" },
			},
		],
	});
	const approval = { ...identity, approvals: [] };
	const tip = () => ({ sequence: journal.sequence, sha256: journal.sha256 });
	function advance(event) {
		const sequence = journal.sequence + 1;
		const row = { sequence, sha256: journal.sha256, event };
		const record = JSON.stringify(row);
		journal.events.push(record);
		Object.assign(journal, { sequence, sha256: pilotDigest(record) });
		return row;
	}
	function seed(event) {
		const row = advance(event);
		put(file(records, row.sequence), row);
	}
	function approved(p, prefixSha256) {
		const {
			operation,
			installer,
			sha256,
			scopeSha256,
			notBefore,
			expires,
			binding: { version },
		} = p;
		const content = {
			installer,
			sha256,
			scopeSha256,
			prefixSha256,
			scope: { ...scope, version },
			planSha256: hash(p),
		};
		mount(`${operation}.review.json`, {
			installer,
			sha256,
			scopeSha256,
			planSha256: hash(p),
		});
		const item = {
			operation,
			version,
			notBefore,
			expires,
			state: "approved",
			permissions: [],
			content,
		};
		approval.approvals.push(item);
		seed({ version, operation, state: "reserved" });
		return {
			item,
			intent: creationIntent({ ...content, operation, version, ...identity }),
		};
	}
	function historical(id, letter) {
		const version = `pv1-${letter.repeat(32)}`;
		const operation = `${letter.repeat(8)}-1111-4111-8111-111111111111`;
		const p = {
			...inventory,
			operation,
			binding: { ...binding, helmCommit: id, version },
			helmMain: id,
		};
		git("update-ref", "refs/remotes/origin/main", id);
		const m = measurePilotInput(
			f.root,
			p.binding,
			id,
			p.files,
			p.aliasTargets,
			p.references,
			p.capacityBytes,
		);
		const original = { ...p, sha256: m.sha256, scopeSha256: m.scopeSha256 };
		fs.mkdirSync(join(records, operation), { mode: 0o700 });
		put(join(records, operation, "original"), original);
		const { intent } = approved(original, m.prefixSha256);
		const uid = `previous-${letter}`;
		mount(`${operation}.creation.json`, {
			stage: "ResponseComplete",
			verb: "create",
			code: 201,
			auditId: operation,
			uid,
			resourceVersion: "20",
			createdAt: Date.now() - 10,
			clusterUid: "cluster",
			namespaceUid: plan.namespaceUid,
			namespace: pilotNamespace,
			resource: "secrets",
			name: pilotKey(version),
			user: plan.installer,
			operation,
			planSha256: hash(original),
		});
		for (const state of ["submitted", "observed", "confirmed"])
			seed({
				version,
				operation,
				state,
				intent,
				...(state !== "submitted" && { uid }),
			});
	}
	if (start) historical(base, "a");
	if (later) historical(D, "d");
	git("update-ref", "refs/remotes/origin/main", C);
	const measured = measurePilotInput(
		f.root,
		binding,
		C,
		plan.files,
		plan.aliasTargets,
		plan.references,
		plan.capacityBytes,
	);
	const { item, intent } = approved(frozen, measured.prefixSha256);
	if (separateWindows) item.expires += 2 * day;
	const grant = (action, records) =>
		item.permissions.push({ action, role: "writer", records });
	grant("status", {});
	grant("verify", {
		plan: hash(frozen),
		selection: hash(release),
		approval: scopeSha256,
	});
	for (const action of [
		"submitted",
		"requireTip",
		"observed",
		"confirmed",
		"requireOriginal",
	])
		grant(action, { intent });
	for (const [purpose, actions] of [
		["pilot-prepare", ["prepare"]],
		["pilot-create", ["intent", "submit"]],
		["pilot-status", ["observe", "confirm", "status"]],
	]) {
		const permit = issuedGrant({ ...state, role: purpose }, false);
		if (purpose === "pilot-status" && separateWindows)
			Object.assign(permit, state.queryWindow);
		mount(`${operation}.${purpose}.json`, permit);
		for (const action of actions)
			grant(`pilot-${action}`, { plan: hash(frozen), permit: hash(permit) });
	}
	mount("approval", approval);
	mount("journal", journal);
	mount("witness.json", tip());
	f.flush();
	// The independent audit is published after the write window closes,
	// before the next day's read window. Neither permit is reissued.
	function advanceClock(offset) {
		mount("offset", offset);
		const creation = read(join(dir, "service.json")).creation;
		const name = `${operation}.creation.json`;
		if (
			separateWindows &&
			creation &&
			Date.now() + offset >= plan.expires &&
			!fs.existsSync(path(name))
		)
			mount(name, creation);
	}
	const seen = [];
	function witness() {
		const next = file(records, journal.sequence + 1);
		if (!fs.existsSync(next)) return;
		const state = ["submitted", "observed", "confirmed"][seen.length];
		const event = { version, operation, state, intent };
		if (state !== "submitted")
			event.uid = read(path(`${operation}.creation.json`)).uid;
		const text = fs.readFileSync(next, "utf8");
		if (!text) return;
		assert.equal(
			text,
			JSON.stringify({
				sequence: journal.sequence + 1,
				sha256: journal.sha256,
				event,
			}),
		);
		advance(event);
		seen.push(state);
		mount("journal", journal);
		mount("witness.json", tip());
	}
	function startRun({
		root = records,
		pipe = true,
		extra = [],
		hint = "",
	} = {}) {
		const child = cp.spawn(
			process.execPath,
			[
				...preload,
				"deploy/ack/runners/pilot-sync.ts",
				"reconcile",
				"--deployment-root",
				f.root,
				"--records",
				root,
				...extra,
			],
			{
				env: {
					...f.env,
					PATH: `${f.bin}:${f.env.PATH}`,
					AGENT_INFRA_SOURCE_WORKTREE: app,
					AGENT_INFRA_KUBECONFIG: join(dir, "config"),
					PILOT_AUTHORITY_DIR: "/synthetic-authority",
					PILOT_INPUT_PLAN: "ignored",
					NOTIFICATION: hint,
				},
				stdio: ["ignore", "pipe", "pipe", pipe ? "pipe" : "ignore"],
				timeout: 90000,
			},
		);
		let stdout = "";
		let stderr = "";
		let privateRows = "";
		child.stdout.on("data", (d) => {
			stdout += d;
		});
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		child.stdio[3]?.on("data", (d) => {
			privateRows += d;
		});
		const done = new Promise((resolve, reject) =>
			child.once("close", (code, signal) => {
				try {
					f.reload();
					if (signal) return resolve({ signal });
					assert.equal(stderr, "");
					assert.doesNotMatch(
						stdout,
						/synthetic|fixture|[a-f0-9]{32}|\/|\.json/,
					);
					resolve({
						...JSON.parse(stdout),
						code,
						rows: privateRows
							.trim()
							.split("\n")
							.filter(Boolean)
							.map((row) => JSON.parse(row)),
					});
				} catch (error) {
					reject(error);
				}
			}),
		);
		return { child, done };
	}
	const timer = setInterval(() => {
		if (!f.pause) witness();
	}, 25);
	t.after(() => clearInterval(timer));
	return Object.assign(f, {
		base,
		A,
		B,
		C,
		D,
		advanceClock,
		seen,
		item,
		approval,
		selection,
		journal,
		path,
		mount,
		tip,
		witness,
		startRun,
		run: (opts) => startRun(opts).done,
	});
}

// The older single-version test owner assumes four events. Reuse its native
// job and unit observation, but bind the read grant to this full journal.
export async function consumeVersion(f) {
	const { beginRead } = await import("./pilot-delivery.mjs");
	const { useDeliveryOwner } = await import("./pilot-delivery-owner.mjs");
	const { selectCustodian, queryPilotCustodian, reply } = await import(
		"./pilot-custodian.mjs"
	);
	const { bootstrapPilot } = await import(
		"../../deploy/ack/pilot-bootstrap.ts"
	);
	const { state } = f;
	const execution = beginRead(f);
	state.witness = f.tip();
	const grant = issuedGrant(state);
	function answer(request) {
		const action = request.action.replace("reader-", "execution-");
		useDeliveryOwner(() => state);
		const [row] = queryPilotCustodian({ ...request, action });
		selectCustodian(answer);
		if (!row?.versionApproval || f.item.state !== "approved") return [];
		if (action === request.action) return [row];
		const { approved, usage, versionApproval } = row;
		return [
			reply(request, f.binding.version, f.tip(), {
				permit: hash(grant),
				publication: execution.releaseSha256,
				unit: hash(approved),
				installation: f.binding.installationId,
				original: f.plan.operation,
				approval: hash(versionApproval),
				usage: hash(usage),
			}),
		];
	}
	selectCustodian(answer);
	const kube = (client) => (args, _timeout, input) => {
		const result = service(state, client, args, input);
		assert.equal(result.status, 0);
		return result.stdout;
	};
	const exec = cp.execFileSync;
	cp.execFileSync = (bin, args, opts) => {
		if (
			bin !== "git" ||
			args[args.indexOf("-C") + 1] !== f.app ||
			opts.env.GIT_ALLOW_PROTOCOL !== ""
		) {
			f.privateCalls++;
			throw Error("deployment transport denied");
		}
		return exec(bin, args, opts);
	};
	syncBuiltinESMExports();
	try {
		return bootstrapPilot(
			fs.mkdtempSync(join(f.dir, "read-")),
			f.app,
			{ source: { sha: f.sourceSha } },
			execution,
			undefined,
			kube("ordinary"),
			kube("reader"),
			grant,
		).inputs.context.sourceCommit;
	} finally {
		cp.execFileSync = exec;
		syncBuiltinESMExports();
	}
}

// Exercise the published pipeline verbatim apart from the isolated Node
// launcher. Compare its caller's array over stdin; never echo private rows.
export async function bashReconcile(f, failReceiver = false) {
	const doc = fs.readFileSync(
		new URL("../../deploy/ack/runners/PILOT-INPUT.md", import.meta.url),
		"utf8",
	);
	const example = doc.split("```bash\n")[1].split("\n```")[0];
	assert.ok(
		example.includes(
			"/usr/local/bin/node deploy/ack/runners/pilot-sync.ts reconcile",
		),
	);
	const script = [
		failReceiver ? 'mapfile() { builtin mapfile "$@"; return 23; }' : "",
		example.replace(
			"/usr/local/bin/node",
			'HOME="$HOME" "$NODE" --import "$PRELOAD"',
		),
		"result=$?",
		"IFS= read -r expected",
		`if (( \${#candidates[@]} )); then [[ \${candidates[0]} == "$expected" ]] || exit 97; fi`,
		`printf "%d %d %d\\n" "$producer_status" "$receiver_status" "\${#candidates[@]}"`,
		'exit "$result"',
	].join("\n");
	const child = cp.spawn("bash", ["--noprofile", "--norc", "-c", script], {
		env: {
			...f.env,
			NODE: process.execPath,
			PRELOAD: import.meta.filename,
			DEPLOYMENT_ROOT: f.root,
			RECORDS: f.records,
			AGENT_INFRA_SOURCE_WORKTREE: f.app,
			AGENT_INFRA_KUBECONFIG: join(f.dir, "config"),
			PILOT_AUTHORITY_DIR: "/synthetic-authority",
		},
		stdio: "pipe",
		timeout: 90000,
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (d) => {
		stdout += d;
	});
	child.stderr.on("data", (d) => {
		stderr += d;
	});
	child.stdin.end(
		`${JSON.stringify({
			repositorySha256: f.binding.repositorySha256,
			installationId: f.binding.installationId,
			helmCommit: f.B,
		})}\n`,
	);
	const code = await new Promise((resolve, reject) =>
		child.once("error", reject).once("close", resolve),
	);
	f.reload();
	assert.ok(/^\d+ \d+ \d+\n$/.test(stdout));
	assert.ok(!/synthetic|fixture|[a-f0-9]{32}|\/|\.json/.test(stderr));
	const [producer, receiver, count] = stdout.trim().split(" ").map(Number);
	return {
		report: JSON.parse(stderr),
		result: [code, producer, receiver, count],
	};
}
