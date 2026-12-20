import assert from "node:assert/strict";
import { test } from "node:test";
import {
	installProductionHelmHistory,
	installRunnerLogStorage,
} from "../deploy/ack/runners/install-storage.ts";

const logs = "agent-infra-deploy-logs";
const history = "agent-infra-helm-history";
const role = "production-deployer-helm-history";
const owner = "production-helm-history";
const uid = "self";
const replacedUid = "other";
const originalBindingUid = "old";
const newBindingUid = "new";
const logRecord = "deploy-log-123-4-plan";
const historyRecord = "sh.helm.release.v1.agent-infra.v19";
const tableMedia = "application/json;as=Table;g=meta.k8s.io;v=v1";
const objectMedia =
	"application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1";

function fixture(mode, namespace) {
	const isLog = namespace === logs;
	const record = isLog ? logRecord : historyRecord;
	const trace = [];
	const result = (stdout = "", stderr = "", status = 0) => ({
		stdout,
		stderr,
		status,
	});
	const denied = (kind) => result("", kind, 1);
	let identities = 0;
	const phases = {
		async kubectl(args, input) {
			const command = args[0] === "-n" ? args.slice(2) : args;
			const [verb, target, subject] = command;
			if (args[0] === "-n") assert.equal(args[1], namespace);
			if (verb === "get" && target === "namespace") {
				assert.equal(subject, namespace);
				trace.push("identity");
				identities += 1;
				if (mode === "absent" && identities === 1) return result();
				if (isLog)
					return result(
						`${logs}/${mode === "unowned" ? "other" : "production-deployer"}`,
					);
				const swapped =
					(mode === "swapped-early" && identities === 2) ||
					(mode === "swapped-late" && identities === 3);
				return result(
					`${swapped ? replacedUid : uid}/${["unowned", "unmarked"].includes(mode) ? "other" : owner}`,
				);
			}
			if (verb === "get" && target === "rolebinding") {
				assert.equal(subject, role);
				trace.push("bindingRead");
				if (mode === "foreign-binding")
					return result(`${originalBindingUid} 22 Namespace/${replacedUid}`);
				return [
					"regrant",
					"unmarked",
					"withdraw-denied",
					"old-denied",
				].includes(mode)
					? result(`${originalBindingUid} 22 Namespace/${uid}`)
					: result();
			}
			if (verb === "get" && target === "rolebindings") {
				trace.push("allBindings");
				return result(
					mode === "other-bindings"
						? "rolebinding.rbac.authorization.k8s.io/unrelated"
						: "",
				);
			}
			if (verb === "get" && target === "role") {
				assert.equal(subject, role);
				if (!command.includes("json")) {
					trace.push("roleOwner");
					return result(
						mode === "foreign-role" ? `${role}/other` : `${role}/${owner}`,
					);
				}
				trace.push("roleCheck");
				const verbs = ["get", "list", "create", "update", "delete"];
				if (mode === "extra-verbs") verbs.push("patch");
				return result(
					JSON.stringify({
						rules: [{ apiGroups: [""], resources: ["secrets"], verbs }],
					}),
				);
			}
			if (verb === "apply") {
				assert.ok(command.includes("--server-side"));
				assert.equal(command.at(-1), "-");
				assert.ok(!command.includes("--force-conflicts"));
				const manifest = JSON.parse(input);
				const kinds = manifest.items.map(({ kind }) => kind);
				if (kinds[0] === "ValidatingAdmissionPolicy") {
					trace.push("policy");
					assert.ok(kinds.includes("ValidatingAdmissionPolicyBinding"));
					return mode === "policy" ? denied("synthetic error") : result();
				}
				trace.push(isLog ? "grant" : "applyRole");
				assert.deepEqual(
					kinds,
					isLog
						? ["Role", "RoleBinding", "ClusterRole", "ClusterRoleBinding"]
						: ["Role"],
				);
				return mode === "access" ? denied("synthetic grant error") : result();
			}
			if (verb === "create" && target === "secret") {
				assert.ok(command.includes("--dry-run=server"));
				assert.ok(command.includes("--from-literal=probe=synthetic"));
				trace.push("probe");
				if (mode === "unknown-denial")
					return denied("synthetic unrelated message");
				if (
					mode === "notready" ||
					(mode === "retry" && !trace.includes("retry"))
				)
					return result();
				return denied(
					isLog
						? "agent-infra-deploy-log-secrets: This namespace accepts only deploy executor run logs."
						: "agent-infra-production-helm-history: This namespace accepts only production Helm history and operator copy reservations.",
				);
			}
			if (verb === "create" && target === "-f") {
				const manifest = JSON.parse(input);
				if (manifest.kind === "Namespace") {
					trace.push("newNS");
					assert.equal(manifest.metadata.name, namespace);
					return result();
				}
				if (manifest.kind === "Secret") {
					trace.push("emptyDry");
					assert.ok(command.includes("--dry-run=server"));
					assert.equal(
						manifest.metadata.name,
						"sh.helm.release.v1.agent-infra.v1",
					);
					return mode === "empty-denied"
						? denied("synthetic denied")
						: result();
				}
				assert.equal(manifest.kind, "RoleBinding");
				trace.push("grant");
				assert.equal(manifest.metadata.namespace, history);
				assert.deepEqual(manifest.metadata.ownerReferences, [
					{ apiVersion: "v1", kind: "Namespace", name: history, uid },
				]);
				assert.deepEqual(manifest.subjects, [
					{
						kind: "ServiceAccount",
						name: "production-deployer",
						namespace: "agent-infra-deployer",
					},
				]);
				return result(`${newBindingUid} 34 Namespace/${uid}`);
			}
			if (verb === "delete" && target === "--raw") {
				assert.equal(
					subject,
					`/apis/rbac.authorization.k8s.io/v1/namespaces/${history}/rolebindings/${role}`,
				);
				const { preconditions } = JSON.parse(input);
				const withdrawingNew = preconditions.uid === newBindingUid;
				trace.push(withdrawingNew ? "withdraw-new" : "withdraw-old");
				assert.deepEqual(
					preconditions,
					withdrawingNew
						? { uid: newBindingUid, resourceVersion: "34" }
						: { uid: originalBindingUid, resourceVersion: "22" },
				);
				return mode === "withdraw-denied"
					? denied("synthetic denied")
					: result();
			}
			if (verb === "delete" && target === "rolebinding" && isLog) {
				trace.push("withdraw");
				assert.equal(subject, "production-deployer-logs");
				return result();
			}
			if (verb === "label" && target === "namespace" && isLog) {
				assert.equal(subject, logs);
				const remove = command.includes("agent-infra.agora.io/role-");
				trace.push(remove ? "unready" : "ready");
				return mode === "unready-denied"
					? denied("synthetic denied")
					: result();
			}
			assert.fail(`unexpected synthetic command ${args.join(" ")}`);
		},
		async request({ method, path, headers, body }) {
			if (method === "GET") {
				trace.push("inventory");
				assert.equal(
					path,
					`/api/v1/namespaces/${namespace}/secrets?includeObject=None`,
				);
				assert.equal(headers.Accept, tableMedia);
				assert.equal(body, undefined);
				if (mode === "http-not-acceptable") return { status: 406, body: {} };
				if (mode === "wrong-inventory-type")
					return {
						status: 200,
						body: { apiVersion: "v1", kind: "SecretList" },
					};
				return {
					status: 200,
					body: {
						apiVersion: "meta.k8s.io/v1",
						kind: "Table",
						metadata:
							mode === "incomplete-inventory" ? { continue: "next-page" } : {},
						columnDefinitions: ["Name", "Type", "Data", "Age"].map((name) => ({
							name,
						})),
						rows: ["absent", "empty-denied"].includes(mode)
							? []
							: [
									{
										cells: [
											["other-secret", "old-denied", "unexpected"].includes(
												mode,
											)
												? "unrelated"
												: mode === "zero"
													? "sh.helm.release.v1.agent-infra.v0"
													: record,
											isLog ? "Opaque" : "helm.sh/release.v1",
											mode === "partial" ? 2 : 1,
											isLog ? "7s" : "2s",
										],
										...(mode === "full-row"
											? { object: { kind: "Secret" } }
											: {}),
									},
								],
					},
				};
			}
			trace.push("label");
			assert.equal(method, "PATCH");
			assert.equal(headers.Accept, objectMedia);
			const manager = isLog
				? "deploy-log-install-probe"
				: "history-install-probe";
			assert.equal(
				path,
				`/api/v1/namespaces/${namespace}/secrets/${record}?dryRun=All&fieldManager=${manager}`,
			);
			assert.equal(
				headers["Content-Type"],
				isLog ? "application/apply-patch+yaml" : "application/merge-patch+json",
			);
			assert.deepEqual(JSON.parse(body), {
				...(isLog ? { apiVersion: "v1", kind: "Secret" } : {}),
				metadata: {
					namespace,
					name: record,
					annotations: { [`agent-infra.agora.io/${manager}`]: "validated" },
				},
			});
			return {
				status: ["bad-status", "badKeys"].includes(mode) ? 403 : 200,
				body: {
					apiVersion: mode === "wrong-object-type" ? "v1" : "meta.k8s.io/v1",
					kind:
						mode === "wrong-object-type" ? "Secret" : "PartialObjectMetadata",
					metadata: { name: record, namespace, labels: { status: "deployed" } },
				},
			};
		},
		async helm(args, env) {
			trace.push("metadata");
			assert.deepEqual(args, [
				"get",
				"metadata",
				"agent-infra",
				"-n",
				history,
				"--revision",
				"19",
				"-o",
				"json",
			]);
			assert.deepEqual(env, { HELM_DRIVER: "secret" });
			if (mode === "metadata-crash") return denied("synthetic parser failure");
			return result(
				JSON.stringify({
					name: "agent-infra",
					namespace: history,
					revision: 19,
					status: mode === "metadata-other" ? "failed" : "deployed",
				}),
			);
		},
		async delay(ms) {
			assert.equal(ms, 1000);
			trace.push("retry");
		},
	};
	return { trace, phases };
}

test("log storage keeps the original ownership, admission, inventory and access ordering", async (t) => {
	const success = [
		"identity",
		"policy",
		"probe",
		"inventory",
		"label",
		"grant",
		"ready",
	];
	const cleanup = ["unready", "withdraw"];
	for (const [mode, phases] of Object.entries({
		ready: success,
		absent: ["identity", "newNS", ...success.slice(1, 4), ...success.slice(5)],
		retry: [...success.slice(0, 3), "retry", ...success.slice(2)],
		unowned: ["identity"],
		policy: [...success.slice(0, 2), ...cleanup],
		"unknown-denial": [...success.slice(0, 3), ...cleanup],
		unexpected: [...success.slice(0, 4), ...cleanup],
		badKeys: [...success.slice(0, 5), ...cleanup],
		"wrong-inventory-type": [...success.slice(0, 4), ...cleanup],
		"incomplete-inventory": [...success.slice(0, 4), ...cleanup],
		"http-not-acceptable": [...success.slice(0, 4), ...cleanup],
		"full-row": [...success.slice(0, 4), ...cleanup],
		notready: [
			...success.slice(0, 2),
			...Array.from({ length: 4 }, () => ["probe", "retry"]).flat(),
			"probe",
			...cleanup,
		],
		"wrong-object-type": [...success.slice(0, 5), ...cleanup],
		access: [...success.slice(0, 6), ...cleanup],
		"unready-denied": [...success, ...cleanup],
	})) {
		await t.test(mode, async () => {
			const f = fixture(mode, logs);
			const install = installRunnerLogStorage(f.phases);
			if (["ready", "absent", "retry"].includes(mode)) await install;
			else await assert.rejects(install, /RUNNER_/u);
			assert.deepEqual(f.trace, phases);
		});
	}
});

test("Helm history matches the original grant decisions and verifies both namespace fences", async (t) => {
	const success = [
		"identity",
		"bindingRead",
		"allBindings",
		"roleOwner",
		"policy",
		"probe",
		"inventory",
		"label",
		"metadata",
		"applyRole",
		"roleCheck",
		"identity",
		"grant",
		"identity",
	];
	const through = (phase) => success.slice(0, success.indexOf(phase) + 1);
	const old = [...through("bindingRead"), "withdraw-old"];
	for (const [mode, phases] of Object.entries({
		present: success,
		absent: [
			"identity",
			"newNS",
			...through("inventory"),
			"emptyDry",
			...success.slice(9),
		],
		regrant: [...old, ...success.slice(2)],
		unowned: through("bindingRead"),
		unmarked: old,
		"foreign-binding": through("bindingRead"),
		"withdraw-denied": old,
		"other-bindings": through("allBindings"),
		"foreign-role": through("roleOwner"),
		notready: [
			...through("policy"),
			...Array.from({ length: 10 }, () => ["probe", "retry"]).flat(),
		],
		"unknown-denial": through("probe"),
		"old-denied": [...old, ...success.slice(2, 7)],
		"other-secret": through("inventory"),
		partial: through("inventory"),
		zero: through("inventory"),
		"empty-denied": [...through("inventory"), "emptyDry"],
		"bad-status": through("label"),
		"wrong-object-type": through("label"),
		"wrong-inventory-type": through("inventory"),
		"metadata-crash": through("metadata"),
		"metadata-other": through("metadata"),
		"extra-verbs": through("roleCheck"),
		"swapped-early": success.slice(0, 12),
		"swapped-late": [...success, "withdraw-new"],
	})) {
		await t.test(mode, async () => {
			const f = fixture(mode, history);
			const install = installProductionHelmHistory(f.phases);
			if (["present", "absent", "regrant"].includes(mode)) await install;
			else await assert.rejects(install, /RUNNER_/u);
			assert.deepEqual(f.trace, phases);
		});
	}
});
