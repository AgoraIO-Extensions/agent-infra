import { expect, it, vi } from "vitest";
import { bindEvaluationMinioTestDocker } from "./evaluation-minio-test-docker.js";

const declared = { PLATFORM_LOCAL_DOCKER_CONTEXT: "fixture-minio" };

it.each([
	{ DOCKER_HOST: "ssh://fixture.invalid" },
	{ ...declared, DOCKER_HOST: "unix:///tmp/other.sock" },
	{ ...declared, DOCKER_CONTEXT: "other" },
])(
	"stops without invoking Docker when the context is missing or overridden",
	async (env) => {
		const invoke = vi.fn(async () => ({ stdout: "" }));
		await expect(bindEvaluationMinioTestDocker(env, invoke)).rejects.toThrow(
			/explicitly declared local Docker context/,
		);
		expect(invoke).not.toHaveBeenCalled();
	},
);

it("only inspects a declared remote context and rejects it before any container operation", async () => {
	const invoke = vi.fn(async () => ({ stdout: "ssh://fixture.invalid\n" }));
	await expect(bindEvaluationMinioTestDocker(declared, invoke)).rejects.toThrow(
		/local Unix socket/,
	);
	expect(invoke).toHaveBeenCalledExactlyOnceWith(
		[
			"context",
			"inspect",
			"--format",
			"{{.Endpoints.docker.Host}}",
			"fixture-minio",
		],
		declared,
	);
});

it("pins the inspected local endpoint for container operations", async () => {
	const endpoint = "unix:///tmp/fixture-minio.sock";
	const invoke = vi.fn(async () => ({ stdout: `${endpoint}\n` }));
	const docker = await bindEvaluationMinioTestDocker(declared, invoke);
	await docker(["run", "--rm", "fixture"]);
	expect(invoke).toHaveBeenLastCalledWith(
		["--host", endpoint, "run", "--rm", "fixture"],
		declared,
	);
});
