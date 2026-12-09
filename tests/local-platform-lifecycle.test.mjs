import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseAllDocuments } from "yaml";

const script = "deploy/local/platform.sh";
const proxyTokenValue = Buffer.from("a".repeat(32)).toString("base64url");

async function executable(directory, name, body) {
	const path = join(directory, name);
	await writeFile(path, `#!/usr/bin/env bash\n${body}\n`);
	await chmod(path, 0o755);
}

// Whether a TCP port is free to listen on.
function listenable(port) {
	return new Promise((resolve) => {
		const server = createServer();
		server.once("error", () => resolve(false));
		server.listen(port, "0.0.0.0", () => server.close(() => resolve(true)));
	});
}

// platform.sh forwards the native metadata Worker on the configured port plus
// one. A fixed pair fails every test while any process still listens on it, so
// each fixture takes a free pair (#5273). The pair is drawn below the
// ephemeral port ranges (macOS from 49152, Linux from 32768): ports there are
// handed out in sequence, so the port after a fresh ephemeral port is soon
// taken by some other connection.
async function freePortPair() {
	for (let attempt = 0; attempt < 50; attempt += 1) {
		const port = 20_000 + Math.floor(Math.random() * 12_000);
		if ((await listenable(port)) && (await listenable(port + 1)))
			return [port, port + 1];
	}
	throw new Error("native metadata fixture ports unavailable");
}

// The PID files platform.sh wrote under `directory`, with the number each
// names and when the file was last written. A directory that is already gone
// (close() ran before) has none.
function pidFiles(directory) {
	let names;
	try {
		names = readdirSync(directory, { recursive: true });
	} catch (error) {
		if (error?.code === "ENOENT") return [];
		throw error;
	}
	const files = [];
	for (const name of names.filter((item) => item.endsWith(".pid"))) {
		const file = join(directory, name);
		let text;
		let written;
		try {
			text = readFileSync(file, "utf8");
			written = statSync(file).mtimeMs;
		} catch (error) {
			if (error?.code === "ENOENT") continue;
			throw error;
		}
		const pid = Number(text.trim());
		files.push({
			file,
			pid: Number.isSafeInteger(pid) && pid > 1 ? pid : null,
			written,
		});
	}
	return files;
}

// The background processes platform.sh starts for a fixture: the forward
// supervisor and the host proxy, each the leader of its own process group.
const FIXTURE_COMMANDS = [
	"native-metadata-port-forward-supervisor",
	"native-metadata-proxy.mjs",
];
// The only platform.sh command that starts them. Groups are recorded only
// after it, so a PID file changed while a read-only command such as `status`
// runs is never taken for a launch (#5458).
const LAUNCH_COMMAND = "up";

// Every process with its group, start time and command line, or null when
// `ps` cannot be run or fails, so a failed query never reads as "exited".
// Start times are read in UTC: `lstart` carries no zone, so a local time in
// the hour repeated when daylight saving time ends would be ambiguous (#5458).
function processTable() {
	const result = spawnSync(
		"ps",
		["-A", "-o", "pid=", "-o", "pgid=", "-o", "lstart=", "-o", "command="],
		{ encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } },
	);
	if (result.error || result.status !== 0) return null;
	const rows = [];
	for (const line of String(result.stdout).split("\n")) {
		const match =
			/^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(
				line,
			);
		if (match)
			rows.push({
				pid: Number(match[1]),
				pgid: Number(match[2]),
				started: match[3].replace(/\s+/g, " "),
				command: match[4],
			});
	}
	return rows.length > 0 ? rows : null;
}

// recordStarted() adds to `records` each process group a platform.sh `up`
// started: a PID file the command wrote (absent from, or changed since,
// `before`, the PID files read just before the command began at
// `before.since`) that names a group leader running one of the fixture's
// commands and started no earlier than the command (ps start times have whole
// seconds and are read in UTC). A PID file changed before the command is not
// a launch. A group is known by its leader's PID and start time, and by the
// members seen while that leader ran, so a reused PID is never taken for it.
function recordStarted(directory, records, before, table = processTable) {
	const rows = table() ?? table();
	if (!rows) throw new Error("fixture 记录后台进程失败：进程查询失败");
	const second = Math.floor(before.since / 1000) * 1000;
	for (const { file, pid, written } of pidFiles(directory)) {
		const earlier = before.files.find((item) => item.file === file);
		if (
			pid === null ||
			(earlier?.pid === pid && earlier.written === written) ||
			records.some((record) => record.pgid === pid)
		)
			continue;
		const leader = rows.find((row) => row.pid === pid);
		if (
			leader?.pgid === pid &&
			Date.parse(`${leader.started} UTC`) >= second &&
			FIXTURE_COMMANDS.some((marker) => leader.command.includes(marker))
		)
			records.push({ pgid: pid, started: leader.started, members: [] });
	}
	for (const record of records) noteMembers(rows, record);
}

// noteMembers() records the members of a group while its recorded leader runs.
function noteMembers(rows, record) {
	const members = rows.filter((row) => row.pgid === record.pgid);
	const leader = members.find((row) => row.pid === record.pgid);
	if (leader?.started === record.started)
		record.members = members.map(({ pid, started }) => ({ pid, started }));
}

// Where a recorded group stands in `rows`: gone once it has no members; ours
// while its leader still has the recorded start time, or after the leader
// exited while every member left is one seen in the group while the leader
// ran; otherwise the ID now names another group (the system hands out a
// group's ID again only once it has no members).
function groupState(rows, record) {
	const members = rows.filter((row) => row.pgid === record.pgid);
	if (members.length === 0) return "gone";
	const leader = members.find((row) => row.pid === record.pgid);
	if (leader) return leader.started === record.started ? "ours" : "foreign";
	return members.every((row) =>
		record.members.some(
			(seen) => seen.pid === row.pid && seen.started === row.started,
		),
	)
		? "ours"
		: "foreign";
}

// stopFixtureProcesses() ends the process groups this fixture recorded and
// waits until they are gone, then removes the PID files that named them (a
// file whose group ended but whose ID names a live process again is reported
// and kept) and forgets them, so a retry does not signal a group ID that may
// be reused. A
// group whose ID now names another group, a PID file naming a live process the
// fixture did not start, a signal that fails or a process query that fails is
// reported, nothing is signalled for it, and its PID file is kept.
async function stopFixtureProcesses(
	directory,
	records,
	{ kill = process.kill, table = processTable, timeoutMs = 5_000 } = {},
) {
	const problems = [];
	const ended = new Set();
	if (!table())
		throw new Error("fixture 清理不一致：进程查询失败，未发信号，PID 文件保留");
	for (const record of records) {
		const rows = table();
		if (!rows) {
			problems.push(`进程查询失败，未向进程组 ${record.pgid} 发信号`);
			continue;
		}
		const state = groupState(rows, record);
		if (state === "gone") {
			ended.add(record.pgid);
			continue;
		}
		if (state === "foreign") {
			problems.push(
				`进程组 ${record.pgid} 已不是本 fixture 启动的进程组，未发信号`,
			);
			continue;
		}
		noteMembers(rows, record);
		try {
			kill(-record.pgid, "SIGTERM");
		} catch (error) {
			if (error?.code !== "ESRCH") {
				problems.push(
					`向进程组 ${record.pgid} 发 SIGTERM 失败：${error?.code ?? error}`,
				);
				continue;
			}
		}
		const deadline = Date.now() + timeoutMs;
		let after = "ours";
		while (Date.now() < deadline) {
			const current = table();
			after = current ? groupState(current, record) : "unknown";
			if (after !== "ours") break;
			noteMembers(current, record);
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		if (after === "gone") ended.add(record.pgid);
		else if (after === "unknown")
			problems.push(`进程查询失败，无法确认进程组 ${record.pgid} 已退出`);
		else if (after === "foreign")
			problems.push(`进程组 ${record.pgid} 已不是本 fixture 启动的进程组`);
		else problems.push(`进程组 ${record.pgid} 在 ${timeoutMs} ms 内没有退出`);
	}
	const rows = table();
	for (const { file, pid } of pidFiles(directory)) {
		// A group still recorded and not ended was reported above; its file is
		// kept for a retry.
		if (
			pid !== null &&
			!ended.has(pid) &&
			records.some((record) => record.pgid === pid)
		)
			continue;
		// Not a group this fixture started, or one that ended and whose ID may
		// have been handed out again while another group was cleaned (#5458).
		// Another process's command line may carry credentials: only the file
		// and the PID are reported.
		if (!rows) problems.push(`${file}: 进程查询失败，PID 文件保留`);
		else if (
			pid !== null &&
			rows.some((row) => row.pid === pid || row.pgid === pid)
		)
			problems.push(`${file}: 进程 ${pid} 不是本 fixture 启动的，未发信号`);
		else await rm(file, { force: true });
	}
	for (let index = records.length - 1; index >= 0; index -= 1)
		if (ended.has(records[index].pgid)) records.splice(index, 1);
	if (problems.length > 0)
		throw new Error(`fixture 清理不一致：\n${problems.join("\n")}`);
}

// Fixtures by their local state directory, so run() can record what each
// platform.sh command started.
const fixtures = new Map();

// The environment that makes platform.sh start the forward supervisor and the
// host proxy.
function nativeMetadataEnv(f) {
	return {
		...f.env,
		FAKE_NATIVE_METADATA_ENABLED: "1",
		FAKE_NATIVE_METADATA_TOKEN_KEY: "runtime-token",
		PLATFORM_LOCAL_NATIVE_METADATA_WORKER_PORT: f.nativePort,
		PLATFORM_LOCAL_NATIVE_METADATA_WORKER_BIND_ADDRESS: f.nativeBindAddress,
	};
}

// A detached process outside the fixture whose command line looks like the
// fixture's proxy for the same port, and which records each signal it gets.
const impostorArgs = (f, signals) => [
	"-e",
	`const fs=require('node:fs');for(const s of ['SIGTERM','SIGINT','SIGHUP'])process.on(s,()=>fs.appendFileSync(${JSON.stringify(signals)},s+'\\n'));setInterval(()=>{},1000)`,
	"native-metadata-proxy.mjs",
	String(f.forwardPort),
	"--token=secret-value",
];

async function impostor(f) {
	const signals = join(f.directory, "impostor-signals");
	await writeFile(signals, "");
	const child = spawn(process.execPath, impostorArgs(f, signals), {
		detached: true,
		stdio: "ignore",
	});
	child.unref();
	await new Promise((resolve) => setTimeout(resolve, 300));
	return {
		pid: child.pid,
		signals: () => readFile(signals, "utf8"),
		// Through its handle: this process has not been reaped, so its PID
		// cannot name anything else.
		end: async () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			const exited = once(child, "exit");
			child.kill("SIGKILL");
			await exited;
		},
	};
}

// The same impostor, started by `helm status` while platform.sh `status` runs
// (FAKE_HELM_STATUS_HOOK), which also points `pidFile` at it: a PID file
// changed during a read-only command by a group that started in that window.
async function impostorDuringStatus(f, pidFile) {
	const signals = join(f.directory, "status-impostor-signals");
	const hook = join(f.directory, "status-impostor.cjs");
	await writeFile(signals, "");
	await writeFile(
		hook,
		`const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ${JSON.stringify(impostorArgs(f, signals))}, { detached: true, stdio: "ignore" });
child.unref();
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
`,
	);
	const pid = async () => Number(await readFile(pidFile, "utf8"));
	return {
		env: { FAKE_HELM_STATUS_HOOK: hook },
		pid,
		signals: () => readFile(signals, "utf8"),
		// Its PID is only signalled while the process table shows this
		// impostor's own command line under it.
		end: async () => {
			const target = await pid().catch(() => null);
			const ours = (rows) =>
				rows?.some(
					(row) => row.pid === target && row.command.includes(signals),
				);
			if (!target || !ours(processTable())) return;
			process.kill(target, "SIGKILL");
			for (let tries = 0; tries < 100 && ours(processTable()); tries += 1)
				await new Promise((resolve) => setTimeout(resolve, 50));
		},
	};
}

const groupGone = (pgid) => {
	try {
		process.kill(-pgid, 0);
		return false;
	} catch (error) {
		return error?.code === "ESRCH";
	}
};

test("fixture cleanup ends the groups it started and signals nothing else", async () => {
	const f = await fixture();
	const env = nativeMetadataEnv(f);
	const state = join(env.PLATFORM_LOCAL_STATE_DIRECTORY, "agent-infra-verify");
	const proxyFile = join(state, "native-metadata-worker-proxy.pid");
	const forwardFile = join(state, "native-metadata-worker-port-forward.pid");
	let other;
	try {
		const up = run("up", env);
		assert.equal(
			up.status,
			0,
			`${up.stderr}\n${await readFile(f.log, "utf8")}`,
		);
		const started = f.started().map((record) => record.pgid);
		assert.deepEqual(
			started.sort(),
			[
				Number(await readFile(proxyFile, "utf8")),
				Number(await readFile(forwardFile, "utf8")),
			].sort(),
			"both groups platform.sh started are recorded",
		);
		// The proxy's PID file now names a process the fixture did not start,
		// and a read-only command runs before cleanup.
		other = await impostor(f);
		await writeFile(proxyFile, String(other.pid));
		run("status", env);
		assert.deepEqual(
			f
				.started()
				.map((record) => record.pgid)
				.sort(),
			[...started].sort(),
			"status records nothing",
		);
		const sent = [];
		const error = await f
			.close({
				kill: (pid, signal) => {
					sent.push(pid);
					return process.kill(pid, signal);
				},
			})
			.then(
				() => assert.fail("close() accepted a foreign PID file"),
				(caught) => caught,
			);
		// close() returned only after both groups the fixture started exited,
		// and signalled those groups only.
		for (const pgid of started)
			assert.equal(groupGone(pgid), true, `group ${pgid}`);
		assert.deepEqual([...sent].sort(), started.map((pgid) => -pgid).sort());
		assert.match(error.message, /进程 \d+ 不是本 fixture 启动的，未发信号/);
		assert.doesNotMatch(error.message, /secret-value|native-metadata-proxy/);
		// It got no signal at all, and its PID file is kept; the forward's PID
		// file, which still named its group, is gone.
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(await other.signals(), "");
		assert.equal(Number(await readFile(proxyFile, "utf8")), other.pid);
		await assert.rejects(readFile(forwardFile), { code: "ENOENT" });
	} finally {
		await other?.end();
		await f.close();
	}
});

test("fixture cleanup takes no group from a PID file changed while a read-only command runs", async () => {
	const f = await fixture();
	const env = nativeMetadataEnv(f);
	const state = join(env.PLATFORM_LOCAL_STATE_DIRECTORY, "agent-infra-verify");
	const proxyFile = join(state, "native-metadata-worker-proxy.pid");
	const other = await impostorDuringStatus(f, proxyFile);
	try {
		const up = run("up", env);
		assert.equal(
			up.status,
			0,
			`${up.stderr}\n${await readFile(f.log, "utf8")}`,
		);
		const started = f.started().map((record) => record.pgid);
		assert.equal(started.length, 2);
		// While `status` runs, a group outside the fixture starts and the
		// proxy's PID file is pointed at it.
		const status = run("status", { ...env, ...other.env });
		const foreign = await other.pid();
		assert.ok(
			!started.includes(foreign),
			`status did not start the impostor: ${status.stderr}`,
		);
		assert.deepEqual(
			f
				.started()
				.map((record) => record.pgid)
				.sort(),
			[...started].sort(),
			"status records nothing",
		);
		const sent = [];
		await assert.rejects(
			f.close({
				kill: (pid, signal) => {
					sent.push(pid);
					return process.kill(pid, signal);
				},
			}),
			new RegExp(`进程 ${foreign} 不是本 fixture 启动的，未发信号`),
		);
		assert.deepEqual([...sent].sort(), started.map((pgid) => -pgid).sort());
		for (const pgid of started)
			assert.equal(groupGone(pgid), true, `group ${pgid}`);
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(await other.signals(), "");
		assert.equal(await other.pid(), foreign);
	} finally {
		await other.end();
		await f.close();
	}
});

test("fixture cleanup keeps PID files when it cannot confirm a group has exited", async () => {
	const f = await fixture();
	const env = nativeMetadataEnv(f);
	try {
		const up = run("up", env);
		assert.equal(
			up.status,
			0,
			`${up.stderr}\n${await readFile(f.log, "utf8")}`,
		);
		const started = f.started().map((record) => record.pgid);
		assert.equal(started.length, 2);
		const files = async () =>
			pidFiles(env.PLATFORM_LOCAL_STATE_DIRECTORY).length;
		const signals = [];
		const record = (pid, signal) => {
			signals.push(signal);
			return process.kill(pid, signal);
		};
		// The process query fails outright: nothing is signalled.
		await assert.rejects(
			f.close({ table: () => null, kill: record }),
			/进程查询失败，未发信号，PID 文件保留/,
		);
		assert.deepEqual(signals, []);
		assert.equal(await files(), 2);
		// A signal that fails is reported and the PID files are kept (AC-2).
		const refused = (pid, signal) => {
			if (signal === "SIGTERM")
				throw Object.assign(new Error("not permitted"), { code: "EPERM" });
			return process.kill(pid, signal);
		};
		await assert.rejects(f.close({ kill: refused }), /发 SIGTERM 失败：EPERM/);
		assert.equal(await files(), 2);
		for (const pgid of started) assert.equal(groupGone(pgid), false);
		// The query fails once a signal is sent: the exit is not confirmed.
		let signalled = false;
		await assert.rejects(
			f.close({
				table: () => (signalled ? null : processTable()),
				kill: (pid, signal) => {
					signalled = true;
					return process.kill(pid, signal);
				},
			}),
			/进程查询失败，无法确认进程组 \d+ 已退出/,
		);
		assert.equal(await files(), 2);
	} finally {
		await f.close();
	}
});

test("fixture cleanup signals no group whose ID may now name another group", async () => {
	const f = await fixture();
	const env = nativeMetadataEnv(f);
	const state = join(env.PLATFORM_LOCAL_STATE_DIRECTORY, "agent-infra-verify");
	const proxyFile = join(state, "native-metadata-worker-proxy.pid");
	try {
		const up = run("up", env);
		assert.equal(
			up.status,
			0,
			`${up.stderr}\n${await readFile(f.log, "utf8")}`,
		);
		const proxy = Number(await readFile(proxyFile, "utf8"));
		const forward = f
			.started()
			.map((record) => record.pgid)
			.find((pgid) => pgid !== proxy);
		const sent = [];
		// A target this step must not signal is only recorded, so a cleanup
		// that regressed cannot reach an unrelated group before the assertion.
		const record =
			({ refuse = null, real = [] }) =>
			(pid, signal) => {
				sent.push(pid);
				if (pid === refuse)
					throw Object.assign(new Error("not permitted"), { code: "EPERM" });
				return real.includes(pid) ? process.kill(pid, signal) : true;
			};
		// The proxy's leader is missing from the process list and its group has
		// a member never seen in it: it is not taken for the fixture's group.
		const stranger = (rows) => [
			...rows.filter((row) => row.pid !== proxy),
			{ pid: 2 ** 22 + 7, pgid: proxy, started: "Thu Jan 1 00:00:00 2026" },
		];
		await assert.rejects(
			f.close({
				table: () => {
					const rows = processTable();
					return rows && stranger(rows);
				},
				kill: record({ refuse: -forward }),
			}),
			new RegExp(`进程组 ${proxy} 已不是本 fixture 启动的进程组，未发信号`),
		);
		assert.deepEqual(sent, [-forward]);
		assert.equal(groupGone(proxy), false);
		// The proxy's group ends; the forward's signal fails, so close() fails.
		sent.length = 0;
		await assert.rejects(
			f.close({ kill: record({ refuse: -forward, real: [-proxy] }) }),
			/EPERM/,
		);
		assert.deepEqual([...sent].sort(), [-proxy, -forward].sort());
		assert.equal(groupGone(proxy), true);
		await assert.rejects(readFile(proxyFile), { code: "ENOENT" });
		// The retry skips the ended proxy group even when its ID names a group
		// again whose leader exited, and ends the forward's.
		sent.length = 0;
		await f.close({
			table: () => {
				const rows = processTable();
				return rows && stranger(rows);
			},
			kill: record({ real: [-forward] }),
		});
		assert.deepEqual(sent, [-forward]);
		assert.equal(groupGone(forward), true);
	} finally {
		await f.close();
	}
});

test("fixture cleanup keeps the PID file of an ended group whose ID names a process again", async () => {
	const f = await fixture();
	const env = nativeMetadataEnv(f);
	const state = join(env.PLATFORM_LOCAL_STATE_DIRECTORY, "agent-infra-verify");
	const proxyFile = join(state, "native-metadata-worker-proxy.pid");
	const forwardFile = join(state, "native-metadata-worker-port-forward.pid");
	try {
		const up = run("up", env);
		assert.equal(
			up.status,
			0,
			`${up.stderr}\n${await readFile(f.log, "utf8")}`,
		);
		const proxy = Number(await readFile(proxyFile, "utf8"));
		const started = f.started().map((record) => record.pgid);
		// Once the proxy's group is seen gone, every later process query shows
		// its ID taken by an unrelated process.
		let signalled = false;
		let reused = false;
		const table = () => {
			const rows = processTable();
			if (!rows) return rows;
			if (reused)
				return [
					...rows,
					{
						pid: proxy,
						pgid: proxy,
						started: "Thu Jan 1 00:00:00 2026",
						command: "unrelated",
					},
				];
			if (signalled && !rows.some((row) => row.pgid === proxy)) reused = true;
			return rows;
		};
		const sent = [];
		await assert.rejects(
			f.close({
				table,
				// Each group the fixture started gets one real signal; anything
				// else, and the proxy's ID once it may name another process, is
				// only recorded.
				kill: (pid, signal) => {
					sent.push(pid);
					const real =
						started.includes(-pid) &&
						sent.filter((target) => target === pid).length === 1 &&
						!(pid === -proxy && reused);
					if (pid === -proxy) signalled = true;
					return real ? process.kill(pid, signal) : true;
				},
			}),
			new RegExp(`进程 ${proxy} 不是本 fixture 启动的，未发信号`),
		);
		assert.ok(reused, "the proxy's group was seen gone");
		assert.deepEqual([...sent].sort(), started.map((pgid) => -pgid).sort());
		for (const pgid of started) assert.equal(groupGone(pgid), true);
		// The ended proxy group's file is kept; the forward's is gone.
		assert.equal(Number(await readFile(proxyFile, "utf8")), proxy);
		await assert.rejects(readFile(forwardFile), { code: "ENOENT" });
	} finally {
		await f.close();
	}
});

test("fixture cleanup records and ends a group started in the hour repeated when daylight saving time ends", async () => {
	const directory = await mkdtemp(join(tmpdir(), "lifecycle-dst-"));
	const bin = join(directory, "bin");
	const exited = join(directory, "exited");
	const pidFile = join(directory, "native-metadata-worker-proxy.pid");
	const pid = 2 ** 22 + 11;
	// A ps that prints its start time in the zone it is given: 06:30:01 UTC on
	// 2026-11-01 is 01:30:01 EST, the second 01:30 in America/New_York that day.
	await mkdir(bin);
	await executable(
		bin,
		"ps",
		`
if [[ "\${TZ:-}" == UTC ]]; then at="Sun Nov  1 06:30:01 2026"; else at="Sun Nov  1 01:30:01 2026"; fi
printf '1 1 %s init\\n' "$at"
[[ -e ${JSON.stringify(exited)} ]] || printf '%s %s %s %s\\n' ${pid} ${pid} "$at" "node deploy/local/native-metadata-proxy.mjs"`,
	);
	const saved = { PATH: process.env.PATH, TZ: process.env.TZ };
	try {
		process.env.PATH = `${bin}:${process.env.PATH}`;
		process.env.TZ = "America/New_York";
		const before = { since: Date.UTC(2026, 10, 1, 6, 30, 0), files: [] };
		await writeFile(pidFile, String(pid));
		const records = [];
		recordStarted(directory, records, before);
		assert.deepEqual(
			records.map((record) => record.pgid),
			[pid],
		);
		const sent = [];
		await stopFixtureProcesses(directory, records, {
			kill: (target) => {
				sent.push(target);
				return writeFileSync(exited, "");
			},
		});
		assert.deepEqual(sent, [-pid]);
		assert.deepEqual(records, []);
		await assert.rejects(readFile(pidFile), { code: "ENOENT" });
	} finally {
		for (const [name, value] of Object.entries(saved))
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		await rm(directory, { recursive: true, force: true });
	}
});

async function fixture() {
	const nativeBindAddress = Object.values(networkInterfaces())
		.flatMap((entries) => entries ?? [])
		.find(
			(entry) =>
				entry.family === "IPv4" &&
				!entry.internal &&
				/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(entry.address),
		)?.address;
	if (!nativeBindAddress)
		throw new Error("native metadata fixture host address unavailable");
	const directory = await mkdtemp(
		join(tmpdir(), "agent-infra-local-lifecycle-"),
	);
	const bin = join(directory, "bin");
	const api = join(directory, "api");
	const workerConfiguration = join(directory, "worker-configuration.mjs");
	await mkdir(bin);
	await mkdir(api);
	const log = join(directory, "commands.log");
	const nativeMetadataRecord = join(directory, "native-metadata-record");
	const manifest = join(directory, "database-route.yaml");
	const networkState = join(directory, "kind-network-connected");
	const routeState = join(directory, "database-route.json");
	const apiNetworkState = join(directory, "api-network-connected");
	const directoryNetworkState = join(directory, "directory-network-connected");
	const directoryRouteState = join(directory, "directory-route.json");
	const objectStorageNetworkState = join(
		directory,
		"object-storage-network-connected",
	);
	const objectStorageRouteState = join(directory, "object-storage-route.json");
	const kubeconfig = join(directory, "kubeconfig");
	const values = join(directory, "worker.values.yaml");
	const cert = join(directory, "tls.crt");
	const key = join(directory, "tls.key");
	const proxyToken = join(directory, "proxy-token");
	const localState = join(directory, "state");
	await Promise.all([
		writeFile(log, ""),
		writeFile(nativeMetadataRecord, ""),
		writeFile(kubeconfig, "fixture"),
		writeFile(
			values,
			"platformWorker:\n  configurationModuleSecretRef:\n    name: fixture-worker-configuration\n    key: configuration.mjs\n  runtimeAuthSecretRef:\n    name: fixture-worker-auth\n    privateKeyKey: runtime-grant.pem\n    serviceTokenKey: service-token\n  deploymentModule: file:///app/dist/deployment.mjs\n",
		),
		writeFile(
			join(api, "configuration.mjs"),
			[
				'export const ldap = { url: "ldaps://directory.example.invalid", issuer: "fixture", baseDn: "dc=example,dc=invalid", serviceBindDn: "cn=service", serviceBindPassword: "fixture", loginAttribute: "uid", uidAttribute: "uid", emailAttribute: "mail", displayNameAttribute: "displayName", verifyCurrentStatus: async () => "active", identityIds: { findByUid: async () => null, findUidByUserId: async () => null, getOrCreate: async () => "00000000-0000-4000-8000-000000000000" } };',
				"export const isPlatformDisabled = async () => false;",
				"export const organizationIds = async () => [];",
				'export const publicOrigin = "https://localhost:3001";',
				"export const directorySearch = async () => [];",
				'export const apiInput = { imageRepository: "registry.example/agent", loadAuthorityContext: async () => ({}), modelCatalog: { revision: "catalog-v1", load: async () => ({}) }, encryptionKeys: {}, resourceProfile: {} };',
				"",
			].join("\n"),
		),
		writeFile(
			workerConfiguration,
			"export const fixtureWorkerConfiguration = true;\n",
		),
		writeFile(cert, ""),
		writeFile(key, ""),
		writeFile(proxyToken, proxyTokenValue, { mode: 0o600 }),
	]);
	await executable(
		bin,
		"node",
		`
if [[ "$1" == "deploy/local/check-api-auth.ts" ]]; then
  printf 'node %s\\n' "$*" >> "$COMMAND_LOG"
  exit "\${FAKE_AUTH_PROBE_EXIT:-0}"
fi
if [[ "$1" == "deploy/local/native-metadata-proxy.mjs" ]]; then
  printf 'native proxy %s\\n' "$*" >> "$COMMAND_LOG"
  if [[ -n "\${FAKE_NATIVE_METADATA_PROXY_EXITS:-}" ]]; then exit 1; fi
fi
exec "$REAL_NODE" "$@"`,
	);
	await executable(
		bin,
		"docker",
		`
if [[ "$*" == *"context inspect"* ]]; then
  printf 'unix:///private/isolated/docker.sock\\n'
elif [[ "$*" == *"container inspect isolated-control-plane"* ]]; then
  printf '%s\\n' "$FAKE_KIND_LABEL"
elif [[ "$*" == *"port isolated-control-plane 6443/tcp"* ]]; then
  printf '%s\\n' "$FAKE_KIND_PORT"
elif [[ "$*" == *"network inspect agent-infra-verify_default"* ]]; then
  printf '192.168.65.0/24\\n'
elif [[ "$*" == *"compose"*"ps --all -q postgres"* ]]; then
  printf 'fixture-postgres\\n'
elif [[ "$*" == *"compose"*"ps -q postgres"* ]]; then
  [[ "$FAKE_CONTAINER_RUNNING" == 1 ]] && printf 'fixture-postgres\\n'
elif [[ "$*" == *"compose"*"config --format json"* ]]; then
  if [[ -n "$NATIVE_METADATA_RECORD" && -n "$PLATFORM_LOCAL_NATIVE_METADATA_WORKER_ORIGIN" ]]; then
    printf '%s|%s\\n' "$PLATFORM_LOCAL_NATIVE_METADATA_WORKER_ORIGIN" "$PLATFORM_LOCAL_NATIVE_METADATA_WORKER_TOKEN_FILE" >> "$NATIVE_METADATA_RECORD"
  fi
  printf '{"services":{"platform-api":{"environment":{"PLATFORM_DATABASE_URL":"%s"}}}}\\n' "$FAKE_DATABASE_URL"
elif [[ "$*" == *"compose"*"run --rm --no-deps platform-api"* ]]; then
  [[ -r "$PLATFORM_LOCAL_PROXY_RUNTIME_TOKEN_FILE" ]] || exit 9
  printf 'docker %s\\n' "$*" >> "$COMMAND_LOG"
elif [[ "$*" == *"compose"*"up --detach --wait --force-recreate --no-deps platform-api"* ]]; then
  printf 'docker %s\\n' "$*" >> "$COMMAND_LOG"
  if [[ -n "$NATIVE_METADATA_RECORD" && -n "$PLATFORM_LOCAL_NATIVE_METADATA_WORKER_ORIGIN" ]]; then
    printf '%s|%s\\n' "$PLATFORM_LOCAL_NATIVE_METADATA_WORKER_ORIGIN" "$PLATFORM_LOCAL_NATIVE_METADATA_WORKER_TOKEN_FILE" >> "$NATIVE_METADATA_RECORD"
  fi
elif [[ "$*" == *"compose"*"ps -q platform-api"* || "$*" == *"compose"*"ps --all -q platform-api"* ]]; then
  printf 'fixture-api\\n'
elif [[ "$*" == *"container inspect fixture-api"*"IPAddress"* ]]; then
  printf '%s\\n' "\${FAKE_API_IP:-172.18.0.44}"
elif [[ "$*" == *"container inspect fixture-api"* ]]; then
  if [[ -f "$FAKE_API_NETWORK_STATE" ]]; then cat "$FAKE_API_NETWORK_STATE"; else printf '%s' "\${FAKE_API_PRECONNECTED_ALIASES:-}"; fi
elif [[ "$*" == *"network connect --alias "*" kind fixture-api"* ]]; then
  command="$*"
  alias="\${command#*--alias }"
  alias="\${alias%% kind fixture-api*}"
  printf '%s' "$alias" > "$FAKE_API_NETWORK_STATE"
  printf 'docker %s\\n' "$*" >> "$COMMAND_LOG"
elif [[ "$*" == *"network disconnect kind fixture-api"* ]]; then
  rm -f "$FAKE_API_NETWORK_STATE"
  printf 'docker %s\\n' "$*" >> "$COMMAND_LOG"
elif [[ "$*" == *"container inspect fixture-postgres"*"IPAddress"* ]]; then
  printf '172.18.0.42\\n'
elif [[ "$*" == *"container inspect fixture-postgres"* ]]; then
  if [[ -f "$FAKE_NETWORK_STATE" ]]; then cat "$FAKE_NETWORK_STATE"; else printf '%s' "$FAKE_PRECONNECTED_ALIASES"; fi
elif [[ "$*" == *"network connect --alias "*" kind fixture-postgres"* ]]; then
  command="$*"
  alias="\${command#*--alias }"
  alias="\${alias%% kind fixture-postgres*}"
  printf '%s' "$alias" > "$FAKE_NETWORK_STATE"
  printf 'docker %s\\n' "$*" >> "$COMMAND_LOG"
elif [[ "$*" == *"network disconnect kind fixture-postgres"* ]]; then
  rm -f "$FAKE_NETWORK_STATE"
  printf 'docker %s\\n' "$*" >> "$COMMAND_LOG"
elif [[ "$*" == *"compose"*"ps --all -q enterprise-directory-sync"* || "$*" == *"compose"*"ps -q enterprise-directory-sync"* ]]; then
  printf 'fixture-directory\\n'
elif [[ "$*" == *"container inspect fixture-directory"*"IPAddress"* ]]; then
  printf '172.18.0.43\\n'
elif [[ "$*" == *"container inspect fixture-directory"* ]]; then
  [[ -f "$FAKE_DIRECTORY_NETWORK_STATE" ]] && cat "$FAKE_DIRECTORY_NETWORK_STATE"
  true
elif [[ "$*" == *"network connect --alias "*" kind fixture-directory"* ]]; then
  command="$*"
  alias="\${command#*--alias }"
  alias="\${alias%% kind fixture-directory*}"
  printf '%s' "$alias" > "$FAKE_DIRECTORY_NETWORK_STATE"
  printf 'docker %s\\n' "$*" >> "$COMMAND_LOG"
elif [[ "$*" == *"network disconnect kind fixture-directory"* ]]; then
  rm -f "$FAKE_DIRECTORY_NETWORK_STATE"
  printf 'docker %s\\n' "$*" >> "$COMMAND_LOG"
elif [[ "$*" == *"compose"*"ps --all -q object-storage"* || "$*" == *"compose"*"ps -q object-storage"* ]]; then
  printf 'fixture-object-storage\\n'
elif [[ "$*" == *"container inspect fixture-object-storage"*"IPAddress"* ]]; then
  printf '172.18.0.45\\n'
elif [[ "$*" == *"container inspect fixture-object-storage"* ]]; then
  if [[ -f "$FAKE_OBJECT_STORAGE_NETWORK_STATE" ]]; then cat "$FAKE_OBJECT_STORAGE_NETWORK_STATE"; else printf '%s' "\${FAKE_OBJECT_STORAGE_PRECONNECTED_ALIASES:-}"; fi
elif [[ "$*" == *"network connect --alias "*" kind fixture-object-storage"* ]]; then
  command="$*"
  alias="\${command#*--alias }"
  alias="\${alias%% kind fixture-object-storage*}"
  printf '%s' "$alias" > "$FAKE_OBJECT_STORAGE_NETWORK_STATE"
  printf 'docker %s\\n' "$*" >> "$COMMAND_LOG"
elif [[ "$*" == *"network disconnect kind fixture-object-storage"* ]]; then
  rm -f "$FAKE_OBJECT_STORAGE_NETWORK_STATE"
  printf 'docker %s\\n' "$*" >> "$COMMAND_LOG"
else
  printf 'docker %s\\n' "$*" >> "$COMMAND_LOG"
fi`,
	);
	await executable(
		bin,
		"helm",
		`
printf 'helm %s\\n' "$*" >> "$COMMAND_LOG"
if [[ "$*" == *" status "* && -n "\${FAKE_HELM_STATUS_HOOK:-}" ]]; then
  "$REAL_NODE" "$FAKE_HELM_STATUS_HOOK"
fi
if [[ "$*" == *" template "* ]]; then
  cat <<YAML
apiVersion: apps/v1
kind: Deployment
metadata:
  name: fixture-worker
spec:
  template:
    spec:
      containers:
        - name: platform-worker
          env:
            - name: PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_ENABLED
              value: "\${FAKE_NATIVE_METADATA_ENABLED:+true}"
            - name: PLATFORM_WORKER_RELEASE_NAME
              value: agent-infra-verify
            - name: PLATFORM_DATABASE_URL
              valueFrom:
                secretKeyRef:
                  name: agent-infra-verify-postgres
                  key: url
          volumeMounts:
            - name: deployment-module
              mountPath: /app/dist/configuration.mjs
              subPath: configuration.mjs
      volumes:
        - name: deployment-module
          secret:
            secretName: fixture-worker-configuration
            items:
              - key: worker-config
                path: configuration.mjs
        - name: runtime-auth
          secret:
            secretName: fixture-worker-auth
            items:
              - key: runtime-grant.pem
                path: runtime-grant.pem
              - key: \${FAKE_NATIVE_METADATA_TOKEN_KEY:-service-token}
                path: service-token
        - name: decryption-keyring
          secret:
            secretName: agent-infra-worker-decryption-keyring
            items:
              - key: keyring.pem
YAML
cat <<YAML
---
apiVersion: v1
kind: Service
metadata:
  name: fixture-worker-native-metadata
  labels:
    app.kubernetes.io/component: platform-worker
spec:
  selector:
    app.kubernetes.io/component: platform-worker
  ports:
    - name: native-metadata
      port: 80
      targetPort: native-metadata
YAML
elif [[ "$*" == *"uninstall"* && -n "$FAKE_HELM_UNINSTALL_EXIT" ]]; then
  exit "$FAKE_HELM_UNINSTALL_EXIT"
elif [[ "$*" == *"upgrade --install"* && -n "$FAKE_HELM_UPGRADE_EXIT" ]]; then
  exit "$FAKE_HELM_UPGRADE_EXIT"
elif [[ "$*" == *"upgrade --install"* && -n "\${FAKE_HELM_UPGRADE_FAIL_MATCH:-}" && "$*" == *"\${FAKE_HELM_UPGRADE_FAIL_MATCH:-}"* ]]; then
  exit 1
elif [[ "$*" == *"get values agent-infra-verify --all --output json"* ]]; then
  printf '{"platformWorker":{"replicas":%s}}\\n' "$FAKE_CONFIGURED_WORKER_REPLICAS"
elif [[ "$*" == *"list --all --filter ^agent-infra-verify$ -q"* ]]; then
  printf '%s' "$FAKE_HELM_LIST_RESULT"
fi`,
	);
	await executable(
		bin,
		"kubectl",
		`
if [[ "$*" == *"config view"* ]]; then
  printf '%s' "$FAKE_KUBE_SERVER"
elif [[ "$*" == *"--ignore-not-found -o json" ]]; then
  if [[ "$*" == *"get pvc/"* ]]; then
    printf '%s\\n' "$FAKE_AGENT_PVC_JSON"
  elif [[ "$*" == *"get statefulset/"* ]]; then
    printf '%s\\n' "$FAKE_AGENT_STATEFULSET_JSON"
  elif [[ -n "$FAKE_FOREIGN_RESOURCE" && "$*" == *"get $FAKE_FOREIGN_RESOURCE "* ]]; then
    printf '%s\\n' '{"metadata":{"labels":{"app.kubernetes.io/managed-by":"another-owner"}}}'
  elif [[ "$*" == *"get secret/"* && "$FAKE_SECRET_MATERIAL" == 1 ]]; then
    command="$*"
    secret_name="\${command#*get secret/}"
    secret_name="\${secret_name%% *}"
    if [[ "$secret_name" == agent-infra-verify-postgres ]]; then
      printf '{"kind":"Secret","metadata":{"name":"%s","namespace":"agent-infra-verify","labels":{"app.kubernetes.io/managed-by":"agent-infra-local","agent-infra.agora.io/local-project":"agent-infra-verify"}},"data":{"url":"eA==","configuration.mjs":"eA==","runtime-grant.pem":"eA==","service-token":"eA==","runtime-token":"eA==","keyring.pem":"eA=="}}\\n' "$secret_name"
    elif [[ "$secret_name" == fixture-worker-configuration && "$FAKE_SECRET_MISSING_KEY" == 1 ]]; then
      printf '{"kind":"Secret","metadata":{"name":"%s","namespace":"agent-infra-verify"},"data":{"other":"eA=="}}\\n' "$secret_name"
    elif [[ "$secret_name" == fixture-worker-configuration ]]; then
      printf '{"kind":"Secret","metadata":{"name":"%s","namespace":"agent-infra-verify"},"data":{"worker-config":"eA=="}}\\n' "$secret_name"
    else
      printf '{"kind":"Secret","metadata":{"name":"%s","namespace":"agent-infra-verify"},"data":{"url":"eA==","configuration.mjs":"eA==","runtime-grant.pem":"eA==","service-token":"eA==","runtime-token":"eA==","keyring.pem":"eA=="}}\\n' "$secret_name"
    fi
  elif [[ "$*" == *"get endpointslice/agent-infra-verify-postgres-docker "* && -f "$FAKE_ROUTE_STATE" ]]; then
    cat "$FAKE_ROUTE_STATE"
  elif [[ "$*" == *"get endpointslice/enterprise-directory-sync-e2e "* && -f "$FAKE_DIRECTORY_ROUTE_STATE" ]]; then
    cat "$FAKE_DIRECTORY_ROUTE_STATE"
  elif [[ "$*" == *"get endpointslice/agent-infra-verify-object-storage-docker "* && -f "$FAKE_OBJECT_STORAGE_ROUTE_STATE" ]]; then
    cat "$FAKE_OBJECT_STORAGE_ROUTE_STATE"
  elif [[ "$*" == *"get endpointslice/agent-infra-verify-native-metadata-api "* && -f "$FAKE_API_ROUTE_STATE" ]]; then
    cat "$FAKE_API_ROUTE_STATE"
  fi
elif [[ "$*" == *"get deployment agent-infra-verify-agent-infra-platform-worker"*"-o jsonpath="* ]]; then
  printf '%s' "$FAKE_WORKER_REPLICAS"
elif [[ "$*" == *"port-forward"*"service/"*"native-metadata"* ]]; then
  command="$*"
  port="\${command##* }"
  port="\${port%%:*}"
  printf 'kubectl %s\\n' "$*" >> "$COMMAND_LOG"
  printf 'forward-port=%s real-node=%s\\n' "$port" "$REAL_NODE" >> "$COMMAND_LOG"
  # 与真实 kubectl 一样：本地监听就绪后打印 Forwarding from（进入 platform.sh 的转发日志）。
  # FAKE_NATIVE_METADATA_FORWARD_EXITS=1 时接受一个连接后很快退出，与真实 kubectl 在上游拒绝连接时一样（#2726）。
  exec "$REAL_NODE" -e 'const port = Number(process.argv[1]); const exits = process.env.FAKE_NATIVE_METADATA_FORWARD_EXITS === "1"; require("net").createServer((socket) => { socket.end(); if (exits) setTimeout(() => process.exit(1), 100); }).listen(port, "0.0.0.0", () => console.log("Forwarding from 127.0.0.1:" + port + " -> 3004"))' "$port" "port-forward service/native-metadata"
elif [[ "$*" == *"get pods -l app.kubernetes.io/instance=agent-infra-verify,app.kubernetes.io/component=platform-worker"* ]]; then
  printf '%s' "$FAKE_WORKER_PODS"
elif [[ "$*" == *"get statefulsets -l agent-infra.agora.io/agent"* ]]; then
  printf '%s' "$FAKE_AGENT_WORKLOADS"
  if [[ -n "$FAKE_AGENT_WORKLOADS_READ_EXIT" ]]; then
    printf 'private-inventory-error-fixture\\n' >&2
    exit "$FAKE_AGENT_WORKLOADS_READ_EXIT"
  fi
elif [[ "$*" == *"get pods -l agent-infra.agora.io/agent"* ]]; then
  printf '%s' "$FAKE_AGENT_PODS"
  if [[ -n "$FAKE_AGENT_PODS_READ_EXIT" ]]; then
    printf 'private-inventory-error-fixture\\n' >&2
    exit "$FAKE_AGENT_PODS_READ_EXIT"
  fi
else
  printf 'kubectl %s\\n' "$*" >> "$COMMAND_LOG"
  if [[ "$*" == *"apply -f -"* ]]; then
    payload=$(cat)
    printf '%s\\n' "$payload" >> "$MANIFEST_LOG"
    alias=$(printf '%s\\n' "$payload" | sed -n 's/^    agent-infra.agora.io\\/local-network-alias: //p')
    route_state="$FAKE_ROUTE_STATE"
    [[ "$payload" == *"name: enterprise-directory-sync-e2e"* ]] && route_state="$FAKE_DIRECTORY_ROUTE_STATE"
    [[ "$payload" == *"name: agent-infra-verify-object-storage-docker"* ]] && route_state="$FAKE_OBJECT_STORAGE_ROUTE_STATE"
    if [[ -n "$alias" ]]; then
      printf '{"metadata":{"labels":{"app.kubernetes.io/managed-by":"agent-infra-local","agent-infra.agora.io/local-project":"agent-infra-verify"},"annotations":{"agent-infra.agora.io/local-network-alias":"%s"}}}' "$alias" > "$route_state"
    fi
    # native-metadata-api 的 EndpointSlice 记录 API 的 kind 地址（#3289）。
    if [[ "$payload" == *"kind: EndpointSlice"* && "$payload" == *"name: agent-infra-verify-native-metadata-api"* ]]; then
      api_address=$(printf '%s\\n' "$payload" | sed -n 's/^  - addresses: \\["\\(.*\\)"\\]$/\\1/p')
      printf '{"metadata":{"labels":{"app.kubernetes.io/managed-by":"agent-infra-local","agent-infra.agora.io/local-project":"agent-infra-verify"}},"endpoints":[{"addresses":["%s"]}]}' "$api_address" > "$FAKE_API_ROUTE_STATE"
    fi
  elif [[ "$*" == *"apply --server-side"* ]]; then
    cat >> "$MANIFEST_LOG"
  elif [[ "$*" == *"delete endpointslice/agent-infra-verify-postgres-docker"* ]]; then
    rm -f "$FAKE_ROUTE_STATE"
  elif [[ "$*" == *"delete endpointslice/enterprise-directory-sync-e2e"* ]]; then
    rm -f "$FAKE_DIRECTORY_ROUTE_STATE"
  elif [[ "$*" == *"delete endpointslice/agent-infra-verify-object-storage-docker"* ]]; then
    rm -f "$FAKE_OBJECT_STORAGE_ROUTE_STATE"
  elif [[ "$*" == *"delete endpointslice/agent-infra-verify-native-metadata-api"* ]]; then
    rm -f "$FAKE_API_ROUTE_STATE"
  fi
  if [[ "$*" == *"scale deployment/agent-infra-verify-agent-infra-platform-worker --replicas=1"* && -n "$FAKE_RESTORE_SCALE_EXIT" ]]; then
    exit "$FAKE_RESTORE_SCALE_EXIT"
  fi
fi`,
	);
	const env = {
		...process.env,
		PATH: `${bin}:${process.env.PATH}`,
		REAL_NODE: process.execPath,
		COMMAND_LOG: log,
		NATIVE_METADATA_RECORD: nativeMetadataRecord,
		MANIFEST_LOG: manifest,
		FAKE_NETWORK_STATE: networkState,
		FAKE_ROUTE_STATE: routeState,
		FAKE_DIRECTORY_NETWORK_STATE: directoryNetworkState,
		FAKE_API_NETWORK_STATE: apiNetworkState,
		FAKE_DIRECTORY_ROUTE_STATE: directoryRouteState,
		FAKE_OBJECT_STORAGE_NETWORK_STATE: objectStorageNetworkState,
		FAKE_OBJECT_STORAGE_ROUTE_STATE: objectStorageRouteState,
		FAKE_API_ROUTE_STATE: join(directory, "api-route.json"),
		FAKE_OBJECT_STORAGE_PRECONNECTED_ALIASES: "",
		FAKE_KUBE_SERVER: "https://127.0.0.1:6443",
		FAKE_KIND_LABEL: "isolated",
		FAKE_KIND_PORT: "127.0.0.1:6443",
		FAKE_AGENT_WORKLOADS: "",
		FAKE_AGENT_WORKLOADS_READ_EXIT: "",
		FAKE_AGENT_PODS: "",
		FAKE_AGENT_PODS_READ_EXIT: "",
		FAKE_WORKER_REPLICAS: "1",
		FAKE_WORKER_PODS: "",
		FAKE_FOREIGN_RESOURCE: "",
		FAKE_PRECONNECTED_ALIASES: "",
		FAKE_CONTAINER_RUNNING: "1",
		FAKE_RESTORE_SCALE_EXIT: "",
		FAKE_HELM_UNINSTALL_EXIT: "",
		FAKE_HELM_UPGRADE_EXIT: "",
		FAKE_CONFIGURED_WORKER_REPLICAS: "1",
		FAKE_HELM_LIST_RESULT: "",
		FAKE_NATIVE_METADATA_ENABLED: "",
		FAKE_AUTH_PROBE_EXIT: "",
		FAKE_AGENT_PVC_JSON: "",
		FAKE_AGENT_STATEFULSET_JSON: "",
		FAKE_SECRET_MATERIAL: "1",
		FAKE_SECRET_MISSING_KEY: "0",
		FAKE_DATABASE_URL: "postgresql://fixture:fixture@postgres:5432/fixture",
		PLATFORM_LOCAL_DOCKER_CONTEXT: "isolated",
		PLATFORM_LOCAL_PROJECT: "agent-infra-verify",
		PLATFORM_LOCAL_API_DIRECTORY: api,
		PLATFORM_WEB_TLS_CERT_FILE: cert,
		PLATFORM_WEB_TLS_KEY_FILE: key,
		PLATFORM_LOCAL_PROXY_TOKEN_FILE: proxyToken,
		PLATFORM_LOCAL_STATE_DIRECTORY: localState,
		PLATFORM_LOCAL_KUBECONFIG: kubeconfig,
		PLATFORM_LOCAL_KUBE_CONTEXT: "kind-isolated",
		PLATFORM_LOCAL_NAMESPACE: "agent-infra-verify",
		PLATFORM_LOCAL_WORKER_VALUES: values,
		PLATFORM_LOCAL_WORKER_CONFIGURATION: workerConfiguration,
	};
	const [nativePort, forwardPort] = await freePortPair();
	const records = [];
	const handle = {
		env,
		log,
		nativeBindAddress,
		nativePort: String(nativePort),
		forwardPort,
		nativeMetadataRecord,
		manifest,
		directory,
		// The PID files before `up`, and when it began; run() passes them to
		// record() after `up`, which records the groups it started.
		snapshot: () => ({ since: Date.now(), files: pidFiles(localState) }),
		record: (before) => recordStarted(localState, records, before),
		started: () => records.map((record) => ({ ...record })),
		async close(options = {}) {
			// The forward supervisor and the host proxy outlive their caller by
			// design (#2741); a test that stops early must end them here. Only
			// the groups this fixture recorded are signalled, and the directory
			// goes once they have exited.
			await stopFixtureProcesses(localState, records, options);
			fixtures.delete(localState);
			await rm(directory, { recursive: true, force: true });
		},
	};
	fixtures.set(localState, handle);
	return handle;
}

// 文件面的 origin 是 native-metadata-api Service，需要启用 native metadata 路由（#3289）。
function fileExchangeEnv(f, overrides = {}) {
	return {
		...f.env,
		FAKE_NATIVE_METADATA_ENABLED: "1",
		PLATFORM_LOCAL_NATIVE_METADATA_WORKER_PORT: f.nativePort,
		PLATFORM_LOCAL_NATIVE_METADATA_WORKER_BIND_ADDRESS: f.nativeBindAddress,
		PLATFORM_LOCAL_FILE_EXCHANGE_ENABLED: "true",
		...overrides,
	};
}

function run(command, env, args = []) {
	const f =
		command === LAUNCH_COMMAND
			? fixtures.get(env?.PLATFORM_LOCAL_STATE_DIRECTORY)
			: undefined;
	const before = f?.snapshot();
	const result = spawnSync("bash", [script, command, ...args], {
		cwd: process.cwd(),
		env,
		encoding: "utf8",
	});
	f?.record(before);
	return result;
}

test("local up, status and stop bind one Worker release to the private kind context", async () => {
	const f = await fixture();
	try {
		assert.equal(run("migrate", f.env).status, 0);
		assert.match(
			await readFile(f.log, "utf8"),
			/compose .* run --rm --no-deps platform-api node node_modules\/@agent-infra\/platform-store\/dist\/migrate-cli\.mjs/,
		);
		await writeFile(f.log, "");
		assert.equal(run("up", f.env).status, 0);
		assert.doesNotMatch(
			await readFile(f.log, "utf8"),
			/port-forward service\/platform-worker-native-metadata/,
		);
		assert.equal(await readFile(f.nativeMetadataRecord, "utf8"), "");
		const nginxConfig = join(
			f.env.PLATFORM_LOCAL_STATE_DIRECTORY,
			"agent-infra-verify/nginx.conf",
		);
		assert.match(
			await readFile(nginxConfig, "utf8"),
			new RegExp(`proxy_set_header X-Platform-Proxy-Token ${proxyTokenValue};`),
		);
		const runtimeToken = join(
			f.env.PLATFORM_LOCAL_STATE_DIRECTORY,
			"agent-infra-verify/proxy-token",
		);
		assert.equal(await readFile(runtimeToken, "utf8"), proxyTokenValue);
		const up = (await readFile(f.log, "utf8")).trim().split("\n");
		assert.match(
			up[0],
			/^helm .*--kubeconfig .* --kube-context kind-isolated --namespace agent-infra-verify template agent-infra-verify /,
		);
		assert.match(up[0], /--set enterpriseDirectorySync\.enabled=false/);
		assert.match(
			up[0],
			/--set-string database\.secretRef\.name=agent-infra-verify-postgres/,
		);
		assert.match(
			up[0],
			/--set-string platformWorker\.deploymentModule=file:\/\/\/app\/dist\/deployment\.mjs/,
		);
		assert.match(up[1], /^docker .* compose .* stop web platform-api$/);
		assert.match(
			up[2],
			/^docker .* compose .* up --detach --wait postgres object-storage$/,
		);
		assert.match(
			up[3],
			/network connect --alias agent-infra-verify-postgres-[0-9a-f]{16} kind fixture-postgres$/,
		);
		assert.match(up[4], /^kubectl .* apply -f -$/);
		const manifest = await readFile(f.manifest, "utf8");
		assert.match(manifest, /name: agent-infra-verify-postgres/);
		assert.match(manifest, /addresses: \["172\.18\.0\.42"\]/);
		assert.match(
			manifest,
			/agent-infra\.agora\.io\/local-network-alias: agent-infra-verify-postgres-[0-9a-f]{16}/,
		);
		assert.match(manifest, /"kind":"Secret"/);
		const encodedUrl = manifest.match(/"data":\{"url":"([^"]+)"\}/)?.[1];
		assert.ok(encodedUrl);
		assert.equal(
			Buffer.from(encodedUrl, "base64").toString(),
			"postgresql://fixture:fixture@agent-infra-verify-postgres.agent-infra-verify.svc.cluster.local:5432/fixture",
		);
		assert.match(
			up[6],
			/^docker .* compose .* up --detach --wait enterprise-directory-sync$/,
		);
		assert.match(
			up[7],
			/network connect --alias enterprise-directory-sync-[0-9a-f]{16} kind fixture-directory$/,
		);
		assert.match(up[8], /^kubectl .* apply -f -$/);
		assert.match(manifest, /name: enterprise-directory-sync-e2e/);
		assert.match(manifest, /addresses: \["172\.18\.0\.43"\]/);
		// 未启用文件面：不接入对象存储，只按 ownership 清理旧路由（#3261）。
		assert.match(
			up[9],
			/^kubectl .* delete endpointslice\/agent-infra-verify-object-storage-docker service\/agent-infra-verify-object-storage --ignore-not-found$/,
		);
		assert.doesNotMatch(manifest, /object-storage/);
		assert.match(
			up[13],
			/^kubectl .* --context kind-isolated --namespace agent-infra-verify rollout status deployment\/agent-infra-verify-agent-infra-platform-worker/,
		);
		assert.match(
			up[14],
			/^docker .* compose .* up --detach --wait --force-recreate --no-deps platform-api$/,
		);
		assert.match(
			up[15],
			/delete endpointslice\/agent-infra-verify-native-metadata-api service\/agent-infra-verify-native-metadata-api --ignore-not-found/,
		);
		assert.match(up[16], /^node deploy\/local\/check-api-auth\.ts /);
		assert.match(
			up[17],
			/^docker .* compose .* up --detach --wait --force-recreate --no-deps web$/,
		);
		assert.match(
			up[5],
			/apply --server-side --field-manager=agent-infra-local -f -/,
		);
		assert.match(up[10], /^helm .* upgrade --install agent-infra-verify /);
		// 本地默认 values（Worker requests）排在私有 values 之前，私有 values 可以覆盖（#2883）。
		assert.match(
			up[10],
			/--values \S*\/deploy\/local\/platform-worker\.local-defaults\.values\.yaml --values \S+/,
		);
		assert.match(
			up[11],
			/^helm .* get values agent-infra-verify --all --output json$/,
		);
		assert.match(up[12], /kubectl .* scale .* --replicas=1$/);
		assert.equal(up.length, 18);

		await writeFile(f.log, "");
		assert.equal(run("up", f.env).status, 0);
		assert.doesNotMatch(await readFile(f.log, "utf8"), /network connect/);

		await writeFile(f.log, "");
		assert.equal(run("status", f.env).status, 0);
		const status = await readFile(f.log, "utf8");
		assert.match(
			status,
			/compose .* ps postgres object-storage enterprise-directory-sync platform-api web/,
		);
		assert.match(status, /helm .* status agent-infra-verify/);
		assert.match(
			status,
			/get service\/agent-infra-verify-postgres endpointslice\/agent-infra-verify-postgres-docker secret\/agent-infra-verify-postgres/,
		);
		assert.match(
			status,
			/kubectl .* get deployment agent-infra-verify-agent-infra-platform-worker/,
		);

		await writeFile(f.log, "");
		assert.equal(
			JSON.parse(await readFile(f.env.FAKE_ROUTE_STATE, "utf8")).metadata
				.annotations["agent-infra.agora.io/local-network-alias"],
			await readFile(f.env.FAKE_NETWORK_STATE, "utf8"),
		);
		const stopEnv = { ...f.env };
		delete stopEnv.PLATFORM_LOCAL_PROXY_TOKEN_FILE;
		const stopped = run("stop", stopEnv);
		assert.equal(stopped.status, 0, stopped.stderr);
		const stop = await readFile(f.log, "utf8");
		assert.match(
			stop,
			/helm .* uninstall agent-infra-verify --ignore-not-found --wait --timeout 5m/,
		);
		assert.match(stop, /compose .* stop web platform-api/);
		assert.match(stop, /compose .* stop object-storage postgres/);
		assert.match(
			stop,
			/kubectl .* scale deployment\/agent-infra-verify-agent-infra-platform-worker --replicas=0/,
		);
		const stopSteps = stop.trim().split("\n");
		assert.match(stopSteps[0], /compose .* stop web platform-api/);
		assert.match(stopSteps[1], /kubectl .* scale .* --replicas=0/);
		assert.match(stopSteps[2], /kubectl .* rollout status/);
		assert.match(stopSteps[3], /helm .* uninstall/);
		assert.match(stopSteps[4], /compose .* stop enterprise-directory-sync$/);
		assert.match(stopSteps[5], /network disconnect kind fixture-directory/);
		assert.match(
			stopSteps[6],
			/delete endpointslice\/enterprise-directory-sync-e2e service\/enterprise-directory-sync/,
		);
		assert.match(stopSteps[7], /network disconnect kind fixture-postgres/);
		assert.match(
			stopSteps[8],
			/delete endpointslice\/agent-infra-verify-postgres-docker service\/agent-infra-verify-postgres secret\/agent-infra-verify-postgres/,
		);
		assert.match(
			stopSteps[9],
			/delete endpointslice\/agent-infra-verify-object-storage-docker service\/agent-infra-verify-object-storage --ignore-not-found/,
		);
		assert.match(
			stopSteps[10],
			/delete endpointslice\/agent-infra-verify-native-metadata-api service\/agent-infra-verify-native-metadata-api --ignore-not-found/,
		);
		assert.match(stopSteps[11], /compose .* stop object-storage postgres/);
		assert.doesNotMatch(
			stop,
			/--volumes|compose .* down|delete (persistentvolumeclaim|pvc|namespace)/,
		);
		await assert.rejects(readFile(nginxConfig, "utf8"), { code: "ENOENT" });
		await assert.rejects(readFile(runtimeToken, "utf8"), { code: "ENOENT" });
	} finally {
		await f.close();
	}
});

test("local native metadata default reads the Worker token and owns the port-forward lifecycle", async () => {
	const f = await fixture();
	try {
		const env = {
			...f.env,
			FAKE_NATIVE_METADATA_ENABLED: "1",
			FAKE_NATIVE_METADATA_TOKEN_KEY: "runtime-token",
			PLATFORM_LOCAL_NATIVE_METADATA_WORKER_PORT: f.nativePort,
			PLATFORM_LOCAL_NATIVE_METADATA_WORKER_BIND_ADDRESS: f.nativeBindAddress,
		};
		const started = run("up", env);
		assert.equal(
			started.status,
			0,
			`${started.stderr}\n${await readFile(f.log, "utf8")}`,
		);
		assert.match(
			await readFile(f.log, "utf8"),
			new RegExp(
				`kubectl .* port-forward --address 127\\.0\\.0\\.1 service/fixture-worker-native-metadata ${f.forwardPort}:80`,
			),
		);
		assert.match(
			await readFile(f.log, "utf8"),
			/native proxy deploy\/local\/native-metadata-proxy\.mjs .*192\.168\.65\.0\/24/,
		);
		const commands = await readFile(f.log, "utf8");
		assert.match(
			commands,
			/platformWorker\.nativeMetadataGateway\.platformApiOrigin=http:\/\/agent-infra-verify-native-metadata-api:3000/,
		);
		assert.match(
			commands,
			/network connect --alias agent-infra-verify-native-metadata-api-fixture-api kind fixture-api/,
		);
		assert.ok(
			commands.indexOf("--force-recreate --no-deps platform-api") <
				commands.indexOf(
					"network connect --alias agent-infra-verify-native-metadata-api",
				),
		);
		const manifest = await readFile(f.manifest, "utf8");
		assert.match(manifest, /name: agent-infra-verify-native-metadata-api/);
		assert.match(manifest, /addresses: \["172\.18\.0\.44"\]/);
		assert.equal(
			(await readFile(f.nativeMetadataRecord, "utf8")).trim(),
			`http://platform-worker-native-metadata:${f.nativePort}|${join(
				env.PLATFORM_LOCAL_STATE_DIRECTORY,
				"agent-infra-verify/native-metadata-worker-token",
			)}`,
			await readFile(f.log, "utf8"),
		);
		assert.equal(
			await readFile(
				join(
					env.PLATFORM_LOCAL_STATE_DIRECTORY,
					"agent-infra-verify/native-metadata-worker-token",
				),
				"utf8",
			),
			"x",
		);
		const stopped = run("stop", env);
		assert.equal(stopped.status, 0, stopped.stderr);
		assert.match(
			await readFile(f.log, "utf8"),
			/network disconnect kind fixture-api/,
		);
		await assert.rejects(
			readFile(
				join(
					env.PLATFORM_LOCAL_STATE_DIRECTORY,
					"agent-infra-verify/native-metadata-worker-token",
				),
				"utf8",
			),
		);
	} finally {
		await f.close();
	}
});

test("native metadata API route rejects foreign resources before stopping services", async () => {
	const f = await fixture();
	try {
		const result = run("up", {
			...f.env,
			FAKE_FOREIGN_RESOURCE: "service/agent-infra-verify-native-metadata-api",
		});
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /native metadata API service is not owned/);
		assert.doesNotMatch(
			await readFile(f.log, "utf8"),
			/stop web platform-api|network connect.*fixture-api/,
		);
	} finally {
		await f.close();
	}
});

test("disabled native metadata has no API kind route", async () => {
	const f = await fixture();
	try {
		const result = run("up", f.env);
		assert.equal(result.status, 0, result.stderr);
		const commands = await readFile(f.log, "utf8");
		assert.doesNotMatch(commands, /network connect.*fixture-api/);
		assert.match(
			commands,
			/delete endpointslice\/agent-infra-verify-native-metadata-api service\/agent-infra-verify-native-metadata-api --ignore-not-found/,
		);
	} finally {
		await f.close();
	}
});

test("local up rejects unknown API kind aliases before replacing the container", async () => {
	const f = await fixture();
	try {
		const result = run("up", {
			...f.env,
			FAKE_API_PRECONNECTED_ALIASES: "unowned-api",
		});
		assert.notEqual(result.status, 0);
		assert.match(
			result.stderr,
			/Platform API is connected to kind outside this project/,
		);
		assert.doesNotMatch(
			await readFile(f.log, "utf8"),
			/stop web platform-api|--force-recreate|network disconnect kind fixture-api/,
		);
	} finally {
		await f.close();
	}
});

test("local native metadata forward is restarted after kubectl exits (#2726)", async () => {
	const f = await fixture();
	let env = f.env;
	try {
		env = {
			...f.env,
			FAKE_NATIVE_METADATA_ENABLED: "1",
			FAKE_NATIVE_METADATA_TOKEN_KEY: "runtime-token",
			FAKE_NATIVE_METADATA_FORWARD_EXITS: "1",
			PLATFORM_LOCAL_NATIVE_METADATA_WORKER_PORT: f.nativePort,
			PLATFORM_LOCAL_NATIVE_METADATA_WORKER_BIND_ADDRESS: f.nativeBindAddress,
		};
		const started = run("up", env);
		assert.equal(
			started.status,
			0,
			`${started.stderr}\n${await readFile(f.log, "utf8")}`,
		);
		// 每个连接都会让这个 kubectl 退出；之前退出后再也没有转发，API 一直 503。
		const connect = () =>
			new Promise((resolve) => {
				const socket = createConnection({
					host: "127.0.0.1",
					port: f.forwardPort,
				});
				socket.once("connect", () => {
					socket.destroy();
					resolve(true);
				});
				socket.once("error", () => resolve(false));
			});
		assert.equal(await connect(), true, await readFile(f.log, "utf8"));
		let reachable = false;
		for (let attempt = 0; attempt < 60 && !reachable; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 100));
			reachable = attempt >= 5 && (await connect());
		}
		assert.equal(reachable, true, await readFile(f.log, "utf8"));
		assert.ok(
			(
				(await readFile(f.log, "utf8")).match(
					new RegExp(`forward-port=${f.forwardPort}`, "g"),
				) ?? []
			).length >= 2,
			await readFile(f.log, "utf8"),
		);
		const supervisor = Number(
			await readFile(
				join(
					env.PLATFORM_LOCAL_STATE_DIRECTORY,
					"agent-infra-verify/native-metadata-worker-port-forward.pid",
				),
				"utf8",
			),
		);
		const stopped = run("stop", env);
		assert.equal(stopped.status, 0, stopped.stderr);
		const alive = () => {
			try {
				process.kill(supervisor, 0);
				return true;
			} catch {
				return false;
			}
		};
		for (let attempt = 0; attempt < 20 && alive(); attempt++)
			await new Promise((resolve) => setTimeout(resolve, 100));
		// 监督循环必须随 stop 退出，否则它会在退避后重新打开转发。
		assert.equal(alive(), false, "stop must reclaim the forward supervisor");
		assert.equal(await connect(), false, "stop must reclaim the forward");
	} finally {
		// 断言失败时也回收转发与代理，避免占住端口影响后续用例。
		run("stop", env);
		await f.close();
	}
});

test("local native metadata forward and proxy outlive the caller's process group (#2741)", async () => {
	const f = await fixture();
	let env = f.env;
	try {
		env = {
			...f.env,
			FAKE_NATIVE_METADATA_ENABLED: "1",
			FAKE_NATIVE_METADATA_TOKEN_KEY: "runtime-token",
			PLATFORM_LOCAL_NATIVE_METADATA_WORKER_PORT: f.nativePort,
			PLATFORM_LOCAL_NATIVE_METADATA_WORKER_BIND_ADDRESS: f.nativeBindAddress,
		};
		// 在独立进程组里运行 up；返回后整组终止，模拟终端关闭或执行器清理进程树。
		const before = f.snapshot();
		const caller = spawn("bash", [script, "up"], {
			cwd: process.cwd(),
			env,
			detached: true,
			stdio: ["ignore", "ignore", "pipe"],
		});
		let stderr = "";
		caller.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		const status = await new Promise((resolve) => caller.once("exit", resolve));
		f.record(before);
		assert.equal(status, 0, `${stderr}\n${await readFile(f.log, "utf8")}`);
		try {
			process.kill(-caller.pid, "SIGTERM");
		} catch {
			// 进程组里已经没有进程：后台进程都已脱离调用方。
		}
		await new Promise((resolve) => setTimeout(resolve, 1000));
		const connect = (host, port) =>
			new Promise((resolve) => {
				const socket = createConnection({ host, port });
				socket.once("connect", () => {
					socket.destroy();
					resolve(true);
				});
				socket.once("error", () => resolve(false));
			});
		// 之前：转发与代理和调用方同属一个进程组，随整组终止一起退出，API 读 native metadata 失败。
		assert.equal(
			await connect("127.0.0.1", f.forwardPort),
			true,
			"the forward must outlive the caller",
		);
		assert.equal(
			await connect(f.nativeBindAddress, Number(f.nativePort)),
			true,
			"the proxy must outlive the caller",
		);
		const proxyPid = Number(
			await readFile(
				join(
					env.PLATFORM_LOCAL_STATE_DIRECTORY,
					"agent-infra-verify/native-metadata-worker-proxy.pid",
				),
				"utf8",
			),
		);
		assert.ok(Number.isSafeInteger(proxyPid) && proxyPid > 0);
		process.kill(proxyPid, 0);
		const stopped = run("stop", env);
		assert.equal(stopped.status, 0, stopped.stderr);
		assert.throws(() => process.kill(proxyPid, 0), { code: "ESRCH" });
		assert.equal(
			await connect("127.0.0.1", f.forwardPort),
			false,
			"stop must reclaim the forward",
		);
		// VPN 路由可能在本机没有监听者时仍接受连接。重新绑定原地址可直接验证端口已释放。
		const probe = createServer();
		await new Promise((resolve, reject) => {
			probe.once("error", reject);
			probe.listen(
				{
					host: f.nativeBindAddress,
					port: Number(f.nativePort),
					exclusive: true,
				},
				resolve,
			);
		});
		await new Promise((resolve, reject) =>
			probe.close((error) => (error ? reject(error) : resolve())),
		);
	} finally {
		run("stop", env);
		await f.close();
	}
});

test("local native metadata proxy failure reclaims the detached forward and token (#2741)", async () => {
	const f = await fixture();
	let env = f.env;
	try {
		env = {
			...f.env,
			FAKE_NATIVE_METADATA_ENABLED: "1",
			FAKE_NATIVE_METADATA_TOKEN_KEY: "runtime-token",
			FAKE_NATIVE_METADATA_PROXY_EXITS: "1",
			PLATFORM_LOCAL_NATIVE_METADATA_WORKER_PORT: f.nativePort,
			PLATFORM_LOCAL_NATIVE_METADATA_WORKER_BIND_ADDRESS: f.nativeBindAddress,
		};
		const started = run("up", env);
		assert.notEqual(started.status, 0, await readFile(f.log, "utf8"));
		assert.match(started.stderr, /Local native metadata host proxy exited/);
		const connect = () =>
			new Promise((resolve) => {
				const socket = createConnection({
					host: "127.0.0.1",
					port: f.forwardPort,
				});
				socket.once("connect", () => {
					socket.destroy();
					resolve(true);
				});
				socket.once("error", () => resolve(false));
			});
		// 已脱离调用方的转发不会随 up 退出，必须由失败路径回收。
		assert.equal(
			await connect(),
			false,
			"the detached forward must be reclaimed",
		);
		assert.equal(
			await readFile(
				join(
					env.PLATFORM_LOCAL_STATE_DIRECTORY,
					"agent-infra-verify/native-metadata-worker-token",
				),
				"utf8",
			),
			"",
		);
	} finally {
		run("stop", env);
		await f.close();
	}
});

test("local stop ignores a native metadata PID file that names PID 0 (#2741)", async () => {
	const f = await fixture();
	try {
		const env = {
			...f.env,
			FAKE_NATIVE_METADATA_ENABLED: "1",
			FAKE_NATIVE_METADATA_TOKEN_KEY: "runtime-token",
		};
		const state = join(
			env.PLATFORM_LOCAL_STATE_DIRECTORY,
			"agent-infra-verify",
		);
		await mkdir(state, { recursive: true });
		await writeFile(
			join(state, "native-metadata-worker-port-forward.pid"),
			"0",
		);
		await writeFile(join(state, "native-metadata-worker-proxy.pid"), "0");
		// 如果按进程组终止 PID 0，stop 会给自己所在的进程组发 TERM，命令被打断。
		const stopped = run("stop", env);
		assert.equal(stopped.signal, null, stopped.stderr);
		assert.equal(stopped.status, 0, stopped.stderr);
	} finally {
		await f.close();
	}
});

test("local up rejects an invalid proxy token before stopping services", async () => {
	const f = await fixture();
	try {
		await writeFile(f.env.PLATFORM_LOCAL_PROXY_TOKEN_FILE, "a".repeat(45));
		const result = run("up", f.env);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Local proxy token must be a Base64URL value/);
		assert.doesNotMatch(
			await readFile(f.log, "utf8"),
			/compose .* stop web platform-api/,
		);
		assert.doesNotMatch(result.stderr, new RegExp(proxyTokenValue));
	} finally {
		await f.close();
	}
});

test("local up keeps Web and API closed when proxy token wiring fails", async () => {
	const f = await fixture();
	try {
		const result = run("up", { ...f.env, FAKE_AUTH_PROBE_EXIT: "7" });
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Local API login boundary is unavailable/);
		const log = await readFile(f.log, "utf8");
		assert.match(log, /node deploy\/local\/check-api-auth\.ts /);
		assert.match(log, /compose .* stop platform-api/);
		assert.doesNotMatch(log, /compose .* up .* web/);
		assert.doesNotMatch(result.stderr, new RegExp(proxyTokenValue));
	} finally {
		await f.close();
	}
});

test("local up rejects a world-readable proxy token before stopping services", async () => {
	const f = await fixture();
	try {
		await chmod(f.env.PLATFORM_LOCAL_PROXY_TOKEN_FILE, 0o644);
		const result = run("up", f.env);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /owned private regular file/);
		assert.doesNotMatch(
			await readFile(f.log, "utf8"),
			/compose .* stop web platform-api/,
		);
	} finally {
		await f.close();
	}
});

test("local up keeps API and Web closed when Worker upgrade fails", async () => {
	const f = await fixture();
	try {
		const result = run("up", { ...f.env, FAKE_HELM_UPGRADE_EXIT: "7" });
		assert.notEqual(result.status, 0);
		const steps = (await readFile(f.log, "utf8")).trim().split("\n");
		assert.match(steps[1], /compose .* stop web platform-api$/);
		assert.match(
			steps[2],
			/compose .* up --detach --wait postgres object-storage$/,
		);
		assert.match(
			steps[3],
			/network connect --alias agent-infra-verify-postgres-[0-9a-f]{16} kind fixture-postgres/,
		);
		assert.match(steps[4], /kubectl .* apply -f -/);
		assert.match(
			steps[5],
			/apply --server-side --field-manager=agent-infra-local -f -/,
		);
		assert.match(
			steps[6],
			/compose .* up --detach --wait enterprise-directory-sync$/,
		);
		assert.match(
			steps[7],
			/network connect --alias enterprise-directory-sync-[0-9a-f]{16} kind fixture-directory/,
		);
		assert.match(steps[8], /kubectl .* apply -f -/);
		assert.match(
			steps[9],
			/delete endpointslice\/agent-infra-verify-object-storage-docker service\/agent-infra-verify-object-storage --ignore-not-found/,
		);
		assert.match(steps[10], /helm .* upgrade --install/);
		assert.equal(steps.length, 11);
	} finally {
		await f.close();
	}
});

test("local up refuses to reopen API when the installed Worker has no configured replicas", async () => {
	const f = await fixture();
	try {
		const result = run("up", {
			...f.env,
			FAKE_CONFIGURED_WORKER_REPLICAS: "0",
		});
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Local Worker replica count is invalid/);
		const log = await readFile(f.log, "utf8");
		assert.match(
			log,
			/helm .* get values agent-infra-verify --all --output json/,
		);
		assert.doesNotMatch(log, /kubectl .* scale .* --replicas=0/);
		assert.doesNotMatch(log, /compose .* up --detach --wait --force-recreate/);
	} finally {
		await f.close();
	}
});

test("local up rejects remote Kubernetes and missing Worker values before starting services", async () => {
	const f = await fixture();
	try {
		const remote = run("up", {
			...f.env,
			FAKE_KUBE_SERVER: "https://api.example.invalid:6443",
		});
		assert.notEqual(remote.status, 0);
		assert.match(remote.stderr, /loopback endpoint/);
		assert.equal(await readFile(f.log, "utf8"), "");
		const missingValues = run("up", {
			...f.env,
			PLATFORM_LOCAL_WORKER_VALUES: join(
				tmpdir(),
				"missing-worker-values.yaml",
			),
		});
		assert.notEqual(missingValues.status, 0);
		assert.match(missingValues.stderr, /absolute readable file/);
		assert.equal(await readFile(f.log, "utf8"), "");
	} finally {
		await f.close();
	}
});

test("local commands refuse foreign database route resources and network links", async () => {
	const f = await fixture();
	try {
		const sameAliasWithoutMarker = run("up", {
			...f.env,
			FAKE_PRECONNECTED_ALIASES: "agent-infra-verify-postgres-1234567890abcdef",
		});
		assert.notEqual(sameAliasWithoutMarker.status, 0);
		assert.match(sameAliasWithoutMarker.stderr, /outside this project/);
		assert.equal(await readFile(f.log, "utf8"), "");
		const stopSameAliasWithoutMarker = run("stop", {
			...f.env,
			FAKE_PRECONNECTED_ALIASES: "agent-infra-verify-postgres-1234567890abcdef",
		});
		assert.notEqual(stopSameAliasWithoutMarker.status, 0);
		assert.match(stopSameAliasWithoutMarker.stderr, /outside this project/);
		assert.equal(await readFile(f.log, "utf8"), "");
		for (const resource of [
			"service/agent-infra-verify-postgres",
			"endpointslice/agent-infra-verify-postgres-docker",
			"secret/agent-infra-verify-postgres",
		]) {
			const result = run("up", { ...f.env, FAKE_FOREIGN_RESOURCE: resource });
			assert.notEqual(result.status, 0);
			assert.match(result.stderr, /not owned by this project/);
			assert.equal(await readFile(f.log, "utf8"), "");
		}
		const preconnected = run("stop", {
			...f.env,
			FAKE_PRECONNECTED_ALIASES: "another-owner-db",
		});
		assert.notEqual(preconnected.status, 0);
		assert.match(preconnected.stderr, /connected to kind outside this project/);
		assert.equal(await readFile(f.log, "utf8"), "");
		const stoppedPreconnected = run("up", {
			...f.env,
			FAKE_CONTAINER_RUNNING: "0",
			FAKE_PRECONNECTED_ALIASES: "another-owner-db",
		});
		assert.notEqual(stoppedPreconnected.status, 0);
		assert.match(
			stoppedPreconnected.stderr,
			/connected to kind outside this project/,
		);
		assert.equal(await readFile(f.log, "utf8"), "");
	} finally {
		await f.close();
	}
});

// 某个对象路由一次 apply 的 YAML 文档（每次 apply 以 Service 开头）。
function appliedRoute(manifest, service) {
	const chunk = manifest
		.split(/(?=apiVersion: v1\nkind: Service\n)/)
		.find((part) => part.includes(`\n  name: ${service}\n`));
	return chunk
		? parseAllDocuments(chunk).map((document) => document.toJS())
		: [];
}

test("enabled file plane routes object storage into kind with owned resources (#3261)", async () => {
	const f = await fixture();
	try {
		const env = fileExchangeEnv(f);
		const started = run("up", env);
		assert.equal(started.status, 0, started.stderr);
		const commands = await readFile(f.log, "utf8");
		const steps = commands.trim().split("\n");
		const connect = steps.findIndex((line) =>
			/network connect --alias agent-infra-verify-object-storage-[0-9a-f]{16} kind fixture-object-storage$/.test(
				line,
			),
		);
		assert.ok(connect > 0, commands);
		assert.match(steps[connect + 1], /^kubectl .* apply -f -$/);
		// Worker 启动前路由已就绪。
		assert.ok(
			connect < steps.findIndex((line) => / upgrade --install /.test(line)),
		);
		assert.doesNotMatch(
			commands,
			/delete endpointslice\/agent-infra-verify-object-storage-docker/,
		);
		assert.match(
			commands,
			/platformWorker\.fileExchangeOrigin=http:\/\/agent-infra-verify-native-metadata-api:3000/,
		);
		// 凭证只经部署输入文件交付：platform.sh 不向 Helm 写任何对象存储参数。
		for (const line of steps.filter((entry) => entry.startsWith("helm ")))
			assert.doesNotMatch(
				line,
				/--set(-string)? \S*(objectStorage|object-storage|credential|secretAccessKey)/i,
			);

		const alias = await readFile(env.FAKE_OBJECT_STORAGE_NETWORK_STATE, "utf8");
		const owned = {
			"app.kubernetes.io/managed-by": "agent-infra-local",
			"agent-infra.agora.io/local-project": "agent-infra-verify",
		};
		const [service, slice, ...rest] = appliedRoute(
			await readFile(f.manifest, "utf8"),
			"agent-infra-verify-object-storage",
		);
		assert.equal(rest.length, 0);
		assert.deepEqual(service, {
			apiVersion: "v1",
			kind: "Service",
			metadata: { name: "agent-infra-verify-object-storage", labels: owned },
			spec: {
				ports: [
					{ name: "http", port: 9000, targetPort: 9000, protocol: "TCP" },
				],
			},
		});
		assert.deepEqual(slice, {
			apiVersion: "discovery.k8s.io/v1",
			kind: "EndpointSlice",
			metadata: {
				name: "agent-infra-verify-object-storage-docker",
				labels: {
					...owned,
					"kubernetes.io/service-name": "agent-infra-verify-object-storage",
					"endpointslice.kubernetes.io/managed-by": "agent-infra-local",
				},
				annotations: { "agent-infra.agora.io/local-network-alias": alias },
			},
			addressType: "IPv4",
			ports: [{ name: "http", port: 9000, protocol: "TCP" }],
			endpoints: [{ addresses: ["172.18.0.45"], conditions: { ready: true } }],
		});

		// 再次 up 复用本项目别名，不重复接入。
		await writeFile(f.log, "");
		assert.equal(run("up", env).status, 0);
		assert.doesNotMatch(
			await readFile(f.log, "utf8"),
			/network connect .*fixture-object-storage/,
		);
		assert.equal(
			await readFile(env.FAKE_OBJECT_STORAGE_NETWORK_STATE, "utf8"),
			alias,
		);

		await writeFile(f.log, "");
		assert.equal(run("status", env).status, 0);
		assert.match(
			await readFile(f.log, "utf8"),
			/get service\/agent-infra-verify-object-storage endpointslice\/agent-infra-verify-object-storage-docker/,
		);

		await writeFile(f.log, "");
		const stopped = run("stop", env);
		assert.equal(stopped.status, 0, stopped.stderr);
		const stop = await readFile(f.log, "utf8");
		assert.match(stop, /network disconnect kind fixture-object-storage/);
		assert.match(
			stop,
			/delete endpointslice\/agent-infra-verify-object-storage-docker service\/agent-infra-verify-object-storage --ignore-not-found/,
		);
		assert.ok(
			stop.indexOf("network disconnect kind fixture-object-storage") <
				stop.indexOf("stop object-storage postgres"),
		);
		await assert.rejects(readFile(env.FAKE_OBJECT_STORAGE_NETWORK_STATE), {
			code: "ENOENT",
		});
		await assert.rejects(readFile(env.FAKE_OBJECT_STORAGE_ROUTE_STATE), {
			code: "ENOENT",
		});
	} finally {
		await f.close();
	}
});

test("disabled file plane neither routes object storage nor keeps an owned route (#3261)", async () => {
	const f = await fixture();
	try {
		const enabled = fileExchangeEnv(f);
		assert.equal(run("up", enabled).status, 0);

		await writeFile(f.log, "");
		await writeFile(f.manifest, "");
		const result = run("up", f.env);
		assert.equal(result.status, 0, result.stderr);
		const commands = await readFile(f.log, "utf8");
		assert.doesNotMatch(commands, /network connect .*fixture-object-storage/);
		assert.doesNotMatch(commands, /fileExchangeOrigin/);
		assert.match(commands, /network disconnect kind fixture-object-storage/);
		assert.match(
			commands,
			/delete endpointslice\/agent-infra-verify-object-storage-docker service\/agent-infra-verify-object-storage --ignore-not-found/,
		);
		assert.deepEqual(
			appliedRoute(
				await readFile(f.manifest, "utf8"),
				"agent-infra-verify-object-storage",
			),
			[],
		);
		await assert.rejects(readFile(f.env.FAKE_OBJECT_STORAGE_NETWORK_STATE), {
			code: "ENOENT",
		});
		await assert.rejects(readFile(f.env.FAKE_OBJECT_STORAGE_ROUTE_STATE), {
			code: "ENOENT",
		});

		await writeFile(f.log, "");
		assert.equal(run("status", f.env).status, 0);
		assert.doesNotMatch(await readFile(f.log, "utf8"), /object-storage-docker/);
	} finally {
		await f.close();
	}
});

test("file plane declares the Platform API kind address as the Worker egress (#3289)", async () => {
	const f = await fixture();
	const upgrades = (commands) =>
		commands
			.trim()
			.split("\n")
			.filter((line) => / upgrade --install /.test(line));
	const declared = (line) => [
		line.match(/platformWorker\.fileExchangeOrigin=(\S+)/)?.[1],
		line.match(/platformWorker\.fileExchangeEgress\.ip=(\S+)/)?.[1],
	];
	try {
		const env = fileExchangeEnv(f);
		// 首次 up 还不知道 API 的 kind 地址：先不装配文件交换，API 接入 kind 后再升级 Worker。
		const first = run("up", env);
		assert.equal(first.status, 0, first.stderr);
		let commands = await readFile(f.log, "utf8");
		const steps = commands.trim().split("\n");
		let upgraded = upgrades(commands);
		assert.equal(upgraded.length, 2, commands);
		assert.deepEqual(declared(upgraded[0]), [undefined, undefined]);
		assert.deepEqual(declared(upgraded[1]), [
			"http://agent-infra-verify-native-metadata-api:3000",
			"172.18.0.44",
		]);
		// 端口由 Worker 从 origin 推导，platform.sh 不另写端口。
		assert.doesNotMatch(upgraded[1], /fileExchangeEgress\.port/);
		const connected = steps.findIndex((line) =>
			/network connect --alias agent-infra-verify-native-metadata-api-fixture-api kind fixture-api/.test(
				line,
			),
		);
		const second = steps.indexOf(upgraded[1]);
		assert.ok(connected > 0 && connected < second, commands);
		assert.ok(
			second < steps.findIndex((line) => /check-api-auth/.test(line)),
			commands,
		);
		assert.ok(
			second <
				steps.findIndex((line) => /--force-recreate --no-deps web/.test(line)),
			commands,
		);

		// 地址不变时只升级一次，并直接带上上次 EndpointSlice 的地址。
		await writeFile(f.log, "");
		assert.equal(run("up", env).status, 0);
		upgraded = upgrades(await readFile(f.log, "utf8"));
		assert.equal(upgraded.length, 1);
		assert.deepEqual(declared(upgraded[0]), [
			"http://agent-infra-verify-native-metadata-api:3000",
			"172.18.0.44",
		]);

		// API 重建后地址变化：再升级一次 Worker，指向新的地址。
		await writeFile(f.log, "");
		const moved = run("up", { ...env, FAKE_API_IP: "172.18.0.46" });
		assert.equal(moved.status, 0, moved.stderr);
		commands = await readFile(f.log, "utf8");
		upgraded = upgrades(commands);
		assert.equal(upgraded.length, 2, commands);
		assert.equal(declared(upgraded[0])[1], "172.18.0.44");
		assert.equal(declared(upgraded[1])[1], "172.18.0.46");
		assert.match(
			await readFile(f.manifest, "utf8"),
			/addresses: \["172\.18\.0\.46"\]/,
		);

		// 第二次升级失败时 API 关闭、Web 不启动。
		await writeFile(f.log, "");
		const failed = run("up", {
			...env,
			FAKE_API_IP: "172.18.0.47",
			FAKE_HELM_UPGRADE_FAIL_MATCH: "fileExchangeEgress.ip=172.18.0.47",
		});
		assert.notEqual(failed.status, 0);
		assert.match(
			failed.stderr,
			/could not adopt the Platform API kind address/,
		);
		commands = await readFile(f.log, "utf8");
		assert.match(commands, /compose .* stop platform-api/);
		assert.doesNotMatch(commands, /--force-recreate --no-deps web/);

		await writeFile(f.log, "");
		assert.equal(run("stop", env).status, 0);
	} finally {
		await f.close();
	}
});

test("file plane requires the native metadata API route before stopping services (#3289)", async () => {
	const f = await fixture();
	try {
		const result = run("up", {
			...f.env,
			PLATFORM_LOCAL_FILE_EXCHANGE_ENABLED: "true",
		});
		assert.notEqual(result.status, 0);
		assert.match(
			result.stderr,
			/PLATFORM_LOCAL_FILE_EXCHANGE_ENABLED requires the native metadata API route/,
		);
		const commands = await readFile(f.log, "utf8");
		assert.doesNotMatch(commands, /stop web platform-api/);
		assert.doesNotMatch(commands, / upgrade --install /);
	} finally {
		await f.close();
	}
});

test("file plane refuses a foreign or malformed API route address (#3289)", async () => {
	const f = await fixture();
	try {
		for (const route of [
			'{"metadata":{"labels":{"app.kubernetes.io/managed-by":"another-owner"}},"endpoints":[{"addresses":["172.18.0.44"]}]}',
			'{"metadata":{"labels":{"app.kubernetes.io/managed-by":"agent-infra-local","agent-infra.agora.io/local-project":"agent-infra-verify"}},"endpoints":[{"addresses":["172.18.0.44","172.18.0.45"]}]}',
		]) {
			await writeFile(f.env.FAKE_API_ROUTE_STATE, route);
			await writeFile(f.log, "");
			const result = run("up", fileExchangeEnv(f));
			assert.notEqual(result.status, 0);
			assert.match(
				result.stderr,
				/native metadata API route has no owned IPv4 address/,
			);
			assert.doesNotMatch(
				await readFile(f.log, "utf8"),
				/stop web platform-api/,
			);
		}
	} finally {
		await f.close();
	}
});

test("object storage route refuses foreign resources and kind aliases without overwriting (#3261)", async () => {
	const f = await fixture();
	try {
		for (const enabled of ["", "true"]) {
			const env = { ...f.env, PLATFORM_LOCAL_FILE_EXCHANGE_ENABLED: enabled };
			for (const [resource, name] of [
				["service", "agent-infra-verify-object-storage"],
				["endpointslice", "agent-infra-verify-object-storage-docker"],
			]) {
				for (const command of ["up", "stop"]) {
					const result = run(command, {
						...env,
						FAKE_FOREIGN_RESOURCE: `${resource}/${name}`,
					});
					assert.notEqual(result.status, 0);
					assert.equal(
						result.stderr.trim(),
						`Local object storage ${resource}/${name} is not owned by this project`,
					);
					assert.equal(await readFile(f.log, "utf8"), "");
				}
			}
			for (const aliases of [
				"another-owner-storage",
				// 别名形状正确但没有本项目 EndpointSlice 记录，同样视为外部接入。
				"agent-infra-verify-object-storage-1234567890abcdef",
			]) {
				for (const command of ["up", "stop"]) {
					const result = run(command, {
						...env,
						FAKE_OBJECT_STORAGE_PRECONNECTED_ALIASES: aliases,
					});
					assert.notEqual(result.status, 0);
					assert.equal(
						result.stderr.trim(),
						"Local object storage is connected to kind outside this project",
					);
					assert.equal(await readFile(f.log, "utf8"), "");
				}
			}
		}
	} finally {
		await f.close();
	}
});

test("local up redacts malformed database connection input", async () => {
	const f = await fixture();
	try {
		const result = run("up", {
			...f.env,
			FAKE_DATABASE_URL: "not-a-url-fixture-password-sentinel",
		});
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Local API database URL is invalid/);
		assert.doesNotMatch(result.stderr, /fixture-password-sentinel/);
		assert.doesNotMatch(await readFile(f.log, "utf8"), /upgrade --install/);
	} finally {
		await f.close();
	}
});

test("local stop can finish owned route cleanup after an earlier Helm uninstall", async () => {
	const f = await fixture();
	try {
		const result = run("stop", {
			...f.env,
			FAKE_WORKER_REPLICAS: "",
			FAKE_HELM_LIST_RESULT: "",
		});
		assert.equal(result.status, 0);
		const log = await readFile(f.log, "utf8");
		assert.match(
			log,
			/delete endpointslice\/agent-infra-verify-postgres-docker/,
		);
		assert.match(log, /compose .* stop object-storage postgres/);
		assert.doesNotMatch(log, /uninstall|scale deployment/);
	} finally {
		await f.close();
	}
});

test("local stop refuses a release missing its Worker Deployment", async () => {
	const f = await fixture();
	try {
		const result = run("stop", {
			...f.env,
			FAKE_WORKER_REPLICAS: "",
			FAKE_HELM_LIST_RESULT: "agent-infra-verify",
		});
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /release exists without its Deployment/);
		assert.doesNotMatch(
			await readFile(f.log, "utf8"),
			/compose .* stop|delete /,
		);
	} finally {
		await f.close();
	}
});

test("local stop keeps API and Web running when Agents remain but Worker Deployment is absent", async () => {
	const f = await fixture();
	try {
		const result = run("stop", {
			...f.env,
			FAKE_WORKER_REPLICAS: "",
			FAKE_HELM_LIST_RESULT: "",
			FAKE_AGENT_WORKLOADS: "agent-1 1\n",
		});
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Stop each Agent/);
		assert.doesNotMatch(
			await readFile(f.log, "utf8"),
			/compose .* stop|delete |network disconnect/,
		);
	} finally {
		await f.close();
	}
});

test("local stop keeps Compose running if Worker uninstall fails", async () => {
	const f = await fixture();
	try {
		const result = run("stop", { ...f.env, FAKE_HELM_UNINSTALL_EXIT: "7" });
		assert.equal(result.status, 1);
		const log = await readFile(f.log, "utf8");
		assert.match(
			log,
			/helm .* uninstall agent-infra-verify --ignore-not-found --wait --timeout 5m/,
		);
		assert.match(log, /compose .* up --detach --wait platform-api web/);
		assert.doesNotMatch(log, /compose .* stop object-storage postgres/);
	} finally {
		await f.close();
	}
});

test("local stop leaves API closed when Worker restoration fails", async () => {
	const f = await fixture();
	try {
		const result = run("stop", {
			...f.env,
			FAKE_HELM_UNINSTALL_EXIT: "7",
			FAKE_RESTORE_SCALE_EXIT: "8",
		});
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /API and Web remain stopped/);
		const log = await readFile(f.log, "utf8");
		assert.match(log, /compose .* stop web platform-api/);
		assert.doesNotMatch(log, /compose .* up --detach --wait platform-api web/);
		assert.doesNotMatch(log, /compose .* stop object-storage postgres/);
	} finally {
		await f.close();
	}
});

test("local stop leaves API closed when an existing zero-replica Worker cannot be uninstalled", async () => {
	const f = await fixture();
	try {
		const result = run("stop", {
			...f.env,
			FAKE_WORKER_REPLICAS: "0",
			FAKE_HELM_UNINSTALL_EXIT: "7",
		});
		assert.notEqual(result.status, 0);
		assert.match(
			result.stderr,
			/Worker had zero replicas; API and Web remain stopped/,
		);
		const log = await readFile(f.log, "utf8");
		assert.match(log, /compose .* stop web platform-api/);
		assert.doesNotMatch(log, /compose .* up --detach --wait platform-api web/);
		assert.doesNotMatch(log, /compose .* stop object-storage postgres/);
	} finally {
		await f.close();
	}
});

test("local commands reject a mismatched Docker kind endpoint and namespace", async () => {
	const f = await fixture();
	try {
		const wrongPort = run("up", {
			...f.env,
			FAKE_KIND_PORT: "127.0.0.1:7443",
		});
		assert.notEqual(wrongPort.status, 0);
		assert.match(wrongPort.stderr, /does not match the local kind/);
		const wrongLabel = run("status", {
			...f.env,
			FAKE_KIND_LABEL: "other-cluster",
		});
		assert.notEqual(wrongLabel.status, 0);
		assert.match(wrongLabel.stderr, /label does not match/);
		const wrongNamespace = run("stop", {
			...f.env,
			PLATFORM_LOCAL_NAMESPACE: "another-project",
		});
		assert.notEqual(wrongNamespace.status, 0);
		assert.match(
			wrongNamespace.stderr,
			/must match the isolated Compose project/,
		);
		assert.equal(await readFile(f.log, "utf8"), "");
	} finally {
		await f.close();
	}
});

test("local stop refuses active Agent Workloads and Pods before uninstall", async () => {
	const f = await fixture();
	try {
		const activeWorkload = run("stop", {
			...f.env,
			FAKE_AGENT_WORKLOADS: "agent-1 1\n",
		});
		assert.notEqual(activeWorkload.status, 0);
		assert.match(activeWorkload.stderr, /Stop each Agent/);
		assert.match(
			await readFile(f.log, "utf8"),
			/compose .* up --detach --wait platform-api web/,
		);
		await writeFile(f.log, "");

		const activePod = run("stop", {
			...f.env,
			FAKE_AGENT_WORKLOADS: "agent-1 0\n",
			FAKE_AGENT_PODS: "pod/agent-1-0\n",
		});
		assert.notEqual(activePod.status, 0);
		assert.match(activePod.stderr, /Agent Pods to terminate/);
		assert.match(
			await readFile(f.log, "utf8"),
			/compose .* up --detach --wait platform-api web/,
		);
	} finally {
		await f.close();
	}
});

for (const inventory of [
	{
		resource: "Workload",
		exitField: "FAKE_AGENT_WORKLOADS_READ_EXIT",
		outputField: "FAKE_AGENT_WORKLOADS",
		partialOutput: "agent-1 0\n",
		diagnostic: /Agent Workloads could not be read/,
	},
	{
		resource: "Pod",
		exitField: "FAKE_AGENT_PODS_READ_EXIT",
		outputField: "FAKE_AGENT_PODS",
		partialOutput: "pod/agent-1-0\n",
		diagnostic: /Agent Pods could not be read/,
	},
]) {
	for (const [outputName, output] of [
		["empty", ""],
		["partial", inventory.partialOutput],
	]) {
		test(`local stop restores services after a failed Agent ${inventory.resource} read with ${outputName} output`, async () => {
			const f = await fixture();
			try {
				const result = run("stop", {
					...f.env,
					[inventory.exitField]: "1",
					[inventory.outputField]: output,
				});
				const log = await readFile(f.log, "utf8");
				assert.equal(result.status, 1, log);
				assert.match(result.stderr, inventory.diagnostic);
				assert.doesNotMatch(
					result.stdout + result.stderr,
					/private-inventory-error-fixture/,
				);
				assert.match(log, /scale deployment\/.* --replicas=1/);
				assert.match(log, /rollout status deployment\/.* --timeout=5m/);
				assert.match(log, /compose .* up --detach --wait platform-api web/);
				assert.doesNotMatch(
					log,
					/helm .* uninstall|network disconnect|delete service|delete endpointslice|stop object-storage postgres/,
				);
			} finally {
				await f.close();
			}
		});
	}

	test(`local stop refuses a failed Agent ${inventory.resource} read without a Worker Deployment`, async () => {
		const f = await fixture();
		try {
			const result = run("stop", {
				...f.env,
				FAKE_WORKER_REPLICAS: "",
				[inventory.exitField]: "1",
			});
			assert.equal(result.status, 1);
			assert.match(result.stderr, inventory.diagnostic);
			assert.doesNotMatch(
				result.stdout + result.stderr,
				/private-inventory-error-fixture/,
			);
			assert.doesNotMatch(
				await readFile(f.log, "utf8"),
				/compose .* (stop|up)|scale deployment|helm .* uninstall|network disconnect|delete service|delete endpointslice/,
			);
		} finally {
			await f.close();
		}
	});
}

test("local up validates private API and Worker material before stopping services", async () => {
	const f = await fixture();
	try {
		await writeFile(
			join(f.env.PLATFORM_LOCAL_API_DIRECTORY, "configuration.mjs"),
			"export const ldap = ;",
		);
		const result = run("up", f.env);
		assert.notEqual(result.status, 0);
		assert.match(
			result.stderr,
			/Local API configuration.mjs has invalid syntax/,
		);
		assert.equal(await readFile(f.log, "utf8"), "");
	} finally {
		await f.close();
	}
});

test("local up rejects invalid Worker configuration syntax before stopping services", async () => {
	const f = await fixture();
	try {
		await writeFile(
			f.env.PLATFORM_LOCAL_WORKER_CONFIGURATION,
			"export const worker = ;\n",
		);
		const result = run("up", f.env);
		assert.notEqual(result.status, 0);
		assert.match(
			result.stderr,
			/Local Worker configuration\.mjs has invalid syntax/,
		);
		assert.equal(await readFile(f.log, "utf8"), "");
	} finally {
		await f.close();
	}
});

test("local up reports missing Worker Secret material before Helm rollout", async () => {
	const f = await fixture();
	try {
		const result = run("up", { ...f.env, FAKE_SECRET_MATERIAL: "0" });
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Local Worker Secret/);
		const log = await readFile(f.log, "utf8");
		assert.doesNotMatch(log, /helm .* upgrade --install/);
		assert.doesNotMatch(log, /compose .* up .* platform-api/);
	} finally {
		await f.close();
	}
});

test("local up names a missing mapped Worker configuration key without exposing data", async () => {
	const f = await fixture();
	try {
		const result = run("up", { ...f.env, FAKE_SECRET_MISSING_KEY: "1" });
		assert.notEqual(result.status, 0);
		assert.match(
			result.stderr,
			/Local Worker Secret is missing key worker-config: fixture-worker-configuration/,
		);
		assert.doesNotMatch(result.stderr, /eA==|fixture:fixture/);
		assert.doesNotMatch(
			await readFile(f.log, "utf8"),
			/helm .* upgrade --install/,
		);
	} finally {
		await f.close();
	}
});

test("local reset requires the exact project and removes only the isolated Compose volumes", async () => {
	const f = await fixture();
	try {
		const unconfirmed = run("reset", f.env);
		assert.notEqual(unconfirmed.status, 0);
		assert.match(unconfirmed.stderr, /exact isolated project name/);
		assert.equal(await readFile(f.log, "utf8"), "");

		const confirmed = run("reset", f.env, ["agent-infra-verify"]);
		assert.equal(confirmed.status, 0, confirmed.stderr);
		const log = await readFile(f.log, "utf8");
		assert.match(log, /compose .* down --volumes --remove-orphans/);
		assert.doesNotMatch(log, /delete persistentvolumeclaim|delete pvc/);
	} finally {
		await f.close();
	}
});

test("local reset deletes an explicitly selected canonical Agent PVC", async () => {
	const f = await fixture();
	try {
		const agentId = "local-reset-agent";
		const agentName = `agent-${createHash("sha256").update(agentId).digest("hex").slice(0, 32)}`;
		const env = {
			...f.env,
			PLATFORM_LOCAL_AGENT_PVC_NAMES: `${agentName}-data`,
			FAKE_AGENT_PVC_JSON: JSON.stringify({
				kind: "PersistentVolumeClaim",
				metadata: {
					name: `${agentName}-data`,
					namespace: "agent-infra-verify",
					labels: { "agent-infra.agora.io/agent": agentName },
					annotations: { "agent-infra.agora.io/agent-id": agentId },
				},
			}),
			FAKE_AGENT_STATEFULSET_JSON: JSON.stringify({
				kind: "StatefulSet",
				metadata: {
					name: agentName,
					namespace: "agent-infra-verify",
					labels: { "agent-infra.agora.io/agent": agentName },
					annotations: { "agent-infra.agora.io/agent-id": agentId },
				},
			}),
		};
		const result = run("reset", env, ["agent-infra-verify"]);
		assert.equal(result.status, 0, result.stderr);
		assert.match(
			await readFile(f.log, "utf8"),
			new RegExp(`delete pvc/${agentName}-data`),
		);
	} finally {
		await f.close();
	}
});

test("local reset refuses a canonical Agent PVC with an owner reference", async () => {
	const f = await fixture();
	try {
		const agentId = "local-reset-owned-agent";
		const agentName = `agent-${createHash("sha256").update(agentId).digest("hex").slice(0, 32)}`;
		const env = {
			...f.env,
			PLATFORM_LOCAL_AGENT_PVC_NAMES: `${agentName}-data`,
			FAKE_AGENT_PVC_JSON: JSON.stringify({
				kind: "PersistentVolumeClaim",
				metadata: {
					name: `${agentName}-data`,
					namespace: "agent-infra-verify",
					labels: { "agent-infra.agora.io/agent": agentName },
					annotations: { "agent-infra.agora.io/agent-id": agentId },
					ownerReferences: [
						{
							apiVersion: "apps/v1",
							kind: "StatefulSet",
							name: "foreign-owner",
							controller: true,
						},
					],
				},
			}),
			FAKE_AGENT_STATEFULSET_JSON: JSON.stringify({
				kind: "StatefulSet",
				metadata: {
					name: agentName,
					namespace: "agent-infra-verify",
					labels: { "agent-infra.agora.io/agent": agentName },
					annotations: { "agent-infra.agora.io/agent-id": agentId },
				},
			}),
		};
		const result = run("reset", env, ["agent-infra-verify"]);
		assert.notEqual(result.status, 0);
		assert.match(
			result.stderr,
			/Refusing to delete an unowned Agent PVC: .*data/,
		);
		assert.doesNotMatch(await readFile(f.log, "utf8"), /delete pvc\//);
	} finally {
		await f.close();
	}
});

test("local reset refuses a same-namespace PVC with foreign or mismatched Agent ownership", async () => {
	const f = await fixture();
	try {
		const env = {
			...f.env,
			PLATFORM_LOCAL_AGENT_PVC_NAMES: "foreign-data",
			FAKE_AGENT_PVC_JSON: JSON.stringify({
				kind: "PersistentVolumeClaim",
				metadata: {
					name: "foreign-data",
					namespace: "agent-infra-verify",
					labels: { "agent-infra.agora.io/agent": "foreign" },
					annotations: { "agent-infra.agora.io/agent-id": "another-agent" },
					ownerReferences: [
						{
							apiVersion: "apps/v1",
							kind: "StatefulSet",
							name: "foreign",
							controller: true,
						},
					],
				},
			}),
		};
		const result = run("reset", env, ["agent-infra-verify"]);
		assert.notEqual(result.status, 0);
		assert.match(
			result.stderr,
			/Refusing to delete an unowned Agent PVC: foreign-data/,
		);
		assert.doesNotMatch(
			await readFile(f.log, "utf8"),
			/delete pvc\/foreign-data/,
		);
	} finally {
		await f.close();
	}
});
