import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { parseAllDocuments } from "yaml";
import { decodeHelmRelease } from "../deploy/ack/copy-helm-history.ts";
import { assemblyCreateGuard } from "../deploy/ack/isolated-publication-admission.ts";
import * as assembly from "../deploy/ack/isolated-publication-assembly.ts";

const namespace = "ack-community-m1-4405";
const release = "ack4519-d215";
const history = (revision) => `sh.helm.release.v1.${release}.v${revision}`;
const admission = "admissionregistration.k8s.io";
const chart = fileURLToPath(new URL("../deploy/ack/chart", import.meta.url));
const version = "v3.18.5";
const config = Buffer.from("export default {};").toString("base64");
const fixtureRepo = "AgoraIO-Extensions/agent-infra";
const fixturePlanRun = "actions/runs/101/attempts/1";
const fixturePlanCheck = "check-runs/201";
const fixturePlanLog = "actions/jobs/201/logs";

function githubEvidence(receipt, { a: plan, b: current }) {
	const fixturePlanSha = plan.sha;
	const fixtureAncestry = `compare/${plan.sha}...${current.sha}?per_page=1`;
	const fixtureList = `actions/workflows/440870304/runs?branch=main&event=workflow_dispatch&status=success&head_sha=${plan.sha}&per_page=20`;
	const repo = { full_name: fixtureRepo, id: 456, owner: { id: 123 } };
	const run = {
		id: 101,
		run_attempt: 1,
		workflow_id: 440870304,
		check_suite_id: 301,
		path: ".github/workflows/assemble-ack-4405-publication.yml",
		event: "workflow_dispatch",
		head_branch: "main",
		display_title: "ack-4405-publication | plan",
		status: "completed",
		conclusion: "success",
		repository: repo,
		head_repository: repo,
		head_sha: fixturePlanSha,
	};
	return {
		[fixtureList]: { total_count: 1, workflow_runs: [run] },
		[fixturePlanRun]: run,
		[`${fixturePlanRun}/jobs`]: {
			total_count: 1,
			jobs: [
				{
					id: 201,
					name: "assemble",
					run_id: 101,
					run_attempt: 1,
					head_sha: fixturePlanSha,
					status: "completed",
					conclusion: "success",
					steps: [
						"Download trusted executor code",
						"Assemble original ACK publication channel",
					].map((name) => ({ name, conclusion: "success" })),
				},
			],
		},
		[fixturePlanCheck]: {
			id: 201,
			head_sha: fixturePlanSha,
			status: "completed",
			conclusion: "success",
			check_suite: { id: 301 },
			app: { slug: "github-actions" },
			details_url: `https://github.com/${fixtureRepo}/actions/runs/101/job/201`,
			deployment: {
				id: 401,
				environment: "ack-4405-publication-assembly",
				original_environment: "ack-4405-publication-assembly",
				repository_url: `https://api.github.com/repos/${fixtureRepo}`,
			},
		},
		[fixturePlanLog]: `2026-05-08T09:00:00.0000000Z ${JSON.stringify(receipt)}`,
		[`git/commits/${fixturePlanSha}`]: {
			sha: fixturePlanSha,
			tree: { sha: plan.tree },
		},
		[fixtureAncestry]: {
			status: "ahead",
			base_commit: { sha: fixturePlanSha },
			merge_base_commit: { sha: fixturePlanSha },
		},
	};
}

function cliSources(directory, baselineReleaseHash, env) {
	const root = join(directory, "executor");
	const ack = join(root, "deploy", "ack");
	mkdirSync(ack, { recursive: true });
	const original = new URL("../deploy/ack/", import.meta.url);
	const name = "isolated-publication-assembly.ts";
	const entry = readFileSync(new URL(name, original), "utf8");
	// Replace only the pinned real-history hash with the synthetic release's hash.
	const cli = entry.replace(
		/const originalReleaseHash = "[a-f0-9]{64}";/u,
		`const originalReleaseHash = "${baselineReleaseHash}";`,
	);
	assert.notEqual(cli, entry);
	writeFileSync(join(ack, name), cli);
	writeFileSync(join(root, "package.json"), '{"type":"module"}\n');
	symlinkSync(
		fileURLToPath(new URL("../node_modules", import.meta.url)),
		join(root, "node_modules"),
	);
	for (const path of [
		"chart",
		"configuration-source-preflight.ts",
		"copy-helm-history.ts",
		"github-oidc-credential.ts",
		"isolated-maintenance-target.ts",
		"isolated-publication-admission.ts",
		"isolated-publication-drift.ts",
		"isolated-publication-plan.ts",
		"template-publication-deploy.ts",
	])
		symlinkSync(fileURLToPath(new URL(path, original)), join(ack, path));
	const git = (...args) =>
		execFileSync("git", ["-C", root, ...args], {
			env,
			encoding: "utf8",
		}).trim();
	git("init", "--quiet");
	const commit = (message) => {
		git("add", "--all");
		git(
			"-c",
			"user.name=Assembly fixture",
			"-c",
			"user.email=assembly@example.invalid",
			"commit",
			"--quiet",
			"--no-gpg-sign",
			"-m",
			message,
		);
		return {
			sha: git("rev-parse", "HEAD"),
			tree: git("rev-parse", "HEAD^{tree}"),
		};
	};
	const a = commit("Synthetic original plan source");
	writeFileSync(
		join(root, "unrelated.txt"),
		"A later main change outside assembly.\n",
	);
	const b = commit("Synthetic later apply source");
	return {
		sources: { a, b },
		cliPath: realpathSync(join(ack, name)),
		checkout: (sha) => git("checkout", "--quiet", "--detach", sha),
	};
}
const registry = "hub.agoralab.co/server/eep/agent-infra/";
const appSource = "822f676d592daec87c3e6613468d32023e972353";
const originalCodex =
	"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@sha256:47e821c9342c429f1198b509cc48c833686392f4be12175ed05b6b4c1919df6f";
const original = {
	publicOrigin: "https://localhost:18451",
	ingress: { enabled: false },
	secrets: {
		apiConfiguration: "ack4519-api-configuration-fixture",
		workerConfiguration: "ack4519-worker-configuration-fixture",
	},
	images: {
		web: `${registry}web@sha256:15b9b341cfba971c53946a6e34a407d456cf10bde319c8a309199b9618f4c0a0`,
		api: `${registry}platform-api@sha256:0b05582eb54efae057e2070e915a3d31e39fa23937a4225ca7d5b5cd84d93058`,
		worker: `${registry}platform-worker@sha256:408419ad4ee953d29f7849024c92517ff5d81d8185e236740c2162acc6456194`,
		directory: `${registry}enterprise-directory-sync@sha256:81bd6b32f848ec2b751e80a456a21684126d97630932982f3a3ae5e49a4404b9`,
		runtimeHost: { digest: `sha256:${"1".repeat(64)}` },
	},
	postgres: {
		enabled: true,
		adminSecret: "fixture-db",
		initializationSecret: "fixture-init",
	},
	sigCorePilot: "new",
	sigCoreSdkTrialImage: originalCodex,
	sessionRuntimeScheduling: { enabled: true },
	agentWorkloadScheduling: { enabled: true },
	configuration: {
		enabled: true,
		api: { "configuration.mjs": config, 2: config, 10: config },
		worker: {
			"configuration.mjs": Buffer.from(
				'if(runtimeDigest!=="sha256:b9a23f5d9fc8c386f399da598f55183e867d4a4df39a68f3bc747674063a6183") throw Error();',
			).toString("base64"),
			"worker-network.mjs": config,
			"template-publication.mjs": config,
		},
	},
};
const definitions = {
	Namespace: ["", "namespaces"],
	PersistentVolumeClaim: ["", "persistentvolumeclaims"],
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
	`${groupURL(group)}${group === admission || resource === "namespaces" ? "" : `/namespaces/${namespace}`}/${resource}/${name}`;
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
			return execFileSync("which", ["helm"], { encoding: "utf8" }).trim();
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

let toolDirectory;
let helm;
before(() => {
	toolDirectory = mkdtempSync(join(tmpdir(), "assembly-helm-tools-"));
	helm = pinnedHelm(toolDirectory);
});
after(() => {
	if (toolDirectory) rmSync(toolDirectory, { recursive: true, force: true });
});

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

// Decode only the Kubernetes Unknown, Secret and ObjectMeta fields used by Helm's history driver.
// The fixture does not infer object names, payloads or release status from request URLs.
function protobufFields(bytes) {
	let offset = 0;
	const varint = () => {
		let value = 0;
		for (let shift = 0; shift <= 49; shift += 7) {
			assert.ok(offset < bytes.length);
			const octet = bytes[offset++];
			value += (octet & 127) * 2 ** shift;
			if ((octet & 128) === 0) return value;
		}
		assert.fail("unsupported protobuf varint");
	};
	const fields = [];
	while (offset < bytes.length) {
		const tag = varint();
		const type = tag % 8;
		if (type === 0) {
			varint();
			continue;
		}
		assert.equal(type, 2, "unexpected Kubernetes protobuf wire type");
		const size = varint();
		assert.ok(offset + size <= bytes.length);
		fields.push([tag >>> 3, bytes.subarray(offset, offset + size)]);
		offset += size;
	}
	return (number) =>
		fields.filter(([field]) => field === number).map(([, value]) => value);
}

function protobufSecret(bytes) {
	assert.equal(bytes.subarray(0, 4).toString("hex"), "6b387300");
	const outer = protobufFields(bytes.subarray(4));
	const type = protobufFields(outer(1)[0]);
	const secret = protobufFields(outer(2)[0]);
	const meta = protobufFields(secret(1)[0]);
	const map = (entries, decode) =>
		Object.fromEntries(
			entries.map((entry) => {
				const field = protobufFields(entry);
				return [field(1)[0].toString(), decode(field(2)[0])];
			}),
		);
	return {
		apiVersion: type(1)[0].toString(),
		kind: type(2)[0].toString(),
		type: secret(3)[0].toString(),
		metadata: {
			name: meta(1)[0].toString(),
			namespace: meta(3)[0].toString(),
			uid: meta(5)[0]?.toString(),
			resourceVersion: meta(6)[0]?.toString(),
			labels: map(meta(11), String),
		},
		data: map(secret(2), (value) => value.toString("base64")),
	};
}

async function fixture(t) {
	const directory = mkdtempSync(join(tmpdir(), "assembly-helm-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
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
			"--kube-version=1.36.1",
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
			uid: "fixture-history-29",
			resourceVersion: "1",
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
		["/version", { gitVersion: "v1.36.1", major: "1", minor: "36" }],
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
						namespaced: group !== admission && name !== "namespaces",
						shortNames: name === "persistentvolumeclaims" ? ["pvc"] : [],
						verbs: ["get", "list", "create", "patch", "update", "delete"],
					})),
			},
		]),
	]);
	const denied = new Set();
	const reviewRequests = [];
	const createProbes = [];
	const rolloutReads = [];
	const reads = [];
	let requestCount = 0;
	const behavior = {};
	const baselineReleaseHash = createHash("sha256")
		.update(r29.data.release)
		.digest("hex");
	const server = createServer(async (request, response) => {
		requestCount += 1;
		const { pathname, searchParams } = new URL(request.url, "http://127.0.0.1");
		const method = request.method;
		if (method === "GET")
			reads.push({ path: pathname, reviews: reviewRequests.length });
		if (method === "GET" && behavior.rejectRead?.(pathname)) {
			response.writeHead(403, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify({
					apiVersion: "v1",
					kind: "Status",
					status: "Failure",
					reason: "Forbidden",
					code: 403,
				}),
			);
			return;
		}
		let result = discovery.get(pathname);
		if (method === "GET" && pathname === secrets) {
			result = {
				apiVersion: "v1",
				kind: "SecretList",
				items: [...live.values()].filter(
					(object) => object.type === "helm.sh/release.v1",
				),
			};
		} else if (
			method === "GET" &&
			pathname === named("apps", "deployments", "").slice(0, -1)
		) {
			const selector = searchParams.get("fieldSelector");
			rolloutReads.push({
				selector,
				watch: searchParams.get("watch"),
				initial: searchParams.get("sendInitialEvents"),
			});
			const item = selector?.startsWith("metadata.name=")
				? live.get(`${pathname}/${selector.slice(14)}`)
				: undefined;
			if (searchParams.get("watch") === "true") {
				const events = item ? [{ type: "ADDED", object: item }] : [];
				if (searchParams.get("sendInitialEvents") === "true") {
					// Streaming list clients publish their initial cache only after this bookmark.
					events.push({
						type: "BOOKMARK",
						object: {
							apiVersion: "apps/v1",
							kind: "Deployment",
							metadata: {
								resourceVersion: "2",
								annotations: { "k8s.io/initial-events-end": "true" },
							},
						},
					});
				}
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(
					events.map((event) => `${JSON.stringify(event)}\n`).join(""),
				);
				return;
			}
			result = {
				apiVersion: "apps/v1",
				kind: "DeploymentList",
				metadata: { resourceVersion: "2" },
				items: item ? [item] : [],
			};
		} else if (method === "GET") {
			result ??= live.get(pathname);
		} else {
			const chunks = [];
			for await (const chunk of request) chunks.push(chunk);
			const bytes = Buffer.concat(chunks);
			if (
				pathname === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews" &&
				method === "POST"
			) {
				const query = JSON.parse(bytes.toString());
				const attrs = query.spec.resourceAttributes;
				reviewRequests.push(attrs);
				const allowed = !behavior.deny?.(attrs);
				behavior.afterReview?.();
				response.writeHead(201, { "Content-Type": "application/json" });
				response.end(JSON.stringify({ ...query, status: { allowed } }));
				return;
			}
			if (method === "POST" && searchParams.get("dryRun") === "All") {
				const object = JSON.parse(bytes.toString());
				createProbes.push({ pathname, object });
				const denied =
					!behavior.ignoreCreateGuard && object.metadata.name !== history(30);
				response.writeHead(denied ? 403 : 201, {
					"Content-Type": "application/json",
				});
				response.end(
					JSON.stringify(
						denied
							? {
									apiVersion: "v1",
									kind: "Status",
									status: "Failure",
									reason: "Forbidden",
									code: 403,
									message:
										"ValidatingAdmissionPolicy 'ack4405-publication-assembly-create' with binding 'ack4405-publication-assembly-create' denied request: ACK_4405_PUBLICATION_CREATE_OUTSIDE_APPROVED_PLAN",
								}
							: object,
					),
				);
				return;
			}
			const historyRequest =
				request.headers["content-type"]?.includes("protobuf");
			const body = historyRequest
				? protobufSecret(bytes)
				: bytes.length
					? JSON.parse(bytes.toString())
					: undefined;
			const path = method === "POST" ? objectPath(body) : pathname;
			writes.push({ method, path, requestPath: pathname, body });
			if (method === "PATCH")
				behavior.observePatch?.(pathname, searchParams, body);
			if (
				denied.has(`${method} ${path}`) ||
				behavior.rejectWrite?.(method, path)
			) {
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
			// Capture native requests before simulating admission and server readback.
			// Readiness is supplied only for deployments reached by an actual PATCH.
			if (method === "DELETE") {
				live.delete(path);
				result = { apiVersion: "v1", kind: "Status", status: "Success" };
			} else if (method === "PATCH") {
				result = live.get(path);
				if (behavior.deploymentReadback && result?.kind === "Deployment") {
					const pending = live.get(named("", "secrets", history(30)));
					const declared = docs(
						decodeHelmRelease(pending.data.release).manifest,
					).find((object) => objectPath(object) === path);
					const { metadata, spec } = declared;
					result = {
						...declared,
						metadata: {
							...metadata,
							namespace,
							uid: result.metadata.uid,
							resourceVersion: "2",
							generation: 2,
							annotations: {
								...result.metadata.annotations,
								...metadata.annotations,
							},
						},
						status: {
							observedGeneration: 2,
							updatedReplicas: spec.replicas ?? 1,
							replicas: spec.replicas ?? 1,
							availableReplicas: spec.replicas ?? 1,
						},
					};
					live.set(path, result);
				}
			} else {
				if (body.type === "helm.sh/release.v1") {
					const uid =
						live.get(path)?.metadata.uid ??
						`fixture-history-${body.metadata.labels.version}`;
					result = {
						...body,
						metadata: {
							...body.metadata,
							namespace,
							uid,
							resourceVersion: "2",
						},
					};
				} else
					result = {
						...body,
						metadata: {
							...body.metadata,
							namespace,
							uid: `fixture-${body.metadata.name}`,
							resourceVersion: "2",
						},
					};
				live.set(path, result);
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
					message: `${pathname.split("/").at(-2)} "${pathname.split("/").at(-1)}" not found`,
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
	const bin = join(directory, "bin");
	mkdirSync(bin);
	const bindKubeconfig = `
const configFlag = args.indexOf("--kubeconfig");
if (configFlag === -1 && (process.argv[1].endsWith("/kubectl") || args[0] === "upgrade")) throw new Error("missing fixture kubeconfig");
if (configFlag !== -1) {
	const config = JSON.parse(require("node:fs").readFileSync(args[configFlag + 1], "utf8"));
	const assert = require("node:assert/strict");
	assert.equal(config.clusters[0].cluster.server, "https://kubernetes.default.svc");
	assert.equal(config.users[0].user.exec.args[1], "assembly-fixture");
	args[configFlag + 1] = ${JSON.stringify(kubeconfig)};
}
`;
	const kubectl = execFileSync("which", ["kubectl"], {
		encoding: "utf8",
	}).trim();
	writeFileSync(
		join(bin, "kubectl"),
		`#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
${bindKubeconfig}
const result = spawnSync(${JSON.stringify(kubectl)}, args, { stdio: "inherit" });
process.exitCode = result.status ?? 1;
`,
		{ mode: 0o700 },
	);
	// Only the loopback fixture lacks an OpenAPI schema. Keep the production runner's subprocess adapter.
	writeFileSync(
		join(bin, "helm"),
		`#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
${bindKubeconfig}
if (args[0] === "upgrade") args.push("--disable-openapi-validation");
if (args.includes("--dry-run=server") && process.env.FIXTURE_ASSEMBLY_RENDER_DRIFT === "true") {
	const input = require("node:fs").readFileSync(0, "utf8");
	const result = spawnSync(${JSON.stringify(helm)}, args, { input, encoding: "utf8" });
	if (result.status !== 0) { process.stderr.write(result.stderr); process.exit(result.status ?? 1); }
	const receipt = JSON.parse(result.stdout);
	const altered = receipt.manifest.replace("sizeLimit: 8Mi", "sizeLimit: 2Gi");
	if (receipt.manifest === altered) throw new Error("fixture volume not found");
	process.stdout.write(JSON.stringify({ ...receipt, manifest: altered }));
	return;
}
const result = spawnSync(${JSON.stringify(helm)}, args, { stdio: "inherit" });
process.exitCode = result.status ?? 1;
`,
		{ mode: 0o700 },
	);
	const { sources, cliPath, checkout } = cliSources(
		directory,
		baselineReleaseHash,
		env,
	);
	const evidenceFor = (receipt) => githubEvidence(receipt, sources);
	const evidenceFile = join(directory, "github-evidence.json");
	const evidenceRequests = join(directory, "github-requests.txt");
	const githubFixture = join(directory, "github-fixture.mjs");
	writeFileSync(
		githubFixture,
		`
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
const evidence = JSON.parse(readFileSync(${JSON.stringify(evidenceFile)}, "utf8"));
const prefix = "https://api.github.com/repos/AgoraIO-Extensions/agent-infra/";
globalThis.fetch = async (url, options) => {
	assert.ok(url.startsWith(prefix));
	const path = url.slice(prefix.length);
	appendFileSync(${JSON.stringify(evidenceRequests)}, path + "\\n");
	assert.equal(options.headers.Authorization, "Bearer fixture-token");
	assert.equal(options.redirect, path.endsWith("/logs") ? "follow" : "error");
	if (!Object.hasOwn(evidence, path)) return { ok: false, url };
	const entry = evidence[path];
	if (Number.isInteger(entry)) return { ok: false, url, status: entry };
	const body = path.endsWith("/logs") ? entry : JSON.stringify(entry);
	return { ok: true, url, text: async () => body };
};
`,
	);
	let evidence = {};
	const startOperation = (
		operation,
		approved = "",
		source = "a",
		reference = "",
		{ mismatch, token = "fixture-token" } = {},
	) =>
		new Promise((resolve, reject) => {
			const writesBefore = writes.length;
			const rolloutsBefore = rolloutReads.length;
			const current = source === "a" ? sources.a : sources.b;
			checkout(current.sha);
			writeFileSync(
				join(directory, "executor-commit.json"),
				JSON.stringify({
					sha: mismatch === "sha" ? sources.a.sha : current.sha,
					tree: { sha: mismatch === "tree" ? sources.a.tree : current.tree },
				}),
			);
			writeFileSync(evidenceFile, JSON.stringify(evidence));
			writeFileSync(evidenceRequests, "");
			const child = spawn(
				process.execPath,
				["--import", githubFixture, cliPath],
				{
					env: {
						...env,
						PATH: `${bin}:${env.PATH}`,
						RUNNER_TEMP: directory,
						GH_TOKEN: token,
						KUBERNETES_OIDC_AUDIENCE: "assembly-fixture",
						GITHUB_REPOSITORY: fixtureRepo,
						GITHUB_EVENT_NAME: "workflow_dispatch",
						GITHUB_REF: "refs/heads/main",
						GITHUB_REF_PROTECTED: source === "untrusted" ? "false" : "true",
						GITHUB_WORKFLOW_REF: `${fixtureRepo}/.github/workflows/assemble-ack-4405-publication.yml@refs/heads/main`,
						GITHUB_SHA: current.sha,
						GITHUB_REPOSITORY_OWNER_ID: "123",
						GITHUB_REPOSITORY_ID: "456",
						GITHUB_RUN_ID: operation === "plan" ? "101" : "102",
						GITHUB_RUN_ATTEMPT: "1",
						ACK_4405_PUBLICATION_COMMAND: operation,
						ACK_4405_PUBLICATION_PLAN: approved,
						ACK_4405_PUBLICATION_PLAN_RUN: reference,
						KUBE_FEATURE_WatchListClient: "true",
						FIXTURE_ASSEMBLY_RENDER_DRIFT: String(
							behavior.renderDrift === true,
						),
					},
					timeout: 90_000,
					killSignal: "SIGKILL",
				},
			);
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (data) => {
				stdout += data;
			});
			child.stderr.on("data", (data) => {
				stderr += data;
			});
			child.on("error", reject);
			child.on("close", (code, signal) => {
				if (code === 0) {
					try {
						const receipt = JSON.parse(stdout);
						if (operation === "plan") evidence = evidenceFor(receipt);
						resolve(receipt);
					} catch (error) {
						reject(error);
					}
					return;
				}
				const detail = stderr.trim().slice(0, 500);
				const rollout =
					rolloutReads.length > rolloutsBefore
						? ` lastRollout=${JSON.stringify(rolloutReads.at(-1))}`
						: "";
				reject(
					new Error(
						`assembly ${operation} exited code=${code} signal=${signal} nativeWrites=${writes.length - writesBefore}${rollout}${detail ? `: ${detail}` : ""}`,
					),
				);
			});
		});
	return {
		invoke,
		startOperation,
		sources,
		evidenceFor,
		apiRequests: () =>
			readFileSync(evidenceRequests, "utf8").trim().split("\n").filter(Boolean),
		setEvidence: (value) => {
			evidence = value;
		},
		baseline,
		baselineReleaseHash,
		installed,
		writes,
		live,
		denied,
		reviewRequests,
		createProbes,
		rolloutReads,
		reads,
		countRequests: () => requestCount,
		behavior,
		directory,
		kubeconfig,
		env,
	};
}

test("pinned Helm atomic rollback preserves the old admin ConfigMap before a failing middle update", async (t) => {
	for (const retain of [false, true])
		await t.test(retain ? "retained" : "old behavior", async (t) => {
			const client = await fixture(t);
			const makeConfig = (name, value) => ({
				apiVersion: "v1",
				kind: "ConfigMap",
				metadata: {
					name,
					namespace,
					labels: { "app.kubernetes.io/managed-by": "Helm" },
					annotations: {
						"meta.helm.sh/release-name": release,
						"meta.helm.sh/release-namespace": namespace,
					},
				},
				data: { scope: value },
			});
			const previous = { ...makeConfig("old-admin", "old"), immutable: true };
			const candidate = { ...makeConfig("new-admin", "new"), immutable: true };
			const web = makeConfig("admin-web-mount", "old");
			const baseHistory = client.live.get(named("", "secrets", history(29)));
			const record = decodeHelmRelease(baseHistory.data.release);
			record.manifest = manifestOf([previous, web]);
			baseHistory.data.release = Buffer.from(
				gzipSync(JSON.stringify(record)).toString("base64"),
			).toString("base64");
			client.live.clear();
			for (const item of [baseHistory, previous, web])
				client.live.set(objectPath(item), item);
			const rawChart = join(client.directory, "admin-test-chart");
			mkdirSync(join(rawChart, "templates"), { recursive: true });
			writeFileSync(
				join(rawChart, "Chart.yaml"),
				"apiVersion: v2\nname: admin-mount\nversion: 1.0.0\n",
			);
			writeFileSync(
				join(rawChart, "templates/configmaps.yaml"),
				manifestOf([
					candidate,
					{ ...web, data: { scope: "new" } },
					...(retain ? [previous] : []),
				]),
			);
			let failed = false;
			client.behavior.rejectWrite = (method, path) => {
				if (failed || method !== "PATCH" || path !== objectPath(web))
					return false;
				failed = true;
				assert.ok(
					client.live.has(objectPath(candidate)),
					"the candidate exists when the middle patch fails",
				);
				assert.equal(client.live.get(objectPath(previous)), previous);
				return true;
			};
			const outcome = await new Promise((resolve) => {
				const child = spawn(
					helm,
					[
						"upgrade",
						release,
						rawChart,
						"--kubeconfig",
						client.kubeconfig,
						"-n",
						namespace,
						"--no-hooks",
						"--atomic",
						"--wait",
						"--history-max",
						"0",
						"--timeout",
						"3s",
						"--disable-openapi-validation",
					],
					{ env: client.env, timeout: 15000 },
				);
				let stderr = "";
				child.stderr.on("data", (output) => {
					stderr += output;
				});
				child.on("close", (code) => resolve({ code, stderr }));
			});
			assert.equal(outcome.code, 1, outcome.stderr);
			assert.equal(failed, true, outcome.stderr);
			assert.equal(client.live.get(objectPath(previous)), previous);
			assert.equal(client.live.has(objectPath(candidate)), !retain);
			if (retain) {
				assert.match(
					outcome.stderr,
					/has been rolled back due to atomic being set/u,
				);
				assert.ok(client.live.has(named("", "secrets", history(31))));
			} else {
				assert.match(outcome.stderr, /no ConfigMap with the name .*old-admin/u);
			}
		});
});

test("production ownership readback preserves managedFields through fixed kubectl", async (t) => {
	const client = await fixture(t);
	const pinned = "v1.36.6";
	let kubectl;
	try {
		const binary = execFileSync("which", ["kubectl"], {
			encoding: "utf8",
		}).trim();
		const info = JSON.parse(
			execFileSync(binary, ["version", "--client", "-o", "json"], {
				encoding: "utf8",
			}),
		);
		if (info.clientVersion.gitVersion === pinned) kubectl = binary;
	} catch {
		/* Hosted CI can use the official pinned download below. */
	}
	if (!kubectl) {
		const checksums = {
			"darwin-arm64":
				"1cf735c3d35ccfec28d0618784cb06a4614d2c42aade28b6be0eab76a2ffb623",
			"linux-x64":
				"29818b6729dc9262b692307470d0558d027725e738be5dd47c760261868a2634",
		};
		const checksum = checksums[`${process.platform}-${process.arch}`];
		assert.ok(checksum, `Install kubectl ${pinned} on PATH`);
		const arch = process.arch === "x64" ? "amd64" : process.arch;
		const bytes = execFileSync(
			"curl",
			[
				"--fail",
				"--silent",
				"--show-error",
				"--location",
				"--proto",
				"=https",
				"--max-time",
				"65",
				`https://dl.k8s.io/release/${pinned}/bin/${process.platform}/${arch}/kubectl`,
			],
			{ maxBuffer: 100 * 1024 * 1024 },
		);
		assert.equal(createHash("sha256").update(bytes).digest("hex"), checksum);
		kubectl = join(client.directory, "kubectl");
		writeFileSync(kubectl, bytes, { mode: 0o700 });
	}
	const declared = {
		apiVersion: `${admission}/v1`,
		kind: "MutatingAdmissionPolicy",
		metadata: {
			name: "admin-ownership-fixture",
			labels: { "app.kubernetes.io/managed-by": "Helm" },
		},
		spec: {},
	};
	const annotations = {
		"meta.helm.sh/release-name": "agent-infra",
		"meta.helm.sh/release-namespace": "agent-infra",
	};
	const installed = {
		...declared,
		metadata: {
			...declared.metadata,
			uid: "fixture",
			resourceVersion: "5",
			annotations,
			managedFields: [
				{
					manager: "helm",
					operation: "Update",
					apiVersion: declared.apiVersion,
					fieldsType: "FieldsV1",
					fieldsV1: {
						"f:metadata": {
							"f:annotations": Object.fromEntries(
								Object.keys(annotations).map((key) => [`f:${key}`, {}]),
							),
						},
					},
				},
			],
		},
	};
	client.live.set(objectPath(declared), installed);
	let dryRuns = 0;
	client.behavior.observePatch = (path, query, body) => {
		assert.equal(path, objectPath(declared));
		assert.equal(query.get("dryRun"), "All");
		assert.equal(query.get("fieldManager"), "helm");
		assert.deepEqual(body, { metadata: { annotations } });
		dryRuns++;
	};
	const module = new URL(
		"../deploy/ack/production-publication-admin-prepare.ts",
		import.meta.url,
	).href;
	const result = await new Promise((resolve) => {
		const script = `
import { execFileSync } from "node:child_process";
import { statSync, readFileSync } from "node:fs";
import { checkAdministratorNativeOwnership } from ${JSON.stringify(module)};
const [kubectl, kubeconfig, directory] = process.argv.slice(1);
const invoke = (args, input) => {
  const file = args.find(arg => arg.startsWith("--patch-file="))?.split("=")[1];
  if (file && ((statSync(file).mode & 0o777) !== 0o600 || input !== undefined)) throw Error("unsafe patch input");
  return execFileSync(kubectl, ["--kubeconfig", kubeconfig, ...args], { input, encoding: "utf8" });
};
const { reassertedOwnership } = checkAdministratorNativeOwnership(readFileSync(0, "utf8"), directory, invoke);
process.stdout.write(String(reassertedOwnership));
`;
		const child = spawn(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				script,
				kubectl,
				client.kubeconfig,
				client.directory,
			],
			{ env: client.env },
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (output) => {
			stdout += output;
		});
		child.stderr.on("data", (output) => {
			stderr += output;
		});
		child.stdin.end(JSON.stringify(declared));
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});
	assert.equal(result.code, 0, result.stderr);
	assert.equal(result.stdout, "1");
	assert.equal(dryRuns, 1);
	assert.deepEqual(client.live.get(objectPath(declared)), installed);
});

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
		"fixture-publication",
		original,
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

test("the CLI applies the current plan format from an earlier source with exactly 17 native Helm requests", (t) =>
	assertEarlierSourceApply(t, "current"));

test("the CLI applies the legacy plan format from an earlier source with exactly 17 native Helm requests", (t) =>
	assertEarlierSourceApply(t, "legacy"));

async function assertEarlierSourceApply(t, format) {
	const client = await fixture(t);
	const prepared = await client.invoke(true);
	assert.equal(prepared.version, 30);
	assert.deepEqual(client.writes, []);
	addFixtureSupply(client);
	const currentPlan = await client.startOperation("plan");
	const receipt =
		format === "legacy"
			? legacyApproval(client, currentPlan, prepared.manifest)
			: currentPlan;
	client.setEvidence(client.evidenceFor(receipt));
	const plan = receipt.writes;
	assert.deepEqual(client.writes, []);
	installCreateGuard(client, receipt);
	client.behavior.deploymentReadback = true;
	const allowed = exactPermissions(client.baseline).map(key);
	const accessKey = ({ verb, group, resource, namespace, name }) =>
		key(
			name === undefined
				? [verb, group, resource, namespace]
				: [verb, group, resource, namespace, name],
		);
	client.behavior.deny = (attrs) => !allowed.includes(accessKey(attrs));
	const applied = await client.startOperation(
		"apply",
		receipt.plan,
		"b",
		"101/1",
	);
	assert.equal(applied.status, "deployed");
	assert.equal(applied.observedRevision, 30);
	assert.equal(applied.plan, receipt.plan);
	assert.equal(applied.executorSource, client.sources.b.sha);
	assert.equal(applied.executorTree, client.sources.b.tree);
	assert.deepEqual(applied.planExecutor, {
		source: client.sources.a.sha,
		tree: client.sources.a.tree,
		run: "101",
		attempt: "1",
	});
	assert.deepEqual(client.reviewRequests.map(accessKey).sort(), allowed.sort());
	assert.equal(client.createProbes.length, 4);
	assert.deepEqual(
		[
			...new Set(
				client.rolloutReads
					.filter(({ initial }) => initial === "true")
					.map(({ selector }) => selector),
			),
		].sort(),
		[
			"metadata.name=agent-infra-api",
			"metadata.name=agent-infra-web",
			"metadata.name=agent-infra-worker",
		],
	);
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

	const historyWrites = client.writes.filter(
		({ body }) => body?.type === "helm.sh/release.v1",
	);
	assert.deepEqual(
		historyWrites.map(({ method, requestPath, body }) => {
			const stored = decodeHelmRelease(body.data.release);
			assert.equal(body.metadata.namespace, "");
			assert.equal(body.metadata.labels.name, release);
			assert.equal(body.metadata.labels.owner, "helm");
			assert.equal(body.metadata.labels.status, stored.info.status);
			assert.equal(body.metadata.labels.version, String(stored.version));
			assert.equal(stored.name, release);
			assert.equal(stored.namespace, namespace);
			assert.equal(
				assembly.renderedHash(stored.manifest),
				assembly.renderedHash(
					stored.version === 29 ? client.baseline : prepared.manifest,
				),
			);
			return [
				method,
				requestPath,
				body.metadata.name,
				stored.version,
				stored.info.status,
			];
		}),
		[
			["POST", secrets, history(30), 30, "pending-upgrade"],
			["PUT", `${secrets}/${history(29)}`, history(29), 29, "superseded"],
			["PUT", `${secrets}/${history(30)}`, history(30), 30, "deployed"],
		],
	);

	const readHistory = (name) => client.live.get(named("", "secrets", name));
	const absent = ({ group, resource, name }) =>
		!client.live.has(named(group, resource, name));
	assert.equal(
		assembly.confirmAssemblyHistory(
			plan,
			"fixture-history-29",
			readHistory,
			absent,
		).current.version,
		30,
	);
	for (const mutate of [
		(object) => {
			object.metadata.uid = "different-uid";
		},
		(object) => {
			object.metadata.labels.name = "another-release";
		},
		(object) => {
			const stored = decodeHelmRelease(object.data.release);
			stored.name = "another-release";
			stored.version = 11;
			object.data.release = Buffer.from(
				gzipSync(JSON.stringify(stored)).toString("base64"),
			).toString("base64");
		},
	]) {
		assert.throws(
			() =>
				assembly.confirmAssemblyHistory(
					plan,
					"fixture-history-29",
					(name) => {
						const object = structuredClone(readHistory(name));
						if (name === history(29)) mutate(object);
						return object;
					},
					absent,
				),
			/APPLY_UNKNOWN/,
		);
	}

	const patch = (kind, name) =>
		client.writes.find(
			({ method, path }) =>
				method === "PATCH" && path === named(...definitions[kind], name),
		).body;
	const fromBaseline = (kind, name) =>
		docs(client.baseline).find(
			(object) => object.kind === kind && object.metadata.name === name,
		);
	const postgres = fromBaseline("StatefulSet", "agent-infra-postgres");
	assert.deepEqual(patch(postgres.kind, postgres.metadata.name), {
		spec: { volumeClaimTemplates: postgres.spec.volumeClaimTemplates },
	});
	const validation = fromBaseline(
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
}

test("an unverifiable plan run or current source leaves the official entry at zero writes", async (t) => {
	const client = await fixture(t);
	addFixtureSupply(client);
	const receipt = await client.startOperation("plan");
	const requestCount = client.countRequests();
	for (const mismatch of ["sha", "tree"]) {
		await assert.rejects(
			client.startOperation("plan", "", "b", "", { mismatch }),
			/UNTRUSTED_SOURCE/,
		);
		await assert.rejects(
			client.startOperation("apply", receipt.plan, "b", "101/1", { mismatch }),
			/UNTRUSTED_SOURCE/,
		);
	}
	for (const reference of ["999/1", "101/2", "102/1"]) {
		await assert.rejects(
			client.startOperation("apply", receipt.plan, "b", reference),
			/PLAN_SOURCE_UNVERIFIED/,
		);
	}
	await assert.rejects(
		client.startOperation("apply", receipt.plan, "b", "101/1", { token: "" }),
		/PLAN_SOURCE_UNVERIFIED/,
	);
	assert.deepEqual(client.apiRequests(), []);
	for (const status of [401, 403, 429]) {
		client.setEvidence({
			...client.evidenceFor(receipt),
			[fixturePlanCheck]: status,
		});
		await assert.rejects(
			client.startOperation("apply", receipt.plan, "b", "101/1"),
			/PLAN_SOURCE_UNVERIFIED/,
		);
		assert.deepEqual(client.apiRequests(), [
			fixturePlanRun,
			`${fixturePlanRun}/jobs`,
			fixturePlanCheck,
		]);
	}
	client.setEvidence(client.evidenceFor(receipt));
	await assert.rejects(
		client.startOperation("apply", receipt.plan, "b"),
		/PLAN_SOURCE_UNVERIFIED/,
	);
	await assert.rejects(
		client.startOperation("apply", receipt.plan, "untrusted", "101/1"),
		/UNTRUSTED_SOURCE/,
	);
	await assert.rejects(
		client.startOperation(
			"apply",
			receipt.plan,
			"b",
			"https://example.invalid/run",
		),
		/COMMAND_INVALID/,
	);
	for (const alter of [
		(rows) => {
			rows[fixturePlanRun].head_repository = { full_name: "other/repo" };
		},
		(rows) => {
			rows[fixturePlanRun].head_branch = "untrusted";
		},
		(rows) => {
			rows[fixturePlanRun].path = ".github/workflows/other.yml";
		},
		(rows) => {
			rows[fixturePlanRun].conclusion = "failure";
		},
		(rows) => {
			rows[`${fixturePlanRun}/jobs`].jobs[0].run_attempt = 2;
		},
		(rows) => {
			rows[fixturePlanCheck].deployment.environment = "other";
		},
		(rows) => {
			rows[fixturePlanLog] = rows[fixturePlanLog].replace(
				client.sources.a.sha,
				client.sources.b.sha,
			);
		},
		(rows) => {
			rows[fixturePlanLog] += `\n${rows[fixturePlanLog]}`;
		},
		(rows) => {
			delete rows[fixturePlanLog];
		},
		(rows) => {
			rows[
				`compare/${client.sources.a.sha}...${client.sources.b.sha}?per_page=1`
			].status = "diverged";
		},
	]) {
		const evidence = client.evidenceFor(receipt);
		alter(evidence);
		client.setEvidence(evidence);
		await assert.rejects(
			client.startOperation("apply", receipt.plan, "b", "101/1"),
			/PLAN_SOURCE_UNVERIFIED/,
		);
	}
	assert.equal(client.countRequests(), requestCount);
	assert.deepEqual(client.writes, []);
});

test("an approved earlier-source plan still rejects render, write set and guard drift", async (t) => {
	const client = await fixture(t);
	addFixtureSupply(client);
	const receipt = await client.startOperation("plan");
	installCreateGuard(client, receipt);
	client.behavior.renderDrift = true;
	const apply = () =>
		client.startOperation("apply", receipt.plan, "b", "101/1");
	await assert.rejects(apply(), /MANIFEST_DRIFT/);
	delete client.behavior.renderDrift;
	client.setEvidence(
		client.evidenceFor({ ...receipt, writes: receipt.writes.slice(1) }),
	);
	await assert.rejects(apply(), /PLAN_NOT_APPROVED/);
	client.setEvidence(
		client.evidenceFor({
			...receipt,
			planExecutor: { ...receipt.planExecutor, tree: "e".repeat(40) },
		}),
	);
	await assert.rejects(apply(), /PLAN_NOT_APPROVED/);
	client.setEvidence(client.evidenceFor(receipt));
	installCreateGuard(client, {
		...receipt,
		executorSource: client.sources.b.sha,
	});
	await assert.rejects(apply(), /CREATE_GUARD_UNVERIFIED/);
	assert.deepEqual(client.writes, []);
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

test("the planned admin ID must actually appear in both routes and request URI checks", async (t) => {
	const client = await fixture(t);
	const prepared = await client.invoke(true);
	const objects = docs(prepared.manifest);
	const admin = objects.find(({ metadata }) =>
		metadata.name.startsWith("agent-infra-publication-admin-"),
	);
	const oldName = admin.metadata.name;
	admin.data["admin.conf"] = admin.data["admin.conf"].replaceAll(
		"fixture-publication",
		"__PUBLICATION_ID__",
	);
	const digest = createHash("sha256")
		.update(admin.data["admin.conf"].slice(0, -1))
		.digest("hex");
	admin.metadata.name = `agent-infra-publication-admin-${digest.slice(0, 12)}`;
	const web = objects.find(
		({ kind, metadata }) =>
			kind === "Deployment" && metadata.name === "agent-infra-web",
	);
	const mount = web.spec.template.spec.volumes.find(
		({ configMap }) => configMap?.name === oldName,
	);
	mount.configMap.name = admin.metadata.name;
	assert.throws(
		() =>
			assembly.assemblyWriteSet(
				client.baseline,
				manifestOf(objects),
				client.installed,
				"fixture-publication",
				original,
			),
		/MANIFEST_DRIFT/,
	);
	assert.deepEqual(client.writes, []);
});

test("only the exact derived configuration Secret data, metadata and content name are allowed", async (t) => {
	const client = await fixture(t);
	const prepared = await client.invoke(true);
	for (const mutate of [
		(secret) => {
			secret.metadata.annotations = { "fixture.invalid/extra": "drift" };
		},
		(secret) => {
			secret.data["unexpected.mjs"] = config;
		},
		(secret) => {
			secret.data["configuration.mjs"] = config;
		},
		(secret) => {
			secret.metadata.name = secret.metadata.name.replace(
				/-[a-f0-9]{10}$/u,
				"-0000000000",
			);
		},
	]) {
		const objects = docs(prepared.manifest);
		const secret = objects.find(
			({ kind, metadata }) =>
				kind === "Secret" &&
				metadata.labels["app.kubernetes.io/component"] === "platform-api",
		);
		const oldName = secret.metadata.name;
		mutate(secret);
		const api = objects.find(
			({ kind, metadata }) =>
				kind === "Deployment" && metadata.name === "agent-infra-api",
		);
		api.spec.template.spec.volumes.find(
			({ secret }) => secret?.secretName === oldName,
		).secret.secretName = secret.metadata.name;
		assert.throws(
			() =>
				assembly.assemblyWriteSet(
					client.baseline,
					manifestOf(objects),
					client.installed,
					"fixture-publication",
					original,
				),
			/CONFIGURATION_DRIFT/,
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
			objects
				.find(
					({ kind, metadata }) =>
						kind === "Deployment" && metadata.name === "agent-infra-api",
				)
				.spec.template.spec.volumes.find(
					({ name }) => name === "publication-tmp",
				).emptyDir.sizeLimit = "2Gi";
		},
		(objects) => {
			objects
				.find(
					({ kind, metadata }) =>
						kind === "Deployment" && metadata.name === "agent-infra-api",
				)
				.spec.template.spec.volumes.find(
					({ name }) => name === "publication-server",
				).secret.secretName = "different-tls";
		},
		(objects) => {
			objects
				.find(
					({ kind, metadata }) =>
						kind === "Deployment" && metadata.name === "agent-infra-worker",
				)
				.spec.template.spec.containers[0].volumeMounts.find(
					({ name }) => name === "publication-ca",
				).readOnly = false;
		},
		(objects) => {
			objects.find(
				({ metadata }) => metadata.name === "agent-infra-publication-proxy",
			).data["nginx.conf"] += "\n# other";
		},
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
	addFixtureSupply(client);
	const receipt = await client.startOperation("plan");
	installCreateGuard(client, receipt);
	const removal = receipt.writes.find(({ verb }) => verb === "delete");
	client.denied.add(`DELETE ${named("", "secrets", removal.name)}`);
	// A digest-only same-source dispatch still reaches the original Helm attempt.
	await assert.rejects(
		client.startOperation("apply", receipt.plan),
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
	assert.deepEqual(
		client.writes
			.filter(({ method }) => method === "DELETE")
			.map(({ path }) => path)
			.filter((path) => path.includes("sh.helm.release")),
		[],
	);
});

function legacyApproval(client, planned, manifest) {
	// The original receipt bound the plan commit as a string and omitted the executor tree and attempt.
	const {
		executorTree: _tree,
		executorRun: _run,
		executorAttempt: _attempt,
		planExecutor: _plan,
		...receipt
	} = planned;
	const supply = [
		client.live.get(named("", "secrets", "ack4405-publication-assembly")),
		client.live.get(named("", "secrets", "ack4405-publication-authority")),
		client.live.get(named("", "configmaps", "ack4405-publication-ca")),
		client.live.get(named("", "secrets", "ack4405-publication-tls")),
	];
	const settings = JSON.parse(
		Buffer.from(supply[0].data["assembly.json"], "base64"),
	);
	const stamps = (objects) =>
		objects.map(({ apiVersion, kind, metadata }) => [
			[apiVersion, kind, metadata.namespace ?? "", metadata.name].join("/"),
			metadata.uid,
			metadata.resourceVersion,
		]);
	const before = JSON.stringify([
		settings.target,
		stamps(supply),
		stamps([
			client.live.get(named("", "secrets", history(29))),
			...client.installed,
			client.live.get(named("", "persistentvolumeclaims", settings.pvc.name)),
		]),
	]);
	const hash = (value) => createHash("sha256").update(value).digest("hex");
	return {
		...receipt,
		plan: hash(
			JSON.stringify([
				receipt.executorSource,
				version,
				release,
				29,
				client.baselineReleaseHash,
				hash(
					JSON.stringify(
						assembly.assemblyValues(original, "fixture-publication"),
					),
				),
				assembly.renderedHash(manifest),
				before,
				receipt.writes,
				receipt.createGuard,
			]),
		),
	};
}

function addFixtureSupply(client) {
	const { directory, live, baselineReleaseHash } = client;
	const cert = join(directory, "test.crt");
	const key = join(directory, "test.key");
	const ca = join(directory, "ca.crt");
	const caKey = join(directory, "ca.key");
	const csr = join(directory, "request.csr");
	const ext = join(directory, "test.ext");
	const host = `agent-infra-template-publication.${namespace}.svc`;
	const openssl = (args) => execFileSync("openssl", args, { stdio: "ignore" });
	openssl([
		"req",
		"-x509",
		"-nodes",
		"-newkey",
		"rsa:2048",
		"-days",
		"2",
		"-subj",
		"/CN=fixture-ca",
		"-keyout",
		caKey,
		"-out",
		ca,
	]);
	openssl([
		"req",
		"-new",
		"-nodes",
		"-newkey",
		"rsa:2048",
		"-subj",
		"/CN=fixture-publication",
		"-keyout",
		key,
		"-out",
		csr,
	]);
	writeFileSync(
		ext,
		`basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:${host}\n`,
	);
	openssl([
		"x509",
		"-req",
		"-CA",
		ca,
		"-CAkey",
		caKey,
		"-set_serial",
		"1",
		"-days",
		"2",
		"-extfile",
		ext,
		"-in",
		csr,
		"-out",
		cert,
	]);
	const installationId = "fixture-installation";
	const namespaceUid = "11111111-2222-4333-8444-555555555555";
	const install = (kind, name, data = {}, metadata = {}) => {
		const object = {
			apiVersion: "v1",
			kind,
			metadata: {
				name,
				...(kind === "Namespace" ? {} : { namespace }),
				uid: `${name}-uid`,
				resourceVersion: "1",
				...metadata,
			},
			...data,
		};
		live.set(objectPath(object), object);
	};
	const base64 = (object) =>
		Buffer.from(JSON.stringify(object)).toString("base64");
	install("Namespace", "kube-system");
	install(
		"Namespace",
		namespace,
		{},
		{
			uid: namespaceUid,
			labels: { "agent-infra.agora.io/bootstrap-id": installationId },
		},
	);
	install("PersistentVolumeClaim", "fixture-c1-pvc", {
		status: { phase: "Bound" },
	});
	install("Secret", "ack4405-publication-assembly", {
		data: {
			"assembly.json": base64({
				schemaVersion: 1,
				release,
				appSource,
				baselineRevision: 29,
				releaseSha256: baselineReleaseHash,
				target: {
					namespace,
					namespaceUid,
					clusterUid: "kube-system-uid",
					installationId,
				},
				pvc: { name: "fixture-c1-pvc", uid: "fixture-c1-pvc-uid" },
			}),
		},
	});
	install("Secret", "ack4405-publication-authority", {
		data: {
			"publications.json": base64({
				schemaVersion: 1,
				publications: [
					{
						issuer: "ack4405-publication",
						keyVersion: "fixture-key",
						keyBase64: Buffer.alloc(32, 42).toString("base64"),
						binding: {
							schemaVersion: 1,
							publicationId: "fixture-publication",
							deploymentRef: installationId,
							templateId: "codex",
							catalogRevision: "fixture-catalog",
							validationRef: "fixture-validation",
							targetImageDigest:
								"sha256:fabcbe519716b1a825a3b1c3d7612c5b8a67913abee0959f02151448937deef3",
							servicePrincipalRef: "ack4405-codex-publisher",
							authorizationRevision: "fixture-authorization",
							expectedPreviousPublicationId: null,
							expiresAt: "2099-01-01T00:00:00Z",
							operatorIds: ["fixture-operator"],
						},
					},
				],
			}),
		},
	});
	install("ConfigMap", "ack4405-publication-ca", {
		data: { "ca.crt": readFileSync(ca, "utf8") },
	});
	install("Secret", "ack4405-publication-tls", {
		type: "kubernetes.io/tls",
		data: {
			"tls.crt": readFileSync(cert, "base64"),
			"tls.key": readFileSync(key, "base64"),
		},
	});
}

function installCreateGuard(client, receipt) {
	for (const item of assemblyCreateGuard(receipt).items) {
		Object.assign(item.metadata, {
			uid: `${item.kind}-guard-uid`,
			resourceVersion: "1",
			generation: 1,
		});
		if (item.kind === "ValidatingAdmissionPolicy") {
			// The Kubernetes API defaults both selectors to empty LabelSelectors.
			Object.assign(item.spec.matchConstraints, {
				namespaceSelector: {},
				objectSelector: {},
			});
			item.status = { observedGeneration: 1, typeChecking: {} };
		}
		client.live.set(objectPath(item), item);
	}
}

test("the assembly entry reads real authorization reviews and rejects collisions and supply drift before Helm writes", async (t) => {
	const client = await fixture(t);
	addFixtureSupply(client);
	const receipt = await client.startOperation("plan");
	assert.equal(receipt.status, "planned");
	assert.deepEqual(client.reviewRequests, []);
	assert.deepEqual(client.writes, []);

	const denied = receipt.writes.filter(
		({ purpose }) => purpose === "reassertion",
	);
	assert.equal(denied.length, 4);
	for (const { resource: refused, name: target } of denied) {
		client.behavior.deny = ({ resource, name, verb }) =>
			resource === refused && name === target && verb === "patch";
		await assert.rejects(
			client.startOperation("apply", receipt.plan),
			(error) =>
				error.message.includes("PERMISSION_CHECK_FAILED denied/") &&
				error.message.includes(refused) &&
				error.message.includes(target),
		);
		assert.deepEqual(client.writes, []);
	}
	delete client.behavior.deny;

	await assert.rejects(
		client.startOperation("apply", receipt.plan),
		/CREATE_GUARD_UNVERIFIED/,
	);
	assert.deepEqual(client.writes, []);
	installCreateGuard(client, receipt);
	client.behavior.ignoreCreateGuard = true;
	await assert.rejects(
		client.startOperation("apply", receipt.plan),
		/CREATE_GUARD_UNVERIFIED/,
	);
	assert.deepEqual(client.writes, []);
	delete client.behavior.ignoreCreateGuard;

	const pending = receipt.writes.find(
		({ verb, purpose }) => verb === "create" && purpose === "assembly",
	);
	const occupied = named(pending.group, pending.resource, pending.name);
	client.behavior.afterReview = () => {
		client.live.set(occupied, {
			apiVersion: "v1",
			kind: "Secret",
			metadata: { name: pending.name, namespace },
		});
	};
	await assert.rejects(
		client.startOperation("apply", receipt.plan),
		/CREATE_TARGET_NOT_CONFIRMED_ABSENT/,
	);
	assert.deepEqual(client.writes, []);
	assert.ok(
		client.createProbes.some(
			({ object }) =>
				object.metadata.name === history(30) &&
				object.metadata.labels.status === "pending-upgrade",
		),
	);
	client.live.delete(occupied);

	client.behavior.afterReview = () => {
		client.behavior.rejectRead = (path) => path === occupied;
	};
	await assert.rejects(
		client.startOperation("apply", receipt.plan),
		/CREATE_TARGET_NOT_CONFIRMED_ABSENT/,
	);
	assert.deepEqual(client.writes, []);
	delete client.behavior.rejectRead;

	const authority = named("", "secrets", "ack4405-publication-authority");
	const readsBefore = client.reads.length;
	client.behavior.afterReview = () => {
		client.live.get(authority).metadata.resourceVersion = "2";
	};
	await assert.rejects(
		client.startOperation("apply", receipt.plan, "b", "101/1"),
		/PLAN_DRIFT/,
	);
	assert.ok(
		client.reads.slice(readsBefore).filter(({ path }) => path === authority)
			.length >= 2,
	);
	assert.deepEqual(client.writes, []);
	client.live.get(authority).metadata.resourceVersion = "1";

	const postgres = named("apps", "statefulsets", "agent-infra-postgres");
	client.behavior.afterReview = () => {
		client.live.get(postgres).metadata.resourceVersion = "2";
	};
	await assert.rejects(
		client.startOperation("apply", receipt.plan, "b", "101/1"),
		/PLAN_DRIFT/,
	);
	assert.deepEqual(client.writes, []);
});
