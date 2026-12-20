import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import { EventEmitter } from "node:events";
import fs, {
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	prepareProductionMeasurement,
	runProductionMeasurement,
	stageProductionMeasurements,
} from "../deploy/ack/template-preflight-measurement.ts";
import { withTemplatePreflightRun } from "../deploy/ack/template-preflight-run.ts";

const executor = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const now = () => new Date("2026-12-20T12:21:13.987Z");
const stamp = "20261220T122113Z";
const modeOf = (path) => lstatSync(path).mode & 0o777;
const error = (code) => ({ message: `PREFLIGHT_RUN_${code}` });
const keyFiles = (run) => [
	run.grantPrivateKeyFile,
	run.runtimeServiceTokenFile,
];

function fixture(t) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "preflight-run-test-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const options = {
		stateRoot: join(root, "new", "state"),
		environment: "prod",
		mode: "current",
		now,
	};
	const run = (mode) =>
		join(
			options.stateRoot,
			"template-preflight",
			`prod-${stamp}${mode === "retained" ? "-retained" : ""}`,
		);
	return { root, options, run };
}

for (const mode of ["current", "retained"]) {
	test(`${mode} matches the original private directory and asynchronous cleanup contract`, async (t) => {
		const f = fixture(t);
		const options = { ...f.options, mode };
		let own;
		const summary = join(f.run(mode), "evidence", "observed.json");
		assert.equal(
			await withTemplatePreflightRun(options, async (run) => {
				own = keyFiles(run);
				assert.equal(run.stamp, stamp);
				assert.equal(run.runDirectory, f.run(mode));
				assert.equal(run.inputDirectory, join(run.runDirectory, "inputs"));
				assert.equal(run.evidenceDirectory, join(run.runDirectory, "evidence"));
				assert.deepEqual(
					[run.runDirectory, run.inputDirectory, run.evidenceDirectory].map(
						modeOf,
					),
					[0o700, 0o700, 0o700],
				);
				assert.deepEqual(own.map(modeOf), [0o600, 0o600]);
				assert.equal(
					createPrivateKey(readFileSync(own[0])).asymmetricKeyType,
					"ed25519",
				);
				assert.equal(
					Buffer.from(readFileSync(own[1], "utf8"), "base64url").length,
					32,
				);
				await assert.rejects(
					withTemplatePreflightRun(options, () =>
						assert.fail("duplicate mode and timestamp entered"),
					),
					error("EXISTS"),
				);
				assert.equal(run.write(summary, "only own evidence"), summary);
				assert.throws(
					() => run.write(summary, "replace"),
					error("WRITE_FAILED"),
				);
				assert.throws(
					() => run.write(join(f.root, "outside"), "escape"),
					error("WRITE_FAILED"),
				);
				assert.throws(
					() => run.write(own[0], "overwrite"),
					error("WRITE_FAILED"),
				);
				return "original status";
			}),
			"original status",
		);
		assert.ok(own.every((path) => !existsSync(path)));
		assert.equal(readFileSync(summary, "utf8"), "only own evidence");
		assert.equal(modeOf(summary), 0o600);
		await assert.rejects(
			withTemplatePreflightRun(options, () =>
				assert.fail("completed run was reused"),
			),
			error("EXISTS"),
		);
	});

	test(`${mode} async failure clears only its own temporary materials and hides the exception`, async (t) => {
		const f = fixture(t);
		const marker = join(f.run(mode), "inputs", "retained-local.json");
		let own;
		await assert.rejects(
			withTemplatePreflightRun({ ...f.options, mode }, async (run) => {
				own = keyFiles(run);
				run.write(marker, "keep");
				await Promise.resolve();
				throw new Error(`synthetic private source ${own[0]}`);
			}),
			(failure) => {
				assert.equal(failure.message, error("FAILED").message);
				assert.equal(failure.cause, undefined);
				return true;
			},
		);
		assert.ok(own.every((path) => !existsSync(path)));
		assert.equal(readFileSync(marker, "utf8"), "keep");
	});

	test(`${mode} rejects a Git worktree before creating its state directory`, async (t) => {
		const f = fixture(t);
		execFileSync("git", ["init", "-q", f.root], { stdio: "ignore" });
		await assert.rejects(
			withTemplatePreflightRun({ ...f.options, mode }, () =>
				assert.fail("Git worktree entered"),
			),
			error("INSIDE_WORKTREE"),
		);
		assert.equal(existsSync(f.options.stateRoot), false);
	});
}

test("current and retained batches at the same timestamp keep separate materials", async (t) => {
	const f = fixture(t);
	let current;
	let retained;
	await withTemplatePreflightRun(f.options, async (left) => {
		current = keyFiles(left);
		await withTemplatePreflightRun(
			{ ...f.options, mode: "retained" },
			(right) => {
				retained = keyFiles(right);
				assert.ok(retained.every((path) => !current.includes(path)));
				assert.ok([...retained, ...current].every(existsSync));
			},
		);
		assert.ok(retained.every((path) => !existsSync(path)));
		assert.ok(current.every(existsSync));
	});
	assert.ok(current.every((path) => !existsSync(path)));
});

test("a second-material collision keeps the foreign file and removes the created key", async (t) => {
	const f = fixture(t);
	const inputs = join(f.run("current"), "inputs");
	const foreign = join(inputs, "service-token");
	const originalOpen = fs.openSync;
	const mock = t.mock.method(fs, "openSync", (path, ...args) => {
		if (path === foreign) {
			const fd = originalOpen(foreign, "wx", 0o600);
			try {
				writeFileSync(fd, "foreign");
			} finally {
				closeSync(fd);
			}
		}
		return originalOpen(path, ...args);
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(
			withTemplatePreflightRun(f.options, () =>
				assert.fail("incomplete init entered"),
			),
			error("INITIALIZATION_FAILED"),
		);
	} finally {
		mock.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(existsSync(join(inputs, "grant.pem")), false);
	assert.equal(readFileSync(foreign, "utf8"), "foreign");
	assert.equal(modeOf(join(f.run("current"), "evidence")), 0o700);
});

test("a partial service token write removes both files created during initialization", async (t) => {
	const f = fixture(t);
	const inputs = join(f.run("current"), "inputs");
	const originalOpen = fs.openSync;
	const originalWrite = fs.writeFileSync;
	let tokenFd;
	const opener = t.mock.method(fs, "openSync", (path, ...args) => {
		const fd = originalOpen(path, ...args);
		if (path === join(inputs, "service-token")) tokenFd = fd;
		return fd;
	});
	const writer = t.mock.method(fs, "writeFileSync", (file, ...args) => {
		if (file === tokenFd) {
			originalWrite(file, "fixture partial bytes");
			throw new Error("fixture backend failure");
		}
		return originalWrite(file, ...args);
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(
			withTemplatePreflightRun(f.options, () =>
				assert.fail("partial init entered"),
			),
			error("INITIALIZATION_FAILED"),
		);
	} finally {
		writer.mock.restore();
		opener.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(typeof tokenFd, "number");
	assert.ok(
		["grant.pem", "service-token"].every(
			(name) => !existsSync(join(inputs, name)),
		),
	);
});

test("replacement files or a rebound inputs directory are never removed", async (t) => {
	await t.test("replacement leaf", async (tt) => {
		const f = fixture(tt);
		let key;
		let token;
		const original = join(f.root, "moved-own-key");
		await assert.rejects(
			withTemplatePreflightRun(f.options, (run) => {
				[key, token] = keyFiles(run);
				renameSync(key, original);
				writeFileSync(key, "foreign", { mode: 0o600 });
			}),
			error("CLEANUP_FAILED"),
		);
		assert.equal(readFileSync(key, "utf8"), "foreign");
		assert.ok(existsSync(original));
		assert.equal(existsSync(token), false);
	});
	await t.test("rebound parent", async (tt) => {
		const f = fixture(tt);
		const target = join(f.root, "foreign-inputs");
		mkdirSync(target, { mode: 0o700 });
		writeFileSync(join(target, "grant.pem"), "foreign", { mode: 0o600 });
		await assert.rejects(
			withTemplatePreflightRun(f.options, (run) => {
				renameSync(run.inputDirectory, `${run.inputDirectory}-moved`);
				symlinkSync(target, run.inputDirectory, "dir");
			}),
			error("CLEANUP_FAILED"),
		);
		assert.equal(readFileSync(join(target, "grant.pem"), "utf8"), "foreign");
	});
});

test("escaped paths and pre-existing aliases cannot select another state target", async (t) => {
	const f = fixture(t);
	const actual = join(f.root, "foreign");
	mkdirSync(actual, { mode: 0o700 });
	const alias = join(f.root, "state");
	symlinkSync(actual, alias, "dir");
	await assert.rejects(
		withTemplatePreflightRun({ ...f.options, stateRoot: alias }, () =>
			assert.fail("alias accepted"),
		),
		error("INITIALIZATION_FAILED"),
	);
	await assert.rejects(
		withTemplatePreflightRun({ ...f.options, environment: "../outside" }, () =>
			assert.fail("environment escaped"),
		),
		error("INPUT_INVALID"),
	);
	assert.equal(existsSync(join(actual, "template-preflight")), false);
});

test("real measurement preparation and execution consume the live paths until the attempt settles", async (t) => {
	const f = fixture(t);
	for (const mode of ["current", "retained"]) {
		const image = {
			repository: "registry.test/runtime",
			digest: `sha256:${"a".repeat(64)}`,
		};
		const digest =
			mode === "current" ? image.digest : `sha256:${"b".repeat(64)}`;
		const binding = { templateId: "codex", imageDigest: digest };
		const hash = "1".repeat(64);
		const policy = { resources: { limits: {} } };
		const app = {
			validateTemplatePreflightJob: (value) => value,
			templatePreflightJobCapacityPolicy: () => policy,
			workloadResourceConfigurationHashV1: () => hash,
		};
		let own;
		const result = await withTemplatePreflightRun(
			{ ...f.options, mode },
			async (run) => {
				own = keyFiles(run);
				const kubeconfig = join(f.root, "fixture-kubeconfig");
				const relayKeyFile = join(f.root, "fixture-relay");
				const measurement = prepareProductionMeasurement(
					{
						mode,
						lane: {},
						context: {
							namespace: "agent-infra",
							sourceCommit: "a".repeat(40),
							clusterUid: "fixture-cluster",
							namespaceUid: "fixture-namespace",
							installationId: "fixture-installation",
						},
						policy,
						target: { binding, policy, resourceConfigurationHash: hash },
						settings: {
							approvedRelayOrigin: "https://relay.test",
							templates: {
								codex: {
									configurationRevision: "fixture",
									runtimeConfigVersion: "fixture",
									modelId: "fixture",
									modelOptionId: "fixture",
									reasoningLevel: "medium",
								},
							},
						},
						workerBindings: [binding],
						publishedImages: { codex: image },
						material: {
							stamp: run.stamp,
							grantPrivateKeyFile: own[0],
							runtimeServiceTokenFile: own[1],
							worktree: executor,
							kubeconfig,
							relayKeyFile,
						},
						outputDirectory: join(run.evidenceDirectory, "codex-result"),
					},
					app,
					(_lane, _id, image) => ({ image }),
				);
				assert.match(
					measurement.job.operatorApprovalRef,
					new RegExp(`${stamp}$`, "u"),
				);
				const [jobFile] =
					mode === "current"
						? await stageProductionMeasurements([measurement], {
								inputDirectory: run.inputDirectory,
								evidenceDirectory: run.evidenceDirectory,
								prepare: async (list, _manifest, evidence) => {
									assert.equal(dirname(list), run.inputDirectory);
									assert.equal(evidence, run.evidenceDirectory);
									assert.ok(own.every(existsSync));
									return [
										run.write(
											join(evidence, "prepared.json"),
											JSON.stringify(measurement.job),
										),
									];
								},
							})
						: [];
				let calls = 0;
				const outcome = await runProductionMeasurement({
					measurement,
					jobFile,
					evidenceDirectory: run.evidenceDirectory,
					app,
					env: {
						AGENT_INFRA_PRODUCTION_PHASE: "apply",
						AGENT_INFRA_PRODUCTION_IDENTITY: "direct-oidc",
						AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: join(
							f.root,
							"fixture-protection",
						),
						GITHUB_WORKSPACE: executor,
						AGENT_INFRA_SOURCE_WORKTREE: executor,
						KUBECONFIG: kubeconfig,
						AGENT_INFRA_RELAY_KEY_FILE: relayKeyFile,
					},
					start: (_command, args) => {
						calls++;
						assert.equal(args[2], "--production-job");
						const request = JSON.parse(readFileSync(args[3], "utf8"));
						assert.deepEqual(
							[
								request.job.grantPrivateKeyFile,
								request.job.runtimeServiceTokenFile,
							],
							own,
						);
						assert.ok(own.every(existsSync));
						const child = new EventEmitter();
						setImmediate(() => {
							assert.ok(own.every(existsSync));
							child.emit("close", 7);
						});
						return child;
					},
				});
				assert.equal(calls, 1);
				return outcome;
			},
		);
		assert.equal(result.ok, false);
		assert.equal(result.attempts, 1);
		assert.ok(own.every((path) => !existsSync(path)));
		assert.ok(existsSync(join(f.run(mode), "evidence", "codex-result.log")));
	}
});

async function failMaterialIdentity(t, mode, name, fault) {
	const f = fixture(t);
	const inputs = join(f.run(mode), "inputs");
	const path = join(inputs, name);
	const open = fs.openSync;
	const fstat = fs.fstatSync;
	let descriptor;
	let attempts = 0;
	let entered = false;
	const opened = t.mock.method(fs, "openSync", (candidate, ...args) => {
		const fd = open(candidate, ...args);
		if (candidate === path && descriptor === undefined) descriptor = fd;
		return fd;
	});
	const observed = t.mock.method(fs, "fstatSync", (fd, ...args) => {
		if (fd === descriptor && fault(path, ++attempts)) {
			throw Object.assign(new Error("synthetic private I/O failure"), {
				code: "EIO",
			});
		}
		return fstat(fd, ...args);
	});
	syncBuiltinESMExports();
	let result;
	try {
		await withTemplatePreflightRun({ ...f.options, mode }, () => {
			entered = true;
		});
	} catch (failure) {
		result = failure;
	} finally {
		observed.mock.restore();
		opened.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(entered, false);
	assert.equal(result?.message, error("INITIALIZATION_FAILED").message);
	return { attempts, inputs, path, result };
}

test("a transient identity read failure cleans the exclusively opened material", async (t) => {
	for (const mode of ["current", "retained"]) {
		for (const name of ["grant.pem", "service-token"]) {
			await t.test(`${mode} ${name}`, async (tt) => {
				const { attempts, inputs, result } = await failMaterialIdentity(
					tt,
					mode,
					name,
					(_path, count) => count === 1,
				);
				assert.equal(attempts, 2);
				assert.equal(result.cause, undefined);
				assert.ok(
					["grant.pem", "service-token"].every(
						(entry) => !existsSync(join(inputs, entry)),
					),
				);
			});
		}
	}
});

test("identity remains required after an initialization failure", async (t) => {
	await t.test(
		"persistent error leaves the unknown file untouched",
		async (tt) => {
			const { attempts, path, result } = await failMaterialIdentity(
				tt,
				"retained",
				"grant.pem",
				() => true,
			);
			assert.equal(attempts, 2);
			assert.equal(result.cause?.message, error("CLEANUP_FAILED").message);
			assert.equal(lstatSync(path).size, 0);
		},
	);
	await t.test(
		"replacement between identity checks is not removed",
		async (tt) => {
			const { attempts, inputs, path, result } = await failMaterialIdentity(
				tt,
				"current",
				"service-token",
				(path, count) => {
					if (count !== 1) return false;
					renameSync(path, `${path}.original`);
					writeFileSync(path, "foreign", { mode: 0o600 });
					return true;
				},
			);
			assert.equal(attempts, 2);
			assert.equal(result.cause?.message, error("CLEANUP_FAILED").message);
			assert.equal(readFileSync(path, "utf8"), "foreign");
			assert.equal(existsSync(join(inputs, "grant.pem")), false);
		},
	);
});
