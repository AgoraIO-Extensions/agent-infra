import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { main as planSource } from "../deploy/ack/preview-source.ts";

const cli = resolve("deploy/ack/preview-source.ts");
const repository = "AgoraIO-Extensions/agent-infra";
const parentPath = ".github/workflows/deploy-preview.yml";
const childWorkflow =
	repository + "/.github/workflows/prepare-preview-images.yml@refs/heads/main";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("p1 source planning uses the dispatch main and the named repository branch", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "preview-source-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const origin = join(root, "public.git");
	const producer = join(root, "producer");
	const workspace = join(root, "runner");
	const git = (cwd, ...args) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	git(root, "init", "--bare", "--initial-branch=main", origin);
	git(root, "clone", origin, producer);
	git(producer, "config", "user.name", "Preview");
	git(producer, "config", "user.email", "preview@example.org");
	const commit = (name) => {
		git(
			producer,
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			name,
		);
		return git(producer, "rev-parse", "HEAD");
	};
	const base = commit("common base");
	git(producer, "branch", "stale", base);
	const main = commit("dispatch main");
	git(producer, "push", "origin", "main", "stale");
	git(root, "clone", "--depth=1", pathToFileURL(origin).href, workspace);
	git(producer, "checkout", "-b", "feature/p1");
	const source = commit("selected source");
	const tip = commit("branch advanced");
	git(producer, "push", "origin", "feature/p1");
	git(producer, "checkout", "main");
	const childMain = commit("main advanced after dispatch");
	git(producer, "push", "origin", "main");
	const child = join(root, "child");
	git(root, "clone", "--depth=1", pathToFileURL(origin).href, child);
	git(producer, "checkout", "-b", "fork-only", main);
	const foreign = commit("foreign source");
	// Simulate a fork-only object visible to GitHub's shared repository network.
	git(workspace, "fetch", producer, "refs/heads/fork-only");
	git(producer, "tag", "tag-only", foreign);
	git(producer, "push", "origin", "refs/tags/tag-only");

	function operation(inputs, overrides = {}) {
		const temp = mkdtempSync(join(root, "operation-"));
		const event = join(temp, "event.json");
		writeFileSync(event, JSON.stringify({ inputs }));
		return {
			...process.env,
			GITHUB_EVENT_NAME: "workflow_dispatch",
			GITHUB_REPOSITORY: repository,
			GITHUB_REF: "refs/heads/main",
			GITHUB_REF_PROTECTED: "true",
			GITHUB_WORKFLOW_REF: childWorkflow,
			GITHUB_RUN_ID: "71",
			GITHUB_RUN_ATTEMPT: "1",
			GH_TOKEN: "",
			PATH: root + ":" + process.env.PATH,
			GITHUB_SHA: main,
			GITHUB_EVENT_PATH: event,
			GITHUB_WORKSPACE: workspace,
			RUNNER_TEMP: temp,
			GITHUB_OUTPUT: join(temp, "outputs"),
			GIT_ALLOW_PROTOCOL: "file",
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: `url.${pathToFileURL(origin).href}.insteadOf`,
			GIT_CONFIG_VALUE_0: `https://github.com/${repository}.git`,
			...overrides,
		};
	}

	function plan(inputs, overrides) {
		const env = operation(inputs, overrides);
		const run = spawnSync(process.execPath, [cli, "plan"], {
			encoding: "utf8",
			env,
		});
		const file = join(env.RUNNER_TEMP, "preview-source.json");
		return {
			status: run.status,
			output: run.stdout + run.stderr,
			receipt: existsSync(file) && JSON.parse(readFileSync(file, "utf8")),
			published:
				existsSync(env.GITHUB_OUTPUT) &&
				readFileSync(env.GITHUB_OUTPUT, "utf8"),
		};
	}

	const inputs = {
		branch: "feature/p1",
		source_sha: source,
		parent_run_id: "51",
		parent_attempt: "2",
	};
	const attestation = {
		slot: "p1",
		mainSha: main,
		sourceSha: source,
		branchTipSha: source,
		branchSha256: sha256("feature/p1"),
		parentRunId: 51,
		parentAttempt: 2,
		prepareRunId: 71,
	};
	const parent = {
		id: 51,
		run_attempt: 2,
		head_sha: main,
		head_branch: "main",
		workflow_id: 61,
		path: parentPath + "@refs/heads/main",
		event: "workflow_dispatch",
		repository: { full_name: repository },
		head_repository: { full_name: repository },
		display_title: "deploy-preview | p1 | deploy",
		status: "in_progress",
		conclusion: null,
	};
	const name = "preview-parent-source-2";
	const member = "preview-parent-source.json";
	const listPath = "actions/runs/51/artifacts?name=" + name + "&per_page=2";
	const runPath = "actions/runs/51";
	const parentEnv = {
		GITHUB_WORKSPACE: child,
		GITHUB_SHA: childMain,
		GH_TOKEN: "synthetic-actions-read",
	};

	// Stand in for the official REST endpoints, including the bytes of the uploaded ZIP.
	writeFileSync(
		join(root, "gh"),
		`#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const prefix = "repos/${repository}/";
const route = process.argv.at(-1);
if (process.argv[2] !== "api" || !route.startsWith(prefix) || process.env.GH_TOKEN !== "synthetic-actions-read") process.exit(1);
const responses = JSON.parse(fs.readFileSync(path.join(__dirname, "api.json")));
const body = responses[route.slice(prefix.length)];
if (body === undefined) process.exit(1);
process.stdout.write(route.endsWith("/zip") ? fs.readFileSync(body) : JSON.stringify(body));
`,
		{ mode: 0o700 },
	);

	function responses(claim = attestation, filename = member) {
		const dir = mkdtempSync(join(root, "upload-"));
		writeFileSync(
			join(dir, filename),
			typeof claim === "string" ? claim : JSON.stringify(claim),
		);
		execFileSync("zip", ["-q", "receipt.zip", filename], { cwd: dir });
		const archive = join(dir, "receipt.zip");
		const bytes = readFileSync(archive);
		return {
			"actions/workflows/deploy-preview.yml": {
				id: 61,
				path: parentPath,
				name: "Deploy preview",
			},
			[runPath]: { ...parent },
			[runPath + "/attempts/2"]: { ...parent },
			[`compare/${main}...${childMain}?per_page=1`]: { status: "ahead" },
			[listPath]: {
				total_count: 1,
				artifacts: [
					{
						id: 81,
						name,
						expired: false,
						size_in_bytes: bytes.length,
						digest: "sha256:" + sha256(bytes),
						workflow_run: { id: 51 },
					},
				],
			},
			"actions/artifacts/81/zip": archive,
		};
	}
	const serve = (api) =>
		writeFileSync(join(root, "api.json"), JSON.stringify(api));
	function rejected(result, code) {
		assert.equal(result.status, 1);
		assert.equal(result.output.trim(), code);
		assert.equal(result.receipt, false);
		assert.equal(result.published, false);
	}

	await t.test(
		"a child dispatched after main advances builds the parent's admitted source",
		() => {
			serve(responses());
			const result = plan(inputs, parentEnv);
			assert.equal(result.status, 0, result.output);
			assert.deepEqual(result.receipt, {
				slot: "p1",
				mainSha: childMain,
				sourceSha: source,
				branchTipSha: tip,
			});
			assert.equal(result.published, `source_sha=${source}\n`);
			assert.equal(git(child, "rev-parse", "HEAD"), childMain);
		},
	);
	await t.test(
		"a newer child inherits its protected parent's p1 repository choice",
		() => {
			serve(responses({ ...attestation, previewSlot: "p1" }));
			const result = plan(inputs, parentEnv);
			assert.equal(result.status, 0, result.output);
			assert.equal(result.receipt.previewSlot, "p1");
		},
	);

	await t.test(
		"the child binds both its parent run and source receipt to the selected slot",
		() => {
			const api = responses({ ...attestation, slot: "p4", previewSlot: "p4" });
			const parentAttempt = api[runPath + "/attempts/2"];
			parentAttempt.display_title = "deploy-preview | p4 | deploy";
			serve(api);
			const result = plan({ ...inputs, slot: "p4" }, parentEnv);
			assert.equal(result.status, 0, result.output);
			assert.equal(result.receipt.slot, "p4");
			assert.equal(result.receipt.previewSlot, "p4");
			rejected(
				plan({ ...inputs, slot: "p2" }, parentEnv),
				"PREVIEW_PARENT_UNTRUSTED",
			);
			parentAttempt.display_title = "deploy-preview | p2 | deploy";
			serve(api);
			rejected(
				plan({ ...inputs, slot: "p2" }, parentEnv),
				"PREVIEW_PARENT_SOURCE_MISMATCH",
			);
		},
	);

	await t.test(
		"the parent and child can share the same protected revision",
		() => {
			const api = responses();
			api[runPath + "/attempts/2"].path = parentPath;
			serve(api);
			const result = plan(inputs, {
				...parentEnv,
				GITHUB_WORKSPACE: workspace,
				GITHUB_SHA: main,
			});
			assert.equal(result.status, 0, result.output);
			assert.equal(result.receipt.mainSha, main);
		},
	);
	await t.test(
		"a rerun of the same child can plan from its protected parent's completed attempt",
		() => {
			const api = responses({ ...attestation, branchTipSha: tip });
			api[`compare/${source}...${tip}?per_page=1`] = { status: "ahead" };
			api[runPath].status = "completed";
			serve(api);
			const result = plan(inputs, { ...parentEnv, GITHUB_RUN_ATTEMPT: "3" });
			assert.equal(result.status, 0, result.output);
			assert.equal(result.receipt.mainSha, childMain);
		},
	);
	await t.test(
		"the parent may admit an earlier main commit in a shallow child checkout",
		() => {
			const shallow = join(root, "child-main");
			git(root, "clone", "--depth=1", pathToFileURL(origin).href, shallow);
			serve(
				responses({
					...attestation,
					sourceSha: main,
					branchTipSha: main,
					branchSha256: sha256("main"),
				}),
			);
			const result = plan(
				{ ...inputs, branch: "main", source_sha: main },
				{ ...parentEnv, GITHUB_WORKSPACE: shallow },
			);
			assert.equal(result.status, 0, result.output);
			assert.deepEqual(result.receipt, {
				slot: "p1",
				mainSha: childMain,
				sourceSha: main,
				branchTipSha: childMain,
			});
		},
	);
	await t.test("an attestation may arrive after the child starts", async () => {
		const api = responses();
		serve({ ...api, [listPath]: { total_count: 0, artifacts: [] } });
		const env = operation(inputs, parentEnv);
		let waits = 0;
		await planSource("plan", env, async () => {
			assert.equal(++waits, 1);
			serve(api);
		});
		assert.equal(waits, 1);
		assert.equal(
			readFileSync(env.GITHUB_OUTPUT, "utf8"),
			`source_sha=${source}\n`,
		);
	});
	await t.test(
		"an unpublished attestation exhausts the bounded wait without issuing a source",
		async () => {
			serve({ ...responses(), [listPath]: { total_count: 0, artifacts: [] } });
			const env = operation(inputs, parentEnv);
			let waits = 0;
			await assert.rejects(
				planSource("plan", env, async () => {
					assert.ok(++waits < 25);
				}),
				/PREVIEW_PARENT_SOURCE_MISSING/,
			);
			assert.ok(waits > 0);
			assert.equal(
				existsSync(join(env.RUNNER_TEMP, "preview-source.json")),
				false,
			);
			assert.equal(existsSync(env.GITHUB_OUTPUT), false);
		},
	);
	await t.test(
		"direct dispatch after main advances still requires the child's protected head",
		() => {
			for (const optional of [{}, { parent_run_id: "", parent_attempt: "" }]) {
				rejected(
					plan(
						{ branch: inputs.branch, source_sha: source, ...optional },
						parentEnv,
					),
					"PREVIEW_SOURCE_REBASE_REQUIRED",
				);
			}
			assert.equal(
				plan(
					{ branch: "main", source_sha: childMain },
					{ ...parentEnv, GH_TOKEN: "" },
				).status,
				0,
			);
		},
	);
	for (const [label, change] of [
		["missing parent run", { parent_run_id: undefined }],
		["missing parent attempt", { parent_attempt: "" }],
		["non-canonical run ID", { parent_run_id: "051" }],
		["zero attempt", { parent_attempt: "0" }],
		["numeric dispatch input", { parent_attempt: 2 }],
		["unsafe run ID", { parent_run_id: "9007199254740992" }],
		["null claim", { parent_run_id: null, parent_attempt: null }],
	]) {
		await t.test("rejects " + label + " even for child main itself", () => {
			rejected(
				plan(
					{ ...inputs, branch: "main", source_sha: childMain, ...change },
					parentEnv,
				),
				"PREVIEW_PARENT_INPUT_INVALID",
			);
		});
	}
	for (const [key, value] of Object.entries({
		slot: "p2",
		mainSha: base,
		sourceSha: tip,
		branchTipSha: "short",
		branchSha256: sha256("another-branch"),
		browserDeclarationSha256: sha256("another-declaration"),
		parentRunId: "51",
		parentAttempt: 1,
		prepareRunId: 72,
	})) {
		await t.test("rejects a parent attestation with mismatched " + key, () => {
			serve(responses({ ...attestation, [key]: value }));
			rejected(plan(inputs, parentEnv), "PREVIEW_PARENT_SOURCE_MISMATCH");
		});
	}
	for (const [key, value] of Object.entries({
		path: parentPath + "@topic",
		workflow_id: 62,
		event: "push",
		head_branch: "feature/p1",
		head_repository: { full_name: "another/agent-infra" },
		repository: { full_name: "another/agent-infra" },
		display_title: "deploy-preview | p1 | status",
		id: 52,
		run_attempt: 1,
	})) {
		await t.test("rejects an untrusted parent attempt " + key, () => {
			const api = responses();
			api[runPath + "/attempts/2"][key] = value;
			serve(api);
			rejected(plan(inputs, parentEnv), "PREVIEW_PARENT_UNTRUSTED");
		});
	}
	await t.test(
		"rejects a superseded parent attempt with an otherwise matching receipt",
		() => {
			const api = responses();
			api[runPath].run_attempt = 3;
			serve(api);
			rejected(plan(inputs, parentEnv), "PREVIEW_PARENT_ATTEMPT_STALE");
		},
	);
	await t.test(
		"rejects a parent outside the actual child head's history",
		() => {
			const api = responses();
			api[`compare/${main}...${childMain}?per_page=1`].status = "diverged";
			serve(api);
			rejected(plan(inputs, parentEnv), "PREVIEW_PARENT_ANCESTRY_INVALID");
		},
	);
	await t.test(
		"rejects an attested branch tip outside the source's history",
		() => {
			const api = responses({ ...attestation, branchTipSha: foreign });
			api[`compare/${source}...${foreign}?per_page=1`] = { status: "diverged" };
			serve(api);
			rejected(plan(inputs, parentEnv), "PREVIEW_PARENT_ANCESTRY_INVALID");
		},
	);
	await t.test(
		"checks the source against the canonical branch again after attestation",
		() => {
			serve(
				responses({
					...attestation,
					sourceSha: foreign,
					branchTipSha: foreign,
				}),
			);
			rejected(
				plan({ ...inputs, source_sha: foreign }, parentEnv),
				"PREVIEW_SOURCE_OUTSIDE_BRANCH",
			);
		},
	);
	await t.test(
		"checks the admitted branch source contains the actual parent head",
		() => {
			serve(
				responses({
					...attestation,
					sourceSha: base,
					branchTipSha: base,
					branchSha256: sha256("stale"),
				}),
			);
			const result = plan(
				{ ...inputs, branch: "stale", source_sha: base },
				parentEnv,
			);
			assert.equal(result.status, 0, result.output);
			assert.equal(result.receipt.sourceSha, base);
		},
	);
	await t.test("checks the current child workflow and run ID", () => {
		serve(responses());
		rejected(
			plan(inputs, {
				...parentEnv,
				GITHUB_WORKFLOW_REF: repository + "/" + parentPath + "@refs/heads/main",
			}),
			"PREVIEW_EXECUTOR_UNTRUSTED",
		);
		rejected(
			plan(inputs, { ...parentEnv, GITHUB_RUN_ID: "72" }),
			"PREVIEW_PARENT_SOURCE_MISMATCH",
		);
	});
	for (const [label, change, code = "PREVIEW_ARTIFACT_INVALID"] of [
		["expired", { expired: true }],
		["wrong attempt name", { name: "preview-parent-source-1" }],
		["wrong run", { workflow_run: { id: 52 } }],
		["oversized", { size_in_bytes: 65537 }],
		["incorrect ZIP length", { size_in_bytes: 1 }],
		[
			"digest mismatch",
			{ digest: "sha256:" + "0".repeat(64) },
			"PREVIEW_ARTIFACT_DIGEST_INVALID",
		],
	]) {
		await t.test("rejects " + label + " parent artifact", () => {
			const api = responses();
			Object.assign(api[listPath].artifacts[0], change);
			serve(api);
			rejected(plan(inputs, parentEnv), code);
		});
	}
	await t.test("rejects duplicate parent artifacts", () => {
		const api = responses();
		const artifact = api[listPath].artifacts[0];
		api[listPath] = {
			total_count: 2,
			artifacts: [artifact, { ...artifact, id: 82 }],
		};
		serve(api);
		rejected(plan(inputs, parentEnv), "PREVIEW_ARTIFACT_INVALID");
	});
	await t.test(
		"rejects malformed parent JSON without logging its contents",
		() => {
			serve(responses('{"branch":"feature/p1"'));
			rejected(plan(inputs, parentEnv), "PREVIEW_PLAN_FAILED");
		},
	);
	await t.test("rejects a ZIP without the exact parent JSON member", () => {
		serve(responses(attestation, "other.json"));
		rejected(plan(inputs, parentEnv), "PREVIEW_ARTIFACT_INVALID");
	});

	await t.test(
		"freezes the source in a moving named branch, leaving the main checkout intact",
		() => {
			const result = plan({ branch: "feature/p1", source_sha: source });
			assert.equal(result.status, 0, result.output);
			assert.deepEqual(result.receipt, {
				slot: "p1",
				previewSlot: "p1",
				mainSha: main,
				sourceSha: source,
				branchTipSha: tip,
			});
			assert.equal(git(workspace, "rev-parse", "HEAD"), main);
		},
	);
	await t.test(
		"formal preview admits merged main history and rejects a feature-only source",
		() => {
			const parent = {
				GITHUB_WORKFLOW_REF: repository + "/" + parentPath + "@refs/heads/main",
			};
			rejected(
				plan({ branch: "feature/p1", source_sha: source }, parent),
				"PREVIEW_SOURCE_NOT_ON_MAIN",
			);
			const result = plan({ branch: "main", source_sha: main }, parent);
			assert.equal(result.status, 0, result.output);
		},
	);
	await t.test("accepts main itself", () => {
		assert.equal(plan({ branch: "main", source_sha: main }).status, 0);
	});
	await t.test(
		"p3 input source check reuses formal admission and hands off only the current dispatch binding",
		() => {
			const parent = {
				GITHUB_WORKFLOW_REF: repository + "/" + parentPath + "@refs/heads/main",
			};
			const inputCheck = {
				command: "check-input-source",
				slot: "p3",
				branch: "main",
				source_sha: main,
			};
			const admitted = plan(inputCheck, parent);
			assert.equal(admitted.status, 0, admitted.output);
			assert.equal(admitted.receipt, false);
			assert.equal(
				admitted.published,
				"source_check=" +
					sha256(
						JSON.stringify([
							"71",
							"1",
							main,
							"check-input-source",
							"p3",
							"main",
							main,
						]),
					) +
					"\n",
			);
			rejected(
				plan(
					{ ...inputCheck, branch: "feature/p1", source_sha: source },
					parent,
				),
				"PREVIEW_SOURCE_NOT_ON_MAIN",
			);
			rejected(
				plan({ ...inputCheck, branch: "stale" }, parent),
				"PREVIEW_SOURCE_OUTSIDE_BRANCH",
			);
			for (const invalid of [
				{ slot: "p2" },
				{ replace: true },
				{ parent_attempt: "1" },
			]) {
				const result = plan({ ...inputCheck, ...invalid }, parent);
				rejected(result, "PREVIEW_INPUT_SOURCE_CHECK_DISPATCH_INVALID");
				assert.equal(result.published, false);
			}
			rejected(
				plan(inputCheck, { ...parent, GITHUB_RUN_ATTEMPT: "2" }),
				"PREVIEW_INPUT_SOURCE_CHECK_DISPATCH_INVALID",
			);
		},
	);
	for (const [label, branch, sha, expected] of [
		[
			"branch behind dispatch main",
			"stale",
			base,
			"PREVIEW_SOURCE_REBASE_REQUIRED",
		],
		[
			"fork object under a canonical branch name",
			"feature/p1",
			foreign,
			"PREVIEW_SOURCE_OUTSIDE_BRANCH",
		],
		["tag only", "tag-only", foreign, "PREVIEW_BRANCH_UNAVAILABLE"],
		["missing branch", "absent", source, "PREVIEW_BRANCH_UNAVAILABLE"],
		[
			"owner qualified branch",
			"someone:feature/p1",
			source,
			"PREVIEW_BRANCH_INVALID",
		],
		["short SHA", "feature/p1", source.slice(0, 7), "PREVIEW_SOURCE_INVALID"],
	]) {
		await t.test("rejects " + label, () => {
			rejected(plan({ branch, source_sha: sha }), expected);
		});
	}
	for (const [key, value] of Object.entries({
		GITHUB_EVENT_NAME: "push",
		GITHUB_REPOSITORY: "someone/agent-infra",
		GITHUB_REF: "refs/heads/feature/p1",
		GITHUB_REF_PROTECTED: "false",
		GITHUB_WORKFLOW_REF:
			repository + "/.github/workflows/unrelated.yml@refs/heads/main",
		GITHUB_SHA: tip,
	})) {
		await t.test("rejects untrusted executor context " + key, () => {
			const result = plan(
				{ branch: "feature/p1", source_sha: source },
				{ [key]: value },
			);
			rejected(result, "PREVIEW_EXECUTOR_UNTRUSTED");
		});
	}
});
