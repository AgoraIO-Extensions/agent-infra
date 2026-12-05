import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { parseAllDocuments } from "yaml";

const exec = promisify(execFile);
const namespace = "ack-community-m1-4405";
const release = "ack4519-d215";
const admissionGroup = "admissionregistration.k8s.io";
const history = (revision) => `sh.helm.release.v1.${release}.v${revision}`;
const secrets = `/api/v1/namespaces/${namespace}/secrets`;
const definitions = [
	["Secret", "secrets", "", true],
	["ConfigMap", "configmaps", "", true],
	["Service", "services", "", true],
	["ServiceAccount", "serviceaccounts", "", true],
	["ResourceQuota", "resourcequotas", "", true],
	["Deployment", "deployments", "apps", true],
	["StatefulSet", "statefulsets", "apps", true],
	["NetworkPolicy", "networkpolicies", "networking.k8s.io", true],
	["Role", "roles", "rbac.authorization.k8s.io", true],
	["RoleBinding", "rolebindings", "rbac.authorization.k8s.io", true],
	[
		"MutatingAdmissionPolicy",
		"mutatingadmissionpolicies",
		admissionGroup,
		false,
	],
	[
		"MutatingAdmissionPolicyBinding",
		"mutatingadmissionpolicybindings",
		admissionGroup,
		false,
	],
	[
		"ValidatingAdmissionPolicy",
		"validatingadmissionpolicies",
		admissionGroup,
		false,
	],
	[
		"ValidatingAdmissionPolicyBinding",
		"validatingadmissionpolicybindings",
		admissionGroup,
		false,
	],
];
const resourcePath = ({ kind, metadata }) => {
	const [, plural, group, namespaced] = definitions.find(
		([key]) => key === kind,
	);
	return `${group ? `/apis/${group}/v1` : "/api/v1"}${namespaced ? `/namespaces/${namespace}` : ""}/${plural}/${metadata.name}`;
};
const allowedAdmission = (kind, name) =>
	resourcePath({ kind, metadata: { name: `${namespace}-session-${name}` } });

async function clientFixture(t, onRequest) {
	const directory = mkdtempSync(join(tmpdir(), "ack-drain-http-client-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const list = (group) => ({
		kind: "APIResourceList",
		apiVersion: "v1",
		groupVersion: group ? `${group}/v1` : "v1",
		resources: definitions
			.filter((definition) => definition[2] === group)
			.map(([kind, name, , namespaced]) => ({
				kind,
				name,
				namespaced,
				singularName: kind.toLowerCase(),
				verbs: ["get", "list", "create", "update", "patch", "delete"],
			})),
	});
	const groups = [
		...new Set(definitions.map((entry) => entry[2]).filter(Boolean)),
	].map((name) => {
		const version = { groupVersion: `${name}/v1`, version: "v1" };
		return { name, versions: [version], preferredVersion: version };
	});
	const discovery = new Map([
		["/version", { major: "1", minor: "36", gitVersion: "v1.36.0" }],
		["/api", { kind: "APIVersions", apiVersion: "v1", versions: ["v1"] }],
		["/apis", { kind: "APIGroupList", apiVersion: "v1", groups }],
		["/api/v1", list("")],
		...groups.map(({ name }) => [`/apis/${name}/v1`, list(name)]),
	]);
	const server = createServer(async (request, response) => {
		const url = new URL(request.url, "http://127.0.0.1");
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const bytes = Buffer.concat(chunks);
		const body = !bytes.length
			? undefined
			: request.headers["content-type"]?.includes("protobuf")
				? bytes
				: JSON.parse(bytes.toString("utf8"));
		const known = discovery.get(url.pathname);
		const [status, data] = known
			? [200, known]
			: onRequest(request.method, url, body);
		response.writeHead(status, { "Content-Type": "application/json" });
		response.end(JSON.stringify(data));
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	t.after(() => new Promise((done) => server.close(done)));
	const kubeconfig = join(directory, "kubeconfig.json");
	writeFileSync(
		kubeconfig,
		JSON.stringify({
			apiVersion: "v1",
			kind: "Config",
			"current-context": "local",
			clusters: [
				{
					name: "local",
					cluster: { server: `http://127.0.0.1:${server.address().port}` },
				},
			],
			contexts: [
				{
					name: "local",
					context: { cluster: "local", user: "local", namespace },
				},
			],
			users: [{ name: "local", user: {} }],
		}),
		{ mode: 0o600 },
	);
	const env = {
		...process.env,
		HELM_CACHE_HOME: join(directory, "cache"),
		HELM_CONFIG_HOME: join(directory, "config"),
		HELM_DATA_HOME: join(directory, "data"),
	};
	return {
		directory,
		kubeconfig,
		run: (binary, args) =>
			exec(binary, ["--kubeconfig", kubeconfig, ...args], {
				env,
				timeout: 20_000,
			}),
	};
}

const failure = (status) => [
	status,
	{
		apiVersion: "v1",
		kind: "Status",
		status: "Failure",
		code: status,
		reason: status === 404 ? "NotFound" : "Forbidden",
	},
];

test("kubectl reopens a private patch file and sends the JSON CAS without inherited stdin", async (t) => {
	const path = `${secrets}/ack4405-core-drain`;
	const patch = [
		{ op: "test", path: "/metadata/uid", value: "fixed-slot-uid" },
		{ op: "test", path: "/metadata/resourceVersion", value: "3" },
		{ op: "add", path: "/data", value: { "operation.json": "e30=" } },
	];
	const requests = [];
	const fixture = await clientFixture(t, (method, url, body) => {
		if (url.pathname !== path) return failure(404);
		const object = {
			apiVersion: "v1",
			kind: "Secret",
			metadata: { name: "ack4405-core-drain", namespace },
		};
		if (method === "GET") return [200, object];
		if (method === "PATCH") {
			requests.push(body);
			return [200, { ...object, data: patch[2].value }];
		}
		return failure(403);
	});
	const file = join(fixture.directory, "drain-patch-attempted.json");
	writeFileSync(file, JSON.stringify(patch), { mode: 0o600 });
	const launch = (patchSource, input) =>
		exec(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
import { execFileSync } from "node:child_process";
const [kubeconfig, namespace, file, input] = process.argv.slice(1);
execFileSync("kubectl", ["--kubeconfig", kubeconfig, "-n", namespace, "patch", "secret", "ack4405-core-drain",
	"--type=json", "--patch-file", file, "-o", "name"], {
	input: input || undefined, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
});
`,
				fixture.kubeconfig,
				namespace,
				patchSource,
				input ?? "",
			],
			{ timeout: 20_000 },
		);
	if (process.platform === "linux") {
		await assert.rejects(
			launch("/dev/stdin", JSON.stringify(patch)),
			/open \/dev\/stdin/u,
		);
		assert.deepEqual(requests, []);
	}
	await launch(file);
	assert.deepEqual(requests, [patch]);
});

test("Helm drain uses the previous admission pair and release history within the explicit write set", async (t) => {
	const live = new Map();
	const writes = [];
	const readsHistory = [];
	const readOriginalAdmission = new Set();
	let phase = "plan-without-history";
	const deployments = ["api", "worker"].map((name) =>
		resourcePath({
			kind: "Deployment",
			metadata: { name: `agent-infra-${name}` },
		}),
	);
	const originalAdmission = [
		"MutatingAdmissionPolicy",
		"MutatingAdmissionPolicyBinding",
	].map((kind) => allowedAdmission(kind, "eci"));
	const patches = new Set([...deployments, ...originalAdmission]);
	const helmVersion = execFileSync(
		"helm",
		["version", "--template", "{{.Version}}"],
		{
			encoding: "utf8",
		},
	).trim();
	// Helm 3.18.5 merges these unstructured objects against the stored manifest and
	// resends ownership. Helm 3.22.1 recognizes the native v1 types and includes live
	// ownership in its three-way merge, so the unchanged pair needs no PATCH.
	const expectedPatches = {
		"v3.18.5": [...deployments, ...originalAdmission],
		"v3.22.1": deployments,
	}[helmVersion];
	assert(
		expectedPatches,
		`Drain write set is unverified for Helm ${helmVersion}`,
	);
	const creates = new Set(
		["ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding"].map(
			(kind) => allowedAdmission(kind, "network-compute"),
		),
	);
	const fixture = await clientFixture(t, (method, url, body) => {
		const path = url.pathname;
		if (method === "GET") {
			if (phase === "apply" && originalAdmission.includes(path))
				readOriginalAdmission.add(path);
			if (path === secrets) {
				readsHistory.push([phase, url.searchParams.get("labelSelector")]);
				if (phase === "plan-without-history") return failure(403);
				return [
					200,
					{
						kind: "SecretList",
						apiVersion: "v1",
						metadata: { resourceVersion: "1" },
						items: [...live.values()].filter(
							({ type }) => type === "helm.sh/release.v1",
						),
					},
				];
			}
			return live.has(path) ? [200, live.get(path)] : failure(404);
		}
		if (phase !== "apply") {
			writes.push([method, path]);
			return failure(403);
		}
		if (Buffer.isBuffer(body)) {
			const expected = [31, 32].find((revision) =>
				body.includes(history(revision)),
			);
			if (!expected) return failure(403);
			const name = `${secrets}/${history(expected)}`;
			if (
				(method === "POST" && expected === 32 && path === secrets) ||
				(method === "PUT" && path === name)
			) {
				writes.push([method, name]);
				const previous = live.get(`${secrets}/${history(31)}`);
				const record = {
					...previous,
					metadata: { ...previous.metadata, name: history(expected) },
				};
				live.set(name, record);
				return [method === "POST" ? 201 : 200, record];
			}
			return failure(403);
		}
		const name = method === "POST" ? resourcePath(body) : path;
		writes.push([method, name, body]);
		if (
			(method === "POST" &&
				(creates.has(name) || name === `${secrets}/${history(32)}`)) ||
			(method === "PUT" &&
				[31, 32].some((revision) => name === `${secrets}/${history(revision)}`))
		) {
			live.set(name, body);
			return [method === "POST" ? 201 : 200, body];
		}
		if (method === "PATCH" && patches.has(name)) return [200, live.get(name)];
		return failure(403);
	});
	const archive = execFileSync("git", [
		"archive",
		"a0e7df136a18543e1d799bb85e6c2d129f027f1e",
		"deploy/ack/chart",
	]);
	execFileSync("tar", ["-x", "-C", fixture.directory], { input: archive });
	const render = (mode) => {
		const text = execFileSync(
			"helm",
			[
				"template",
				release,
				join(fixture.directory, "deploy/ack/chart"),
				"--namespace",
				namespace,
				"--kube-version",
				"1.36.0",
				"--is-upgrade",
				"--set",
				`workloadNamespace=${namespace},ingress.enabled=false,agentWorkloadScheduling.enabled=true,sessionRuntimeScheduling.enabled=true,sigCorePilot=${mode}`,
				"--set-string",
				`sigCoreSdkTrialImage=ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@sha256:${"a".repeat(64)}`,
			],
			{ encoding: "utf8" },
		);
		return parseAllDocuments(text)
			.map((doc) => doc.toJSON())
			.filter((item) => item && !item.metadata.annotations?.["helm.sh/hook"]);
	};
	const rendered = (objects) =>
		objects.map((obj) => JSON.stringify(obj)).join("\n---\n");
	const original = render("new");
	const desired = render("drain");
	for (const path of originalAdmission) {
		const before = original.find((item) => resourcePath(item) === path);
		assert(before, `Original admission object missing at ${path}`);
		assert.deepEqual(
			desired.find((item) => resourcePath(item) === path),
			before,
		);
	}
	const previous = {
		name: release,
		namespace,
		version: 31,
		info: { status: "deployed" },
		manifest: rendered(original),
		config: {},
		chart: {
			metadata: { name: "agent-infra-ack", version: "0.1.0", apiVersion: "v2" },
		},
	};
	const record = {
		apiVersion: "v1",
		kind: "Secret",
		type: "helm.sh/release.v1",
		metadata: {
			name: history(31),
			namespace,
			resourceVersion: "51",
			labels: {
				name: release,
				owner: "helm",
				status: "deployed",
				version: "31",
			},
		},
		data: {
			release: Buffer.from(
				gzipSync(JSON.stringify(previous)).toString("base64"),
			).toString("base64"),
		},
	};
	live.set(resourcePath(record), record);
	for (const input of original) {
		const item = structuredClone(input);
		item.metadata.annotations = {
			...item.metadata.annotations,
			"meta.helm.sh/release-name": release,
			"meta.helm.sh/release-namespace": namespace,
		};
		item.metadata.labels = {
			...item.metadata.labels,
			"app.kubernetes.io/managed-by": "Helm",
		};
		item.metadata.resourceVersion = "7";
		live.set(resourcePath(item), item);
	}
	const chart = join(fixture.directory, "fixture");
	mkdirSync(join(chart, "templates"), { recursive: true });
	writeFileSync(
		join(chart, "Chart.yaml"),
		"apiVersion: v2\nname: agent-infra-ack\nversion: 0.1.0\n",
	);
	writeFileSync(join(chart, "templates", "scope.yaml"), rendered(desired));
	// The loopback API implements discovery and the write set only. The protected command keeps OpenAPI validation enabled.
	const args = [
		"upgrade",
		release,
		chart,
		"--namespace",
		namespace,
		"--reset-values",
		"--no-hooks",
		"--history-max",
		"0",
		"--disable-openapi-validation",
		"-o",
		"json",
	];
	const plan = [...args, "--dry-run=server"];
	await assert.rejects(
		fixture.run("helm", plan),
		/failed to query with labels/u,
	);
	assert(readsHistory.some(([stage]) => stage === "plan-without-history"));
	assert.deepEqual(writes, []);
	phase = "plan";
	await fixture.run("helm", plan);
	assert.deepEqual(writes, []);
	assert(
		readsHistory.some(
			([stage, selector]) =>
				stage === "plan" &&
				selector?.includes(`name=${release}`) &&
				selector.includes("owner=helm"),
		),
	);
	phase = "apply";
	await fixture.run("helm", args);
	const observed = (method) =>
		[
			...new Set(
				writes.filter(([verb]) => verb === method).map(([, path]) => path),
			),
		].sort();
	assert.deepEqual(
		[...readOriginalAdmission].sort(),
		[...originalAdmission].sort(),
	);
	assert.deepEqual(observed("PATCH"), [...expectedPatches].sort());
	assert.deepEqual(
		observed("POST"),
		[...creates, `${secrets}/${history(32)}`].sort(),
	);
	assert.deepEqual(
		observed("PUT"),
		[31, 32].map((revision) => `${secrets}/${history(revision)}`),
	);
	assert.deepEqual(observed("DELETE"), []);
	assert(
		readsHistory.some(
			([stage, selector]) =>
				stage === "apply" &&
				selector?.includes(`name=${release}`) &&
				selector.includes("owner=helm"),
		),
	);
	for (const [, path, patch] of writes.filter(
		([verb, path]) => verb === "PATCH" && path.includes("mutatingadmission"),
	)) {
		assert.deepEqual(patch, {
			metadata: {
				annotations: {
					"meta.helm.sh/release-name": release,
					"meta.helm.sh/release-namespace": namespace,
				},
				...(!original.find((item) => resourcePath(item) === path).metadata
					.labels?.["app.kubernetes.io/managed-by"] && {
					labels: { "app.kubernetes.io/managed-by": "Helm" },
				}),
			},
		});
	}
});
