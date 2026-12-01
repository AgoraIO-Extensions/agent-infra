import {
	createReadToolDefinition,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

import { piWorkspaceImageReadOperations } from "./pi-image-read.js";
import {
	createPiWorkspaceTools,
	piWorkspaceReadOperations,
} from "./pi-policy.js";
import { piPublishedSkillsPrefix, piReadCallDigest } from "./pi-tools.js";

/** Ordinary files stay in this Sandbox. Published Skills use the protected Host reader. */
export default function piSkillRead(pi: ExtensionAPI) {
	const endpoint = process.env.AGENT_INFRA_PI_SKILL_READER;
	const token = process.env.AGENT_INFRA_PI_MODEL_TOKEN;
	const workspace = process.env.AGENT_INFRA_PI_WORKSPACE;
	const workspaceRead = process.env.AGENT_INFRA_PI_WORKSPACE_READ === "true";
	if (!workspace || (!workspaceRead && !endpoint))
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	if (
		endpoint &&
		(!token || !/^http:\/\/127\.0\.0\.1:\d+\/pi\/skill-read$/.test(endpoint))
	)
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	const local = workspaceRead
		? piWorkspaceReadOperations(workspace)
		: undefined;
	pi.registerTool({
		...createReadToolDefinition(workspace),
		execute(id, input, signal, update, context) {
			const files = local && piWorkspaceImageReadOperations(local);
			const localFile = (path: string) =>
				!endpoint || !path.startsWith(piPublishedSkillsPrefix)
					? files
					: undefined;
			const read = createReadToolDefinition(workspace, {
				operations: {
					access: async (path) => {
						await localFile(path)?.access(path);
					},
					detectImageMimeType: (path) =>
						localFile(path)?.detectImageMimeType(path) ?? Promise.resolve(null),
					async readFile(path) {
						const file = localFile(path);
						if (file) return file.readFile(path);
						if (!endpoint || !token)
							throw new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");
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
	if (workspaceRead && process.env.AGENT_INFRA_PI_WORKSPACE_FILES === "true") {
		const { write, edit, ls, find, grep } = createPiWorkspaceTools(workspace);
		pi.registerTool(write);
		pi.registerTool(edit);
		pi.registerTool(ls);
		pi.registerTool(find);
		pi.registerTool(grep);
	}
}
