import {
	networkMountsPlanProcessPrefixV1,
	ordinaryReadbackPlanNameV1,
	ordinaryReadbackScopeNameV1,
} from "@agent-infra/contracts/pilot";
import { expect, it, vi } from "vitest";
import { verifyOrdinaryNativeBinding } from "./ordinary-production-readback-github.js";

it.each(["lightweight", "annotated"] as const)(
	"binds a %s published tag to the native running production job",
	async (kind) => {
		const dispatchSha = "a".repeat(40);
		const selected = "b".repeat(40);
		const firstTag = "e".repeat(40);
		const secondTag = "f".repeat(40);
		let annotatedTarget = { type: "commit", sha: selected };
		const start = new Date(Date.now() - 20_000).toISOString();
		const finishedPlan = new Date(Date.now() - 10_000).toISOString();
		let activePhase: "plan" | "apply" = "plan";
		const scope = {
			run: "4001",
			attempt: "1",
			phase: "plan" as const,
			purpose: "gate" as const,
			dispatchSha,
			registration: "e1f00aba-2aaa-4111-8111-4b786fb50e39",
			target: {
				namespace: "agent-infra",
				release: "agent-infra",
				namespaceUid: "e1f00aba-2aaa-4111-8111-4b786fb50e39",
				revision: 12,
				manifestRevision: 10,
				sourceSha: "c".repeat(40),
			},
			candidate: {
				version: "v1.2.3",
				sourceSha: selected,
				renderSha256: "f".repeat(64),
			},
		};
		const repo = { id: 1316991471 };
		const nativeArtifact = (name: string, createdAt: string) => ({
			id: 5432,
			name,
			created_at: createdAt,
			expired: false,
			size_in_bytes: 234,
			digest: `sha256:${"1".repeat(64)}`,
			workflow_run: {
				id: 4001,
				head_sha: dispatchSha,
				head_branch: "main",
				repository_id: repo.id,
				head_repository_id: repo.id,
			},
		});
		const currentPlan = nativeArtifact(
			await ordinaryReadbackScopeNameV1(scope),
			new Date().toISOString(),
		);
		const originalSelection = nativeArtifact(
			await ordinaryReadbackPlanNameV1(scope),
			start,
		);
		let artifacts = [currentPlan, originalSelection];
		const metadata = vi.fn<typeof fetch>(async (input) => {
			const url = new URL(String(input));
			const resource = url.pathname.split("/agent-infra/")[1];
			switch (resource) {
				case "actions/runs/4001/attempts/1":
					return Response.json({
						id: 4001,
						run_attempt: 1,
						head_sha: dispatchSha,
						head_branch: "main",
						path: ".github/workflows/deploy-production.yml",
						repository: repo,
						head_repository: repo,
						status: "in_progress",
						event: "workflow_dispatch",
						display_title: "workflow_dispatch | deploy-production | deploy",
					});
				case "actions/runs/4001/attempts/1/jobs": {
					const current = {
						id: 8002,
						run_id: 4001,
						run_attempt: 1,
						head_sha: dispatchSha,
						status: "in_progress",
						name: activePhase === "plan" ? "Plan" : "Apply",
						started_at: activePhase === "plan" ? start : finishedPlan,
						completed_at: null,
						conclusion: null,
					};
					const jobs =
						activePhase === "plan"
							? [current]
							: [
									current,
									{
										id: 8001,
										run_id: 4001,
										run_attempt: 1,
										head_sha: dispatchSha,
										status: "completed",
										name: "Plan",
										started_at: start,
										completed_at: finishedPlan,
										conclusion: "success",
									},
								];
					return Response.json({ total_count: jobs.length, jobs });
				}
				case "actions/runs/4001/artifacts":
					return Response.json({ total_count: artifacts.length, artifacts });
				case "git/ref/tags/v1.2.3":
					return Response.json({
						ref: "refs/tags/v1.2.3",
						object:
							kind === "lightweight"
								? { type: "commit", sha: selected }
								: { type: "tag", sha: firstTag },
					});
				case `git/tags/${firstTag}`:
					return Response.json({
						sha: firstTag,
						object: { type: "tag", sha: secondTag },
					});
				case `git/tags/${secondTag}`:
					return Response.json({ sha: secondTag, object: annotatedTarget });
				case "actions/workflows/publish-images.yml/runs":
					return Response.json({
						workflow_runs: [
							{
								head_sha: selected,
								head_branch: "v1.2.3",
								event: "push",
								conclusion: "success",
								head_repository: repo,
							},
						],
					});
				default:
					return new Response(null, { status: 404 });
			}
		});
		const check = (
			binding: Omit<typeof scope, "phase"> & { phase: "plan" | "apply" },
			job = "8002",
		) =>
			verifyOrdinaryNativeBinding(
				binding,
				job,
				AbortSignal.timeout(5_000),
				metadata,
			);
		await expect(check(scope)).resolves.toBe(true);
		await expect(
			check({
				...scope,
				candidate: { ...scope.candidate, renderSha256: "9".repeat(64) },
			}),
		).resolves.toBe(false);
		await expect(
			check({ ...scope, target: { ...scope.target, revision: 13 } }),
		).resolves.toBe(false);
		await expect(
			check({
				...scope,
				candidate: { ...scope.candidate, sourceSha: scope.target.sourceSha },
			}),
		).resolves.toBe(false);
		await expect(
			check({
				...scope,
				candidate: { ...scope.candidate, sourceSha: "d".repeat(40) },
			}),
		).resolves.toBe(false);
		await expect(check(scope, "8003")).resolves.toBe(false);
		if (kind === "annotated") {
			annotatedTarget = { type: "tag", sha: firstTag };
			await expect(check(scope)).resolves.toBe(false);
			annotatedTarget = { type: "commit", sha: dispatchSha };
			await expect(check(scope)).resolves.toBe(false);
			annotatedTarget = { type: "commit", sha: selected };
		}
		activePhase = "apply";
		const apply = { ...scope, phase: "apply" as const };
		const currentApply = nativeArtifact(
			await ordinaryReadbackScopeNameV1(apply),
			new Date().toISOString(),
		);
		artifacts = [currentApply, originalSelection];
		await expect(check(apply)).resolves.toBe(true);
		artifacts = [currentApply];
		await expect(check(apply)).resolves.toBe(false);
		artifacts = [
			currentApply,
			nativeArtifact(
				await ordinaryReadbackPlanNameV1(scope),
				new Date().toISOString(),
			),
		];
		await expect(check(apply)).resolves.toBe(false);
	},
);

it("authorizes the fixed rollback scope only for its approved native Apply and exact Plan", async () => {
	const repo = { id: 1316991471 };
	const scope = {
		purpose: "network-mounts",
		command: "rollback",
		direction: "rollback",
		dispatchSha: "a".repeat(40),
		executorTree: "b".repeat(40),
		deploymentCommit: "c".repeat(40),
		run: "4001",
		attempt: "1",
		phase: "apply",
		registration: "e1f00aba-2aaa-4111-8111-4b786fb50e39",
		target: {
			namespace: "agent-infra",
			release: "agent-infra",
			namespaceUid: "e1f00aba-2aaa-4111-8111-4b786fb50e39",
			revision: 12,
			manifestRevision: 10,
			sourceSha: "d".repeat(40),
		},
		history: { revision: 13, sha256: "e".repeat(64) },
		recovery: { revision: 9, sha256: "a".repeat(64) },
		liveManifestSha256: "b".repeat(64),
		inventorySha256: "c".repeat(64),
		workerSetSha256: "d".repeat(64),
	} as const;
	const time = (millisecondsAgo: number) =>
		new Date(Date.now() - millisecondsAgo).toISOString();
	const jobs = [
		{
			id: 1,
			name: "Plan",
			status: "completed",
			conclusion: "success",
			started_at: time(30_000),
			completed_at: time(25_000),
		},
		{
			id: 2,
			name: "Approve",
			status: "completed",
			conclusion: "success",
			started_at: time(24_000),
			completed_at: time(23_000),
		},
		{
			id: 3,
			name: "Apply",
			status: "in_progress",
			conclusion: null,
			started_at: time(22_000),
			completed_at: null,
		},
	].map((job) => ({
		...job,
		run_id: 4001,
		run_attempt: 1,
		head_sha: scope.dispatchSha,
	}));
	const artifact = (name: string, createdAt: string) => ({
		name,
		created_at: createdAt,
		expired: false,
		size_in_bytes: 234,
		digest: `sha256:${"1".repeat(64)}`,
		workflow_run: {
			id: 4001,
			head_sha: scope.dispatchSha,
			head_branch: "main",
			repository_id: repo.id,
			head_repository_id: repo.id,
		},
	});
	const plan = artifact(await ordinaryReadbackPlanNameV1(scope), time(28_000));
	const processesSha256 = "f".repeat(64);
	const processPlan = artifact(
		(await networkMountsPlanProcessPrefixV1(scope)) + processesSha256,
		time(27_000),
	);
	let registration = artifact(
		await ordinaryReadbackScopeNameV1(scope),
		time(5_000),
	);
	let command = "rollback";
	const read = vi.fn<typeof fetch>(async (input) => {
		const resource = new URL(String(input)).pathname.split("/agent-infra/")[1];
		if (resource === "actions/runs/4001/attempts/1") {
			return Response.json({
				id: 4001,
				run_attempt: 1,
				head_sha: scope.dispatchSha,
				head_branch: "main",
				path: ".github/workflows/deploy-production.yml",
				repository: repo,
				head_repository: repo,
				status: "in_progress",
				event: "workflow_dispatch",
				display_title: `workflow_dispatch | deploy-production | ${command}`,
			});
		}
		if (resource === "actions/runs/4001/attempts/1/jobs")
			return Response.json({ total_count: jobs.length, jobs });
		if (resource === "actions/runs/4001/artifacts")
			return Response.json({
				total_count: 3,
				artifacts: [plan, processPlan, registration],
			});
		throw new Error("unexpected URL");
	});
	const check = (
		request: Parameters<typeof verifyOrdinaryNativeBinding>[0] = scope,
	) =>
		verifyOrdinaryNativeBinding(request, "3", AbortSignal.timeout(3_000), read);
	await expect(check()).resolves.toEqual({ processesSha256 });
	jobs[1]!.conclusion = "failure";
	await expect(check()).resolves.toBe(false);
	jobs[1]!.conclusion = "success";
	command = "deploy";
	await expect(check()).resolves.toBe(false);
	command = "rollback";
	const anotherTarget = {
		...scope,
		recovery: { ...scope.recovery, revision: 8 },
	};
	registration = artifact(
		await ordinaryReadbackScopeNameV1(anotherTarget),
		time(5_000),
	);
	await expect(check(anotherTarget)).resolves.toBe(false);
});
