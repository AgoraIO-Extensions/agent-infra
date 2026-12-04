import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { parseAllDocuments } from "yaml";
import * as assembly from "../deploy/ack/isolated-publication-assembly.ts";

const namespace = "ack-community-m1-4405";
const release = "ack4519-d215";
const history = (revision) => `sh.helm.release.v1.${release}.v${revision}`;
const admission = "admissionregistration.k8s.io";
const chart = fileURLToPath(new URL("../deploy/ack/chart", import.meta.url));
const version = "v3.18.5";
const config = Buffer.from("export default {};").toString("base64");
const original = {
	publicOrigin: "https://localhost:18451",
	ingress: { enabled: false },
	secrets: {
		apiConfiguration: "ack4519-api-configuration-fixture",
		workerConfiguration: "ack4519-worker-configuration-fixture",
	},
	images: {
		web: "hub.agoralab.co/server/eep/agent-infra/web@sha256:15b9b341cfba971c53946a6e34a407d456cf10bde319c8a309199b9618f4c0a0",
		runtimeHost: { digest: `sha256:${"1".repeat(64)}` },
	},
	postgres: {
		enabled: true,
		adminSecret: "fixture-db",
		initializationSecret: "fixture-init",
	},
	sigCorePilot: "new",
	sigCoreSdkTrialImage:
		"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@sha256:" +
		"2".repeat(64),
	sessionRuntimeScheduling: { enabled: true },
	agentWorkloadScheduling: { enabled: true },
	configuration: {
		enabled: true,
		api: { "configuration.mjs": config },
		worker: { "configuration.mjs": config },
	},
};
const definitions = {
	Secret: ["", "secrets"],
	ConfigMap: ["", "configmaps"],
	Service: ["", "services"],
	ServiceAccount: ["", "serviceaccounts"],
	ResourceQuota: ["", "resourcequotas"],
	Deployment: ["apps", "deployments"],
	StatefulSet: ["apps", "statefulsets"],
	NetworkPolicy: ["networking.k8s.io", "networkpolicies"],
	Role: ["rbac.authorization.k8s.io", "roles"],
	RoleBinding: ["rbac.authorization.k8s.io", "rolebindings"],
	MutatingAdmissionPolicy: [admission, "mutatingadmissionpolicies"],
	MutatingAdmissionPolicyBinding: [
		admission,
		"mutatingadmissionpolicybindings",
	],
	ValidatingAdmissionPolicy: [admission, "validatingadmissionpolicies"],
	ValidatingAdmissionPolicyBinding: [
		admission,
		"validatingadmissionpolicybindings",
	],
};
const groupURL = (group) => (group ? `/apis/${group}/v1` : "/api/v1");
const named = (group, resource, name) =>
	`${groupURL(group)}${group === admission ? "" : `/namespaces/${namespace}`}/${resource}/${name}`;
const objectPath = (object) =>
	named(...definitions[object.kind], object.metadata.name);
const secrets = named("", "secrets", "").slice(0, -1);
const docs = (manifest) =>
	parseAllDocuments(manifest)
		.map((doc) => doc.toJSON())
		.filter(Boolean);
const manifestOf = (resources) =>
	resources.map((row) => JSON.stringify(row)).join("\n---\n");

function pinnedHelm(directory) {
	try {
		if (
			execFileSync("helm", ["version", "--template", "{{.Version}}"], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			}) === version
		)
			return "helm";
	} catch {
		/* Hosted CI may not have the fixed version on PATH. */
	}
	assert.ok(
		process.platform === "linux" && process.arch === "x64",
		`Install Helm ${version} on PATH`,
	);
	const archive = join(directory, "helm.tgz");
	const bytes = execFileSync(
		"curl",
		[
			"--fail",
			"--silent",
			"--show-error",
			"--proto",
			"=https",
			"--max-time",
			"30",
			`https://get.helm.sh/helm-${version}-linux-amd64.tar.gz`,
		],
		{ maxBuffer: 25 * 1024 * 1024 },
	);
	assert.equal(
		createHash("sha256").update(bytes).digest("hex"),
		"9879bf9c471cdecbbee5ee17cf1de1849b0ffd12871ea01f17ede6861d7134f5",
	);
	writeFileSync(archive, bytes);
	execFileSync("tar", ["-xzf", archive, "-C", directory, "linux-amd64/helm"]);
	return join(directory, "linux-amd64", "helm");
}

function beforeImages(manifest) {
	return docs(manifest).map((object, index) => {
		const { kind, metadata, spec } = object;
		if (definitions[kind][0] !== admission) metadata.namespace = namespace;
		Object.assign(metadata, { uid: `fixture-${index}`, resourceVersion: "1" });
		metadata.labels = {
			...metadata.labels,
			"app.kubernetes.io/managed-by": "Helm",
		};
		metadata.annotations = {
			...metadata.annotations,
			"meta.helm.sh/release-name": release,
			"meta.helm.sh/release-namespace": namespace,
		};
		if (kind === "StatefulSet") {
			for (const claim of spec.volumeClaimTemplates) {
				Object.assign(claim, {
					apiVersion: "v1",
					kind: "PersistentVolumeClaim",
					status: { phase: "Pending" },
				});
				claim.spec.volumeMode = "Filesystem";
			}
		}
		if (
			kind === "ValidatingAdmissionPolicy" &&
			metadata.name.endsWith("-agent-workload-eci")
		) {
			for (const rule of spec.matchConstraints.resourceRules) rule.scope = "*";
		}
		if (kind === "Deployment" && metadata.name === "agent-infra-worker") {
			spec.template.spec.containers[0].env.find(
				({ name }) => name === "AGENT_INFRA_RUNTIME_IMAGE_DIGEST",
			).value = assembly.assemblyValues(
				original,
				"fixture-publication",
			).images.runtimeHost.digest;
		}
		return object;
	});
}

async function fixture(t) {
	const directory = mkdtempSync(join(tmpdir(), "assembly-helm-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const helm = pinnedHelm(directory);
	const env = {
		PATH: process.env.PATH,
		HOME: directory,
		HELM_DRIVER: "secret",
	};
	const baseline = execFileSync(
		helm,
		[
			"template",
			release,
			chart,
			"-n",
			namespace,
			"--kube-version=1.36.0",
			"--no-hooks",
			"-f",
			"-",
		],
		{
			env,
			input: JSON.stringify(original),
			encoding: "utf8",
		},
	);
	const installed = beforeImages(baseline);
	const writes = [];
	const live = new Map(installed.map((object) => [objectPath(object), object]));
	const historyData = (revision, status) => ({
		release: Buffer.from(
			gzipSync(
				JSON.stringify({
					name: release,
					namespace,
					version: revision,
					info: { status },
					chart: { metadata: { name: "agent-infra-ack" } },
					config: original,
					manifest: baseline,
				}),
			).toString("base64"),
		).toString("base64"),
	});
	const r29 = {
		kind: "Secret",
		apiVersion: "v1",
		type: "helm.sh/release.v1",
		metadata: {
			name: history(29),
			namespace,
			labels: {
				owner: "helm",
				name: release,
				version: "29",
				status: "deployed",
			},
		},
		data: historyData(29, "deployed"),
	};
	live.set(objectPath(r29), r29);
	const groups = [
		...new Set(
			Object.values(definitions)
				.map(([group]) => group)
				.filter(Boolean),
		),
	];
	const discovery = new Map([
		["/version", { gitVersion: "v1.36.0", major: "1", minor: "36" }],
		["/api", { apiVersion: "v1", kind: "APIVersions", versions: ["v1"] }],
		[
			"/apis",
			{
				apiVersion: "v1",
				kind: "APIGroupList",
				groups: groups.map((name) => {
					const version = { version: "v1", groupVersion: `${name}/v1` };
					return { name, versions: [version], preferredVersion: version };
				}),
			},
		],
		...["", ...groups].map((group) => [
			groupURL(group),
			{
				apiVersion: "v1",
				kind: "APIResourceList",
				groupVersion: group ? `${group}/v1` : "v1",
				resources: Object.entries(definitions)
					.filter(([, [candidate]]) => candidate === group)
					.map(([kind, [, name]]) => ({
						kind,
						name,
						namespaced: group !== admission,
						verbs: ["get", "list", "create", "patch", "update", "delete"],
					})),
			},
		]),
	]);
	const denied = new Set();
	const server = createServer(async (request, response) => {
		const { pathname } = new URL(request.url, "http://127.0.0.1");
		const method = request.method;
		let result = discovery.get(pathname);
		if (method === "GET" && pathname === secrets) {
			result = {
				apiVersion: "v1",
				kind: "SecretList",
				items: [...live.values()].filter(
					(object) => object.type === "helm.sh/release.v1",
				),
			};
		} else if (method === "GET") {
			result ??= live.get(pathname);
		} else {
			const chunks = [];
			for await (const chunk of request) chunks.push(chunk);
			const bytes = Buffer.concat(chunks);
			const historyRequest =
				request.headers["content-type"]?.includes("protobuf");
			const number = pathname.endsWith(".v29") ? 29 : 30;
			const status =
				method === "POST"
					? "pending-upgrade"
					: number === 29
						? "superseded"
						: "deployed";
			const body = historyRequest
				? {
						...r29,
						metadata: {
							...r29.metadata,
							name: history(number),
							labels: { ...r29.metadata.labels, status },
						},
						data: historyData(number, status),
					}
				: bytes.length
					? JSON.parse(bytes.toString())
					: undefined;
			const path = method === "POST" ? objectPath(body) : pathname;
			writes.push({ method, path, body });
			if (denied.has(`${method} ${path}`)) {
				response.writeHead(403, { "Content-Type": "application/json" });
				response.end(
					JSON.stringify({
						apiVersion: "v1",
						kind: "Status",
						reason: "Forbidden",
						code: 403,
					}),
				);
				return;
			}
			// This fixture records native requests. It does not model admission or persist their patches.
			if (method === "DELETE") {
				live.delete(path);
				result = { apiVersion: "v1", kind: "Status", status: "Success" };
			} else if (method === "PATCH") {
				result = live.get(path);
			} else {
				live.set(path, body);
				result = body;
			}
		}
		response.writeHead(result ? 200 : 404, {
			"Content-Type": "application/json",
		});
		response.end(
			JSON.stringify(
				result ?? {
					apiVersion: "v1",
					kind: "Status",
					status: "Failure",
					reason: "NotFound",
					code: 404,
				},
			),
		);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	const kubeconfig = join(directory, "kubeconfig.json");
	writeFileSync(
		kubeconfig,
		JSON.stringify({
			apiVersion: "v1",
			kind: "Config",
			"current-context": "fixture",
			clusters: [
				{
					name: "fixture",
					cluster: { server: `http://127.0.0.1:${server.address().port}` },
				},
			],
			contexts: [
				{
					name: "fixture",
					context: { cluster: "fixture", user: "fixture", namespace },
				},
			],
			users: [{ name: "fixture", user: {} }],
		}),
	);
	const invoke = (dryRun, approvedRender) =>
		new Promise((resolve, reject) => {
			// Loopback discovery has no OpenAPI schema. The protected workflow keeps validation on.
			const args = [
				"upgrade",
				release,
				chart,
				"--kubeconfig",
				kubeconfig,
				"-n",
				namespace,
				"--reset-values",
				"--no-hooks",
				"--history-max",
				"0",
				"-f",
				"-",
				"-o",
				"json",
				"--disable-openapi-validation",
			];
			if (dryRun) args.push("--dry-run=server");
			if (approvedRender)
				args.push(
					"--post-renderer",
					process.execPath,
					"--post-renderer-args",
					fileURLToPath(
						new URL(
							"../deploy/ack/isolated-publication-assembly.ts",
							import.meta.url,
						),
					),
					"--post-renderer-args",
					"assert-rendered",
					"--post-renderer-args",
					approvedRender,
				);
			const child = spawn(helm, args, {
				env,
				timeout: 20_000,
				killSignal: "SIGKILL",
			});
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (data) => {
				stdout += data;
			});
			child.stderr.on("data", (data) => {
				stderr += data;
			});
			child.on("error", reject);
			child.on("close", (code) =>
				code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)),
			);
			child.stdin.end(
				JSON.stringify(
					assembly.assemblyValues(original, "fixture-publication"),
				),
			);
		});
	return { invoke, baseline, installed, writes, live, denied };
}

const reviewVersion = "authorization.k8s.io/v1";
const permissions = [
	["list", "", "secrets", namespace],
	["create", "", "secrets", namespace],
	["create", "", "services", namespace],
	["create", "", "configmaps", namespace],
	...["api", "worker", "web"].flatMap((component) =>
		["patch", "list", "watch"].map((verb) => [
			verb,
			"apps",
			"deployments",
			namespace,
			`agent-infra-${component}`,
		]),
	),
	["update", "", "secrets", namespace, history(29)],
	["update", "", "secrets", namespace, history(30)],
	["patch", "apps", "statefulsets", namespace, "agent-infra-postgres"],
	[
		"patch",
		admission,
		"mutatingadmissionpolicies",
		undefined,
		`${namespace}-session-eci`,
	],
	[
		"patch",
		admission,
		"mutatingadmissionpolicybindings",
		undefined,
		`${namespace}-session-eci`,
	],
	[
		"patch",
		admission,
		"validatingadmissionpolicies",
		undefined,
		`${namespace}-agent-workload-eci`,
	],
];
const key = (parts) => parts.join("|");
function exactPermissions(baseline) {
	const deletes = docs(baseline)
		.filter((object) => object.kind === "Secret")
		.map(({ metadata }) => ["delete", "", "secrets", namespace, metadata.name]);
	assert.equal(deletes.length, 2);
	return [...permissions, ...deletes];
}
function reviewWith(allowed, observed = [], unknown = undefined) {
	return ({ verb, group, resource, namespace, name }) => {
		const check = key(
			name === undefined
				? [verb, group, resource, namespace]
				: [verb, group, resource, namespace, name],
		);
		observed.push(check);
		return check === unknown
			? undefined
			: {
					apiVersion: reviewVersion,
					kind: "SelfSubjectAccessReview",
					status: { allowed: allowed.has(check) },
				};
	};
}
function approved(
	client,
	prepared,
	review,
	reread = () => "before",
	approval = "approved",
) {
	const writes = assembly.assemblyWriteSet(
		client.baseline,
		prepared.manifest,
		client.installed,
	);
	return assembly.applyApprovedPlan(
		approval,
		"approved",
		"before",
		() => {
			assembly.verifyAssemblyPermissions(writes, review);
		},
		reread,
		() => client.invoke(false, assembly.renderedHash(prepared.manifest)),
	);
}

test("the 10 semantic changes and four reassertions plus history match the 17 native Helm writes", async (t) => {
	const client = await fixture(t);
	const prepared = await client.invoke(true);
	assert.equal(prepared.version, 30);
	assert.deepEqual(client.writes, []);
	const plan = assembly.assemblyWriteSet(
		client.baseline,
		prepared.manifest,
		client.installed,
	);
	const observed = [];
	const allowed = exactPermissions(client.baseline).map(key);
	await approved(client, prepared, reviewWith(new Set(allowed), observed));
	assert.deepEqual(observed.sort(), allowed.sort());
	assert.equal(client.writes.length, 17);
	const methods = {
		create: "POST",
		update: "PUT",
		patch: "PATCH",
		delete: "DELETE",
	};
	assert.deepEqual(
		plan
			.map(
				({ verb, group, resource, name }) =>
					`${methods[verb]} ${named(group, resource, name)}`,
			)
			.sort(),
		client.writes.map(({ method, path }) => `${method} ${path}`).sort(),
	);

	const patch = (kind, name) =>
		client.writes.find(
			({ method, path }) =>
				method === "PATCH" && path === named(...definitions[kind], name),
		).body;
	const original = (kind, name) =>
		docs(client.baseline).find(
			(object) => object.kind === kind && object.metadata.name === name,
		);
	const postgres = original("StatefulSet", "agent-infra-postgres");
	assert.deepEqual(patch(postgres.kind, postgres.metadata.name), {
		spec: { volumeClaimTemplates: postgres.spec.volumeClaimTemplates },
	});
	const validation = original(
		"ValidatingAdmissionPolicy",
		`${namespace}-agent-workload-eci`,
	);
	assert.deepEqual(patch(validation.kind, validation.metadata.name), {
		spec: {
			matchConstraints: {
				resourceRules: validation.spec.matchConstraints.resourceRules,
			},
		},
	});
	for (const kind of [
		"MutatingAdmissionPolicy",
		"MutatingAdmissionPolicyBinding",
	]) {
		assert.deepEqual(patch(kind, `${namespace}-session-eci`), {
			metadata: {
				annotations: {
					"meta.helm.sh/release-name": release,
					"meta.helm.sh/release-namespace": namespace,
				},
			},
		});
	}
});

test("denying each minimum permission leaves the real Helm client at zero writes", async (t) => {
	const client = await fixture(t);
	const prepared = await client.invoke(true);
	const allowed = exactPermissions(client.baseline);
	for (const rule of allowed) {
		assert.throws(
			() =>
				approved(
					client,
					prepared,
					reviewWith(new Set(allowed.filter((item) => item !== rule).map(key))),
				),
			/PERMISSION_CHECK_FAILED denied\//,
		);
		assert.equal(client.writes.length, 0);
	}
	const fourPatches = allowed.slice(allowed.length - 6, -2);
	for (const rule of fourPatches) {
		assert.throws(
			() =>
				approved(
					client,
					prepared,
					reviewWith(new Set(allowed.map(key)), [], key(rule)),
				),
			/PERMISSION_CHECK_FAILED unknown\//,
		);
	}
	assert.deepEqual(client.writes, []);
});

test("the original approval, live identity and semantic scope are checked before native Helm writes", async (t) => {
	const client = await fixture(t);
	const prepared = await client.invoke(true);
	const review = reviewWith(
		new Set(exactPermissions(client.baseline).map(key)),
	);
	assert.throws(
		() => approved(client, prepared, review, () => "before", "stale"),
		/PLAN_NOT_APPROVED/,
	);
	assert.throws(
		() => approved(client, prepared, review, () => "changed"),
		/PLAN_DRIFT/,
	);
	for (const mutate of [
		(objects) => {
			objects.find(
				({ metadata }) => metadata.name === "agent-infra-template-publication",
			).spec.externalIPs = ["192.0.2.1"];
		},
		(objects) => {
			objects
				.find(
					({ kind, metadata }) =>
						kind === "Deployment" && metadata.name === "agent-infra-api",
				)
				.spec.template.spec.containers.find(
					({ name }) => name === "publication-tls",
				).securityContext.privileged = true;
		},
		(objects) => {
			objects.push({
				apiVersion: "v1",
				kind: "Secret",
				metadata: { name: "unexpected" },
			});
		},
		(objects) => {
			objects.find(
				({ kind }) => kind === "StatefulSet",
			).spec.volumeClaimTemplates[0].spec.storageClassName = "other";
		},
		(objects) => {
			objects.find(
				({ kind }) => kind === "MutatingAdmissionPolicy",
			).spec.failurePolicy = "Ignore";
		},
		(objects) => {
			objects.find(
				({ kind }) => kind === "MutatingAdmissionPolicyBinding",
			).metadata.annotations = { extra: "drift" };
		},
		(objects) => {
			objects.find(
				({ kind }) => kind === "ValidatingAdmissionPolicy",
			).spec.matchConstraints.resourceRules[0].resources = ["secrets"];
		},
	]) {
		const objects = docs(prepared.manifest);
		mutate(objects);
		assert.throws(
			() =>
				approved(
					client,
					{ ...prepared, manifest: manifestOf(objects) },
					review,
				),
			/MANIFEST_DRIFT/,
		);
	}
	const oldStatefulSet = client.installed.find(
		({ kind }) => kind === "StatefulSet",
	);
	oldStatefulSet.spec.volumeClaimTemplates[0].spec.storageClassName = "other";
	assert.throws(() => approved(client, prepared, review), /WRITE_SET_DRIFT/);
	await assert.rejects(client.invoke(false, "0".repeat(64)), /MANIFEST_DRIFT/);
	assert.deepEqual(client.writes, []);
});

test("a delete refusal after Helm starts preserves the original attempt for readback", async (t) => {
	const client = await fixture(t);
	const prepared = await client.invoke(true);
	const writes = assembly.assemblyWriteSet(
		client.baseline,
		prepared.manifest,
		client.installed,
	);
	const removal = writes.find(({ verb }) => verb === "delete");
	client.denied.add(`DELETE ${named("", "secrets", removal.name)}`);
	await approved(
		client,
		prepared,
		reviewWith(new Set(exactPermissions(client.baseline).map(key))),
	);
	assert.throws(
		() =>
			assembly.confirmAssemblyHistory(
				writes,
				(name) => client.live.get(named("", "secrets", name)),
				({ group, resource, name }) =>
					!client.live.has(named(group, resource, name)),
			),
		/APPLY_UNKNOWN/,
	);
	assert.equal(
		client.writes.filter(
			({ method, path }) =>
				method === "POST" && path === named("", "secrets", history(30)),
		).length,
		1,
	);
	assert.ok(client.live.has(named("", "secrets", history(30))));
});
