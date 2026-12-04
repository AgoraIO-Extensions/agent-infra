import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import { readPlatformSessionAdmissionV1 } from "../deploy/ack/networkpolicy-enforcement.mjs";

const chart = fileURLToPath(new URL("../deploy/ack/chart", import.meta.url));
const render = (namespace) =>
	execFileSync(
		"helm",
		[
			"template",
			"agent-infra",
			chart,
			"--namespace",
			namespace,
			"--kube-version",
			"1.36.0",
			"--show-only",
			"templates/session-eci-placement.yaml",
			"--set",
			"sessionRuntimeScheduling.enabled=true,sessionRuntimeScheduling.manageAdmissionPolicy=true,sessionRuntimeScheduling.architecture=amd64",
		],
		{ encoding: "utf8" },
	);

for (const slot of ["p2", "p5"]) {
	test(
		"platform-owned Session Admission is tied to the " +
			slot +
			" namespace and installed policy",
		() => {
			const namespace = "agent-infra-preview-" + slot;
			const own = parseAllDocuments(render(namespace)).map((document) =>
				document.toJSON(),
			);
			const get = (owner) => (args) => {
				assert.equal(args[0], "get");
				assert.equal(args[2], namespace + "-session-eci");
				const type =
					args[1] === "mutatingadmissionpolicies"
						? "MutatingAdmissionPolicy"
						: "MutatingAdmissionPolicyBinding";
				const object = structuredClone(own.find((item) => item.kind === type));
				object.metadata.labels = {
					"app.kubernetes.io/managed-by": "agent-infra-preview-installer",
				};
				object.metadata.annotations = {
					["agent-infra.agora.io/" + owner + "-platform"]: owner,
				};
				return JSON.stringify(object);
			};
			assert.deepEqual(
				readPlatformSessionAdmissionV1("{}", namespace, get(slot)).map(
					(object) => object.kind,
				),
				["MutatingAdmissionPolicy", "MutatingAdmissionPolicyBinding"],
			);
			assert.throws(
				() => readPlatformSessionAdmissionV1("{}", namespace, get("p1")),
				/SESSION_PLACEMENT_UNPROVEN/,
			);
			assert.equal(
				readPlatformSessionAdmissionV1("{}", "agent-infra-preview-p6", () =>
					assert.fail("unsupported namespace read"),
				),
				undefined,
			);
		},
	);
}
