import assert from "node:assert/strict";
import test from "node:test";
import { inspectPull } from "../deploy/release/pr-gate-receipt.mjs";
import { queueState, readQueue } from "../deploy/release/queue-status.mjs";
import {
	matchesDaily,
	mergedPull,
	releaseInputs,
	requireDaily,
} from "../deploy/release/release-candidate.mjs";

const sha = "1".repeat(40);
const head = "2".repeat(40);
const repository = "AgoraIO-Extensions/agent-infra";
const pr = {
	number: 7,
	head: { sha: head, ref: "topic", repo: { id: 3 } },
	labels: [],
	merged_at: "2026-11-30T01:00:00Z",
	base: { ref: "main", repo: { id: 3, full_name: repository } },
	merge_commit_sha: sha,
};
const run = {
	id: 9,
	run_attempt: 1,
	status: "completed",
	conclusion: "success",
	event: "pull_request",
	path: ".github/workflows/ci.yml",
	head_sha: head,
	head_branch: "topic",
	head_repository: { id: 3 },
	pull_requests: [{ number: 7 }],
};
const nativeRun = {
	...run,
	check_suite_id: 13,
	check_suite_node_id: "suite-node",
	workflow_id: 14,
	repository: { id: 3, full_name: repository },
};
const nativeCheck = {
	name: "PR Gate",
	databaseId: 11,
	repository: { nameWithOwner: repository },
	detailsUrl: `https://github.com/${repository}/actions/runs/9/job/11`,
	status: "COMPLETED",
	conclusion: "SUCCESS",
};
const nativeSuite = {
	id: nativeRun.check_suite_node_id,
	databaseId: nativeRun.check_suite_id,
	app: { databaseId: 15368 },
	commit: { oid: head },
	repository: { nameWithOwner: repository },
	workflowRun: {
		databaseId: nativeRun.id,
		runAttempt: nativeRun.run_attempt,
		event: nativeRun.event,
		file: { path: nativeRun.path },
		workflow: { databaseId: nativeRun.workflow_id },
	},
	checkRuns: {
		totalCount: 1,
		pageInfo: { hasNextPage: false },
		nodes: [nativeCheck],
	},
};
const nativeReceipt = {
	state: "success",
	pull: 7,
	head,
	run: 9,
	attempt: 1,
	job: 11,
};

function jobsError(status = 502) {
	const stderr = `gh: Server Error (HTTP ${status})\n`;
	return Object.assign(new Error(stderr.trim()), { stderr });
}

const actual =
	(jobConclusion = "success", latest = run) =>
	(path) => {
		if (path.startsWith("compare/")) return { status: "ahead" };
		if (path.startsWith("commits/")) return [[pr]];
		if (path.startsWith("pulls/")) return pr;
		if (path.startsWith("actions/workflows/ci.yml"))
			return [
				latest === run
					? { total_count: 1, workflow_runs: [run] }
					: { total_count: 2, workflow_runs: [run, latest] },
			];
		if (path.includes("/jobs?"))
			return [
				{
					total_count: 1,
					jobs: [
						{
							name: "PR Gate",
							id: 11,
							head_sha: head,
							conclusion: jobConclusion,
						},
					],
				},
			];
		return [{ total_count: 0, workflow_runs: [] }];
	};
test("a release binds the squash commit to the checks of its merged PR head", () => {
	assert.equal(mergedPull(sha, repository, actual()).head, head);
	assert.throws(
		() => mergedPull(head, repository, actual()),
		/exact main commit/,
	);
	assert.throws(
		() => mergedPull(sha, repository, () => ({ status: "diverged" })),
		/outside main/,
	);
});
test("a missing or failing current attempt cannot inherit a successful older CI", () => {
	assert.equal(inspectPull(pr, actual("failure")).state, "failure");
	assert.equal(
		inspectPull(pr, actual("success", { ...run, id: 10, status: "queued" }))
			.state,
		"pending",
	);
});
const latestJobsPath = "actions/runs/9/jobs?filter=latest&per_page=100";
const gateJob = {
	name: "PR Gate",
	id: 11,
	head_sha: head,
	conclusion: "success",
};

function candidateApi({ jobs, readSuite, selected = nativeRun }) {
	return (path, options) => {
		if (path.startsWith("actions/workflows/ci.yml")) {
			return [{ total_count: 1, workflow_runs: [selected] }];
		}
		if (path === latestJobsPath) {
			assert.deepEqual(options, ["--paginate", "--slurp"]);
			return jobs();
		}
		if (path === "graphql") {
			assert(options.includes("id=suite-node"));
			assert(readSuite, "unexpected native check lookup");
			return { data: { node: readSuite() } };
		}
		return actual()(path);
	};
}

test("a release reads the same native PR Gate when the latest jobs return 502", () => {
	const requests = [];
	const receipt = mergedPull(
		sha,
		repository,
		candidateApi({
			jobs: () => {
				requests.push("jobs");
				throw jobsError();
			},
			readSuite: () => {
				requests.push("suite");
				return nativeSuite;
			},
		}),
	);
	assert.deepEqual(receipt, nativeReceipt);
	assert.deepEqual(requests, ["jobs", "jobs", "suite"]);
});

test("a successful retry of latest jobs preserves paginated inherited results", () => {
	let reads = 0;
	const selected = { ...nativeRun, run_attempt: 2 };
	const receipt = inspectPull(
		pr,
		candidateApi({
			selected,
			jobs: () => {
				if (++reads === 1) throw jobsError(503);
				return [
					{ total_count: 2, jobs: [{ ...gateJob, id: 10, name: "CI" }] },
					{ total_count: 2, jobs: [{ ...gateJob, run_attempt: 1 }] },
				];
			},
		}),
	);
	assert.equal(reads, 2);
	assert.deepEqual(receipt, { ...nativeReceipt, attempt: 2 });
});

test("partial latest jobs cannot qualify or fall back to the check suite", () => {
	assert.throws(
		() =>
			inspectPull(
				pr,
				candidateApi({
					jobs: () => [{ total_count: 2, jobs: [gateJob] }],
				}),
			),
		/Latest Actions jobs listing is incomplete/,
	);
});

test("a truncated workflow runs listing cannot bind the release to an older run", () => {
	assert.throws(
		() =>
			inspectPull(pr, (path) => {
				assert.match(path, /^actions\/workflows\/ci.yml\/runs/);
				return [{ total_count: 2, workflow_runs: [nativeRun] }];
			}),
		/Actions workflow runs listing is incomplete/,
	);
});

test("a non-transient Jobs error never permits a retry or native fallback", () => {
	for (const statuses of [[401], [403], [429], [502, 403]]) {
		const remaining = [...statuses];
		assert.throws(
			() =>
				inspectPull(
					pr,
					candidateApi({
						jobs: () => {
							assert(remaining.length, "unexpected retry");
							throw jobsError(remaining.shift());
						},
					}),
				),
			new RegExp(`HTTP ${statuses.at(-1)}`),
		);
		assert.deepEqual(remaining, []);
	}
});

test("the native PR Gate and its own run must both succeed", () => {
	for (const [gate, selected] of [
		[{ ...nativeCheck, conclusion: "FAILURE" }, nativeRun],
		[nativeCheck, { ...nativeRun, conclusion: "failure" }],
	]) {
		assert.deepEqual(
			inspectPull(
				pr,
				candidateApi({
					selected,
					jobs: () => {
						throw jobsError(504);
					},
					readSuite: () => ({
						...nativeSuite,
						checkRuns: { ...nativeSuite.checkRuns, nodes: [gate] },
					}),
				}),
			),
			{ ...nativeReceipt, state: "failure" },
		);
	}
});

test("unavailable or mismatched native evidence cannot replace Jobs metadata", () => {
	const checks = nativeSuite.checkRuns;
	const workflowRun = nativeSuite.workflowRun;
	for (const [label, suite] of [
		["unavailable suite", null],
		["another suite", { ...nativeSuite, databaseId: 20 }],
		["another app", { ...nativeSuite, app: { databaseId: 20 } }],
		["another SHA", { ...nativeSuite, commit: { oid: sha } }],
		[
			"another repository",
			{ ...nativeSuite, repository: { nameWithOwner: "other/repo" } },
		],
		...Object.entries({
			databaseId: 24,
			runAttempt: 2,
			event: "push",
			file: { path: ".github/workflows/other.yml" },
			workflow: { databaseId: 22 },
		}).map(([key, value]) => [
			key,
			{ ...nativeSuite, workflowRun: { ...workflowRun, [key]: value } },
		]),
		[
			"missing PR Gate",
			{ ...nativeSuite, checkRuns: { ...checks, totalCount: 0, nodes: [] } },
		],
		[
			"partial latest checks",
			{
				...nativeSuite,
				checkRuns: { ...checks, pageInfo: { hasNextPage: true } },
			},
		],
		[
			"inconsistent count",
			{ ...nativeSuite, checkRuns: { ...checks, totalCount: 2 } },
		],
		...Object.entries({
			name: "CI",
			detailsUrl: "https://github.com/other/repo/actions/runs/1/job/11",
			repository: { nameWithOwner: "other/repo" },
			status: "IN_PROGRESS",
			conclusion: null,
		}).map(([key, value]) => [
			key,
			{
				...nativeSuite,
				checkRuns: { ...checks, nodes: [{ ...nativeCheck, [key]: value }] },
			},
		]),
	]) {
		assert.throws(
			() =>
				inspectPull(
					pr,
					candidateApi({
						jobs: () => {
							throw jobsError();
						},
						readSuite: () => suite,
					}),
				),
			/Native PR Gate.*bound Actions run|Latest native PR Gate listing/,
			label,
		);
	}
});

test("historical CI preserves explicit waivers and waits when ci:skip was removed", () => {
	const waivedCi = {
		...gateJob,
		name: "CI",
		steps: [{ name: "Report CI waiver", conclusion: "success" }],
	};
	const workload = {
		...gateJob,
		id: 12,
		name: "Workload kind",
		conclusion: "skipped",
	};
	const historical = (ci) => (path) => {
		for (const [file, event, name, id] of [
			["ci.yml", "pull_request", "CI", 9],
			["pr-gates.yml", "pull_request_target", "Issue Gate", 10],
			["secret-scan.yml", "pull_request", "gitleaks", 11],
		]) {
			if (path.startsWith(`actions/workflows/${file}/runs?`))
				return [
					{
						total_count: 1,
						workflow_runs: [
							{ ...run, path: `.github/workflows/${file}`, event, id },
						],
					},
				];
			if (path === `actions/runs/${id}/jobs?filter=latest&per_page=100`)
				return id === 9
					? [{ total_count: 2, jobs: [ci, workload] }]
					: [{ total_count: 1, jobs: [{ ...gateJob, name }] }];
		}
		assert.fail(`unexpected API request: ${path}`);
	};
	assert.equal(
		inspectPull({ ...pr, labels: [{ name: "ci:skip" }] }, historical(waivedCi))
			.state,
		"success",
	);
	const removed = inspectPull(pr, historical(waivedCi));
	assert.equal(removed.state, "pending");
	assert.equal(removed.rows[0].detail, "waiver removed, waiting for normal CI");
	assert.throws(
		() => inspectPull(pr, historical({ ...waivedCi, steps: undefined })),
		/waiver steps are unavailable/,
	);
	for (const conclusion of [null, undefined, "", "unknown"]) {
		assert.throws(
			() =>
				inspectPull(
					pr,
					historical({
						...waivedCi,
						steps: [{ name: "Report CI waiver", conclusion }],
					}),
				),
			/waiver step conclusion is unavailable/,
		);
	}
	for (const step of [
		{ name: "Report CI waiver", conclusion: "skipped" },
		{ name: "Report completed CI lanes", conclusion: "success" },
	]) {
		assert.equal(
			inspectPull(pr, historical({ ...waivedCi, steps: [step] })).state,
			"success",
		);
	}
});

test("a successful Daily for another SHA, workflow or repository cannot qualify", () => {
	const daily = {
		...run,
		event: "workflow_dispatch",
		path: ".github/workflows/daily-gate.yml",
		head_branch: "main",
		repository: { full_name: repository },
		head_repository: { full_name: repository },
		display_title: `main | daily-gate | ${sha}`,
	};
	assert(matchesDaily(daily, sha, repository));
	for (const changed of [
		{ display_title: `main | daily-gate | ${head}` },
		{ head_branch: "topic" },
		{ path: run.path },
		{ head_repository: { full_name: "another/repo" } },
	])
		assert.equal(
			matchesDaily({ ...daily, ...changed }, sha, repository),
			false,
		);
});

test("a 204 Daily dispatch is recovered by the exact source run", () => {
	const definition = { id: 61, path: ".github/workflows/daily-gate.yml" };
	const cancelled = {
		id: 41,
		workflow_id: definition.id,
		path: definition.path,
		event: "workflow_dispatch",
		repository: { full_name: repository },
		head_repository: { full_name: repository },
		head_branch: "main",
		display_title: `main | daily-gate | ${sha}`,
		status: "completed",
		conclusion: "cancelled",
		run_attempt: 1,
	};
	const fresh = {
		...cancelled,
		id: 42,
		status: "completed",
		conclusion: "success",
		head_sha: head,
	};
	let dispatched = false;
	let listedAfterDispatch = false;
	let polls = 0;
	let watched;
	const api = (path) => {
		if (path === "actions/workflows/daily-gate.yml") return definition;
		if (path === "actions/workflows/61/runs?branch=main&per_page=100") {
			if (dispatched && !listedAfterDispatch) {
				listedAfterDispatch = true;
				return { workflow_runs: [{ ...fresh, event: "schedule" }, cancelled] };
			}
			return { workflow_runs: dispatched ? [fresh, cancelled] : [cancelled] };
		}
		if (path === "actions/workflows/61/dispatches") {
			dispatched = true;
			return undefined;
		}
		if (path === "actions/runs/42") return fresh;
		if (path.startsWith("actions/runs/42/artifacts?"))
			return {
				artifacts: [{ id: 7, name: `daily-gate-${sha}-1`, expired: false }],
			};
		assert.fail(`unexpected API request: ${path}`);
	};
	const receipt = requireDaily(sha, repository, {
		api,
		reader: {
			read: () =>
				JSON.stringify({
					sourceSha: sha,
					validatorSha: head,
					result: "success",
					run: "42",
					attempt: "1",
				}),
		},
		sleep: () => {
			polls += 1;
		},
		watch: (id) => {
			watched = id;
		},
	});
	assert.equal(watched, 42);
	assert.equal(polls, 1);
	assert.deepEqual(receipt, {
		run: 42,
		attempt: 1,
		artifact: 7,
		validatorSha: head,
	});
});

test("a successful Daily artifact wins over a newer in-progress attempt", () => {
	const definition = { id: 61, path: ".github/workflows/daily-gate.yml" };
	const successful = {
		id: 42,
		workflow_id: definition.id,
		path: definition.path,
		event: "workflow_dispatch",
		repository: { full_name: repository },
		head_repository: { full_name: repository },
		head_branch: "main",
		display_title: `main | daily-gate | ${sha}`,
		status: "completed",
		conclusion: "success",
		head_sha: head,
		run_attempt: 1,
	};
	const running = {
		...successful,
		id: 43,
		status: "in_progress",
		conclusion: null,
		run_attempt: 1,
	};
	let watched;
	const api = (path) => {
		if (path === "actions/workflows/daily-gate.yml") return definition;
		if (path === "actions/workflows/61/runs?branch=main&per_page=100")
			return { workflow_runs: [running, successful] };
		if (path === "actions/runs/42") return successful;
		if (path.startsWith("actions/runs/42/artifacts?"))
			return {
				artifacts: [{ id: 7, name: `daily-gate-${sha}-1`, expired: false }],
			};
		assert.fail(`unexpected API request: ${path}`);
	};
	const receipt = requireDaily(sha, repository, {
		api,
		reader: {
			read: () =>
				JSON.stringify({
					sourceSha: sha,
					validatorSha: head,
					result: "success",
					run: "42",
					attempt: "1",
				}),
		},
		watch: (id) => {
			watched = id;
		},
	});
	assert.equal(watched, undefined);
	assert.deepEqual(receipt, {
		run: 42,
		attempt: 1,
		artifact: 7,
		validatorSha: head,
	});
});

const dailyDefinition = { id: 61, path: ".github/workflows/daily-gate.yml" };
const queuedDaily = {
	id: 42,
	workflow_id: dailyDefinition.id,
	path: dailyDefinition.path,
	event: "workflow_dispatch",
	repository: { full_name: repository },
	head_repository: { full_name: repository },
	head_branch: "main",
	display_title: `main | daily-gate | ${sha}`,
	status: "queued",
	conclusion: null,
	head_sha: head,
	run_attempt: 1,
};

test("a dispatched Daily waits for trusted metadata before watching the fixed run", () => {
	const completed = {
		...queuedDaily,
		status: "completed",
		conclusion: "success",
	};
	let dispatches = 0;
	let reads = 0;
	let watched;
	let polls = 0;
	const api = (path) => {
		if (path === "actions/workflows/daily-gate.yml") return dailyDefinition;
		if (path === "actions/workflows/61/runs?branch=main&per_page=100")
			return { workflow_runs: [] };
		if (path === "actions/workflows/61/dispatches") {
			dispatches += 1;
			return { workflow_run_id: 42 };
		}
		if (path === "actions/runs/42") {
			reads += 1;
			if (reads === 1) throw new Error("gh: Not Found (HTTP 404)");
			if (reads === 2) return { ...queuedDaily, display_title: undefined };
			return reads === 3 ? queuedDaily : completed;
		}
		if (path.startsWith("actions/runs/42/artifacts?")) {
			assert.equal(watched, 42);
			return {
				artifacts: [{ id: 7, name: `daily-gate-${sha}-1`, expired: false }],
			};
		}
		assert.fail(`unexpected API request: ${path}`);
	};
	const receipt = requireDaily(sha, repository, {
		api,
		reader: {
			read: () => {
				assert.equal(watched, 42);
				return JSON.stringify({
					sourceSha: sha,
					validatorSha: head,
					result: "success",
					run: "42",
					attempt: "1",
				});
			},
		},
		sleep: () => {
			polls += 1;
		},
		watch: (id) => {
			assert.equal(reads, 3);
			watched = id;
		},
	});
	assert.equal(dispatches, 1);
	assert.equal(polls, 2);
	assert.equal(watched, 42);
	assert.deepEqual(receipt, {
		run: 42,
		attempt: 1,
		artifact: 7,
		validatorSha: head,
	});
});

for (const [label, metadata] of [
	["substituted run ID", { id: 43 }],
	["wrong workflow ID", { workflow_id: 62 }],
	["wrong workflow path", { path: run.path }],
	["wrong repository", { repository: { full_name: "another/repo" } }],
	["wrong head repository", { head_repository: { full_name: "another/repo" } }],
	["wrong event", { event: "pull_request" }],
	["wrong branch", { head_branch: "topic" }],
	["wrong candidate binding", { display_title: `main | daily-gate | ${head}` }],
	["persistent 404", undefined],
]) {
	test(`a dispatched Daily exhausts the existing budget on ${label}`, () => {
		let reads = 0;
		let polls = 0;
		let dispatches = 0;
		const api = (path) => {
			if (path === "actions/workflows/daily-gate.yml") return dailyDefinition;
			if (path === "actions/workflows/61/runs?branch=main&per_page=100")
				return { workflow_runs: [] };
			if (path === "actions/workflows/61/dispatches") {
				dispatches += 1;
				return { workflow_run_id: 42 };
			}
			if (path === "actions/runs/42") {
				reads += 1;
				if (!metadata) throw new Error("gh: Not Found (HTTP 404)");
				return { ...queuedDaily, ...metadata };
			}
			assert.fail(`unexpected API request: ${path}`);
		};
		assert.throws(
			() =>
				requireDaily(sha, repository, {
					api,
					reader: { read: () => assert.fail("unexpected receipt read") },
					sleep: () => {
						polls += 1;
					},
					watch: () => assert.fail("unexpected watch"),
				}),
			{
				message: `Daily Gate selected run metadata ${metadata ? "mismatch" : "unavailable"}: 42`,
			},
		);
		assert.equal(dispatches, 1);
		assert.equal(reads, 60);
		assert.equal(polls, 59);
	});
}

test("a selected Daily must finish successfully with an exact receipt", () => {
	const completed = {
		...queuedDaily,
		status: "completed",
		conclusion: "success",
	};
	const receipt = {
		sourceSha: sha,
		validatorSha: head,
		result: "success",
		run: "42",
		attempt: "1",
	};
	const requireCompleted = (finished, receiptChanges) => {
		let watched = false;
		return requireDaily(sha, repository, {
			api: (path) => {
				if (path === "actions/workflows/daily-gate.yml") return dailyDefinition;
				if (path === "actions/workflows/61/runs?branch=main&per_page=100")
					return { workflow_runs: [queuedDaily] };
				if (path === "actions/runs/42") return watched ? finished : queuedDaily;
				if (path.startsWith("actions/runs/42/artifacts?")) {
					assert.equal(finished.conclusion, "success");
					return {
						artifacts: [{ id: 7, name: `daily-gate-${sha}-1`, expired: false }],
					};
				}
				assert.fail(`unexpected API request: ${path}`);
			},
			reader: { read: () => JSON.stringify({ ...receipt, ...receiptChanges }) },
			sleep: () => assert.fail("unexpected retry"),
			watch: (id) => {
				assert.equal(id, 42);
				watched = true;
			},
		});
	};
	assert.throws(
		() => requireCompleted({ ...completed, conclusion: "failure" }),
		/Daily Gate has not passed/,
	);
	for (const changes of [
		{ sourceSha: head },
		{ validatorSha: sha },
		{ result: "failure" },
		{ run: "43" },
		{ attempt: "2" },
	])
		assert.throws(
			() => requireCompleted(completed, changes),
			/Daily Gate receipt binding mismatch/,
		);
});

test("the environment release uses digests bound to its exact source", () => {
	const image = {
		repository: "ghcr.io/agoraio-extensions/agent-infra/web",
		digest: `sha256:${"a".repeat(64)}`,
	};
	const release = {
		source: { sha, repository, previewSlot: "p2" },
		manifests: { platform: { commitSha: sha, images: { web: image } } },
	};
	assert.equal(
		releaseInputs(release, "p2", repository).images[image.repository],
		image.digest,
	);
	for (const target of ["p1", "p3", "production"]) {
		assert.throws(
			() => releaseInputs(release, target, repository),
			/Release slot differs from candidate/,
		);
	}
	delete release.source.previewSlot;
	assert.throws(
		() => releaseInputs(release, "p2", repository),
		/Release slot differs from candidate/,
	);
	assert.equal(
		releaseInputs(release, "production", repository).target,
		"production",
	);
	release.source.previewSlot = "p2";
	release.manifests.platform.commitSha = head;
	assert.throws(
		() => releaseInputs(release, "p2", repository),
		/differs from candidate/,
	);
});
test("a deployment waiting for its workflow lock is queued before any job exists", () => {
	const deploy = {
		...run,
		path: ".github/workflows/deploy-production.yml",
		repository: { full_name: repository },
		head_branch: "main",
		display_title: "workflow_dispatch | deploy-production | deploy",
		status: "pending",
	};
	const result = readQueue(
		"9",
		(path) => {
			assert.equal(path, "actions/runs/9");
			return deploy;
		},
		{ read: () => undefined },
	);
	assert.equal(result.status, "queued");
});

test("the queue only identifies supersession with a platform cancellation reason", () => {
	assert.equal(queueState({ status: "pending" }), "queued");
	assert.equal(queueState({ status: "in_progress" }), "running");
	assert.equal(queueState(run), "succeeded");
	assert.equal(queueState({ ...run, conclusion: "failure" }), "failed");
	const cancelled = { ...run, conclusion: "cancelled" };
	assert.equal(
		queueState(cancelled, ["The run was canceled by an operator."]),
		"cancelled",
	);
	assert.equal(
		queueState(cancelled, [
			"Canceling since a higher priority waiting request exists",
		]),
		"superseded",
	);
});
