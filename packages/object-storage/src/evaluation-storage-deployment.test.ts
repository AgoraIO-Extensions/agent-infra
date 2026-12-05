import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { provisionAckEvaluationObjectStorageV1 } from "./evaluation-minio-bootstrap.js";
import {
	createAckEvaluationObjectStorageV1,
	parseEvaluationStorageBindingV1,
} from "./evaluation-storage-deployment.js";

vi.mock("node:fs/promises", () => ({ readFile: vi.fn() }));

afterEach(() => {
	vi.resetAllMocks();
	vi.unstubAllEnvs();
});

it("requires a deployment binding and exact protected credential shape", () => {
	const binding = { namespace: "agent-infra-test", bindingId: randomUUID() };
	const material = JSON.stringify({
		schemaVersion: 1,
		...binding,
		accessKeyId: `eval-${randomBytes(16).toString("hex")}`,
		secretAccessKey: randomBytes(32).toString("base64url"),
	});
	expect(parseEvaluationStorageBindingV1(binding, material).bucket).toBe(
		"agent-infra-eval",
	);
	for (const [expected, supplied] of [
		[{ ...binding, namespace: "agent-infra-other" }, material],
		[{ ...binding, bindingId: randomUUID() }, material],
		[binding, JSON.stringify({ ...JSON.parse(material), prefix: "files/" })],
		[binding, material.replace('"accessKeyId":', '"unexpectedKey":')],
		[binding, "{"],
	] as const) {
		expect(() => parseEvaluationStorageBindingV1(expected, supplied)).toThrow(
			/^EVALUATION_STORAGE_BINDING_INVALID$/,
		);
	}
});

it.each([
	["api", "/app/deployment", "AGENT_INFRA_OPERATIONS_NAMESPACE"],
	["worker", "/var/run/agent-infra/deployment", "PLATFORM_WORKER_NAMESPACE"],
] as const)(
	"checks the %s Pod namespace and protected binding independently of runtime material",
	async (component, directory, namespaceEnv) => {
		const namespace = "agent-infra-fixture";
		const bindingId = randomUUID();
		const accessKeyId = `eval-${randomBytes(16).toString("hex")}`;
		const secretAccessKey = randomBytes(32).toString("base64url");
		const paths = new Map([
			[`${directory}/evaluation-storage-binding`, `${bindingId}\n`],
			[
				`${directory}/evaluation-storage-runtime.json`,
				JSON.stringify({
					schemaVersion: 1,
					namespace,
					bindingId,
					accessKeyId,
					secretAccessKey,
				}),
			],
		]);
		const read = vi.mocked(readFile).mockImplementation(async (path) => {
			const value = paths.get(String(path));
			if (!value) throw new Error(secretAccessKey);
			return value;
		});
		const create = () =>
			createAckEvaluationObjectStorageV1({
				component,
				maxObjectBytes: 1024,
				timeoutMs: 1000,
			});
		vi.stubEnv(namespaceEnv, "other-namespace");
		await expect(create()).rejects.toThrow(
			/^EVALUATION_STORAGE_BINDING_INVALID$/,
		);
		expect(read.mock.calls.map(([path]) => path).sort()).toEqual(
			[...paths.keys()].sort(),
		);

		vi.stubEnv(namespaceEnv, namespace);
		paths.set(`${directory}/evaluation-storage-binding`, randomUUID());
		await expect(create()).rejects.toThrow(
			/^EVALUATION_STORAGE_BINDING_INVALID$/,
		);

		paths.delete(`${directory}/evaluation-storage-binding`);
		await expect(create()).rejects.toThrow(
			/^EVALUATION_STORAGE_BINDING_INVALID$/,
		);

		paths.set(`${directory}/evaluation-storage-binding`, bindingId);
		vi.stubEnv(namespaceEnv, undefined);
		await expect(create()).rejects.toThrow(
			/^EVALUATION_STORAGE_BINDING_INVALID$/,
		);
	},
);

it("refuses to use stale staging credentials even with the same namespace and binding ID", async () => {
	const namespace = "agent-infra-fixture";
	const bindingId = randomUUID();
	const secretAccessKey = randomBytes(32).toString("base64url");
	const files = new Map([
		["namespace", namespace],
		["binding-id", bindingId],
		["material-digest", "0".repeat(48)],
		[
			"runtime.json",
			JSON.stringify({
				schemaVersion: 1,
				namespace,
				bindingId,
				accessKeyId: `eval-${randomBytes(16).toString("hex")}`,
				secretAccessKey,
			}),
		],
	]);
	const read = vi.mocked(readFile).mockImplementation(async (path) => {
		const value = files.get(String(path).split("/").at(-1) ?? "");
		if (!value) throw new Error(secretAccessKey);
		return value;
	});
	await expect(provisionAckEvaluationObjectStorageV1()).rejects.toThrow(
		/^EVALUATION_STORAGE_STAGING_MISMATCH$/,
	);
	expect(
		read.mock.calls.map(([path]) => String(path).split("/").at(-1)).sort(),
	).toEqual([...files.keys()].sort());
});
