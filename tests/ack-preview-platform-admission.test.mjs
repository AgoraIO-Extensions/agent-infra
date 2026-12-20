import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import { readPlatformSessionAdmissionV1 } from "../deploy/ack/networkpolicy-enforcement.mjs";
import { verifyPreviewPlatformAccess } from "../deploy/ack/preview-platform-access.ts";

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

for (const slot of ["p2", "p3", "p5"]) {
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

test("preview platform access checks only the installed contracts selected by the Worker configuration", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "preview-platform-access-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const [id, session, operations, clusterReads] of [
		["p2", false, false, false],
		["p2", true, false, false],
		["p3", true, false, false],
		["p2", false, true, false],
		["p2", false, true, true],
		["p1", true, true, true],
	]) {
		const namespace = `agent-infra-preview-${id}`;
		const target = { id, namespace, laneRoot: root };
		const envPath = join(root, "environments", id);
		const configPath = join(root, ".secrets", id, "config", "operations");
		mkdirSync(envPath, { recursive: true });
		mkdirSync(configPath, { recursive: true });
		writeFileSync(join(envPath, "certificate.json"), "{}", { mode: 0o600 });
		const worker = {
			schemaVersion: 2,
			enabled: operations,
			scope: { namespace },
			readCluster: clusterReads,
		};
		const writeWorker = () =>
			writeFileSync(
				join(configPath, "configuration.json"),
				JSON.stringify(worker),
				{ mode: 0o600 },
			);
		writeWorker();
		const values = {
			sessionRuntimeScheduling: {
				enabled: session,
				manageAdmissionPolicy: false,
			},
			operations: {
				enabled: operations,
				clusterReads,
				namespacePrefixedRoleName: true,
			},
		};
		const saved = new Map();
		const reads = [];
		let owner = id;
		let forbidden = false;
		const kube = (args, input) => {
			if (args[0] === "create") {
				const object = parseAllDocuments(input).at(0).toJSON();
				saved.set(object.kind + "/" + object.metadata.name, object);
				return JSON.stringify(object);
			}
			assert.equal(args[0], "get");
			const kind = args[1].split(".")[0];
			const object = saved.get(kind + "/" + args[2]);
			reads.push(kind);
			if (kind === "ClusterRoleBinding") {
				assert.deepEqual(args, [
					"get",
					"ClusterRoleBinding.rbac.authorization.k8s.io",
					namespace + "-operations",
					"--ignore-not-found",
					"-o",
					"json",
				]);
				if (forbidden) throw new Error("fixture forbidden");
				if (!object) return "";
			}
			assert.equal(args[2], object.metadata.name);
			return JSON.stringify({
				...object,
				metadata: {
					...object.metadata,
					annotations: { [`agent-infra.agora.io/${owner}-platform`]: owner },
					labels: {
						"app.kubernetes.io/managed-by": "agent-infra-preview-installer",
					},
				},
			});
		};
		writeFileSync(join(root, `values-${id}.yaml`), JSON.stringify(values));
		writeFileSync(join(root, `values-generic-chart-${id}.yaml`), "{}");
		const verify = async () =>
			verifyPreviewPlatformAccess(target, chart, root, process.env, kube);
		await assert.doesNotReject(verify);
		if (id === "p1") {
			// The installer grant remains, while the generic overlay suppresses chart ownership.
			writeFileSync(
				join(root, "values-generic-chart-p1.yaml"),
				'{"operations":{"clusterReads":false}}',
			);
			reads.length = 0;
			await assert.doesNotReject(verify);
		}
		assert.deepEqual(reads, [
			...(clusterReads
				? ["ClusterRole", "ClusterRoleBinding"]
				: ["ClusterRoleBinding"]),
			...(session
				? ["MutatingAdmissionPolicy", "MutatingAdmissionPolicyBinding"]
				: []),
		]);
		if (session || clusterReads) {
			owner = "p5";
			await assert.rejects(verify, /PREVIEW_PLATFORM_ACCESS_INVALID/);
		}
		if (clusterReads) {
			owner = id;
			values.operations.namespacePrefixedRoleName = false;
			writeFileSync(join(root, `values-${id}.yaml`), JSON.stringify(values));
			await assert.rejects(verify, /PREVIEW_PLATFORM_TEMPLATE_INVALID/);
			values.operations.namespacePrefixedRoleName = true;
			worker.readCluster = false;
			writeWorker();
			for (const enableOperations of [true, false]) {
				values.operations.enabled = enableOperations;
				writeFileSync(
					join(root, "values-" + id + ".yaml"),
					JSON.stringify(values),
				);
				await assert.rejects(verify, /PREVIEW_PLATFORM_ACCESS_INVALID/);
			}
			saved.delete("ClusterRoleBinding/" + namespace + "-operations");
			forbidden = true;
			await assert.rejects(verify, /fixture forbidden/);
			forbidden = false;
			await assert.doesNotReject(verify);
			values.operations.enabled = true;
			writeFileSync(
				join(root, "values-" + id + ".yaml"),
				JSON.stringify(values),
			);
			worker.readCluster = "true";
			writeWorker();
			await assert.rejects(verify, /PREVIEW_OPERATIONS_CONFIGURATION_INVALID/);
			worker.readCluster = true;
			worker.scope.namespace = "agent-infra-preview-p4";
			writeWorker();
			await assert.rejects(verify, /PREVIEW_OPERATIONS_CONFIGURATION_INVALID/);
		}
	}
});
