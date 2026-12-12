import { expect, it, vi } from "vitest";
import { verifyOrdinaryNativeBinding } from "./ordinary-production-readback-github.js";

it("binds the requested candidate to the native running production job and published source", async () => {
	const dispatchSha = "a".repeat(40);
	const selected = "b".repeat(40);
	const scope = {
		run: "4001",
		attempt: "1",
		phase: "plan" as const,
		purpose: "gate" as const,
		dispatchSha,
		target: { sourceSha: "c".repeat(40) },
		candidate: { version: "v1.2.3", sourceSha: selected },
	};
	const repo = { id: 1316991471 };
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
			case "actions/jobs/8002":
				return Response.json({
					id: 8002,
					run_id: 4001,
					run_attempt: 1,
					head_sha: dispatchSha,
					status: "in_progress",
					name: "Plan",
				});
			case "git/ref/tags/v1.2.3":
				return Response.json({
					ref: "refs/tags/v1.2.3",
					object: { type: "commit", sha: selected },
				});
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
	const check = (binding: typeof scope, job = "8002") =>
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
			candidate: { ...scope.candidate, sourceSha: "d".repeat(40) },
		}),
	).resolves.toBe(false);
	await expect(check(scope, "8003")).resolves.toBe(false);
});
