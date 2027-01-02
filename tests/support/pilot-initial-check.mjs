import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs, {
	copyFileSync,
	globSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const entry = "deploy/ack/runners/pilot-initial-run.ts";
const sha = (value) => createHash("sha256").update(value).digest("hex");
const native = {
	skip:
		process.platform !== "darwin" ||
		process.arch !== "arm64" ||
		!process.getuid(),
};

function emptyDirectory(t) {
	const dir = mkdtempSync(join(tmpdir(), "initial-check-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}
function run(cwd, args = ["check"], env = {}, tree = root) {
	return spawnSync(process.execPath, [join(tree, entry), ...args], {
		cwd,
		env,
		encoding: "utf8",
		timeout: 20000,
	});
}
function report(result) {
	assert.equal(result.status, 2, result.stderr);
	assert.equal(result.stderr, "");
	const data = JSON.parse(result.stdout);
	assert.equal(data.action, "check");
	assert.equal(data.readOnly, true);
	assert.equal(data.writeAuthorized, false);
	return data;
}
function measured(tree) {
	const names = globSync(
		[
			"deploy/ack/**/*.{ts,mjs}",
			"deploy/release/**/*.{ts,mjs}",
			"packages/contracts/src/**/*.ts",
			"packages/image-registry/src/**/*.ts",
			"package.json",
			"pnpm-lock.yaml",
		],
		{ cwd: tree },
	).sort();
	return {
		files: names.length,
		sha256: sha(
			JSON.stringify(
				names.map((name) => [name, sha(readFileSync(join(tree, name)))]),
			),
		),
	};
}
test(
	"initial check: the real CLI measures its checkout and Node without a grant, change or external socket",
	native,
	(t) => {
		const cwd = emptyDirectory(t);
		const data = report(run(cwd));
		assert.deepEqual(data.program, measured(root));
		assert.deepEqual(data.node, {
			version: process.version,
			sha256: sha(readFileSync(process.execPath)),
		});
		assert.equal(data.approval, "missing");
		assert.deepEqual(readdirSync(cwd), []);
		t.diagnostic(JSON.stringify({ program: data.program, node: data.node }));
	},
);

test(
	"initial check: every skipped operation identifies the absent evidence, producers, readers and impact",
	native,
	(t) => {
		const data = report(run(emptyDirectory(t)));
		const byId = new Map(data.checks.map((row) => [row.id, row]));
		assert.equal(byId.size, data.checks.length);
		for (const id of ["runtime", "program", "node"])
			assert.equal(byId.get(id).status, "checked");
		for (const id of [
			"approvedBytes",
			"request",
			"target",
			"credentials",
			"tools",
			"effect",
			"approval",
			"prior",
			"registration",
			"barred",
			"exclusive",
			"oldRights",
			"assignment",
			"audit",
			"clean",
		])
			assert.equal(byId.get(id).status, "missing");
		for (const id of [
			"identity",
			"access",
			"clusterUid",
			"namespaceUid",
			"runnerUid",
			"businessUid",
			"actions",
			"runners",
			"settlement",
			"pool",
			"reconcile",
			"readback",
			"auditProject",
			"auditRetention",
			"auditAccess",
		])
			assert.equal(byId.get(id).status, "not-run");
		for (const item of data.checks) {
			for (const key of ["producer", "reader", "reason"])
				assert.ok(item[key].trim().length > 0);
			assert.ok(item.affects.length > 0);
			for (const action of item.affects)
				assert.ok(
					[
						"pool",
						"prepare",
						"inspect",
						"create",
						"verify",
						"reconcile",
						"readback",
					].includes(action),
				);
		}
		for (const status of [
			"checked",
			"missing",
			"inaccessible",
			"conflict",
			"not-run",
		])
			assert.equal(
				data.counts[status],
				data.checks.filter((c) => c.status === status).length,
			);
		assert.equal(
			Object.values(data.counts).reduce((n, count) => n + count, 0),
			data.checks.length,
		);
		assert.deepEqual(data.platform, {
			os: "darwin",
			arch: "arm64",
			nonRoot: true,
		});
		assert.doesNotMatch(
			JSON.stringify(data),
			/\.invalid|\/Users\/|\.kube|PILOT_SHARED_POOL_SETTLED|PILOT_INITIAL_ROLE_VERIFIED|PILOT_INITIAL_PARTIAL_NEXT|-----BEGIN/u,
		);
		t.diagnostic(
			JSON.stringify({
				counts: data.counts,
				writeAuthorized: data.writeAuthorized,
			}),
		);
	},
);

// Keep a real, minimal copy of public code. Every other byte is local fixture data.
function smallCheckout(t) {
	const tree = emptyDirectory(t);
	for (const part of ["run", "measure", "check"]) {
		const path = `deploy/ack/runners/pilot-initial-${part}.ts`;
		mkdirSync(dirname(join(tree, path)), { recursive: true });
		copyFileSync(join(root, path), join(tree, path));
	}
	for (const path of [
		"deploy/release/sample.mjs",
		"packages/contracts/src/sample.ts",
		"packages/image-registry/src/sample.ts",
		"pnpm-lock.yaml",
		"package.json",
	]) {
		mkdirSync(dirname(join(tree, path)), { recursive: true });
		writeFileSync(
			join(tree, path),
			path === "package.json"
				? JSON.stringify({ type: "module" })
				: "synthetic-only",
		);
	}
	return tree;
}
function row(data, id) {
	const found = data.checks.find((item) => item.id === id);
	assert.ok(found, id);
	return found;
}

test(
	"initial check: required inputs missing, denied or redirected do not suppress the independent Node measurement",
	native,
	(t) => {
		const tree = smallCheckout(t);
		const cwd = emptyDirectory(t);
		const read = () => report(run(cwd, ["check"], {}, tree));
		const first = read();
		assert.deepEqual(first.program, measured(tree));
		writeFileSync(join(tree, "deploy/release/different.ts"), "synthetic-extra");
		const second = read();
		assert.equal(second.program.files, first.program.files + 1);
		assert.notEqual(second.program.sha256, first.program.sha256);
		assert.deepEqual(second.program, measured(tree));
		const path = join(tree, "pnpm-lock.yaml");
		unlinkSync(path);
		function stopped(status) {
			const data = read();
			assert.equal(row(data, "program").status, status);
			assert.equal(data.program, null);
			assert.deepEqual(data.node, first.node);
			assert.equal(row(data, "node").status, "checked");
			assert.equal(row(data, "identity").status, "not-run");
			assert(!JSON.stringify(data).includes(tree));
			assert(!JSON.stringify(data).includes("synthetic-"));
		}
		stopped("missing");
		writeFileSync(path, "synthetic-denied", { mode: 0, flag: "wx" });
		stopped("inaccessible");
		unlinkSync(path);
		symlinkSync(join(tree, "package.json"), path);
		stopped("conflict");
		unlinkSync(path);
		writeFileSync(path, "synthetic-lockfile");
		const nested = join(tree, "deploy/release/client");
		mkdirSync(nested);
		writeFileSync(join(nested, "other.ts"), "synthetic");
		const modules = join(tree, "deploy/release/node_modules");
		mkdirSync(modules);
		symlinkSync(nested, join(modules, "linked-dependency"));
		assert.deepEqual(read().program, measured(tree));
		const moved = join(tree, "outside");
		renameSync(nested, moved);
		symlinkSync(moved, nested);
		stopped("conflict");
		assert.deepEqual(readdirSync(cwd), []);
	},
);

test(
	"initial check: same-byte file replacement or changed membership after the first read invalidates the digest",
	native,
	async (t) => {
		for (const fault of ["replace", "append", "during-node"]) {
			const tree = smallCheckout(t);
			const target = join(tree, "deploy/release/sample.mjs");
			const file = join(tree, "deploy/ack/runners/pilot-initial-check.ts");
			const { initialCheck } = await import(pathToFileURL(file));
			const open = fs.openSync;
			const boundary =
				fault === "during-node"
					? process.execPath
					: join(tree, "pnpm-lock.yaml");
			let triggered = false;
			const hook = t.mock.method(fs, "openSync", (path, ...args) => {
				if (path === boundary && !triggered) {
					triggered = true;
					if (fault !== "append") {
						const extra = `${target}.replacement`;
						copyFileSync(target, extra);
						renameSync(extra, target);
					} else
						writeFileSync(join(tree, "deploy/release/late.ts"), "late", {
							flag: "wx",
						});
				}
				return open(path, ...args);
			});
			syncBuiltinESMExports();
			try {
				const data = initialCheck();
				assert.ok(triggered);
				assert.equal(row(data, "program").status, "conflict");
				assert.equal(data.program, null);
				assert.equal(row(data, "node").status, "checked");
			} finally {
				hook.mock.restore();
				syncBuiltinESMExports();
			}
		}
	},
);

test(
	"initial check: namespaces have separate roles and audit coverage never supplies field observations",
	native,
	(t) => {
		const data = report(run(emptyDirectory(t)));
		for (const [id, name] of Object.entries({
			clusterUid: "kube-system",
			namespaceUid: "agent-infra-deployer",
			runnerUid: "agent-infra-runners",
			businessUid: "agent-infra",
		})) {
			const check = row(data, id);
			assert.equal(check.status, "not-run");
			assert.equal(check.namespace, name);
			assert.match(check.reader, /安装方/u);
		}
		assert.match(
			row(data, "businessUid").reason,
			/binding\.namespaceUid.*access\.namespaceUid/u,
		);
		assert.match(row(data, "namespaceUid").reason, /控制.*计划/u);
		assert.match(row(data, "exclusive").reason, /跨目录/u);
		assert.match(row(data, "audit").reason, /请求.*响应.*UID.*RV/u);
		assert.deepEqual(data.auditLog, {
			enabled: null,
			retainedFields: null,
			eventCount: null,
			independentAccess: null,
		});
		assert.deepEqual(data.legacyAuditFilter, {
			cluster: 4,
			material: 11,
			maximum: 15,
			total: 17,
			omitted: {
				kind: "ServiceAccount",
				namespace: "agent-infra-runners",
				count: 2,
			},
			fullCreateRequestAndResponse: false,
		});
		assert.equal(
			data.counts.inaccessible,
			0,
			"a past denial is not a result of this invocation",
		);
	},
);

test("initial check: only the exact read-only action is accepted with the protected runtime", (t) => {
	const cwd = emptyDirectory(t);
	function rejected(result) {
		assert.equal(result.status, 1);
		assert.equal(result.stderr, "PILOT_INITIAL_CHECK_UNAVAILABLE\n");
		assert.equal(result.stdout, "");
	}
	if (native.skip || !process.versions.node.startsWith("24."))
		rejected(run(cwd));
	else {
		for (const extra of [
			"98765432-1234-4321-8123-abc123123123",
			"--endpoint",
			"--key",
			"--path",
			"create",
		])
			rejected(run(cwd, ["check", extra]));
		for (const key of [
			"KUBECONFIG",
			"AGENT_INFRA_KUBECONFIG",
			"PILOT_OVERRIDE",
			"NODE_PATH",
			"HTTPS_PROXY",
			"GH_TOKEN",
		])
			rejected(run(cwd, ["check"], { [key]: "synthetic-only" }));
		rejected(
			spawnSync(
				process.execPath,
				["--no-warnings", join(root, entry), "check"],
				{ cwd, env: {}, encoding: "utf8" },
			),
		);
	}
	assert.deepEqual(readdirSync(cwd), []);
});

// The existing transport keeps the real entry, runtime guard and managed query.
// Answer the launcher's transport map only, plus inert preferences for old runs.
function frame(value) {
	const bytes = Buffer.from(JSON.stringify(value));
	const length = Buffer.alloc(4);
	length.writeUInt32BE(bytes.length);
	return Buffer.concat([length, bytes]);
}
async function connected(cwd, pair) {
	const wire = join(import.meta.dirname, "pilot-initial-transport.mjs");
	const args = pair
		? ["pool", "98765432-1234-4321-8123-abc123123123"]
		: ["check"];
	const child = spawn(process.execPath, [wire, join(root, entry), ...args], {
		cwd,
		env: {},
		stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe"],
		timeout: 10000,
	});
	const outputs = child.stdio.map(() => []);
	for (const [fd, pipe] of child.stdio.entries()) {
		pipe?.on("data", (chunk) => outputs[fd].push(chunk));
	}
	assert.ok(child.stdio[3].readable && child.stdio[3].writable);
	child.stdio[5].write(frame({ ports: {} }));
	if (pair) child.stdio[4].write(frame(pair));
	const [status] = await once(child, "close");
	const [, out, err, channel, managed, transport] = outputs.map((parts) =>
		Buffer.concat(parts),
	);
	assert.equal(channel.length, 0);
	assert.deepEqual(
		managed,
		pair ? frame({ call: "managed", process: "client" }) : Buffer.alloc(0),
	);
	assert.deepEqual(transport, frame({ call: "transport", process: "client" }));
	assert.deepEqual(readdirSync(cwd), []);
	return { status, stdout: out.toString(), stderr: err.toString() };
}
test(
	"initial check: an available socket causes no query or challenge and a failed pool never falls back",
	native,
	async (t) => {
		const cwd = emptyDirectory(t);
		assert.deepEqual(report(await connected(cwd)), report(run(cwd)));
		for (const pair of [
			[null, null],
			[null, "{}"],
			["{}", null],
			["{}", "{}"],
		]) {
			assert.deepEqual(await connected(cwd, pair), {
				status: 1,
				stdout: "",
				stderr: "PILOT_INITIAL_AUTHORITY_UNAVAILABLE\n",
			});
		}
		t.diagnostic(
			"check and 4 rejected pool calls: managed 0/1/1/1/1, zero challenge bytes, extra requests and files",
		);
	},
);
