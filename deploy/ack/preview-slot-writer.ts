import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { previewRun, previewSource } from "./preview-status.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const workflow = ".github/workflows/deploy-preview.yml";
type Execute = (tool: string, args: string[]) => string;

function execute(tool: string, args: string[]): string {
	const result = spawnSync(tool, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 60_000 });
	if (result.status !== 0) throw new Error("PREVIEW_STATE_UNAVAILABLE");
	return result.stdout;
}

function hostedWriter(env: NodeJS.ProcessEnv) {
	if (env.GITHUB_WORKFLOW_REF !== repository + "/" + workflow + "@refs/heads/main" ||
		env.GITHUB_REPOSITORY !== repository || env.GITHUB_REF !== "refs/heads/main" ||
		env.GITHUB_REF_PROTECTED !== "true" || env.GITHUB_EVENT_NAME !== "workflow_dispatch")
		throw new Error("PREVIEW_WRITER_UNTRUSTED");
	return previewRun(env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT);
}

function completedAttempt(runId: string, attempt: string, run: Execute): boolean {
	const current = JSON.parse(run("gh", ["api", "--hostname", "github.com", "repos/" + repository + "/actions/runs/" + runId + "/attempts/" + attempt]));
	return current.status === "completed" && String(current.id) === runId && String(current.run_attempt) === attempt &&
		current.repository?.full_name === repository && current.head_repository?.full_name === repository &&
		[workflow, workflow + "@main", workflow + "@refs/heads/main"].includes(current.path) &&
		current.event === "workflow_dispatch" && current.head_branch === "main";
}

// Called only by the private p1 deploy entry with the guarded namespace and trusted main checkout.
export function updateSlot(phase: string, namespace: string, release: string, env: NodeJS.ProcessEnv, run: Execute = execute, expectedVersion?: string) {
	if (namespace !== "agent-infra-preview-p1" || !/^[a-z0-9][a-z0-9-]*$/u.test(release) || !env.AGENT_INFRA_KUBECONFIG)
		throw new Error("PREVIEW_TARGET_INVALID");
	const writer = hostedWriter(env);
	if (phase === "values") {
		const { source } = JSON.parse(readFileSync(env.AGENT_INFRA_RELEASE_FILE ?? "", "utf8"));
		const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8"));
		if (source?.repository !== repository || source.branch !== inputs?.branch || source.sha !== inputs?.source_sha)
			throw new Error("PREVIEW_SOURCE_INVALID");
		return { previewSlot: { ...previewSource(source.branch, source.sha), ...writer } };
	}
	if (!["changing", "destroying", "reconcile"].includes(phase)) throw new Error("PREVIEW_PHASE_INVALID");
	const client = (tool: string, args: string[]) => run(tool, ["--kubeconfig", env.AGENT_INFRA_KUBECONFIG!, ...args]);
	const target = ["secret", "preview-slot-status", "-n", namespace];
	try {
		const marker = JSON.parse(client("kubectl", ["get", ...target, "-o", "json"]));
		const version = marker.metadata?.resourceVersion;
		const uid = marker.metadata?.uid;
		if (!version || !uid || marker.metadata.name !== "preview-slot-status" || marker.metadata.namespace !== namespace) throw new Error();
		// Read the namespace after the marker. A later recreation cannot match this marker's UID and resourceVersion.
		const namespaceUid = client("kubectl", ["get", "namespace", namespace, "-o", "jsonpath={.metadata.uid}"]).trim();
		if (!namespaceUid || namespaceUid !== env.AGENT_INFRA_PREVIEW_NAMESPACE_UID) throw new Error();
		const field = (key: string) => Buffer.from(marker.data?.[key] ?? "", "base64").toString("utf8");
		const state = field("state");
		if (expectedVersion !== undefined) {
			if (phase !== "reconcile" || state !== "changing" || version !== expectedVersion ||
				field("runId") !== writer.runId || field("attempt") !== writer.attempt) throw new Error();
		} else if (state === "changing") {
			// A crash can leave the marker changing while Helm still reports the previous successful revision.
			// Only a terminal GitHub attempt establishes that its writer has stopped.
			const previous = previewRun(field("runId"), field("attempt"));
			if (!completedAttempt(previous.runId, previous.attempt, run)) throw new Error();
		} else if (state !== "initializing" && state !== "deployed") {
			throw new Error();
		}
		function patch(stringData: Record<string, string>) {
			const dir = mkdtempSync(join(tmpdir(), "preview-slot-patch-"));
			try {
				const path = join(dir, "patch.json");
				writeFileSync(path, JSON.stringify({ metadata: { uid, resourceVersion: version }, data: null, stringData }), { mode: 0o600 });
				return client("kubectl", ["patch", ...target, "--type=merge", "--patch-file", path, "-o", "jsonpath={.metadata.resourceVersion}"]).trim();
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
		if (phase === "changing") return patch({ state: "changing", ...writer });
		if (phase === "destroying") {
			const fresh = state === "initializing" || field("freshDestroy") === "true";
			return patch({ state: "changing", ...writer, freshDestroy: String(fresh) });
		}

		const history: {revision: number; status: string}[] = JSON.parse(client("helm", ["history", release, "-n", namespace, "--max", "10", "-o", "json"]));
		const deployed = history.filter(row => row.status === "deployed");
		if (deployed.length !== 1 || history.some(row => row.status.startsWith("pending-") || row.status === "uninstalling")) throw new Error();
		const revision = deployed[0]!.revision;
		// A timed-out Helm rollback can leave newer workloads behind even when an older revision still says deployed.
		if (!Number.isSafeInteger(revision) || revision < 1 ||
			history.some(row => !Number.isSafeInteger(row.revision) || row.revision > revision)) throw new Error();
		const values = JSON.parse(client("helm", ["get", "values", release, "-n", namespace, "--revision", String(revision), "-o", "json"]));
		if (values?.bootstrap?.databaseOnly === true) throw new Error();
		const origin = values.previewSlot;
		const source = previewSource(origin?.branch, origin?.sourceSha);
		patch({ state: "deployed", ...source, ...previewRun(origin.runId, origin.attempt), revision: String(revision) });
	} catch {
		throw new Error("PREVIEW_STATE_UNAVAILABLE");
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const [phase = "", namespace = "", release = "", version] = process.argv.slice(2);
		const result = updateSlot(phase, namespace, release, process.env, execute, version);
		if (result !== undefined) process.stdout.write(typeof result === "string" ? result : JSON.stringify(result));
	} catch {
		console.error("PREVIEW_STATE_UNAVAILABLE");
		process.exitCode = 1;
	}
}
