import assert from "node:assert/strict";
import childProcess from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startupGate } from "../deploy/ack/deployment-startup-gate.ts";

const image = `synthetic.invalid/worker@sha256:${"a".repeat(64)}`;
const namespace = "fixture-sandbox";
const marker = "synthetic-mode-argv-canary";
const complete =
	'STARTUP_GATE {"stage":"configuration-completed","approvalCount":0}';
const refused =
	'STARTUP_GATE {"stage":"database-failed","code":"ECONNREFUSED","configurationCompleted":true}';
function documents(value = marker) {
	return [
		{
			kind: "Deployment",
			metadata: { name: "agent-infra-worker", namespace },
			spec: {
				template: {
					spec: {
						containers: [
							{
								name: "platform-worker",
								image,
								env: [
									{
										name: "PLATFORM_WORKER_DEPLOYMENT_MODULE",
										value: "file:///app/dist/deployment.mjs",
									},
									{ name: "PLATFORM_DATABASE_URL", value: marker },
									{
										name: "SYNTHETIC_NAMESPACE",
										valueFrom: {
											fieldRef: { fieldPath: "metadata.namespace" },
										},
									},
									{
										name: "SYNTHETIC_CREDENTIAL",
										valueFrom: {
											secretKeyRef: {
												name: "projected-input",
												key: "credential",
											},
										},
									},
								],
								volumeMounts: [
									{ name: "private", mountPath: "/config", readOnly: true },
								],
							},
						],
						volumes: [
							{
								name: "private",
								secret: {
									secretName: "projected-input",
									items: [
										{ key: "credential", path: "nested/credential" },
										{ key: "binary", path: "binary" },
									],
								},
							},
						],
					},
				},
			},
		},
		{
			kind: "Secret",
			metadata: { name: "projected-input" },
			data: { binary: Buffer.from(marker).toString("base64") },
			stringData: { credential: value },
		},
	];
}

test("startup copies are private, preserve values without transmitting them in argv and always clean up", (t) => {
	let root = "";
	let cleanup = 0;
	const stub = t.mock.method(
		childProcess,
		"spawnSync",
		(command, args: string[]) => {
			assert.equal(command, "docker");
			if (args[0] === "rm") {
				cleanup++;
				return { status: 0 };
			}
			assert.equal(args[0], "run");
			const envFile = args[args.indexOf("--env-file") + 1];
			root = dirname(envFile);
			assert.doesNotMatch(JSON.stringify(args), new RegExp(marker));
			assert.match(
				readFileSync(envFile, "utf8"),
				new RegExp(`SYNTHETIC_CREDENTIAL=${marker}`),
			);
			assert.match(
				readFileSync(envFile, "utf8"),
				new RegExp(`SYNTHETIC_NAMESPACE=${namespace}`),
			);
			assert.match(
				readFileSync(envFile, "utf8"),
				/PLATFORM_DATABASE_URL=.*127\.0\.0\.1:1/,
			);
			const walk = (path: string) => {
				const stat = statSync(path);
				assert.equal(stat.mode & 0o777, stat.isDirectory() ? 0o700 : 0o600);
				if (stat.isDirectory())
					for (const name of readdirSync(path)) walk(join(path, name));
			};
			walk(root);
			assert.equal(
				readFileSync(join(root, "private/nested/credential"), "utf8"),
				marker,
			);
			assert.equal(readFileSync(join(root, "private/binary"), "utf8"), marker);
			assert.ok(args.includes("--read-only") && args.includes("none"));
			return {
				status: 67,
				stdout: `${marker}\n${complete}\n${refused}\n`,
				stderr: marker,
			};
		},
	);
	syncBuiltinESMExports();
	try {
		const result = startupGate(documents(), {
			component: "worker",
			namespace,
			fixtureFiles: { "test.txt": marker },
		});
		assert.equal(result.passed, true);
		assert.doesNotMatch(JSON.stringify(result), new RegExp(marker));
		assert.equal(cleanup, 1);
		assert.equal(existsSync(root), false);
	} finally {
		stub.mock.restore();
		syncBuiltinESMExports();
	}
});

test("startup verdict binds event order, exit and cleanup while rejecting ambiguous inputs before Docker", (t) => {
	let root = "";
	let calls: string[] = [];
	let fail = false;
	let emit = `${complete}\n${refused}`;
	let status: number | null = 67;
	let error: Error | undefined;
	const stub = t.mock.method(
		childProcess,
		"spawnSync",
		(_command, args: string[]) => {
			calls.push(args[0]);
			if (args[0] === "rm") return { status: 0 };
			root = dirname(args[args.indexOf("--env-file") + 1]);
			if (fail) throw new Error(marker);
			return { status, stdout: emit, error };
		},
	);
	syncBuiltinESMExports();
	try {
		const options = { component: "worker" as const, namespace };
		for (const input of [
			documents(`${marker}\nNEW_NAME=true`),
			[...documents(), ...documents().slice(1)],
		]) {
			assert.throws(() => startupGate(input, options), /STARTUP_GATE_/u);
			assert.deepEqual(calls, []);
		}
		emit = `${refused}\n${complete}`;
		assert.equal(startupGate(documents(), options).passed, false);
		emit = `STARTUP_GATE {"stage":"configuration-completed","approvalCount":4,"untrusted":"${marker}"}\n${refused}`;
		assert.deepEqual(startupGate(documents(), options).events[0], {
			stage: "configuration-completed",
			approvalCount: 4,
		});
		status = null;
		error = Object.assign(new Error(marker), { code: "ETIMEDOUT" });
		assert.equal(startupGate(documents(), options).timeout, true);
		assert.equal(existsSync(root), false);
		calls = [];
		fail = true;
		assert.throws(
			() => startupGate(documents(), options),
			/^Error: STARTUP_GATE_DOCKER_FAILED$/u,
		);
		assert.deepEqual(calls, ["run", "rm"]);
		assert.equal(existsSync(root), false);
	} finally {
		stub.mock.restore();
		syncBuiltinESMExports();
	}
});

test("the hand-run CLI renders the fixed App chart with private snapshots and emits only a redacted receipt", (t) => {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "startup-cli-fixture-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const app = join(root, "app");
	const bin = join(root, "bin");
	const home = join(root, "home");
	const deployment = join(root, "deployment");
	const chart = join(app, "deploy/ack/chart");
	const project = fileURLToPath(new URL("../", import.meta.url));
	mkdirSync(chart, { recursive: true });
	mkdirSync(bin);
	mkdirSync(home);
	for (const file of [
		"deployment-startup-cli.ts",
		"deployment-startup-gate.ts",
		"preview-slot.ts",
		"private-input.ts",
	]) {
		copyFileSync(
			join(project, "deploy/ack", file),
			join(app, "deploy/ack", file),
		);
	}
	writeFileSync(
		join(chart, "Chart.yaml"),
		"apiVersion: v2\nname: fixture\nversion: 0.1.0\n",
	);
	symlinkSync(join(project, "node_modules"), join(app, "node_modules"));
	const env = {
		HOME: home,
		PATH: `${bin}:/usr/bin:/bin`,
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const git = (...args: string[]) => {
		const result = childProcess.spawnSync("git", args, {
			cwd: app,
			env,
			encoding: "utf8",
		});
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	};
	git("init", "-q");
	writeFileSync(join(app, ".git/info/exclude"), "/node_modules\n");
	git("add", "deploy");
	git(
		"-c",
		"user.email=fixture@example.invalid",
		"-c",
		"user.name=Fixture",
		"commit",
		"-qm",
		"fixture",
	);
	const head = git("rev-parse", "HEAD");
	const log = join(root, "calls.jsonl");
	const values = join(root, "values.json");
	writeFileSync(values, JSON.stringify({ privateValue: marker }), {
		mode: 0o600,
	});
	const out = join(root, "receipt.json");
	const render = (target: string) =>
		documents()
			.map((d) => ({
				...d,
				metadata: { ...d.metadata, namespace: target },
			}))
			.map((d) => JSON.stringify(d))
			.join("\n---\n");
	const stub = `#!${process.execPath}
const { appendFileSync, readFileSync, statSync } = require("node:fs");
const { basename } = require("node:path");
const args = process.argv.slice(2);
const name = basename(process.argv[1]);
appendFileSync(process.env.PROBE_LOG, JSON.stringify([name, ...args]) + "\\n");
if (args.some(arg => arg.includes(${JSON.stringify(marker)}))) process.exit(93);
if (name === "helm") {
	const snapshot = args[args.indexOf("-f") + 1];
	if ((statSync(snapshot).mode & 0o777) !== 0o600 || !readFileSync(snapshot, "utf8").includes(${JSON.stringify(marker)})) process.exit(94);
	process.stdout.write(process.env.PROBE_RENDER);
} else if (args[0] === "run") {
	process.stderr.write(${JSON.stringify(marker)});
	process.stdout.write(process.env.PROBE_EVENTS);
	process.exit(Number(process.env.PROBE_EXIT));
} else if (args[0] !== "rm") process.exit(95);
`;
	for (const name of ["helm", "docker"])
		writeFileSync(join(bin, name), stub, { mode: 0o700 });
	const run = (
		environment: string,
		{
			history,
			extra = [],
			events = `${complete}\n${refused}`,
			exit = 67,
		}: {
			history?: string;
			extra?: string[];
			events?: string;
			exit?: number;
		} = {},
	) => {
		rmSync(log, { force: true });
		rmSync(out, { force: true });
		const target =
			environment === "prod"
				? "agent-infra"
				: `agent-infra-preview-${environment}`;
		const dir = join(deployment, "environments", environment);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "lane.json"),
			JSON.stringify({
				environment,
				namespace: target,
				release: "agent-infra",
				helmHistoryNamespace: history,
			}),
		);
		return childProcess.spawnSync(
			process.execPath,
			[
				join(app, "deploy/ack/deployment-startup-cli.ts"),
				"--deployment-root",
				deployment,
				"--env",
				environment,
				"--head",
				head,
				"--kube-version",
				"v1.36.1",
				"--component",
				"worker",
				"--values",
				values,
				"--out",
				out,
				...extra,
			],
			{
				env: {
					...env,
					PROBE_LOG: log,
					PROBE_RENDER: render(target),
					PROBE_EVENTS: events,
					PROBE_EXIT: String(exit),
				},
				encoding: "utf8",
				timeout: 15_000,
			},
		);
	};
	for (const environment of ["p1", "p2", "p3", "p4", "p5", "prod"]) {
		const split =
			environment === "prod" ? "agent-infra-helm-history" : undefined;
		const result = run(environment, { history: split });
		assert.equal(result.status, 0, result.stderr);
		const calls = readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.deepEqual(
			calls.map((call) => call.slice(0, 2)),
			[
				["helm", "template"],
				["docker", "run"],
				["docker", "rm"],
			],
		);
		const [helm, docker] = calls;
		assert.equal(helm[3], chart);
		assert.equal(helm[5], split ?? `agent-infra-preview-${environment}`);
		assert.equal(helm.includes("workloadNamespace=agent-infra"), !!split);
		assert.equal(existsSync(helm[helm.indexOf("-f") + 1]), false);
		assert.equal(existsSync(docker[docker.indexOf("--env-file") + 1]), false);
		assert.equal(statSync(out).mode & 0o777, 0o600);
		const body = JSON.parse(readFileSync(out, "utf8"));
		assert.equal(body.head, head);
		assert.match(body.renderSha256, /^[a-f0-9]{64}$/u);
		assert.match(body.valuesSha256[0], /^[a-f0-9]{64}$/u);
		assert.doesNotMatch(
			readFileSync(out, "utf8") + result.stdout + result.stderr,
			new RegExp(marker),
		);
	}
	const badImage = run("prod", {
		extra: ["--image", image.replace(/a$/u, "b")],
	});
	assert.equal(badImage.status, 2, badImage.stderr);
	assert.match(badImage.stderr, /^STARTUP_GATE_INPUT_INVALID\n$/u);
	const early = run("p4", { events: `${refused}\n${complete}` });
	assert.equal(early.status, 1, early.stderr);
	assert.equal(JSON.parse(readFileSync(out, "utf8")).passed, false);
	const duplicate = run("p4", { extra: ["--component", "api"] });
	assert.equal(duplicate.status, 2);
	assert.equal(existsSync(log), false);
	writeFileSync(join(chart, "Chart.yaml"), "# dirty");
	const dirty = run("p4");
	assert.equal(dirty.status, 2, dirty.stderr);
	assert.match(dirty.stderr, /^STARTUP_GATE_CHART_INVALID\n$/u);
	assert.equal(existsSync(log), false);
});
