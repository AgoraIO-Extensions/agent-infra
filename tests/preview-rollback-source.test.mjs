import assert from "node:assert/strict";
import {
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deployRollback } from "../deploy/ack/deploy-rollback.ts";
import {
	preparePreviewRollbackAgent,
	prepareRollbackExecutor,
	rollbackFixtureCommand,
} from "./support/deploy-rollback-fixture.mjs";

function fixture(t, archive, additionalFiles) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "p1-rollback-source-")));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const source = prepareRollbackExecutor(
		join(base, "executor"),
		archive,
		additionalFiles,
	);
	const target = {
		environment: "p1",
		release: "agent-infra",
		namespace: "agent-infra-preview-p1",
		productionHosts: [],
		clusterUid: "cluster-uid",
		installation: {
			namespaceUid: "namespace-uid",
			installationId: "installation",
		},
		deploymentRoot: join(base, "deployment"),
		chart: source.chart,
		kubeconfig: join(base, "kubeconfig"),
	};
	writeFileSync(target.kubeconfig, "{}", { mode: 0o600 });
	const trace = [];
	const check = (
		args = ["19", "--check"],
		run = (tool, argv) => {
			trace.push([tool, argv]);
			return { status: 2, stdout: "" };
		},
	) =>
		deployRollback(target, args, {
			executorEnvironment: source.env,
			run,
			confirm: () => assert.fail("source must be checked before any prompt"),
		});
	return {
		base,
		source,
		target,
		trace,
		check,
		chartFile: join(source.chart, "Chart.yaml"),
		writer: join(source.root, "deploy/ack/preview-slot-writer.ts"),
	};
}

function rejected(f, expected = "P1_EXECUTOR_CHECKOUT_MISMATCH") {
	assert.throws(
		() => f.check(["19"]),
		(error) => {
			assert.equal(
				error.message,
				"DEPLOY_ROLLBACK_PREVIEW_EXECUTOR_UNVERIFIED",
			);
			assert.equal(error.cause?.message, expected);
			assert.equal(error.exitCode, 2);
			return true;
		},
	);
	assert.deepEqual(f.trace, []);
}

function accepted(f) {
	assert.throws(() => f.check(), {
		message: "DEPLOY_ROLLBACK_CLUSTER_UNVERIFIED",
	});
	assert.deepEqual(
		f.trace.map(([tool]) => tool),
		["kubectl"],
	);
}

const cases = [
	["clean", () => {}, null],
	[
		"old",
		(f) => {
			f.source.env.GITHUB_SHA = "a".repeat(40);
		},
		"P1_EXECUTOR_CHECKOUT_MISMATCH",
	],
	[
		"repo",
		(f) => {
			f.source.env.GITHUB_REPOSITORY = "fixture/other";
		},
		"P1_EXECUTOR_UNTRUSTED",
	],
	[
		"sha",
		(f) => {
			f.source.env.GITHUB_SHA = "g".repeat(40);
		},
		"P1_EXECUTOR_UNTRUSTED",
	],
	[
		"short",
		(f) => {
			f.source.env.GITHUB_SHA = f.source.env.GITHUB_SHA.slice(0, 8);
		},
		"P1_EXECUTOR_UNTRUSTED",
	],
	[
		"ref",
		(f) => {
			f.source.env.GITHUB_REF = "refs/heads/other";
		},
		"P1_EXECUTOR_UNTRUSTED",
	],
	[
		"protection",
		(f) => {
			f.source.env.GITHUB_REF_PROTECTED = "false";
		},
		"P1_EXECUTOR_UNTRUSTED",
	],
	[
		"relative",
		(f) => {
			f.source.env.GITHUB_WORKSPACE = "executor";
		},
		"P1_EXECUTOR_UNTRUSTED",
	],
	[
		"chart",
		(f) => {
			f.target.chart = f.source.root;
		},
		"P1_EXECUTOR_CHART_MISMATCH",
	],
	[
		"dirty",
		(f) => {
			writeFileSync(f.chartFile, "changed");
		},
		"P1_EXECUTOR_CHECKOUT_MISMATCH",
	],
	[
		"untracked",
		(f) => {
			writeFileSync(join(f.source.chart, "untracked"), "fixture");
		},
		"P1_EXECUTOR_CHECKOUT_MISMATCH",
	],
	[
		"hidden",
		(f) => {
			f.source.git(
				"update-index",
				"--assume-unchanged",
				"deploy/ack/chart/Chart.yaml",
			);
			writeFileSync(f.chartFile, "changed");
		},
		"P1_EXECUTOR_CHECKOUT_MISMATCH",
	],
	[
		"symlink",
		(f) => {
			const alias = join(f.base, "alias");
			symlinkSync(f.source.chart, alias);
			f.target.chart = alias;
		},
		null,
	],
	[
		"tracked-link",
		(f) => {
			writeFileSync(join(f.source.root, "foreign"), "fixture");
			rmSync(f.chartFile);
			symlinkSync("../../../foreign", f.chartFile);
			f.source.git("add", ".");
			f.source.commit();
			f.source.env.GITHUB_SHA = f.source.git("rev-parse", "HEAD");
		},
		"P1_EXECUTOR_CHECKOUT_MISMATCH",
	],
	[
		"dirty-tool",
		(f) => {
			writeFileSync(f.writer, "altered");
		},
		"P1_EXECUTOR_CHECKOUT_MISMATCH",
	],
	[
		"ignored-chart",
		(f) => {
			writeFileSync(join(f.source.chart, "ignored.yaml"), "fixture");
		},
		"P1_EXECUTOR_CHECKOUT_MISMATCH",
	],
	[
		"ignored-tool",
		(f) => {
			writeFileSync(join(f.source.chart, "../ignored.ts"), "fixture");
		},
		null,
	],
];

test("the actual rollback checks the full 17-case legacy executor matrix", async (t) => {
	for (const [name, setup, code] of cases)
		await t.test(name, (tt) => {
			const f = fixture(tt);
			setup(f);
			if (code) rejected(f, code);
			else accepted(f);
		});
});

test("same-target chart aliases cannot redirect the protected rollback modules", (t) => {
	const f = fixture(t);
	cases.find(([name]) => name === "symlink")[1](f);
	const { environment, namespace, release, deploymentRoot, kubeconfig } =
		f.target;
	const commandFixture = {
		environment,
		namespace,
		release,
		root: deploymentRoot,
		kubeconfig,
		chart: f.source.chart,
		history: namespace,
		revision: "19",
	};
	const trace = (entry) => f.trace.push(entry);
	const singleAgentStart = preparePreviewRollbackAgent(commandFixture)(trace);
	const result = deployRollback(
		{ ...f.target, installation: commandFixture.installation },
		["19", "--check"],
		{
			executorEnvironment: f.source.env,
			confirm: () => assert.fail("check-only cannot prompt"),
			singleAgentStart,
			run: (tool, args, opts) =>
				rollbackFixtureCommand(commandFixture, trace, tool, args, opts?.env),
		},
	);

	assert.deepEqual(result, {
		checkOnly: true,
		targetRevision: "19",
		currentRevision: 20,
	});
	assert.ok(f.trace.some(([name]) => name === "publication-plan"));
	assert.ok(
		f.trace.every(
			([name]) => !["changing", "reconcile", "preview-tools"].includes(name),
		),
	);
});

test("a genuine protected archive uses its dispatch tree and clean index", async (t) => {
	for (const [name, setup, ok] of [
		["archive", () => {}, true],
		["archive receipt absent", (f) => rmSync(f.source.metadata), false],
		[
			"archive receipt links away",
			(f) => {
				const original = readFileSync(f.source.metadata);
				const external = join(f.base, "other-receipt.json");
				writeFileSync(external, original);
				rmSync(f.source.metadata);
				symlinkSync(external, f.source.metadata);
			},
			false,
		],
		[
			"archive receipt from another dispatch",
			(f) => {
				const metadata = JSON.parse(readFileSync(f.source.metadata, "utf8"));
				writeFileSync(
					f.source.metadata,
					JSON.stringify({ ...metadata, sha: "f".repeat(40) }),
				);
			},
			false,
		],
		[
			"archive index drift",
			(f) => {
				writeFileSync(f.writer, "altered");
				f.source.git("add", ".");
			},
			false,
		],
		[
			"archive hidden helper drift",
			(f) => {
				f.source.git(
					"update-index",
					"--assume-unchanged",
					"deploy/ack/preview-slot-writer.ts",
				);
				writeFileSync(f.writer, "altered");
			},
			false,
		],
		[
			"committed HEAD cannot use archive fallback",
			(f) => {
				f.source.commit();
			},
			false,
		],
		[
			"unborn switch with existing committed refs cannot use archive fallback",
			(f) => {
				f.source.commit();
				f.source.git("symbolic-ref", "HEAD", "refs/heads/unborn-fixture");
			},
			false,
		],
	])
		await t.test(name, (tt) => {
			const f = fixture(tt, true);
			setup(f);
			if (ok) accepted(f);
			else rejected(f);
		});
});

test("rollback rejects hidden network gate source drift before any calls or confirmation", async (t) => {
	const consumedFiles = [
		"deploy/ack/networkpolicy-enforcement.mjs",
		"deploy/ack/networkpolicy-evidence.ts",
		"deploy/ack/configuration-binding-guard.ts",
		"packages/contracts/src/workload/public-network-ranges.ts",
	];
	for (const archive of [false, true]) {
		for (const file of consumedFiles) {
			await t.test(`${archive ? "archive" : "checkout"} ${file}`, (tt) => {
				const { source, target, trace } = fixture(tt, archive, consumedFiles);
				source.git("update-index", "--assume-unchanged", file);
				writeFileSync(join(source.root, file), "altered");
				assert.equal(source.git("diff-files", "--name-only"), "");

				const commandFixture = {
					...target,
					root: target.deploymentRoot,
					history: target.namespace,
					revision: "19",
					failure: "network",
				};
				assert.throws(
					() =>
						deployRollback(target, ["19"], {
							executorEnvironment: source.env,
							run: (tool, args, opts) =>
								rollbackFixtureCommand(
									commandFixture,
									([event]) => trace.push(event),
									tool,
									args,
									opts?.env,
								),
							confirm: () => {
								trace.push("confirm");
								return true;
							},
						}),
					(error) => {
						assert.deepEqual(
							[error.message, error.cause?.message, error.exitCode, trace],
							[
								"DEPLOY_ROLLBACK_PREVIEW_EXECUTOR_UNVERIFIED",
								"P1_EXECUTOR_CHECKOUT_MISMATCH",
								2,
								[],
							],
						);
						return true;
					},
				);
			});
		}
	}
});

test("both p1 executor forms reject hidden changes to the single Agent sources and SQL", async (t) => {
	const consumedFiles = [
		"deploy/ack/preview-single-agent-rollback.ts",
		"deploy/ack/single-agent-input.ts",
		"deploy/ack/production-evaluation-input.ts",
		"deploy/ack/single-agent-release-deploy.ts",
		"deploy/ack/database-initialization.ts",
		"deploy/ack/operator/single-agent-release-compat.sql",
	];
	for (const archive of [false, true]) {
		for (const file of consumedFiles) {
			await t.test(`${archive ? "archive" : "checkout"} ${file}`, (tt) => {
				const f = fixture(tt, archive, consumedFiles);
				f.source.git("update-index", "--assume-unchanged", file);
				writeFileSync(join(f.source.root, file), "altered");
				assert.equal(f.source.git("diff-files", "--name-only"), "");
				rejected(f);
			});
		}
		await t.test(
			`${archive ? "archive" : "checkout"} ignored SQL substitute`,
			(tt) => {
				const file = consumedFiles.at(-1);
				const f = fixture(tt, archive);
				const replacement = readFileSync(join(f.source.root, file), "utf8");
				f.source.git("rm", "--cached", "--", file);
				writeFileSync(join(f.source.root, ".gitignore"), `${file}\n`, {
					flag: "a",
				});
				f.source.git("add", ".gitignore");
				if (archive) {
					writeFileSync(
						f.source.metadata,
						JSON.stringify({
							sha: f.source.env.GITHUB_SHA,
							tree: { sha: f.source.git("write-tree") },
						}),
					);
				} else {
					f.source.git("commit", "--amend", "--no-edit", "--no-gpg-sign");
					f.source.env.GITHUB_SHA = f.source.git("rev-parse", "HEAD");
				}
				assert.equal(
					readFileSync(join(f.source.root, file), "utf8"),
					replacement,
				);
				assert.equal(f.source.git("check-ignore", file), file);
				rejected(f);
			},
		);
	}
});

test("an unreadable or hidden protected code file and wrong slot stop before cluster work", (t) => {
	const f = fixture(t);
	f.source.git(
		"update-index",
		"--skip-worktree",
		"deploy/ack/template-publication-run.ts",
	);
	rmSync(join(f.source.chart, "../template-publication-run.ts"));
	rejected(f);
	f.target.namespace = "agent-infra-preview-p3";
	assert.throws(() => f.check(), {
		message: "DEPLOY_ROLLBACK_PREVIEW_TARGET_INVALID",
	});
	assert.deepEqual(f.trace, []);
});
