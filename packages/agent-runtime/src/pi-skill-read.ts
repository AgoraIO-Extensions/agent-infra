import {
	createReadToolDefinition,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

import { piWorkspaceReadOperations } from "./pi-policy.js";
import { piPublishedSkillsPrefix, piReadCallDigest } from "./pi-tools.js";

/** Ordinary files stay in this Sandbox. Published Skills use the protected Host reader. */
export default function piSkillRead(pi: ExtensionAPI) {
	const endpoint = process.env.AGENT_INFRA_PI_SKILL_READER;
	const token = process.env.AGENT_INFRA_PI_MODEL_TOKEN;
	const workspace = process.env.AGENT_INFRA_PI_WORKSPACE;
	const workspaceRead = process.env.AGENT_INFRA_PI_WORKSPACE_READ === "true";
	if (!workspace || (!workspaceRead && !endpoint))
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	const local = workspaceRead
		? piWorkspaceReadOperations(workspace)
		: undefined;
	if (!endpoint && local) {
		pi.registerTool(createReadToolDefinition(workspace, { operations: local }));
		return;
	}
	if (
		!token ||
		!endpoint ||
		!/^http:\/\/127\.0\.0\.1:\d+\/pi\/skill-read$/.test(endpoint)
	)
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	const tool = createReadToolDefinition(workspace);
	pi.registerTool({
		...tool,
		execute(id, input, signal, update, context) {
			const read = createReadToolDefinition(workspace, {
				operations: {
					access: async (path) => {
						if (local && !path.startsWith(piPublishedSkillsPrefix))
							await local.access(path);
					},
					async readFile(path) {
						if (local && !path.startsWith(piPublishedSkillsPrefix))
							return local.readFile(path);
						const response = await fetch(endpoint, {
							method: "POST",
							headers: {
								"x-api-key": token,
								"x-agent-infra-pi-read-call": piReadCallDigest(id),
							},
							body: path,
							redirect: "error",
							signal: signal
								? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
								: AbortSignal.timeout(10_000),
						});
						if (!response.ok)
							throw new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");
						return Buffer.from(await response.arrayBuffer());
					},
				},
			});
			return read.execute(id, input, signal, update, context);
		},
	});
}
