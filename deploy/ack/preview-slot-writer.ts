import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { previewSource } from "./preview-status.ts";

type Execute = (tool: string, args: string[], input?: string) => string;

function execute(tool: string, args: string[], input?: string): string {
	const result = spawnSync(tool, args, { input, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 60_000 });
	if (result.status !== 0) throw new Error("PREVIEW_STATE_UNAVAILABLE");
	return result.stdout;
}

// Called by the private p1 deploy entry using the guarded namespace and trusted main checkout.
export function updateSlot(phase: string, namespace: string, release: string, env: NodeJS.ProcessEnv, run: Execute = execute, expectedVersion?: string) {
	if (namespace !== "agent-infra-preview-p1" || !/^[a-z0-9][a-z0-9-]*$/u.test(release) || !env.AGENT_INFRA_KUBECONFIG)
		throw new Error("PREVIEW_TARGET_INVALID");
	if (phase === "values") {
		const { source } = JSON.parse(readFileSync(env.AGENT_INFRA_RELEASE_FILE ?? "", "utf8"));
		if (source?.repository !== "AgoraIO-Extensions/agent-infra") throw new Error("PREVIEW_SOURCE_INVALID");
		return { previewSlot: previewSource(source.branch, source.sha) };
	}
	const client = (tool: string, args: string[], input?: string) => run(tool, ["--kubeconfig", env.AGENT_INFRA_KUBECONFIG!, ...args], input);
	const target = ["secret", "preview-slot-status", "-n", namespace];
	const versionOutput = ["-o", "jsonpath={.metadata.resourceVersion}"];
	const patch = (stringData: Record<string, string>, version?: string) => client("kubectl",
		["patch", ...target, "--type=merge", "--patch-file", "/dev/stdin", ...versionOutput],
		JSON.stringify({ ...(version && {metadata:{resourceVersion:version}}), data: null, stringData })).trim();
	if (phase === "changing") return patch({state:"changing"});
	if (phase !== "reconcile") throw new Error("PREVIEW_PHASE_INVALID");
	try {
		const version = expectedVersion ?? client("kubectl", ["get", ...target, ...versionOutput]).trim();
		if (!version) throw new Error();
		const history: {revision: number; status: string}[] = JSON.parse(client("helm", ["history", release, "-n", namespace, "--max", "10", "-o", "json"]));
		const deployed = history.filter(row => row.status === "deployed");
		if (deployed.length !== 1 || history.some(row => row.status.startsWith("pending-") || row.status === "uninstalling")) throw new Error();
		const revision = deployed[0]!.revision;
		if (!Number.isSafeInteger(revision) || revision < 1) throw new Error();
		const values = JSON.parse(client("helm", ["get", "values", release, "-n", namespace, "--revision", String(revision), "-o", "json"]));
		if (values?.bootstrap?.databaseOnly === true) throw new Error();
		const source = previewSource(values.previewSlot?.branch, values.previewSlot?.sourceSha);
		patch({state:"deployed", ...source, revision:String(revision)}, version);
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
