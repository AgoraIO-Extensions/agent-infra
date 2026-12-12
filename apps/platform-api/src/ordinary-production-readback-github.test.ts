import {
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
