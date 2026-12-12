import { randomUUID } from "node:crypto";
import {
	closeSync,
	fstatSync,
	openSync,
	readSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

const keys = ["ACTIONS_RESULTS_URL", "ACTIONS_RUNTIME_TOKEN", "ACTIONS_RUNTIME_URL"] as const;
const artifactEnvironmentMaxBytes = 16_384;
const required = (env: NodeJS.ProcessEnv) => env.ACTIONS_RESULTS_URL && env.ACTIONS_RUNTIME_TOKEN;
const select = (env: NodeJS.ProcessEnv) =>
	Object.fromEntries(keys.map((key) => [key, env[key]]));

export function detachArtifactEnvironment(env: NodeJS.ProcessEnv) {
	const selected = select(env);
	for (const key of keys) delete env[key];
	return selected;
}

export function openArtifactEnvironment(work: string, env: NodeJS.ProcessEnv) {
	const path = join(work, `artifact-${randomUUID()}`);
	const body = JSON.stringify(select(env));
	if (!required(env) || Buffer.byteLength(body) > artifactEnvironmentMaxBytes)
		throw new Error("ORDINARY_READBACK_REGISTRATION_UNAVAILABLE");
	writeFileSync(path, body, { flag: "wx", mode: 0o600 });
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		rmSync(path);
		return fd;
	} catch (error) {
		if (fd !== undefined) closeSync(fd);
		throw error;
	}
}

export function readArtifactEnvironment() {
	const unavailable = () => new Error("ORDINARY_READBACK_REGISTRATION_UNAVAILABLE");
	try {
		const fd = 3;
		const info = fstatSync(fd);
		const { size, nlink, mode } = info;
		if (!info.isFile() || size < 1 || size > artifactEnvironmentMaxBytes || nlink !== 0 || (mode & 0o777) !== 0o600)
			throw unavailable();
		const body = Buffer.alloc(size);
		if (readSync(fd, body, 0, body.length, 0) !== size) throw unavailable();
		const env = select(JSON.parse(body.toString("utf8")));
		if (!required(env) || Object.values(env).some((value) => value !== undefined && typeof value !== "string"))
			throw unavailable();
		return env;
	} catch {
		throw unavailable();
	}
}
