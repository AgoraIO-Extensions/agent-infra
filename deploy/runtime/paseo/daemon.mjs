import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
	createPaseoDaemon,
	createRootLogger,
	hashDaemonPassword,
} from "@getpaseo/server";
import { openCodeProvider, paseoVersion, privateDaemonConfig } from "./config.mjs";

// Closing the Host pipe also shuts down the daemon after an ungraceful Host exit.
delete process.env.AGENT_INFRA_PASEO_OWNER;
const lines = createInterface({ input: process.stdin });
const input = lines[Symbol.asyncIterator]();
const standby = process.argv[2] === "--claude-standby";
const codexCandidate = process.argv[2] === "--codex-stdio";
const piSkillCandidate = process.argv[2] === "--pi-skill-stdio";
const openCodeSkillCandidate = process.argv[2] === "--opencode-skill-stdio";
const claudeSkillWorkspace = "/opt/paseo/claude-skill-workspace";
const claudeSkillProject = "/opt/paseo/claude-fixed-skill";
async function assertProtectedProcess() {
	if (process.execArgv.length !== 1 || process.execArgv[0] !== "--disable-sigusr1")
		throw new Error();
	const { protectPaseoStdioProcess } = await import("./stdio/protection.mjs");
	protectPaseoStdioProcess();
}
let retireOpenCode;
try {
	if (codexCandidate || piSkillCandidate || openCodeSkillCandidate)
		await assertProtectedProcess();
	if (standby) process.stdout.write("AGENT_INFRA_PASEO_LOADED\n");
	const first = await input.next();
	if (first.done) throw new Error();
	const { password, ...binding } = JSON.parse(first.value);
	if (binding.pilotCodexSession && (binding.pilotCodexSession !== true || binding.stdioCandidate || binding.provider !== "codex"))
		throw new Error();
	if (binding.workspaceSummary && (!binding.pilotCodexSession || binding.workspaceSummary !== true)) throw new Error();
	if (codexCandidate !== ((binding.stdioCandidate === true || binding.pilotCodexSession === true) && binding.provider === "codex"))
		throw new Error();
	const claudeSkillCandidate = standby && binding.provider === "claude" && binding.fixedSkill !== undefined;
	if (claudeSkillCandidate) {
		if (binding.workspace !== claudeSkillWorkspace) throw new Error();
		await assertProtectedProcess();
	}
	if ((piSkillCandidate || openCodeSkillCandidate || claudeSkillCandidate) !== (binding.fixedSkill !== undefined) ||
		(binding.fixedSkill !== undefined && (binding.stdioCandidate !== true ||
			binding.provider !== (piSkillCandidate ? "pi" : claudeSkillCandidate ? "claude" : "opencode") ||
			binding.fixedSkill?.name !== (piSkillCandidate ? "skill:connection-result" : "connection-result") ||
			binding.fixedSkill.entryPath !== "/opt/agent-infra-paseo-skills/connection-result/SKILL.md")))
		throw new Error();
	if (binding.stdioCandidate === true || binding.pilotCodexSession === true) {
		const installed = JSON.parse(await readFile(
			new URL("./node_modules/@getpaseo/server/package.json", import.meta.url),
			"utf8",
		));
		if (installed.version !== paseoVersion) throw new Error();
	}
	if (standby) {
		if (binding.provider !== "claude") throw new Error();
		process.chdir(binding.home);
		process.env.HOME = process.env.PASEO_HOME = binding.home;
		process.env.TMPDIR = join(dirname(binding.home), "tmp");
	}
	const config = privateDaemonConfig({
		...binding,
		passwordHash: hashDaemonPassword(password),
	});
	const logger = createRootLogger(
		{ log: { level: "silent" } },
		{ paseoHome: binding.home, file: false },
	);
	const publish = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
	let openCodeSkill;
	if (binding.provider === "opencode") {
		const { openCodeCandidate } = await import("./stdio/opencode-candidate.mjs");
		({ retire: retireOpenCode, skill: openCodeSkill } = await openCodeCandidate(
			config, binding.workspace, logger, binding.fixedSkill, publish));
	}
	const observer = codexCandidate && await import("./stdio/codex-candidate.mjs").then(
		({ installCodexCandidate }) => installCodexCandidate(config, logger, (event) => {
			process.stdout.write(`${JSON.stringify(event)}\n`);
		}, binding.workspace, binding.pilotCodexSession ? (binding.workspaceSummary ? "workspace-summary" : "none") : undefined),
	);
	const piSkill = piSkillCandidate && await import("./stdio/pi-native-skill.mjs").then(
		({ installPiCandidate }) => installPiCandidate(config, binding.fixedSkill, logger, publish),
	);
	const claudeSkill = claudeSkillCandidate && await import("./stdio/claude-native-skill.mjs").then(
		({ installClaudeFixedSkill }) => installClaudeFixedSkill(config, binding.workspace, claudeSkillProject, binding.fixedSkill.name, logger, publish),
	);
	const daemon = await createPaseoDaemon(config, logger, {
		lazyTerminalWorker: true,
		// Paseo 0.17.4 loads built-ins even with pluginsEnabled disabled. The
		// OpenCode sandbox gets its sole provider from the Generic ACP override.
		...(binding.stdioCandidate === true || binding.pilotCodexSession === true || binding.provider === openCodeProvider
			? { builtinPlugins: { ids: new Set(), async load() {} } }
			: {}),
	});
	await daemon.start();
	process.stdout.write("AGENT_INFRA_PASEO_READY\n");
	const fixedSkillObserver = piSkill || openCodeSkill || claudeSkill;
	if (observer || fixedSkillObserver) {
		for await (const line of { [Symbol.asyncIterator]: () => input }) {
			if (line.length > 512) throw new Error();
			const command = JSON.parse(line);
			if (observer && command.type === "arm" && typeof command.token === "string" &&
				typeof command.thread === "string" && (command.skill === undefined || (
					command.skill && Object.keys(command.skill).length === 3 &&
					typeof command.skill.name === "string" && typeof command.skill.path === "string" &&
					typeof command.skill.parameter === "string"
				))) observer.arm(command);
			else if (observer && command.type === "watch-skill-directory" && typeof command.token === "string" &&
				typeof command.thread === "string" && command.source && Object.keys(command.source).length === 2 &&
				typeof command.source.name === "string" && typeof command.source.path === "string")
				observer.watch(command);
			else if (observer && command.type === "disarm" && typeof command.token === "string")
				observer.disarm(command.token);
			else if (fixedSkillObserver && command.type === `arm-${binding.provider}-skill` && typeof command.token === "string" &&
				typeof command.nativeSessionId === "string" && typeof command.parameter === "string" &&
				Number.isSafeInteger(command.expiresAt)) fixedSkillObserver.arm(command);
			else if (fixedSkillObserver && command.type === `disarm-${binding.provider}-skill` && typeof command.token === "string")
				fixedSkillObserver.disarm(command.token);
			else throw new Error();
		}
	} else await input.next();
	await daemon.stop({ keepTerminals: false });
	await retireOpenCode?.();
	process.exit(0);
} catch {
	await retireOpenCode?.().catch(() => {});
	process.exit(1);
}
