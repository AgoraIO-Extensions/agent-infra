import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { installationObjects } from "../deploy/ack/preview-input-guards.ts";
import { renderRunnerAdmission } from "../deploy/ack/runners/render-admission.ts";

const groups = {
	"log-admission":
		"c0c9423a1ebe7ec913bc76f433a6e39fcefbb9e2fede1e03448f2f93efb5ef6d",
	"preview-deploy-admission":
		"3b4cb45fcf339b81dc79c8aefdfc9b6be56e13c074b4f9d0f379eb25109b8613",
	"preview-resource-admission":
		"fcf3c093933d943c86a3bf892dab26e5f6db539d4a10c4f11db484692946a366",
	"production-history-admission":
		"9882c8e2d3cf5b2c1e3114d504bd117f693ce60a657ea36bfd2cbff76856d966",
	"production-publication-service-admission":
		"83a563bb6245316c7ba4f11d96e0719d9dff5291a63ff400eb612e8e97bdea87",
};
const p1 = {
	slot: "p1",
	host: "p1.preview.example.test",
	imagePrefix: "registry.example.test/fixtures/preview",
	storageClass: "fixture-storage",
	issuer: "fixture-issuer",
};
const p2 = {
	...p1,
	slot: "p2",
	host: "p2.preview.example.test",
	installationId: "11111111-2222-4333-8444-555555555555",
	clusterUid: "22222222-3333-4444-8555-666666666666",
	namespaceUid: "33333333-4444-4555-8666-777777777777",
	pullSecret: "p2-fixture-pull",
};
const entrypoint = fileURLToPath(
	new URL("../deploy/ack/runners/render-admission.ts", import.meta.url),
);

function canonical(value) {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((key) => [key, canonical(value[key])]),
		);
	}
	return value;
}

function assertDenials(items) {
	assert.equal(items.length % 2, 0);
	for (let index = 0; index < items.length; index += 2) {
		const [policy, binding] = items.slice(index, index + 2);
		assert.equal(policy.kind, "ValidatingAdmissionPolicy");
		assert.equal(policy.spec.failurePolicy, "Fail");
		assert.ok(policy.spec.validations.length > 0);
		assert.equal(binding.kind, "ValidatingAdmissionPolicyBinding");
		assert.equal(binding.metadata.name, policy.metadata.name);
		assert.equal(binding.spec.policyName, policy.metadata.name);
		assert.deepEqual(binding.spec.validationActions, ["Deny"]);
	}
}

test("all five original files render the same objects with synthetic p1 inputs", () => {
	for (const [group, expected] of Object.entries(groups)) {
		const items = renderRunnerAdmission(
			group,
			group.startsWith("preview-") ? p1 : undefined,
		);
		assertDenials(items);
		const hash = createHash("sha256")
			.update(JSON.stringify(canonical(items)))
			.digest("hex");
		assert.equal(hash, expected, group);
	}
});

test("p2 to p5 use their protected policies and emit only the selected policy-binding pairs", () => {
	for (const slot of ["p2", "p3", "p4", "p5"]) {
		const profile = {
			...p2,
			slot,
			host: `${slot}.preview.example.test`,
			pullSecret: `${slot}-fixture-pull`,
		};
		const namespace = `agent-infra-preview-${slot}`;
		const expected = installationObjects(
			{
				...profile,
				ingressClass: "new-magic-nginx",
				releasePrefix: `${profile.imagePrefix}/preview/${slot}`,
			},
			{},
		);
		for (const [group, names] of [
			[
				"preview-deploy-admission",
				[`${namespace}-creator`, `${namespace}-deploy-scope`],
			],
			["preview-resource-admission", [`${namespace}-resource-scope`]],
		]) {
			const items = renderRunnerAdmission(group, profile);
			assertDenials(items);
			assert.equal(items.length, names.length * 2);
			assert.deepEqual(
				items,
				expected.filter((item) => names.includes(item.metadata.name)),
			);
			for (const other of ["p1", "p2", "p3", "p4", "p5"].filter(
				(value) => value !== slot,
			)) {
				assert.ok(
					!JSON.stringify(items).includes(`agent-infra-preview-${other}`),
				);
			}
		}
	}
});

test("the renderer rejects mismatched slots and invalid input without emitting policies", async (t) => {
	for (const [field, value] of [
		["slot", "p6"],
		["host", "preview.example.test"],
		["host", "*.preview.example.test"],
		["host", "p2.preview.example.test\n"],
		["imagePrefix", "registry.example.test"],
		["imagePrefix", "registry.example.test/fixtures/../wider-scope"],
		["imagePrefix", "registry.example.test/fixtures/"],
		["imagePrefix", "registry.example.test:65536/fixtures"],
		["imagePrefix", "registry.example.test/fixtures'"],
		["issuer", "invalid quoted name"],
		["storageClass", "invalid/storage"],
		["namespaceUid", "not-a-uid"],
		["clusterUid", null],
		["installationId", undefined],
		["pullSecret", "p3-fixture-pull"],
		["identity", "replacement"],
		["ingressClass", "alternative"],
		["releasePrefix", "registry.example.test/fixtures/shared"],
	]) {
		await t.test(`${field} rejects ${JSON.stringify(value)}`, () => {
			const input = { ...p2, [field]: value };
			const result = spawnSync(
				process.execPath,
				[entrypoint, "preview-deploy-admission"],
				{
					input: JSON.stringify(input),
					encoding: "utf8",
					env: { PATH: "" },
					timeout: 15_000,
				},
			);
			assert.equal(result.status, 1);
			assert.equal(result.stdout, "");
			assert.equal(result.stderr.trim(), "RUNNER_ADMISSION_INPUT_INVALID");
		});
	}
});

test("the CLI writes only the selected policies as a Kubernetes List", () => {
	const result = spawnSync(
		process.execPath,
		[entrypoint, "preview-deploy-admission"],
		{
			input: JSON.stringify(p1),
			encoding: "utf8",
			env: { PATH: "" },
			timeout: 15_000,
		},
	);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), {
		apiVersion: "v1",
		kind: "List",
		items: renderRunnerAdmission("preview-deploy-admission", p1),
	});
});
