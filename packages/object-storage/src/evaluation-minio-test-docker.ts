import { execFile } from "node:child_process";
import { promisify } from "node:util";

type DockerCommand = (
	args: string[],
	env: NodeJS.ProcessEnv,
) => Promise<{ stdout: string }>;

const exec = promisify(execFile);
const invokeDocker: DockerCommand = (args, env) =>
	exec("docker", args, { env });

export async function bindEvaluationMinioTestDocker(
	env: NodeJS.ProcessEnv = process.env,
	invoke: DockerCommand = invokeDocker,
) {
	const source = { ...env };
	const context = source.PLATFORM_LOCAL_DOCKER_CONTEXT;
	if (
		!context ||
		!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(context) ||
		[
			"DOCKER_HOST",
			"DOCKER_CONTEXT",
			"DOCKER_TLS",
			"DOCKER_TLS_VERIFY",
			"DOCKER_CERT_PATH",
		].some((name) => source[name] !== undefined)
	)
		throw new Error(
			"Eval MinIO requires an explicitly declared local Docker context without ambient overrides",
		);

	const { stdout } = await invoke(
		["context", "inspect", "--format", "{{.Endpoints.docker.Host}}", context],
		source,
	);
	const endpoint = stdout.trim();
	if (!/^unix:\/\/\/\S+$/u.test(endpoint) || endpoint.includes("\0"))
		throw new Error(
			"Eval MinIO Docker context must resolve to a local Unix socket",
		);

	// Pin the inspected endpoint so a later context change cannot redirect a write.
	return (
		args: string[],
		credentials?: { MINIO_ROOT_USER: string; MINIO_ROOT_PASSWORD: string },
	) => invoke(["--host", endpoint, ...args], { ...source, ...credentials });
}
