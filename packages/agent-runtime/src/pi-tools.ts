import { createHash } from "node:crypto";

/** Names shipped by the pinned Pi release; shell is replaced by our launcher. */
export const piWorkspaceToolNames: readonly string[] = Object.freeze([
	"read",
	"write",
	"edit",
	"find",
	"grep",
	"ls",
	"sandbox_bash",
	"powershell",
]);

const piToolIds: Readonly<Record<string, string>> = Object.freeze({
	read: "Read",
	write: "Edit",
	edit: "Edit",
	find: "Find",
	grep: "Grep",
	ls: "List",
	sandbox_bash: "Bash",
});

const nativeToolName = /^[A-Za-z][A-Za-z0-9_.:-]{0,119}$/;

/** Preserve native identities while keeping malformed event names unavailable. */
export function piToolId(toolName: unknown) {
	if (typeof toolName !== "string" || !nativeToolName.test(toolName))
		return "unavailable";
	return Object.hasOwn(piToolIds, toolName)
		? (piToolIds[toolName] as string)
		: toolName;
}
export const piDeploymentFiles = "/opt/agent/deployment-view/published/files";
export const piPublishedSkillsPrefix = `${piDeploymentFiles}/.agents/skills/`;
export const piSettledEntryType = "agent-infra-turn-settled-v1";
export const piProjectReadTitle = "agent-infra-published-skill-read";

/** Match Pi's optional @ and current-directory components while preserving the published filename. */
export function piPublishedReadPath(input: unknown): string | undefined {
	if (typeof input !== "string") return;
	const path = input.replace(/^@/, "").replace(/\/\.(?=\/)/g, "");
	return path.startsWith(piPublishedSkillsPrefix) ? path : undefined;
}

/** Correlate this native Read across the private Companion bridge without forwarding its raw ID. */
export function piReadCallDigest(callId: string) {
	return createHash("sha256").update(callId).digest("hex");
}
