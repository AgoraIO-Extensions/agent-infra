import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { parseAllDocuments } from "yaml";
import { writer } from "../deploy/ack/preview-input-guards.ts";
import {
	installPreviewCertificate,
	installPreviewLogs,
	installPreviewStatus,
	installProductionRead,
} from "../deploy/ack/runners/install-access.ts";

const lane = { cluster: { kubeSystemUid: "fixture-cluster" } };
const control = "agent-infra-preview-control";
const backup = "p1-certificate-backup";
const marker = "agent-infra.agora.io/certificate-backup";
const certificateManager = "preview-certificate-installer";
const approvedProjection =
	'go-template={{if and (eq .kind "Secret") (eq .type "Opaque") ' +
	'(eq .metadata.name "p1-certificate-backup") (eq .metadata.namespace "agent-infra-preview-control") .metadata.annotations ' +
	'(eq (index .metadata.annotations "agent-infra.agora.io/certificate-backup") "p1")}}owned{{else}}foreign{{end}}';
const sha = (value) => createHash("sha256").update(value).digest("hex");
const hashes = {
	"agent-infra-production-read":
		"a0547c7030300f2d13064b590f3b1a28b4f636025e07eebe40a663b14aef3771",
	"agent-infra-preview-status":
		"065b905cb6ab05a3b187da6ba1887c80872015b905f965e53d64640c5415c8b6",
	"preview-logs-installer":
		"64cf367333cab03f5493157ba86881316f58c9f1483db095d2d147cc9e7638b9",
	[certificateManager]:
		"2ab3f62d2cdcca2b763426f7a4783396f46ac9fb1dd940bbe8224fd9c96aeb16",
	slot: "58e27b2fecef6061bab77090f44c9a4fe8b63b13a9ae93dd5c36920c469835ab",
};

const initialBackup = {
	apiVersion: "v1",
	kind: "Secret",
	type: "Opaque",
	metadata: {
		name: backup,
		namespace: control,
		annotations: { [marker]: "p1" },
	},
	data: { fixture: "c3ludGhldGljLXBheWxvYWQ=" },
};

function harness({
	mode,
	present,
	uid = lane.cluster.kubeSystemUid,
	identity,
	createdMarker,
} = {}) {
	const trace = [];
	const sent = [];
	let stored = present && structuredClone(present);
	let reads = 0;
	const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
	const bad = () => ({
		status: 1,
		stdout: "synthetic-response",
		stderr: "synthetic-private-diagnostic",
	});
	const io = {
		async kubectl(args, input) {
			assert.equal(args[0], "--request-timeout=30s");
			const command = args.slice(1);
			if (command[0] === "get") {
				trace.push("cluster");
				assert.deepEqual(command, [
					"get",
					"namespace",
					"kube-system",
					"-o",
					"jsonpath={.metadata.uid}",
				]);
				assert.equal(input, undefined);
				if (mode === "cluster-request") return bad();
				return ok(uid + "\n");
			}
			if (command[0] === "create" && command[1] === "namespace") {
				trace.push("namespace-draft");
				assert.deepEqual(command, [
					"create",
					"namespace",
					control,
					"--dry-run=client",
					"-o",
					"json",
				]);
				if (mode === "draft-fail") return bad();
				if (mode === "draft-invalid") return ok("synthetic-not-json");
				return ok(
					JSON.stringify({
						apiVersion: "v1",
						kind: "Namespace",
						metadata: {
							name: mode === "draft-foreign" ? "foreign-workload" : control,
							creationTimestamp: null,
							...(mode === "draft-with-metadata" && {
								labels: { unauthorized: "example" },
							}),
						},
						spec: {},
						status: {},
					}),
				);
			}
			if (command[0] === "apply") {
				const field = command[2];
				const manager = field.startsWith("--field-manager=")
					? field.slice("--field-manager=".length)
					: undefined;
				trace.push(manager ?? "namespace-apply");
				assert.deepEqual(command, [
					"apply",
					"--server-side",
					...(manager ? [field] : []),
					"-f",
					"-",
				]);
				if (manager) {
					assert.equal(sha(input), hashes[manager]);
					sent.push(...parseAllDocuments(input).map((doc) => doc.toJS()));
					return mode === "apply" ? bad() : ok("synthetic-applied");
				}
				assert.deepEqual(JSON.parse(input), {
					apiVersion: "v1",
					kind: "Namespace",
					metadata: { name: control },
				});
				return mode === "namespace-apply"
					? bad()
					: ok("synthetic-control-namespace");
			}
			if (command[0] === "-n") {
				assert.deepEqual(command, [
					"-n",
					control,
					"get",
					"secret",
					backup,
					"--ignore-not-found",
					"-o",
					approvedProjection,
				]);
				assert.equal(input, undefined);
				trace.push("lookup");
				reads++;
				if (mode === "read" || (mode === "readback-fail" && reads > 1))
					return bad();
				if (mode === "readback-foreign" && reads > 1) return ok("foreign");
				if (mode === "readback-absent" && reads > 1) return ok();
				if (identity !== undefined) return ok(identity);
				if (!stored) return ok();
				return ok(
					stored.kind === "Secret" &&
						stored.type === "Opaque" &&
						stored.metadata.name === backup &&
						stored.metadata.namespace === control &&
						stored.metadata.annotations?.[marker] === "p1"
						? "owned"
						: "foreign",
				);
			}
			trace.push("new-slot");
			assert.deepEqual(command, ["create", "-f", "-", "-o", "name"]);
			assert.equal(sha(input), hashes.slot);
			const object = parseAllDocuments(input)[0].toJS();
			const { data, ...emptyBackup } = initialBackup;
			assert.deepEqual(object, emptyBackup);
			assert.equal(stored, undefined);
			if (mode === "create") return bad();
			stored = object;
			if (createdMarker !== undefined)
				stored.metadata.annotations[marker] = createdMarker;
			if (mode === "create-lost") return bad();
			if (mode === "create-malformed") return ok("secret/foreign");
			return ok("secret/" + backup + "\n");
		},
	};
	return { io, trace, sent, slot: () => stored };
}

test("production reads, preview status and preview logs apply the same original named authorization", async (t) => {
	for (const [install, manager, kinds] of [
		[
			installProductionRead,
			"agent-infra-production-read",
			["ClusterRole", "ClusterRoleBinding", "Role", "RoleBinding"],
		],
		[
			installPreviewStatus,
			"agent-infra-preview-status",
			["ClusterRole", "ClusterRoleBinding"],
		],
		[
			installPreviewLogs,
			"preview-logs-installer",
			["Namespace", "Role", "RoleBinding"],
		],
	]) {
		await t.test(manager, async (t) => {
			const h = harness();
			assert.equal(await install(lane, h.io), undefined);
			assert.deepEqual(h.trace, ["cluster", manager]);
			assert.deepEqual(
				h.sent.map((object) => object.kind),
				kinds,
			);
			for (const mode of ["wrong-cluster", "cluster-request", "apply"]) {
				await t.test(mode, async () => {
					const h = harness({
						mode,
						...(mode === "wrong-cluster" && { uid: "other" }),
					});
					await assert.rejects(install(lane, h.io), {
						message:
							mode === "apply"
								? "RUNNER_ACCESS_APPLY_FAILED"
								: "RUNNER_ACCESS_CLUSTER_UID_INVALID",
					});
					assert.deepEqual(
						h.trace,
						mode === "apply" ? ["cluster", manager] : ["cluster"],
					);
				});
			}
		});
	}
});

test("p1 certificate access grants the original verbs after creating or recognizing the fixed backup", async (t) => {
	for (const present of [undefined, initialBackup]) {
		await t.test(
			present ? "existing content" : "empty initial slot",
			async () => {
				const h = harness({ present });
				assert.equal(await installPreviewCertificate(lane, h.io), undefined);
				assert.deepEqual(h.trace, [
					"cluster",
					"namespace-draft",
					"namespace-apply",
					"lookup",
					...(present ? [] : ["new-slot", "lookup"]),
					certificateManager,
				]);
				assert.deepEqual(
					h.sent.map((object) => object.kind),
					["Role", "RoleBinding"],
				);
				assert.deepEqual(h.sent[0].rules, [
					{
						apiGroups: [""],
						resources: ["secrets"],
						resourceNames: [backup],
						verbs: ["get", "update"],
					},
				]);
				assert.deepEqual(h.sent[1].subjects, [
					{
						apiGroup: "rbac.authorization.k8s.io",
						kind: "User",
						name: writer,
					},
				]);
				assert.deepEqual(h.sent[1].roleRef, {
					apiGroup: "rbac.authorization.k8s.io",
					kind: "Role",
					name: backup,
				});
				if (present) assert.deepEqual(h.slot(), initialBackup);
				else assert.equal(h.slot().data, undefined);
			},
		);
	}
});

test("p1 certificate stops before authorization on any lookup, ownership or create failure", async (t) => {
	const start = ["cluster", "namespace-draft", "namespace-apply", "lookup"];
	for (const [label, options, trace, message] of [
		["wrong cluster", { uid: "other" }, ["cluster"], "CLUSTER_UID_INVALID"],
		["missing approved UID", {}, [], "CLUSTER_UID_INVALID"],
		[
			"draft command failed",
			{ mode: "draft-fail" },
			start.slice(0, 2),
			"NAMESPACE_DRAFT_INVALID",
		],
		[
			"malformed draft",
			{ mode: "draft-invalid" },
			start.slice(0, 2),
			"NAMESPACE_DRAFT_INVALID",
		],
		[
			"foreign draft",
			{ mode: "draft-foreign" },
			start.slice(0, 2),
			"NAMESPACE_DRAFT_INVALID",
		],
		[
			"draft with unapproved fields",
			{ mode: "draft-with-metadata" },
			start.slice(0, 2),
			"NAMESPACE_DRAFT_INVALID",
		],
		[
			"namespace apply failed",
			{ mode: "namespace-apply" },
			start.slice(0, 3),
			"NAMESPACE_APPLY_FAILED",
		],
		[
			"foreign slot",
			{ identity: "Opaque/another" },
			start,
			"CERTIFICATE_OWNER_INVALID",
		],
		[
			"wrong type",
			{ identity: "kubernetes.io/tls/p1" },
			start,
			"CERTIFICATE_OWNER_INVALID",
		],
		[
			"nonempty invalid reply",
			{ identity: " \n" },
			start,
			"CERTIFICATE_OWNER_INVALID",
		],
		["lookup failed", { mode: "read" }, start, "CERTIFICATE_READ_FAILED"],
		[
			"unexpected extra output",
			{ identity: "owned\n" },
			start,
			"CERTIFICATE_OWNER_INVALID",
		],
		[
			"create failed",
			{ mode: "create" },
			[...start, "new-slot"],
			"CERTIFICATE_CREATE_FAILED",
		],
		[
			"unknown create result",
			{ mode: "create-lost" },
			[...start, "new-slot"],
			"CERTIFICATE_CREATE_FAILED",
		],
		[
			"wrong create response name",
			{ mode: "create-malformed" },
			[...start, "new-slot"],
			"CERTIFICATE_CREATE_FAILED",
		],
		[
			"readback failed",
			{ mode: "readback-fail" },
			[...start, "new-slot", "lookup"],
			"CERTIFICATE_READ_FAILED",
		],
		[
			"foreign readback",
			{ mode: "readback-foreign" },
			[...start, "new-slot", "lookup"],
			"CERTIFICATE_OWNER_INVALID",
		],
		[
			"absent readback",
			{ mode: "readback-absent" },
			[...start, "new-slot", "lookup"],
			"CERTIFICATE_OWNER_INVALID",
		],
		[
			"authorization apply failed",
			{ mode: "apply" },
			[...start, "new-slot", "lookup", certificateManager],
			"APPLY_FAILED",
		],
	]) {
		await t.test(label, async () => {
			const h = harness(options);
			const target =
				label === "missing approved UID"
					? { cluster: { kubeSystemUid: "" } }
					: lane;
			await assert.rejects(installPreviewCertificate(target, h.io), {
				message: "RUNNER_ACCESS_" + message,
			});
			assert.deepEqual(h.trace, trace);
			if (options.mode === "create-lost")
				assert.equal(h.slot().metadata.name, backup);
			if (!trace.includes(certificateManager)) assert.deepEqual(h.sent, []);
		});
	}
});

test("transport exceptions are reported without exposing diagnostics", async () => {
	for (const kubectl of [
		() => {
			throw Error("synthetic-private-diagnostic");
		},
		async () => {
			throw Error("synthetic-private-diagnostic");
		},
	]) {
		await assert.rejects(installPreviewCertificate(lane, { kubectl }), {
			message: "RUNNER_ACCESS_CLUSTER_UID_INVALID",
		});
	}
});

test("certificate authorization rejects actual line feeds on either ownership read", async (t) => {
	const lookup = ["cluster", "namespace-draft", "namespace-apply", "lookup"];
	for (const phase of ["existing", "new"]) {
		for (const count of [1, 2]) {
			await t.test(
				phase + " marker with " + count + " trailing LF",
				async () => {
					const value = "p1" + "\n".repeat(count);
					const present = structuredClone(initialBackup);
					present.metadata.annotations[marker] = value;
					const h = harness(
						phase === "existing" ? { present } : { createdMarker: value },
					);
					await assert.rejects(installPreviewCertificate(lane, h.io), {
						message: "RUNNER_ACCESS_CERTIFICATE_OWNER_INVALID",
					});
					assert.deepEqual(
						h.trace,
						phase === "existing" ? lookup : [...lookup, "new-slot", "lookup"],
					);
					assert.deepEqual(h.sent, []);
					assert.equal(h.slot().metadata.annotations[marker], value);
				},
			);
		}
	}
});

test("only the original certificate identity permits the existing writer authorization", async (t) => {
	for (const [label, mutate] of [
		[
			"wrong object class",
			(slot) => {
				slot.kind = "ConfigMap";
			},
		],
		[
			"wrong Secret type",
			(slot) => {
				slot.type = "kubernetes.io/tls";
			},
		],
		[
			"wrong name",
			(slot) => {
				slot.metadata.name = "other";
			},
		],
		[
			"wrong namespace",
			(slot) => {
				slot.metadata.namespace = "other";
			},
		],
		[
			"absent annotations",
			(slot) => {
				delete slot.metadata.annotations;
			},
		],
		[
			"missing marker",
			(slot) => {
				slot.metadata.annotations = { unrelated: "p1" };
			},
		],
		[
			"empty marker",
			(slot) => {
				slot.metadata.annotations[marker] = "";
			},
		],
		[
			"extra separator",
			(slot) => {
				slot.metadata.annotations[marker] = "p1/extra";
			},
		],
	]) {
		await t.test(label, async () => {
			const present = structuredClone(initialBackup);
			mutate(present);
			const h = harness({ present });
			await assert.rejects(installPreviewCertificate(lane, h.io), {
				message: "RUNNER_ACCESS_CERTIFICATE_OWNER_INVALID",
			});
			assert.deepEqual(h.trace, [
				"cluster",
				"namespace-draft",
				"namespace-apply",
				"lookup",
			]);
			assert.deepEqual(h.sent, []);
			assert.deepEqual(h.slot(), present);
		});
	}
});
