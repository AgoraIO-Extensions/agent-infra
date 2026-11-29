import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, type ReadStream } from "node:fs";
import { lstat, open, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { Skill } from "@earendil-works/pi-coding-agent";
import type { RuntimeExternalActionAuthorizer } from "./driver.js";
import { RuntimeHostError } from "./errors.js";
import { piDeploymentFiles } from "./pi-tools.js";
import { openPublishedSkillReferences } from "./published-deployment-skills.js";
import type { NativeSessionOptions } from "./session-runtime-driver.js";
import type { RuntimeFilesystemSkillDirectoryV1 } from "./skill-hub-directory.js";

export { piDeploymentFiles };
// Pi skips hidden directories and node_modules. Only a single filesystem component may enter argv.
export const piSkillFolderName = /^(?!\.|node_modules$)[^/\\\p{Cc}]+$/u;
const unavailable = () => new Error("RUNTIME_SKILL_DIRECTORY_UNAVAILABLE");
const denied = () => new Error("RUNTIME_AUTHORIZATION_DENIED");
async function fileDigest(stream: ReadStream) {
	const hash = createHash("sha256");
	for await (const chunk of stream) hash.update(chunk);
	return hash.digest("hex");
}

/** Both processes see the same Worker-verified, read-only Sandbox subPath. */
export async function openPiDeploymentSkills({
	scope,
	execution,
	hub,
	root = piDeploymentFiles,
	projected = false,
}: {
	scope: string;
	execution: NonNullable<NativeSessionOptions["connectionReference"]>;
	hub?: RuntimeFilesystemSkillDirectoryV1;
	root?: string;
	projected?: boolean;
}) {
	if (scope !== `${execution.agentId}:${execution.conversationId}`)
		throw denied();
	const skillsRoot = join(root, ".agents", "skills");
	const folders = await readdir(skillsRoot, { withFileTypes: true }).catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw unavailable();
		},
	);
	const entries = new Map<
		string,
		{ readonly skill: Skill; readonly sha256: string }
	>();
	let viewDigest: string | undefined;
	const receipt = projected
		? join(root, ".agents", "sha256")
		: join(dirname(root), "sha256");
	const permittedLinks = projected ? 2 : 1;
	const conflicts = new Set<string>();
	const names = new Set<string>();
	const reserved = new Set(hub?.findSkills().map((skill) => skill.name));
	const assertUnambiguous = (name?: string) => {
		const currentHub = projected
			? (hub?.findSkills().map((skill) => skill.name) ?? [])
			: [];
		if (
			name === undefined
				? [...reserved].some((name) => conflicts.has(name)) ||
					currentHub.some((name) => names.has(name))
				: conflicts.has(name) || (names.has(name) && currentHub.includes(name))
		)
			throw new RuntimeHostError(
				"RUNTIME_SKILL_SOURCE_CONFLICT",
				"RUNTIME_SKILL_SOURCE_CONFLICT",
				409,
			);
	};
	if (folders.length) {
		if ((await realpath(skillsRoot)) !== skillsRoot) throw unavailable();
		viewDigest = await readFile(receipt, "utf8");
		if (!/^[a-f0-9]{64}$/.test(viewDigest)) throw unavailable();
		const { loadSkills } = await import("@earendil-works/pi-coding-agent");
		for (const folder of folders.sort((a, b) => a.name.localeCompare(b.name))) {
			if (!folder.isDirectory() || !piSkillFolderName.test(folder.name))
				continue;
			const entry = join(skillsRoot, folder.name, "SKILL.md");
			const stat = await lstat(entry).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return undefined;
				throw unavailable();
			});
			if (!stat?.isFile()) continue;
			if (stat.nlink > permittedLinks || (await realpath(entry)) !== entry)
				throw unavailable();
			const { skills } = loadSkills({
				cwd: root,
				agentDir: root,
				includeDefaults: false,
				skillPaths: [entry],
			});
			const skill = skills[0];
			if (!skill) continue;
			if (reserved.has(skill.name) || names.has(skill.name))
				conflicts.add(skill.name);
			names.add(skill.name);
			entries.set(folder.name, {
				skill,
				sha256: await fileDigest(createReadStream(entry)),
			});
		}
	}
	const visible = [...entries].filter(
		([, entry]) =>
			!entry.skill.disableModelInvocation && !conflicts.has(entry.skill.name),
	);
	const published = visible.map(([folder, entry]) => ({
		name: entry.skill.name,
		description: entry.skill.description,
		path: join(skillsRoot, folder, "SKILL.md"),
	}));
	const references = projected
		? await openPublishedSkillReferences(skillsRoot, viewDigest, "pi")
		: undefined;
	async function read(path: string) {
		if (
			!path.startsWith(skillsRoot + sep) ||
			path !== resolve(path) ||
			path.includes("\\") ||
			path.includes("\0")
		)
			throw denied();
		const [folder, ...resource] = path.slice(skillsRoot.length + 1).split(sep);
		const entry = entries.get(folder ?? "");
		if (!entry || entry.skill.disableModelInvocation || !resource.length)
			throw denied();
		assertUnambiguous(entry.skill.name);
		const digest =
			resource.length === 1 && resource[0] === "SKILL.md"
				? entry.sha256
				: references?.get(path)?.digest;
		if (projected && !digest) throw denied();
		if (
			(await readFile(receipt, "utf8")) !== viewDigest ||
			(await realpath(path)) !== path
		)
			throw denied();
		const file = await open(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const stat = await file.stat();
			if (!stat.isFile() || stat.nlink > permittedLinks) throw unavailable();

			if (
				digest &&
				(await fileDigest(
					file.createReadStream({ start: 0, autoClose: false }),
				)) !== digest
			)
				throw unavailable();
			return file.createReadStream({ start: 0 });
		} catch (error) {
			await file.close();
			throw error;
		}
	}
	return {
		folders: visible.map(([folder]) => folder),
		entries: published,
		entryForReference(path: string) {
			const reference = references?.get(path);
			return (
				reference &&
				published.find((entry) => entry.path === reference.entryPath)
			);
		},
		nativeSkills: visible.map(([, entry]) => entry.skill),
		conflictingNames: [...conflicts],
		assertUnambiguous,
		read,
		async verifyRead(path: string) {
			const reference = references?.get(path);
			if (reference)
				await (await read(reference.entryPath))[Symbol.asyncDispose]();
			// read checks the frozen digest on the opened file before returning its stream.
			await (await read(path))[Symbol.asyncDispose]();
		},
	};
}

/** Each chunk follows the original tool grant. Pi receives a complete response after the terminal fact. */
export function piSessionSkillReader(
	directory: Awaited<ReturnType<typeof openPiDeploymentSkills>>,
	session: Pick<
		NativeSessionOptions,
		"runtimeSessionRef" | "executionId" | "recordOperationFact" | "update"
	>,
	authorize: RuntimeExternalActionAuthorizer,
) {
	return async (path: string, send: (chunk: Buffer) => Promise<void>) => {
		const { executionId, recordOperationFact } = session;
		if (!executionId || !recordOperationFact) throw denied();
		const fact = {
			kind: "tool" as const,
			operationRef: randomUUID(),
			attemptRef: randomUUID(),
			toolId: "Read",
		};
		await recordOperationFact({ ...fact, phase: "intent" });

		let revalidate: () => void;
		let startedAt: string | undefined;
		try {
			const grant = await authorize({
				...fact,
				nativeSessionRef: session.runtimeSessionRef,
				executionId,
				runtimeOperationId: executionId,
			});
			if (!grant?.revalidate) throw denied();
			revalidate = grant.revalidate;
			revalidate();
			startedAt = new Date().toISOString();
			await recordOperationFact({
				...fact,
				phase: "started",
				startedAt,
			});
			grant.revalidate();
			for await (const chunk of await directory.read(path)) {
				grant.revalidate();
				await send(chunk);
			}
			grant.revalidate();
		} catch {
			await recordOperationFact({
				...fact,
				phase: "failed",
				...(startedAt === undefined ? {} : { startedAt }),
				finishedAt: new Date().toISOString(),
				failureCode: "operation_failed",
			});
			throw denied();
		}
		await recordOperationFact({
			...fact,
			phase: "completed",
			startedAt,
			finishedAt: new Date().toISOString(),
		});
		await session.update({
			type: "tool",
			payload: {
				toolCallId: fact.operationRef,
				name: "Read",
				phase: "completed",
			},
		});
		revalidate();
	};
}
