import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const repository = "AgoraIO-Extensions/agent-infra";
const sha40 = /^[a-f0-9]{40}$/u;
const chartPath = "deploy/ack/chart";
const compatibleSql = "deploy/ack/operator/single-agent-release-compat.sql";
const untrusted = "P1_EXECUTOR_UNTRUSTED";
const chartMismatch = "P1_EXECUTOR_CHART_MISMATCH";
const checkoutMismatch = "P1_EXECUTOR_CHECKOUT_MISMATCH";

// App files read or executed by the p1 rollback and its checks.
export const previewRollbackSourceFiles = [
	"package.json",
	"deploy/ack/deploy-rollback.ts",
	"deploy/ack/deploy-rollback-preflight.ts",
	"deploy/ack/preview-single-agent-rollback.ts",
	"deploy/ack/single-agent-input.ts",
	"deploy/ack/production-evaluation-input.ts",
	"deploy/ack/single-agent-release-deploy.ts",
	"deploy/ack/database-initialization.ts",
	compatibleSql,
	"deploy/ack/preview-rollback-source.ts",
	"deploy/ack/preview-slot-writer.ts",
	"deploy/ack/preview-slot.ts",
	"deploy/ack/preview-candidate-adoption.ts",
	"deploy/ack/preview-input-guards.ts",
	"deploy/ack/preview-recovery-input.ts",
	"deploy/ack/preview-status.ts",
	"deploy/ack/preview-access.ts",
	"deploy/ack/github-oidc-credential.ts",
	"deploy/ack/template-publication-deploy.ts",
	"deploy/ack/template-publication-run.ts",
	"deploy/ack/publication-channel.ts",
	"deploy/ack/production-publication-resume.ts",
	"deploy/ack/production-publication-read.ts",
	"deploy/release/preview-artifact.ts",
	"packages/model-catalog/package.json",
	"packages/model-catalog/src/preview-candidate-adoption.ts",
	// The deployment gate imports this entry for p1 admission and runs it for ACS or file credentials.
	"deploy/ack/networkpolicy-enforcement.mjs",
	"deploy/ack/networkpolicy-evidence.ts",
	"deploy/ack/active-codex-trial.ts",
	"deploy/ack/configuration-binding-guard.ts",
	"deploy/ack/configuration-mount.ts",
	"deploy/ack/configuration-source-preflight.ts",
	"deploy/ack/file-storage-secret.ts",
	"deploy/ack/postgres-hba.ts",
	"deploy/ack/preview-agent-admission.ts",
	"deploy/ack/private-input.ts",
	"deploy/ack/worker-network-source.ts",
	"deploy/ack/worker-secret-references.ts",
	"packages/contracts/package.json",
	"packages/contracts/src/workload/public-network-ranges.ts",
	"packages/platform-core/package.json",
	"packages/platform-core/src/maintenance-network-evidence.ts",
	"packages/platform-core/src/workload-network-policy.ts",
	"packages/platform-core/src/workload-resource-configuration.ts",
] as const;

function regularBytes(path: string, limit = 8 * 1024 * 1024) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const entry = fstatSync(fd);
		assert(entry.isFile() && entry.size <= limit, checkoutMismatch);
		const bytes = Buffer.alloc(entry.size + 1);
		const length = readSync(fd, bytes, 0, bytes.length, 0);
		const current = lstatSync(path);
		assert(length === entry.size && current.isFile() && current.dev === entry.dev &&
			current.ino === entry.ino && current.size === entry.size && current.ctimeMs === entry.ctimeMs &&
			current.mtimeMs === entry.mtimeMs, checkoutMismatch);
		return bytes.subarray(0, length);
	} finally {
		closeSync(fd);
	}
}

function verifyTreeFiles(root: string, listing: string) {
	const chartFiles = new Set<string>();
	const tools = new Set<string>(previewRollbackSourceFiles);
	for (const line of listing.split("\0")) {
		if (!line) continue;
		const entry = /^(100(?:644|755)) blob ([a-f0-9]{40})\t([^\r\n]+)$/u.exec(line);
		assert(entry, checkoutMismatch);
		const [, , digest, name] = entry;
		assert(name!.startsWith(chartPath + "/") || tools.delete(name!), checkoutMismatch);
		if (name!.startsWith(chartPath + "/")) chartFiles.add(name!);
		const path = join(root, name!);
		assert(realpathSync(path) === path, checkoutMismatch);
		const bytes = regularBytes(path);
		const read = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
		assert(read === digest, checkoutMismatch);
	}
	assert(tools.size === 0 && chartFiles.has(chartPath + "/Chart.yaml"), checkoutMismatch);

	// Helm can consume any path under the chart. Ignored files elsewhere in the executor are still allowed.
	const inspect = (directory: string) => {
		for (const child of readdirSync(join(root, directory), { withFileTypes: true })) {
			const file = directory + "/" + child.name;
			if (child.isDirectory()) inspect(file);
			else assert(child.isFile() && chartFiles.delete(file), checkoutMismatch);
		}
	};
	inspect(chartPath);
	assert(chartFiles.size === 0, checkoutMismatch);
}

function inspectSource(requestedChart: string, env: NodeJS.ProcessEnv) {
	assert(env.GITHUB_REPOSITORY === repository && env.GITHUB_REF === "refs/heads/main" &&
		env.GITHUB_REF_PROTECTED === "true" && sha40.test(env.GITHUB_SHA ?? "") &&
		isAbsolute(env.GITHUB_WORKSPACE ?? ""), untrusted);
	const commit = env.GITHUB_SHA!;
	let root: string;
	try { root = realpathSync(env.GITHUB_WORKSPACE!); }
	catch { throw new Error(checkoutMismatch); }
	const chart = join(root, chartPath);
	try {
		assert(isAbsolute(requestedChart) && realpathSync(requestedChart) === chart, chartMismatch);
	} catch { throw new Error(chartMismatch); }

	const gitEnv = {
		...Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("GIT_"))),
		GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
	};
	const command = (...args: string[]) => {
		const result = spawnSync("git", ["--no-optional-locks", "--no-replace-objects", "--literal-pathspecs",
			"-c", "core.fsmonitor=false", "-C", root, ...args], {
			env: gitEnv, encoding: "utf8", timeout: 10_000, maxBuffer: 8 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
		assert(!result.error, checkoutMismatch);
		return result;
	};
	const git = (...args: string[]) => {
		const result = command(...args);
		assert(result.status === 0, checkoutMismatch);
		return result.stdout;
	};
	try {
		assert(git("rev-parse", "--show-toplevel").trim() === root, checkoutMismatch);
		const head = command("rev-parse", "--verify", "--quiet", "HEAD");
		let tree: string;
		if (head.status === 0) {
			assert(head.stdout.trim() === commit && git("status", "--porcelain", "--untracked-files=all") === "", checkoutMismatch);
			tree = commit;
		} else {
			// A checked-out commit cannot fall back to the archive receipt. The hosted archive has an unborn HEAD.
			assert(head.status === 1 && head.stdout === "" && git("symbolic-ref", "HEAD").startsWith("refs/heads/") &&
				git("for-each-ref") === "" && isAbsolute(env.RUNNER_TEMP ?? ""), checkoutMismatch);
			const headLog = resolve(root, git("rev-parse", "--git-path", "logs/HEAD").trim());
			assert(!lstatSync(headLog, { throwIfNoEntry: false }), checkoutMismatch);
			const receipt = join(realpathSync(env.RUNNER_TEMP!), "executor-commit.json");
			const metadata = JSON.parse(regularBytes(receipt, 1024 * 1024).toString("utf8"));
			assert(metadata?.sha === commit && typeof metadata.tree?.sha === "string" && sha40.test(metadata.tree.sha), checkoutMismatch);
			tree = metadata.tree.sha;
			assert(git("cat-file", "-t", tree).trim() === "tree", checkoutMismatch);
			git("diff", "--cached", "--quiet", "--no-ext-diff", tree, "--");
			git("diff", "--quiet", "--no-ext-diff", "--");
			assert(git("ls-files", "--others", "--exclude-standard", "-z") === "", checkoutMismatch);
		}
		verifyTreeFiles(root, git("ls-tree", "-r", "-z", "--full-tree", tree, "--", chartPath, ...previewRollbackSourceFiles));
		return { root, chart, tree, checkout: head.status === 0 };
	} catch {
		throw new Error(checkoutMismatch);
	}
}

/** Keep the chart and rollback helpers bound to the first verified dispatch tree. */
export function verifyPreviewRollbackSource(requestedChart: string, dispatch: NodeJS.ProcessEnv) {
	const env = { ...dispatch };
	const source = inspectSource(requestedChart, env);
	const confirm = () => {
		const current = inspectSource(source.chart, env);
		assert(current.root === source.root && current.checkout === source.checkout &&
			current.tree === source.tree, checkoutMismatch);
	};
	return {
		chart: source.chart,
		confirm,
		confirmSql(input: string) {
			confirm();
			try {
				assert(regularBytes(join(source.root, compatibleSql)).equals(Buffer.from(input)), checkoutMismatch);
			} catch { throw new Error(checkoutMismatch); }
		},
	};
}
