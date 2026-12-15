import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deploymentRepositoryHistory } from "./deployment-repository-history.ts";

const sha = /^[0-9a-f]{40}$/u;

// Called by the deployment repository's approval gate after rendering and before writing.
// The checkout stays at the Plan commit. Never trust a replacement origin or print a Git diagnostic.
function confirmInputs(env: NodeJS.ProcessEnv): string | undefined {
	const planned = env.PLANNED_HELM_COMMIT ?? "";
	const identity = env.PRODUCTION_DEPLOY_IDENTITY || "direct-oidc";
	if (env.GITHUB_REPOSITORY !== "AgoraIO-Extensions/agent-infra" || env.GITHUB_REF !== "refs/heads/main" ||
		env.GITHUB_REF_PROTECTED !== "true" || !sha.test(env.GITHUB_SHA ?? "") || env.GITHUB_SHA !== env.PLANNED_EXECUTOR_SHA ||
		env.AGENT_INFRA_PRODUCTION_PHASE !== "apply" || env.DEPLOY_COMMAND !== "deploy" ||
		!["direct-oidc", "service-account"].includes(identity) || env.PLANNED_DEPLOY_IDENTITY !== identity ||
		env.AGENT_INFRA_PRODUCTION_IDENTITY !== identity)
		return "DEPLOY_IDENTITY_CHANGED";
	const git = (dir: string, args: string[]) => {
		const result = spawnSync("git", ["-C", dir, ...args], {
			encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.status !== 0 || result.error) throw new Error();
		return result.stdout.trimEnd();
	};
	const root = process.cwd();
	if (!sha.test(planned) || (env.DEPLOY_HELM_COMMIT && env.DEPLOY_HELM_COMMIT !== planned) ||
		git(root, ["rev-parse", "HEAD"]) !== planned) return "DEPLOY_GATE_MAIN_CHANGED";
	const remote = git(root, ["remote", "get-url", "origin"]);
	if (!remote || createHash("sha256").update(remote).digest("hex") !== env.AGENT_INFRA_HELM_REMOTE_SHA256)
		return "DEPLOY_HELM_MAIN_UNREADABLE";
	const tip = git(root, ["ls-remote", "--exit-code", remote, "refs/heads/main"]);
	if (tip === planned + "\trefs/heads/main") return;
	if (!/^[a-f0-9]{40}\trefs\/heads\/main$/u.test(tip)) return "DEPLOY_HELM_MAIN_UNREADABLE";

	const dir = mkdtempSync(join(tmpdir(), "helm-history-"));
	try {
		const history = deploymentRepositoryHistory(args => {
			const result = spawnSync("git", ["-C", dir, ...args], {
				encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
			});
			return { status: result.error ? null : result.status, stdout: result.stdout ?? "" };
		}, remote);
		const drift = history.changes(planned, "main", "prod");
		if (!drift) return "DEPLOY_HELM_COMMIT_NOT_MAIN";
		if (drift.changed) return "DEPLOY_HELM_MAIN_MOVED";
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	let error;
	try {
		error = confirmInputs(process.env);
	} catch {
		error = "DEPLOY_HELM_MAIN_UNREADABLE";
	}
	if (error) {
		console.error(error);
		process.exitCode = 2;
	}
}
