import assert from "node:assert/strict";
import { targetStatus } from "../../deploy/release/queue-status.mjs";

// Public Actions metadata corroborated by #5758. The bodies below describe the
// legacy receipt shape, with synthetic inputs where the original does not matter.
const history = [
	[
		49325066018,
		"workflow_dispatch | deploy-production | deploy",
		"552e866d4b96896b8bef899719da1bfa7253c900",
		"2026-12-14T15:42:03Z",
		"2026-12-14T17:25:55Z",
		"success",
		[
			[
				"deploy-apply-receipt-1",
				16788533439,
				"sha256:1b8086ab917efa0e7901dc39f58cc1287e9e6b4e9311901e4750f83e9c7a2842",
			],
			[
				"deploy-plan-receipt-1",
				16781485303,
				"sha256:f03fa5ad5fcc623705191722b53dc05e7be56b7fc1d2ac36923d6f7e66ea220f",
			],
		],
		[
			[
				151778555910,
				"Plan",
				"success",
				[["Plan", "success", "2026-12-14T16:17:23Z", "2026-12-14T16:22:20Z"]],
			],
			[151810215744, "candidate / candidate", "success", []],
			[
				151810553950,
				"Apply",
				"success",
				[["Apply", "success", "2026-12-14T16:35:39Z", "2026-12-14T17:25:46Z"]],
			],
			[151810556269, "Approve", "skipped", []],
		],
	],
	[
		49443420597,
		"workflow_dispatch | deploy-production | accept",
		"f3d5be717a693bfe8623683a2f55da77a1126c47",
		"2026-12-15T02:02:45Z",
		"2026-12-15T02:04:25Z",
		"failure",
		[
			[
				"deploy-plan-receipt-1",
				16834713022,
				"sha256:82f2f2b2c6911d25387eaa5fa42c160206cbc2762d63c009d7902c5a0657c3f7",
			],
		],
		[
			[
				152198334364,
				"Plan",
				"failure",
				[["Plan", "failure", "2026-12-15T02:03:47Z", "2026-12-15T02:04:15Z"]],
			],
			[152199131840, "candidate", "skipped", []],
			[152199131956, "Approve", "skipped", []],
			[152199132520, "Apply", "skipped", []],
		],
	],
	[
		49462625882,
		"workflow_dispatch | deploy-production | accept",
		"f3d5be717a693bfe8623683a2f55da77a1126c47",
		"2026-12-15T04:23:17Z",
		"2026-12-15T04:24:55Z",
		"failure",
		[
			[
				"deploy-plan-receipt-1",
				16844185132,
				"sha256:a19c595d7773b4e4d4da392a5c5f76af0d6ee281ed0560b84051e90e07c7da8c",
			],
		],
		[
			[
				152263199017,
				"Plan",
				"failure",
				[["Plan", "failure", "2026-12-15T04:24:14Z", "2026-12-15T04:24:45Z"]],
			],
			[152263913336, "candidate", "skipped", []],
			[152263914298, "Apply", "skipped", []],
			[152263914658, "Approve", "skipped", []],
		],
	],
	[
		49478174823,
		"workflow_dispatch | deploy-production | accept",
		"80f190fe26ad5f0b7049750688d4d741129fa781",
		"2026-12-15T06:18:49Z",
		"2026-12-15T06:33:03Z",
		"failure",
		[
			[
				"deploy-plan-receipt-1",
				16850642032,
				"sha256:14cbe1c59e6d4898ba4bd9950d2d01b1bd7f996bf99e0b4918d6d3aaa33f2d1e",
			],
		],
		[
			[
				152314812489,
				"Plan",
				"failure",
				[["Plan", "failure", "2026-12-15T06:19:46Z", "2026-12-15T06:32:53Z"]],
			],
			[152321528246, "candidate", "skipped", []],
			[152321529368, "Approve", "skipped", []],
			[152321529607, "Apply", "skipped", []],
		],
	],
	[
		49487135308,
		"workflow_dispatch | deploy-production | deploy",
		"1b41aef155bfda315596464ecc029418b69f8ddd",
		"2026-12-15T07:20:43Z",
		"2026-12-15T07:26:31Z",
		"failure",
		[
			[
				"deploy-plan-receipt-1",
				16854591575,
				"sha256:83625b62386c85a29b96b77f8ede689c4b93a5d834bd76a4fda0903005c5e8ae",
			],
		],
		[
			[
				152344518217,
				"Plan",
				"failure",
				[["Plan", "failure", "2026-12-15T07:21:51Z", "2026-12-15T07:26:20Z"]],
			],
			[152347373383, "candidate", "skipped", []],
			[152347374069, "Approve", "skipped", []],
			[152347374339, "Apply", "skipped", []],
		],
	],
	[
		49488449033,
		"workflow_dispatch | deploy-production | deploy",
		"1b41aef155bfda315596464ecc029418b69f8ddd",
		"2026-12-15T07:29:37Z",
		"2026-12-15T07:36:16Z",
		"failure",
		[
			[
				"deploy-plan-receipt-1",
				16854641767,
				"sha256:d22baffa03e15ccbfe1ac27ee570eaaf359ba781a2ec545e882c49f73894c718",
			],
		],
		[
			[
				152348910672,
				"Plan",
				"failure",
				[["Plan", "failure", "2026-12-15T07:30:56Z", "2026-12-15T07:36:03Z"]],
			],
			[152352247520, "candidate", "skipped", []],
			[152352248100, "Approve", "skipped", []],
			[152352248473, "Apply", "skipped", []],
		],
	],
	[
		49489674128,
		"workflow_dispatch | deploy-production | deploy",
		"1b41aef155bfda315596464ecc029418b69f8ddd",
		"2026-12-15T07:37:42Z",
		"2026-12-15T07:56:03Z",
		"failure",
		[
			[
				"deploy-plan-receipt-1",
				16855377153,
				"sha256:fd0dab9c7bc31739913cf0467979c0b637d7c8f7ef147bc525b5a372bbd826e1",
			],
			[
				"deploy-apply-receipt-1",
				16855219706,
				"sha256:befe8730c7b1c393c0c9dacff9ccb714349b9c687f5c7633326378e49e2bf6f6",
			],
		],
		[
			[
				152352978855,
				"Plan",
				"success",
				[["Plan", "success", "2026-12-15T07:38:32Z", "2026-12-15T07:45:06Z"]],
			],
			[152356798437, "candidate / candidate", "success", []],
			[
				152357025216,
				"Apply",
				"failure",
				[["Apply", "failure", "2026-12-15T07:46:37Z", "2026-12-15T07:55:49Z"]],
			],
			[152357027654, "Approve", "skipped", []],
		],
	],
	[
		49494946195,
		"workflow_dispatch | deploy-production | deploy",
		"afc571d16462c0171abe7609e8d95f2da39bb4bb",
		"2026-12-15T08:11:37Z",
		"2026-12-15T08:41:39Z",
		"failure",
		[
			[
				"deploy-plan-receipt-1",
				16859328265,
				"sha256:3a06e2fe2b29e30751d22d79459ab041e5a47dbbb1650b0a0d921c2abd82a533",
			],
		],
		[
			[
				152370503482,
				"Plan",
				"failure",
				[["Plan", "failure", "2026-12-15T08:35:40Z", "2026-12-15T08:41:28Z"]],
			],
			[152387339694, "candidate", "skipped", []],
			[152387340750, "Approve", "skipped", []],
			[152387342519, "Apply", "skipped", []],
		],
	],
	[
		49535013176,
		"workflow_dispatch | deploy-production | deploy",
		"8fe7fd186f5eea6874fca37afb1204574b89337f",
		"2026-12-15T12:00:17Z",
		"2026-12-15T12:20:31Z",
		"failure",
		[
			[
				"deploy-apply-receipt-1",
				16878296710,
				"sha256:b0895e8161d9bb24dfdb2bf62eede0bfbb50907f095499fb179e3d06fcf0515b",
			],
			[
				"deploy-plan-receipt-1",
				16877804368,
				"sha256:1780ab0fcc6ed6c1e972809373591c2f30c2f08a84aa56e5e663852646698231",
			],
		],
		[
			[
				152508936409,
				"Plan",
				"success",
				[["Plan", "success", "2026-12-15T12:01:22Z", "2026-12-15T12:07:31Z"]],
			],
			[152513483099, "candidate / candidate", "success", []],
			[
				152514273040,
				"Apply",
				"failure",
				[["Apply", "failure", "2026-12-15T12:11:06Z", "2026-12-15T12:20:21Z"]],
			],
			[152514275542, "Approve", "skipped", []],
		],
	],
	[
		49592147065,
		"workflow_dispatch | deploy-production | deploy",
		"bcf86a3aa2aa88ac2333b701bc8e74b1c6cac79f",
		"2026-12-15T16:39:52Z",
		"2026-12-15T16:46:42Z",
		"failure",
		[
			[
				"deploy-plan-receipt-1",
				16906215926,
				"sha256:414980a78689af0db03a01f82cce241e3e47ee8b3e5e67c00043d8ffbe91fc08",
			],
		],
		[
			[
				152712249560,
				"Plan",
				"failure",
				[["Plan", "failure", "2026-12-15T16:40:45Z", "2026-12-15T16:46:31Z"]],
			],
			[152717652177, "candidate", "skipped", []],
			[152717652898, "Approve", "skipped", []],
			[152717654426, "Apply", "skipped", []],
		],
	],
	[
		49665316902,
		"workflow_dispatch | deploy-production | verify",
		"d0f767bfa1ab6df2fdda40eb1124e06272559102",
		"2026-12-15T22:38:37Z",
		"2026-12-15T22:42:03Z",
		"success",
		[
			[
				"deploy-plan-receipt-1",
				16936824874,
				"sha256:2c6a2edf48deb48ba2b93676e4278cb60685e714dfcf6a3a40c8e1ef4156cb42",
			],
		],
		[
			[
				152974693889,
				"Plan",
				"success",
				[["Plan", "success", "2026-12-15T22:39:29Z", "2026-12-15T22:41:53Z"]],
			],
			[152976884128, "candidate", "skipped", []],
			[152976884755, "Apply", "skipped", []],
			[152976884944, "Approve", "skipped", []],
		],
	],
	[
		49666752955,
		"workflow_dispatch | deploy-production | deploy",
		"d0f767bfa1ab6df2fdda40eb1124e06272559102",
		"2026-12-15T22:46:31Z",
		"2026-12-15T23:00:57Z",
		"failure",
		[
			[
				"deploy-apply-receipt-1",
				16939443117,
				"sha256:b411bf240c677f3d49e55732bca21861c81bc438deffbba1f03368ef4fa22106",
			],
			[
				"deploy-plan-receipt-1",
				16938478323,
				"sha256:205593cbbf7366a39b5e6d669d5ef00c1eb944f538328618d643c7ade8c02860",
			],
		],
		[
			[
				152979769404,
				"Plan",
				"success",
				[["Plan", "success", "2026-12-15T22:47:19Z", "2026-12-15T22:52:05Z"]],
			],
			[152983377407, "candidate / candidate", "success", []],
			[
				152983728068,
				"Apply",
				"failure",
				[["Apply", "failure", "2026-12-15T22:53:35Z", "2026-12-15T23:00:48Z"]],
			],
			[152983729937, "Approve", "skipped", []],
		],
	],
	[
		49686859449,
		"workflow_dispatch | deploy-production | deploy",
		"22f8c409a404e14bcf9b3402175ad35b6e3d6cbf",
		"2026-12-16T00:48:23Z",
		"2026-12-16T00:53:42Z",
		"failure",
		[
			[
				"deploy-plan-receipt-1",
				16950000956,
				"sha256:b8d7675d1fdd17bc71aa9ab1d2f17b5aca7c0c2694708ae658a35a70761cc297",
			],
		],
		[
			[
				153050294703,
				"Plan",
				"failure",
				[["Plan", "failure", "2026-12-16T00:49:06Z", "2026-12-16T00:53:32Z"]],
			],
			[153053168591, "candidate", "skipped", []],
			[153053169300, "Approve", "skipped", []],
			[153053170642, "Apply", "skipped", []],
		],
	],
	[
		49699318331,
		"workflow_dispatch | deploy-production | accept",
		"322a5295ed7b4346e887afd3c556cab7c81c5ab0",
		"2026-12-16T02:11:41Z",
		"2026-12-16T02:30:00Z",
		"failure",
		[
			[
				"deploy-plan-receipt-1",
				16954734013,
				"sha256:459f30ffd50e6812de64789367f079e2eef6a3b77f0d7274971250807e321251",
			],
		],
		[
			[
				153092449407,
				"Plan",
				"failure",
				[["Plan", "failure", "2026-12-16T02:12:25Z", "2026-12-16T02:29:50Z"]],
			],
			[153101505946, "Approve", "skipped", []],
			[153101506408, "candidate", "skipped", []],
			[153101507054, "Apply", "skipped", []],
		],
	],
	[
		49718697384,
		"workflow_dispatch | deploy-production | deploy",
		"2ae151ac0d46e7333313480d94a7ebe05d4eeb7d",
		"2026-12-16T04:29:57Z",
		"2026-12-16T04:34:51Z",
		"failure",
		[
			[
				"deploy-plan-receipt-1",
				16963670241,
				"sha256:16936f97233e767e3d2a5fe574d2f8b55bd8767271704e342bf71f1a4337e89e",
			],
		],
		[
			[
				153156730923,
				"Plan",
				"failure",
				[["Plan", "failure", "2026-12-16T04:30:54Z", "2026-12-16T04:34:40Z"]],
			],
			[153158927470, "candidate", "skipped", []],
			[153158928242, "Approve", "skipped", []],
			[153158928296, "Apply", "skipped", []],
		],
	],
	[
		49956852088,
		"workflow_dispatch | deploy-production | accept",
		"a054697715152b0a82ff8ccac145ec3c497e8fec",
		"2026-12-17T02:09:31Z",
		"2026-12-17T02:24:00Z",
		"failure",
		[
			[
				"deploy-plan-receipt-1",
				17072837575,
				"sha256:10d7de4bdf969267d2045907034268d0fe69e15af395aa8f30b57e723604965d",
			],
		],
		[
			[
				153982093415,
				"Plan",
				"failure",
				[["Plan", "failure", "2026-12-17T02:10:11Z", "2026-12-17T02:23:51Z"]],
			],
			[153989085674, "candidate", "skipped", []],
			[153989086904, "Approve", "skipped", []],
			[153989087938, "Apply", "skipped", []],
		],
	],
];
const repository = {
	id: 1316991471,
	full_name: "AgoraIO-Extensions/agent-infra",
};
const pages = (key, rows) => [{ total_count: rows.length, [key]: rows }];
const source = "9bd93116ca254e8368b7b343166cfc07552f4eb5";
const scopeArchives = new Map([
	[
		49489674128,
		[
			[
				"ordinary-readback-scope-1-apply-94b705581d5eaa5a073c90a04ebd489abc233136f656ef49477d06048fe2d328",
				16856620257,
				"sha256:1f9b4ad4e1590b93c55edd2e3dcaac36845c943ad343bda72fdee6d75963cb5b",
			],
			[
				"ordinary-readback-scope-1-apply-6f5ce26bc0155d352c526c4476b9facbdac09dee43e53ec2331bfa8be72e521c",
				16854734700,
				"sha256:d5636e695ef745fda54f57c4c843e1fb31da84944cde439df2a9306492a21d72",
			],
		],
	],
	[
		49535013176,
		[
			[
				"ordinary-readback-scope-1-apply-95717e4eed0ddb074fc889b87cdfec248a2011ac005973e9a5129500ece031d9",
				16879295670,
				"sha256:fc9cd8d747c460a5f9340871fe91e746bb7e656db609c15f9a388046b90609f8",
			],
			[
				"ordinary-readback-scope-1-apply-45ca063f16873cf1101648c4ddb21da8b0434be74145527cdd9286a2b734c782",
				16878526617,
				"sha256:cad96b9e81581f77ffe6b24cca7c0d2451a65eb914db19f78986ece6d8a1e01c",
			],
		],
	],
	[
		49666752955,
		[
			[
				"ordinary-readback-scope-1-apply-6f3825e6204f6d4ebd0d3f3a93b0f78d244f2bde98a95b40c99216043b816fce",
				16939443080,
				"sha256:db0cb2c4b59d05a840b2b949f54c7e9347bc569e7602fd3b96a1cb14cc974723",
			],
			[
				"ordinary-readback-scope-1-apply-8b9f780ecda0e85ccc3f39a359122eb842dc77ab7edc0a5886bfaa5b99fc4026",
				16939203828,
				"sha256:7ffafb372e0feda8391478bd6d17025c3e8a2a1505180eae5315f9cd67329d95",
			],
		],
	],
]);

export function actionsFixture() {
	const runs = new Map();
	const jobs = new Map();
	const archives = new Map();
	const approvals = new Map();
	for (const [
		id,
		title,
		head,
		start,
		end,
		conclusion,
		entries,
		namedJobs,
	] of history) {
		const run = {
			id,
			workflow_id: 430114487,
			repository,
			head_repository: repository,
			head_branch: "main",
			path: ".github/workflows/deploy-production.yml",
			run_attempt: 1,
			display_title: title,
			head_sha: head,
			event: "workflow_dispatch",
			run_started_at: start,
			created_at: start,
			updated_at: end,
			status: "completed",
			conclusion,
		};
		runs.set(id, run);
		const planFinished = namedJobs.find((row) => row[1] === "Plan")[3][0][3];
		const applyStarted = namedJobs.find((row) => row[1] === "Apply")[3][0]?.[2];
		jobs.set(
			id,
			namedJobs.map(([jobId, name, outcome, steps]) => ({
				id: jobId,
				name,
				run_id: id,
				head_sha: head,
				run_attempt: 1,
				status: "completed",
				conclusion: outcome,
				started_at:
					(jobId === 153982093415 && "2026-12-17T02:09:58Z") ||
					steps[0]?.[2] ||
					(name === "candidate / candidate" ? planFinished : end),
				completed_at:
					jobId === 152357025216
						? "2026-12-15T07:56:02Z"
						: id === 49956852088
							? "2026-12-17T02:23:59Z"
							: (steps.at(-1)?.[3] ??
								(name === "candidate / candidate" ? applyStarted : end)),
				steps: steps.map(([stepName, result, started_at, completed_at]) => ({
					name: stepName,
					status: "completed",
					conclusion: result,
					started_at,
					completed_at,
				})),
			})),
		);
		for (const [name, artifact, digest] of entries) {
			const phase = name.includes("-apply-") ? "apply" : "plan";
			const command = title.split(" | ").at(-1);
			const passedTemplates =
				id === 49478174823
					? ["claude", "opencode", "pi"]
					: id === 49699318331 || id === 49956852088
						? ["claude", "pi"]
						: [];
			const passed =
				jobs.get(id).find((job) => job.name.toLowerCase() === phase)
					.conclusion === "success";
			archives.set(artifact, {
				name,
				id: artifact,
				digest,
				text: JSON.stringify({
					kind: "agent-infra-production-deploy",
					schemaVersion: 1,
					command,
					phase,
					passed,
					run: { id: String(id), attempt: "1" },
					executor: { sha: head, dispatchSha: head, relation: "dispatch" },
					sourceSha: source,
					version: "v0.1.27",
					publication: { runId: 49096863855, attempt: 1 },
					helmCommit: "a".repeat(40),
					revisionBefore: id === 49325066018 ? 175 : 176,
					...(command === "accept" && {
						steps: [{ name: "accept", exitCode: 1 }],
						log: `deploy-log-${id}-1-plan`,
						logNamespace: "agent-infra-deploy-logs",
						accept: {
							passed: false,
							subjectCount: Number(passedTemplates.length > 0),
							passedTemplateCount: passedTemplates.length,
							templates: Object.fromEntries(
								["claude", "codex", "opencode", "pi"].map((template) => [
									template,
									passedTemplates.includes(template),
								]),
							),
						},
					}),
					...(id === 49325066018 &&
						phase === "apply" && {
							preflight: "reuse",
							log: "deploy-log-49325066018-1-apply",
							logNamespace: "agent-infra-deploy-logs",
							steps: ["diff", "gate", "gate", "deploy", "verify"].map(
								(name) => ({ name, exitCode: 0 }),
							),
						}),
					...(phase === "apply" && { revisionAfter: 176 }),
					...(phase === "apply" &&
						!passed && {
							preflight: "reuse",
							log: `deploy-log-${id}-1-apply`,
							logNamespace: "agent-infra-deploy-logs",
							secretBaseline: {
								updated: [],
								removed: [],
								readbackVerified: true,
							},
							templatePublication: { changed: [] },
							steps: [
								{ name: "diff", exitCode: 0 },
								{ name: "gate", exitCode: 0 },
								{ name: id === 49489674128 ? "gate" : "deploy", exitCode: 2 },
							],
						}),
				}),
				run: {
					id,
					head_sha: head,
					head_branch: "main",
					repository_id: repository.id,
					head_repository_id: repository.id,
				},
			});
		}
		for (const [name, artifact, digest] of scopeArchives.get(id) ?? []) {
			archives.set(artifact, {
				name,
				id: artifact,
				digest,
				text: name + "\n",
				run: {
					id,
					head_sha: head,
					head_branch: "main",
					repository_id: repository.id,
					head_repository_id: repository.id,
				},
			});
		}
	}
	const listRow = (run) =>
		run?.id === 49489674128
			? { ...run, updated_at: "2026-12-15T07:56:02Z" }
			: run;
	const api = (path) => {
		if (path.includes("actions/workflows/deploy-production.yml/runs"))
			return pages("workflow_runs", [...runs.values()].map(listRow).reverse());
		if (path.includes("actions/workflows/maintain-agent-volumes.yml/runs"))
			return pages("workflow_runs", []);
		if (path.startsWith("actions/workflows/publish-images.yml/runs"))
			return { workflow_runs: [] };
		if (path.includes("actions/workflows/") && path.includes("/runs"))
			return pages("workflow_runs", []);
		if (path.startsWith("pulls?")) return [];
		const reviewing = /^actions\/runs\/(\d+)\/approvals$/u.exec(path);
		if (reviewing) return approvals.get(Number(reviewing[1])) ?? [];
		const directRun = /^actions\/runs\/(\d+)$/u.exec(path);
		if (directRun) return listRow(runs.get(Number(directRun[1])));
		const artifactList =
			/^actions\/runs\/(\d+)\/artifacts\?per_page=100$/u.exec(path);
		if (artifactList)
			return pages(
				"artifacts",
				[...archives.values()]
					.filter((archive) => archive.run.id === Number(artifactList[1]))
					.map((archive) => ({ ...archive, expired: false })),
			);
		const match =
			/^actions\/runs\/(\d+)\/attempts\/(\d+)(\/jobs\?per_page=100)?$/u.exec(
				path,
			);
		if (match) {
			const run = runs.get(Number(match[1]));
			assert.equal(Number(match[2]), run.run_attempt);
			return match[3] ? pages("jobs", jobs.get(run.id)) : run;
		}
		throw new Error(`unexpected external request ${path}`);
	};
	const readVerified = (run, name) =>
		[...archives.values()].find(
			(artifact) => artifact.run.id === run && artifact.name === name,
		);
	const artifacts = {
		readVerified,
		read: (run, name) => readVerified(run, name)?.text,
	};
	const logs = () => "";
	const queue = () =>
		targetStatus("production", { api, receipts: artifacts, logs });
	return { runs, jobs, archives, approvals, queue, api, artifacts, logs };
}

export function addIndependentVerification(
	fixture,
	{
		id = 49729410003,
		started = "2026-12-17T06:00:00Z",
		ended = "2026-12-17T06:01:00Z",
		baselineSnapshot,
	} = {},
) {
	const original = fixture.runs.get(49665316902);
	fixture.runs.set(id, {
		...original,
		id,
		run_started_at: started,
		updated_at: ended,
	});
	fixture.jobs.set(
		id,
		fixture.jobs.get(original.id).map((job) => ({
			...job,
			id: id * 10 + (job.id % 10),
			run_id: id,
			started_at: job.name === "Plan" ? started : ended,
			completed_at: ended,
			steps: job.steps.map((step) => ({
				...step,
				started_at: started,
				completed_at: ended,
			})),
		})),
	);
	const originalArchive = fixture.archives.get(16936824874);
	const adoption = {
		revision: 176,
		sourceSha: source,
		version: "v0.1.27",
		publication: { runId: 49096863855, attempt: 1 },
		phase: "legacy",
		sdkDigest: "sha256:" + "a".repeat(64),
		workerDigest: "sha256:" + "b".repeat(64),
		installationSha256: "c".repeat(64),
		historySha256: "d".repeat(64),
		revisionRecordSha256: "e".repeat(64),
		manifestSha256: "f".repeat(64),
		releaseSha256: "a".repeat(64),
		revisionCreatedAt: "2026-12-14T16:36:00Z",
	};
	fixture.archives.set(id + 1234, {
		...originalArchive,
		id: id + 1234,
		run: { ...originalArchive.run, id },
		text: JSON.stringify({
			...JSON.parse(originalArchive.text),
			run: { id: String(id), attempt: "1" },
			productionAdoption: adoption,
			...(baselineSnapshot && {
				revisionBefore: 176,
				revisionAfter: 176,
				baselineSnapshot: { ...baselineSnapshot, adoption },
			}),
			sdkSessionWrite: {
				revision: 176,
				phase: "legacy",
				dualAdmission: false,
				sdkDigest: adoption.sdkDigest,
				workerDigest: adoption.workerDigest,
			},
		}),
	});
	return id;
}
