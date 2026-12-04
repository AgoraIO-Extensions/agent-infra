import { randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { parseEvaluationStorageBindingV1 } from "./evaluation-storage-deployment.js";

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
