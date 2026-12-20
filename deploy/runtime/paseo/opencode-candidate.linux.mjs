import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createRootLogger } from "/opt/paseo/node_modules/@getpaseo/server/dist/server/server/exports.js";
import { privateDaemonConfig } from "/opt/paseo/config.mjs";
import { openCodeCandidate } from "/opt/paseo/stdio/opencode-candidate.mjs";

test("reads the original OpenCode provider directory through its protected owned listener", {
	timeout: 45_000,
}, async () => {
	assert.equal(process.execPath, "/opt/paseo/bin/node");
	const root = await mkdtemp("/run/paseo-stdio/opencode-");
	const workspace = join(root, "workspace");
	const home = join(root, "home");
	const cache = join(root, "cache");
	const data = join(root, "data");
	const state = join(root, "state");
	const tmp = join(root, "tmp");
	const skillRoot = "/opt/agent-infra-paseo-skills/connection-result";
	const approved = { name: "connection-result", entryPath: join(skillRoot, "SKILL.md") };
	let retire;
	try {
		await Promise.all([workspace, home, cache, data, state, tmp].map((path) => mkdir(path)));
		const duplicate = join(workspace, ".agents", "skills", approved.name);
		await mkdir(duplicate, { recursive: true });
		await writeFile(join(duplicate, "SKILL.md"), "---\nname: connection-result\ndescription: synthetic workspace duplicate\n---\n");
		const config = privateDaemonConfig({
			home,
			socketPath: join(root, "paseo.sock"),
			passwordHash: "test-hash",
			provider: "opencode",
			stdioCandidate: true,
			command: ["/opt/opencode/bin/opencode", "--pure"],
			env: {
				HOME: home,
				TMPDIR: tmp,
				XDG_CONFIG_HOME: "/opt/paseo/opencode-config",
				XDG_CACHE_HOME: cache,
				XDG_DATA_HOME: data,
				XDG_STATE_HOME: state,
				OPENCODE_DISABLE_PROJECT_CONFIG: "true",
				OPENCODE_DISABLE_MODELS_FETCH: "true",
				OPENCODE_DISABLE_AUTOUPDATE: "true",
				OPENCODE_DISABLE_PRUNE: "true",
				OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
				OPENCODE_DISABLE_EXTERNAL_SKILLS: "true",
				OPENCODE_DISABLE_LSP_DOWNLOAD: "true",
				OPENCODE_CONFIG_CONTENT: JSON.stringify({
					skills: { paths: [skillRoot] },
					command: { "stdio-image-probe": { template: "Unused test fixture" } },
				}),
			},
		});
		const logger = createRootLogger({ log: { level: "silent" } }, { paseoHome: home, file: false });
		({ retire } = await openCodeCandidate(config, workspace, logger, approved, () => {}));
		const provider = config.agentClients.opencode;
		assert.equal(provider.provider, "opencode");
		assert.equal((await provider.client()).constructor.name, "OpenCodeAgentClient");
		const request = { provider: "opencode", cwd: workspace };
		const commands = await provider.listCommands(request);
		// The built-in client can return its default commands without native directory data.
		assert.deepEqual(commands.filter(({ name }) => name === "stdio-image-probe").map(({ kind }) => kind), ["command"]);
		assert.deepEqual(commands.filter(({ name }) => name === approved.name).map(({ kind }) => kind), ["skill"]);
		await assert.rejects(provider.listCommands({ ...request, cwd: root }), /RUNTIME_OPENCODE_CANDIDATE_UNAVAILABLE/);
	} finally {
		try {
			await retire?.();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}
});
