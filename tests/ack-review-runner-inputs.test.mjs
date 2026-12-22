import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import { captureHookPods } from "./ack-review-runners/hook-pods.mjs";
import { eventually, localApi } from "./ack-review-runners/local-api.mjs";

const entry = fileURLToPath(
	new URL("../deploy/ack/review-runners/render.ts", import.meta.url),
);
// The archive-backed suite runs through Node directly, outside Turborepo.
const {
	ARC_REVIEW_CONTROLLER_CHART: controllerChart,
	ARC_SCALE_SET_CHART: scaleSetChart,
	ARC_REVIEW_HOOK_ZIP: hookZip,
	ARC_REVIEW_VERIFY: verify,
	KUBEBUILDER_ASSETS: kubeAssets,
} = process.env;
if (verify === "1") {
	const missing = [
		["ARC_REVIEW_CONTROLLER_CHART", controllerChart],
		["ARC_SCALE_SET_CHART", scaleSetChart],
		["ARC_REVIEW_HOOK_ZIP", hookZip],
		["KUBEBUILDER_ASSETS", kubeAssets],
	]
		.filter(([, value]) => !value)
		.map(([name]) => name);
	if (missing.length)
		throw new Error(
			`Review runner verification requires ${missing.join(", ")}`,
		);
}
const images = {
	controllerImage: `registry.example.invalid/arc/controller@sha256:${"a".repeat(64)}`,
	runnerImage: `registry.example.invalid/arc/runner@sha256:${"b".repeat(64)}`,
};
const fixture = {
	name: "fixture-review",
	githubOrganization: "render-fixture",
	registrationSecretName: "fixture-registration-app",
	...images,
	dnsNamespace: "fixture-system",
	dnsPodLabel: "fixture-dns",
	apiEndpoints: [
		{ address: "10.96.0.1", port: 443 },
		{ address: "10.10.0.1", port: 6443 },
	],
	privateCidrs: ["10.0.0.0/8", "8.12.0.0/16"],
	registrationHttpsCidrs: ["8.10.0.0/24"],
	jobHttpsCidrs: ["8.11.0.0/24"],
	jobDnsAddresses: ["8.13.0.1"],
};

const eciToleration = {
	key: "virtual-kubelet.io/provider",
	operator: "Equal",
	value: "alibabacloud",
	effect: "NoSchedule",
};

function render(
	t,
	config = fixture,
	charts = [controllerChart, scaleSetChart],
	cacheKubeconfig = undefined,
) {
	const scratch = mkdtempSync(join(tmpdir(), "review-runner-render-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const configPath = join(scratch, "config.json");
	writeFileSync(configPath, JSON.stringify(config));
	return spawnSync(
		process.execPath,
		[
			entry,
			"--config",
			configPath,
			"--controller-chart",
			charts[0] ?? configPath,
			"--scale-set-chart",
			charts[1] ?? configPath,
			...(cacheKubeconfig ? ["--cache-kubeconfig", cacheKubeconfig] : []),
		],
		{
			env: {
				PATH: process.env.PATH,
				HOME: scratch,
				HELM_CONFIG_HOME: join(scratch, "config"),
				HELM_CACHE_HOME: join(scratch, "cache"),
				HELM_DATA_HOME: join(scratch, "data"),
				KUBECONFIG: join(scratch, "no-cluster"),
			},
			timeout: 30_000,
			encoding: "utf8",
		},
	);
}

function documents(t, config, cacheKubeconfig) {
	const result = render(t, config, undefined, cacheKubeconfig);
	assert.equal(result.status, 0, result.stderr);
	return parseAllDocuments(result.stdout)
		.map((doc) => {
			assert.deepEqual(doc.errors, []);
			return doc.toJS();
		})
		.filter(Boolean);
}

test("requires local archives from the pinned upstream source", (t) => {
	const result = render(t, fixture, []);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.match(result.stderr, /controller chart archive checksum mismatch/u);
});

test("the isolated ARC controller and runners stay inside their registration namespace", {
	skip:
		(!controllerChart || !scaleSetChart) &&
		"requires the pinned local ARC chart archives",
}, (t) => {
	const docs = documents(t);
	const namespace = "fixture-review-registration";
	assert.deepEqual(
		docs
			.filter((doc) => doc.kind === "Namespace")
			.map((doc) => doc.metadata.name),
		[namespace, "fixture-review-jobs"],
	);
	assert.equal(
		docs.some((doc) =>
			[
				"ClusterRole",
				"ClusterRoleBinding",
				"CustomResourceDefinition",
				"Secret",
			].includes(doc.kind),
		),
		false,
	);
	const controller = docs.find((doc) => doc.kind === "Deployment");
	const scaleSet = docs.find((doc) => doc.kind === "AutoscalingRunnerSet");
	assert.equal(controller.metadata.namespace, namespace);
	assert.equal(scaleSet.metadata.namespace, namespace);
	for (const template of [controller.spec.template, scaleSet.spec.template]) {
		assert.deepEqual(template.spec.tolerations, [eciToleration]);
	}
	assert.deepEqual(scaleSet.spec.listenerTemplate.spec.tolerations, [
		eciToleration,
		{
			key: "node.kubernetes.io/not-ready",
			operator: "Exists",
			effect: "NoExecute",
		},
		{
			key: "node.kubernetes.io/unreachable",
			operator: "Exists",
			effect: "NoExecute",
		},
	]);
	for (const template of [
		controller.spec.template,
		scaleSet.spec.listenerTemplate,
		scaleSet.spec.template,
	]) {
		assert.deepEqual(template.spec.nodeSelector, {
			type: "virtual-kubelet",
			"kubernetes.io/arch": "amd64",
		});
		assert.equal(
			template.metadata.annotations["k8s.aliyun.com/eci-auto-imc"],
			"false",
		);
	}

	assert.ok(
		controller.spec.template.spec.containers[0].args.includes(
			`--watch-single-namespace=${namespace}`,
		),
	);
	assert.equal(
		scaleSet.spec.githubConfigUrl,
		"https://github.com/render-fixture",
	);
	assert.equal(scaleSet.spec.githubConfigSecret, "fixture-registration-app");
	assert.equal(scaleSet.spec.runnerGroup, "fixture-review");
	assert.equal(scaleSet.spec.maxRunners, 2);
	assert.equal(scaleSet.spec.minRunners, 0);
});

test("rejects egress to internal, metadata and Kubernetes API addresses before rendering", (t) => {
	for (const [change, error] of [
		[{ jobHttpsCidrs: ["0.0.0.0/0"] }, /jobHttpsCidrs overlaps/u],
		[{ jobHttpsCidrs: ["100.100.100.200/32"] }, /jobHttpsCidrs overlaps/u],
		[{ jobHttpsCidrs: ["169.254.169.254/32"] }, /jobHttpsCidrs overlaps/u],
		[{ jobHttpsCidrs: ["8.12.0.0/24"] }, /jobHttpsCidrs overlaps/u],
		[
			{ apiEndpoints: [{ address: "8.11.0.1", port: 6443 }] },
			/jobHttpsCidrs overlaps/u,
		],
		[
			{ registrationHttpsCidrs: ["192.168.0.0/16"] },
			/registrationHttpsCidrs overlaps/u,
		],
		[{ jobHttpsCidrs: ["2001:db8::/32"] }, /canonical IPv4 CIDRs/u],
		[{ jobDnsAddresses: ["10.96.0.10"] }, /jobDnsAddresses overlaps/u],
		[{ dnsNamespace: "fixture-review-jobs" }, /DNS must run outside/u],
		[
			{ runnerImage: "registry.example.invalid/arc/runner:latest" },
			/digest-pinned runnerImage/u,
		],
		[
			{ registrationSecret: { data: "synthetic" } },
			/unknown review runner input/u,
		],
	]) {
		const result = render(t, { ...fixture, ...change }, []);
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
		assert.match(result.stderr, error);
	}
});

test("only the hook identity gets the permissions checked by the no-volume hook", {
	skip:
		(!controllerChart || !scaleSetChart) &&
		"requires the pinned local ARC chart archives",
}, (t) => {
	const docs = documents(t);
	const registration = "fixture-review-registration";
	const jobs = "fixture-review-jobs";
	const scaleSet = docs.find((doc) => doc.kind === "AutoscalingRunnerSet");
	const runner = scaleSet.spec.template.spec;
	assert.equal(runner.automountServiceAccountToken, true);
	assert.equal(runner.containers.length, 1);
	assert.equal(runner.containers[0].image, images.runnerImage);
	assert.equal(runner.containers[0].securityContext.privileged, false);
	const env = Object.fromEntries(
		runner.containers[0].env.map(({ name, value }) => [name, value]),
	);
	assert.equal(env.ACTIONS_RUNNER_KUBERNETES_NAMESPACE, jobs);
	assert.equal(env.ACTIONS_RUNNER_REQUIRE_JOB_CONTAINER, "true");
	assert.equal(
		env.ACTIONS_RUNNER_CONTAINER_HOOKS,
		"/home/runner/k8s-novolume/index.js",
	);
	assert.equal(env.ACTIONS_RUNNER_IMAGE, images.runnerImage);
	assert.ok(
		runner.volumes.every((volume) => Object.hasOwn(volume, "configMap")),
	);
	const bindings = docs.filter((doc) => doc.kind === "RoleBinding");
	const hookBindings = bindings.filter((binding) =>
		binding.subjects.some(
			({ kind, name }) =>
				kind === "ServiceAccount" && name === runner.serviceAccountName,
		),
	);
	assert.equal(hookBindings.length, 1);
	const [binding] = hookBindings;
	assert.equal(binding.metadata.namespace, jobs);
	assert.deepEqual(binding.subjects, [
		{
			kind: "ServiceAccount",
			name: runner.serviceAccountName,
			namespace: registration,
		},
	]);
	assert.equal(binding.roleRef.kind, "Role");
	const role = docs.find(
		(doc) => doc.kind === "Role" && doc.metadata.name === binding.roleRef.name,
	);
	assert.equal(role.metadata.namespace, jobs);
	assert.deepEqual(
		role.rules
			.flatMap(({ apiGroups, resources, verbs }) =>
				apiGroups.flatMap((group) =>
					resources.flatMap((resource) =>
						verbs.map((verb) => `${group}:${resource}:${verb}`),
					),
				),
			)
			.sort(),
		[
			":pods/exec:create",
			":pods/exec:get",
			":pods/log:get",
			":pods/log:list",
			":pods/log:watch",
			":pods:create",
			":pods:delete",
			":pods:get",
			":pods:list",
			":secrets:create",
			":secrets:delete",
			":secrets:get",
			":secrets:list",
		].sort(),
	);
	const hookMount = runner.containers[0].volumeMounts.find(
		({ mountPath }) =>
			`${mountPath}/pod.yaml` === env.ACTIONS_RUNNER_CONTAINER_HOOK_TEMPLATE,
	);
	assert.ok(hookMount);
	const hookVolume = runner.volumes.find(({ name }) => name === hookMount.name);
	assert.ok(hookVolume?.configMap?.name);
	const hookConfig = docs.find(
		(doc) =>
			doc.kind === "ConfigMap" &&
			doc.metadata.namespace === registration &&
			doc.metadata.name === hookVolume.configMap.name,
	);
	assert.ok(hookConfig);
	const template = parseAllDocuments(hookConfig.data["pod.yaml"])[0].toJS();
	assert.equal(template.spec.automountServiceAccountToken, false);
	assert.equal(template.spec.enableServiceLinks, false);
	assert.equal(template.spec.dnsPolicy, "None");
	assert.deepEqual(template.spec.dnsConfig, { nameservers: ["8.13.0.1"] });
	assert.deepEqual(template.spec.nodeSelector, {
		type: "virtual-kubelet",
		"kubernetes.io/arch": "amd64",
	});
	assert.deepEqual(template.spec.tolerations, [eciToleration]);
	assert.deepEqual(template.metadata.annotations, {
		"k8s.aliyun.com/eci-auto-imc": "false",
	});
	assert.equal(template.spec.containers[0].name, "$job");
	assert.equal(template.spec.containers[0].securityContext.privileged, false);
	assert.ok(
		template.spec.activeDeadlineSeconds > 0 &&
			template.spec.activeDeadlineSeconds <= 1_020,
	);
	const jobAccount = docs.find(
		(doc) =>
			doc.kind === "ServiceAccount" &&
			doc.metadata.name === template.spec.serviceAccountName,
	);
	assert.equal(jobAccount.metadata.namespace, jobs);
	assert.equal(jobAccount.automountServiceAccountToken, false);
	assert.equal(
		bindings.some((item) =>
			item.subjects.some(({ name }) => name === jobAccount.metadata.name),
		),
		false,
	);
});

test("only the dedicated namespaces are selected by network and job admission policies", {
	skip:
		(!controllerChart || !scaleSetChart) &&
		"requires the pinned local ARC chart archives",
}, (t) => {
	const docs = documents(t);
	const registration = "fixture-review-registration";
	const jobs = "fixture-review-jobs";
	const policies = docs.filter((doc) => doc.kind === "NetworkPolicy");
	assert.equal(policies.length, 2);
	for (const policy of policies) {
		assert.deepEqual(policy.spec.podSelector, {});
		assert.deepEqual(policy.spec.policyTypes, ["Ingress", "Egress"]);
		assert.deepEqual(policy.spec.ingress, []);
		assert.ok([registration, jobs].includes(policy.metadata.namespace));
	}
	const inJobs = policies.find((policy) => policy.metadata.namespace === jobs);
	assert.deepEqual(inJobs.spec.egress, [
		{
			to: [{ ipBlock: { cidr: "8.13.0.1/32" } }],
			ports: [
				{ port: 53, protocol: "UDP" },
				{ port: 53, protocol: "TCP" },
			],
		},
		{
			to: [{ ipBlock: { cidr: "8.11.0.0/24" } }],
			ports: [{ port: 443, protocol: "TCP" }],
		},
	]);
	const inRegistration = policies.find(
		(policy) => policy.metadata.namespace === registration,
	);
	assert.deepEqual(inRegistration.spec.egress.slice(2), [
		{
			to: [{ ipBlock: { cidr: "10.96.0.1/32" } }],
			ports: [{ port: 443, protocol: "TCP" }],
		},
		{
			to: [{ ipBlock: { cidr: "10.10.0.1/32" } }],
			ports: [{ port: 6443, protocol: "TCP" }],
		},
	]);
	const namespace = docs.find(
		(doc) => doc.kind === "Namespace" && doc.metadata.name === jobs,
	);
	assert.equal(
		namespace.metadata.labels["pod-security.kubernetes.io/enforce"],
		"baseline",
	);
	const admission = docs.find(
		(doc) => doc.kind === "ValidatingAdmissionPolicy",
	);
	const binding = docs.find(
		(doc) => doc.kind === "ValidatingAdmissionPolicyBinding",
	);
	assert.equal(admission.spec.failurePolicy, "Fail");
	assert.equal(binding.spec.policyName, admission.metadata.name);
	assert.deepEqual(binding.spec.validationActions, ["Deny"]);
	assert.deepEqual(binding.spec.matchResources.namespaceSelector.matchLabels, {
		"kubernetes.io/metadata.name": jobs,
	});
});

const distributionHost = "distribution.example.invalid";
const reviewImage =
	"pragent/pr-agent@sha256:31b9aac6ab067bada9a0c1b001d30ebc500ea4487e00a93c18c59b9ef5fa66db";
const distributedImage = `${distributionHost}/${reviewImage}`;
const registryConfig = { ...fixture, jobImageRegistryHost: distributionHost };

test("the optional job image registry changes only dedicated job admission", {
	skip:
		(!controllerChart || !scaleSetChart) &&
		"requires the pinned local ARC chart archives",
}, (t) => {
	const original = documents(t);
	const configured = documents(t, registryConfig);
	assert.ok(
		original.every(({ kind }) => !kind.startsWith("MutatingAdmissionPolicy")),
	);
	const mutation = configured.filter(({ kind }) =>
		kind.startsWith("MutatingAdmissionPolicy"),
	);
	assert.deepEqual(mutation.map(({ kind }) => kind).sort(), [
		"MutatingAdmissionPolicy",
		"MutatingAdmissionPolicyBinding",
	]);
	const unchanged = ({ kind }) =>
		!/^(Mutating|Validating)AdmissionPolicy$/u.test(kind) &&
		kind !== "MutatingAdmissionPolicyBinding";
	assert.deepEqual(configured.filter(unchanged), original.filter(unchanged));
});

test("rejects an invalid job image registry before rendering", (t) => {
	for (const host of [
		"",
		null,
		1,
		"registry",
		"127.0.0.1",
		"localhost.localdomain.",
		"*.example.invalid",
		"https://registry.example.invalid",
		"user:pass@registry.example.invalid",
		"registry.example.invalid:443",
		"registry.example.invalid/path",
		"registry.example.invalid:latest",
		"registry.example.invalid@sha256:digest",
		"registry.example.invalid\n",
		["$", "{{ vars.REGISTRY }}"].join(""),
		"bad-.example.invalid",
		`${"a".repeat(64)}.example.invalid`,
	]) {
		const result = render(t, { ...fixture, jobImageRegistryHost: host }, []);
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
		assert.match(result.stderr, /invalid DNS host for jobImageRegistryHost/u);
	}
});

test("the pinned no-volume hook removes only the completed runner's pods and secrets", {
	skip:
		(!controllerChart || !scaleSetChart || !hookZip) &&
		"requires the pinned local ARC charts and hook ZIP",
}, async (t) => {
	assert.equal(
		createHash("sha256").update(readFileSync(hookZip)).digest("hex"),
		"ac8f006a9669eb4a37747d04506ae46da2d14db1e9554ac844ab49816f4bd2d1",
	);
	const docs = documents(t);
	const runner = docs.find((doc) => doc.kind === "AutoscalingRunnerSet").spec
		.template.spec;
	const env = Object.fromEntries(
		runner.containers[0].env.map(({ name, value }) => [name, value]),
	);
	const jobs = env.ACTIONS_RUNNER_KUBERNETES_NAMESPACE;
	const role = docs.find(
		(doc) => doc.kind === "Role" && doc.metadata.namespace === jobs,
	);
	const account = runner.serviceAccountName;
	const authorization = new Set(
		role.rules.flatMap(({ resources, verbs }) =>
			resources.flatMap((resource) =>
				verbs.map((verb) => `${resource}:${verb}`),
			),
		),
	);
	const scratch = mkdtempSync(join(tmpdir(), "review-hook-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const hook = join(scratch, "hook.cjs");
	const extracted = spawnSync("unzip", ["-p", hookZip, "index.js"], {
		maxBuffer: 24 * 1024 * 1024,
	});
	assert.equal(extracted.status, 0);
	writeFileSync(hook, extracted.stdout);
	const kubeconfig = join(scratch, "kubeconfig.json");
	const selectors = [];
	const requests = [];
	const unexpected = [];
	const names = new Set([
		"pods/own",
		"secrets/own",
		"pods/peer",
		"secrets/peer",
	]);
	const runnerName = "completed-review";
	const server = createServer(async (req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		const send = (status, body) => {
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (
			url.pathname === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews"
		) {
			let content = "";
			for await (const chunk of req) content += chunk;
			const { resourceAttributes } = JSON.parse(content).spec;
			const { verb, resource, subresource, namespace } = resourceAttributes;
			const key = `${resource}${subresource ? `/${subresource}` : ""}:${verb}`;
			requests.push({ key, namespace });
			return send(201, {
				apiVersion: "authorization.k8s.io/v1",
				kind: "SelfSubjectAccessReview",
				status: { allowed: namespace === jobs && authorization.has(key) },
			});
		}
		for (const [resource, kind] of [
			["pods", "Pod"],
			["secrets", "Secret"],
		]) {
			const path = `/api/v1/namespaces/${jobs}/${resource}`;
			if (req.method === "GET" && url.pathname === path) {
				const selector = url.searchParams.get("labelSelector");
				selectors.push(selector);
				const items = [...names]
					.filter((name) => name.startsWith(`${resource}/`))
					.map((name) => ({
						apiVersion: "v1",
						kind,
						metadata: {
							name: name.split("/")[1],
							labels: {
								"runner-pod": name.endsWith("/own")
									? runnerName
									: "other-review",
							},
						},
					}));
				return send(200, {
					apiVersion: "v1",
					kind: `${kind}List`,
					items: items.filter(
						(item) =>
							`runner-pod=${item.metadata.labels["runner-pod"]}` === selector,
					),
				});
			}
			if (req.method === "DELETE" && url.pathname.startsWith(`${path}/`)) {
				names.delete(`${resource}/${url.pathname.slice(path.length + 1)}`);
				return send(200, {
					apiVersion: "v1",
					kind: "Status",
					status: "Success",
				});
			}
		}
		unexpected.push(`${req.method} ${url.pathname}`);
		return send(403, { apiVersion: "v1", kind: "Status", status: "Failure" });
	});
	t.after(() => server.close());
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	writeFileSync(
		kubeconfig,
		JSON.stringify({
			apiVersion: "v1",
			kind: "Config",
			clusters: [
				{
					name: "local",
					cluster: {
						server: `http://127.0.0.1:${server.address().port}`,
						"insecure-skip-tls-verify": true,
					},
				},
			],
			contexts: [
				{
					name: "local",
					context: {
						cluster: "local",
						user: account,
						namespace: "fixture-review-registration",
					},
				},
			],
			users: [{ name: account, user: {} }],
			"current-context": "local",
		}),
	);
	const child = spawn(process.execPath, [hook], {
		cwd: scratch,
		env: {
			HOME: scratch,
			KUBECONFIG: kubeconfig,
			ACTIONS_RUNNER_KUBERNETES_NAMESPACE: jobs,
			ACTIONS_RUNNER_POD_NAME: runnerName,
		},
		timeout: 15_000,
	});
	let output = "";
	child.stdout.on("data", (chunk) => {
		output += chunk;
	});
	child.stderr.on("data", (chunk) => {
		output += chunk;
	});
	child.stdin.end(
		`${JSON.stringify({ command: "cleanup_job", args: {}, state: {} })}\n`,
	);
	const status = await new Promise((resolve, reject) => {
		child.on("error", reject);
		child.on("close", resolve);
	});
	assert.equal(status, 0, output);
	assert.deepEqual(new Set(requests.map(({ key }) => key)), authorization);
	assert.ok(requests.every(({ namespace }) => namespace === jobs));
	assert.deepEqual(selectors, [
		`runner-pod=${runnerName}`,
		`runner-pod=${runnerName}`,
	]);
	assert.deepEqual(names, new Set(["pods/peer", "secrets/peer"]));
	assert.deepEqual(unexpected, []);
});

async function installAdmission(call, docs) {
	const collections = {
		Namespace: "namespaces",
		ServiceAccount: "serviceaccounts",
		Role: "roles",
		RoleBinding: "rolebindings",
		MutatingAdmissionPolicy: "mutatingadmissionpolicies",
		MutatingAdmissionPolicyBinding: "mutatingadmissionpolicybindings",
		ValidatingAdmissionPolicy: "validatingadmissionpolicies",
		ValidatingAdmissionPolicyBinding: "validatingadmissionpolicybindings",
	};
	for (const doc of docs.filter(({ kind }) =>
		Object.hasOwn(collections, kind),
	)) {
		const prefix =
			doc.apiVersion === "v1" ? "/api/v1" : `/apis/${doc.apiVersion}`;
		const ns = doc.metadata.namespace
			? `/namespaces/${doc.metadata.namespace}`
			: "";
		const reply = await call(`${prefix}${ns}/${collections[doc.kind]}`, doc);
		assert.equal(reply.status, 201, reply.text);
	}
}

test("Kubernetes admits both official hook pod shapes and rejects security-context overrides", {
	skip:
		(!controllerChart || !scaleSetChart || !kubeAssets) &&
		"requires the pinned local ARC charts and Kubernetes API assets",
	timeout: 40_000,
}, async (t) => {
	const docs = documents(t);
	const call = await localApi(t, kubeAssets);
	await installAdmission(call, docs);
	const jobs = "fixture-review-jobs";
	const hook = "system:serviceaccount:fixture-review-registration:review-hook";
	const path = `/api/v1/namespaces/${jobs}/pods?dryRun=All`;
	const config = docs.find(({ kind }) => kind === "ConfigMap");
	const template = parseAllDocuments(config.data["pod.yaml"])[0].toJS();
	const action = {
		apiVersion: "v1",
		kind: "Pod",
		metadata: {
			...template.metadata,
			name: "fixture-action",
			namespace: jobs,
			labels: { "runner-pod": "fixture-review-runner" },
		},
		spec: {
			...template.spec,
			restartPolicy: "Never",
			containers: [
				{
					...template.spec.containers[0],
					name: "job",
					image: reviewImage,
				},
			],
			volumes: ["externals", "github", "work"].map((name) => ({
				name,
				emptyDir: {},
			})),
		},
	};
	// v0.9.1 prepare_job adds this initializer. run_container_step has no init container.
	const job = {
		...action,
		metadata: { ...action.metadata, name: "fixture-workflow" },
		spec: {
			...action.spec,
			initContainers: [
				{
					name: "fs-init",
					image: images.runnerImage,
					securityContext: { runAsUser: 1001, runAsGroup: 1001 },
				},
			],
		},
	};
	await eventually(async () => {
		const denied = await call(path, job);
		return (
			denied.status !== 201 &&
			denied.text.includes("Only the dedicated runner hook")
		);
	}, "local admission policy did not bind to the job namespace");
	for (const [name, pod] of [
		["Action", action],
		["job", job],
	]) {
		await t.test(`accepts the unmodified ${name} pod shape`, async () => {
			const reply = await call(path, pod, hook);
			assert.equal(reply.status, 201, reply.text);
		});
	}
	for (const [name, pod, field] of [
		["Action container", action, "containers"],
		["job initializer", job, "initContainers"],
	]) {
		for (const [label, change] of [
			["UID 0", { runAsUser: 0 }],
			["non-root override", { runAsNonRoot: false }],
			["extra capability", { capabilities: { drop: ["ALL"], add: ["CHOWN"] } }],
			[
				"seccomp override",
				{
					seccompProfile: {
						type: "Localhost",
						localhostProfile: "fixture.json",
					},
				},
			],
			["privilege escalation", { allowPrivilegeEscalation: true }],
		]) {
			await t.test(`rejects ${label} in the ${name}`, async () => {
				const updated = structuredClone(pod);
				Object.assign(updated.spec[field][0].securityContext, change);
				const reply = await call(path, updated, hook);
				assert.equal(
					reply.status,
					422,
					reply.status === 201 ? "unexpected admission" : reply.text,
				);
				assert.match(reply.text, /Review containers must run without/u);
			});
		}
	}
});

test("Kubernetes rewrites only the pinned review image in both official hook requests", {
	skip:
		(!controllerChart || !scaleSetChart || !hookZip || !kubeAssets) &&
		"requires the pinned local ARC charts, hook ZIP and Kubernetes API assets",
	timeout: 60_000,
}, async (t) => {
	const docs = documents(t, registryConfig);
	const jobs = "fixture-review-jobs";
	const hook = "system:serviceaccount:fixture-review-registration:review-hook";
	const template = docs.find(({ kind }) => kind === "ConfigMap").data[
		"pod.yaml"
	];
	const [job, action] = await captureHookPods(
		t,
		hookZip,
		template,
		{ review: reviewImage, runner: images.runnerImage },
		jobs,
	);
	assert.equal(job.spec.initContainers[0].image, images.runnerImage);
	assert.equal(action.spec.initContainers?.length ?? 0, 0);
	const call = await localApi(t, kubeAssets);
	await installAdmission(call, docs);
	const path = `/api/v1/namespaces/${jobs}/pods?dryRun=All`;
	const submit = (pod, user = hook) => call(path, pod, user);
	await eventually(async () => {
		const reply = await submit(job);
		return (
			reply.status === 201 &&
			JSON.parse(reply.text).spec.containers[0].image === distributedImage
		);
	}, "the admitted job did not select the configured distribution host");

	for (const [kind, pod] of [
		["job", job],
		["Action", action],
	]) {
		await t.test(
			`preserves the ${kind} Pod apart from the pull host`,
			async () => {
				assert.equal(pod.spec.containers[0].image, reviewImage);
				const expected = structuredClone(pod);
				expected.spec.containers[0].image = distributedImage;
				const reply = await submit(pod);
				const control = await submit(expected);
				assert.equal(reply.status, 201, reply.text);
				assert.equal(control.status, 201, control.text);
				const actual = JSON.parse(reply.text);
				assert.deepEqual(actual.spec, JSON.parse(control.text).spec);
				assert.equal(actual.spec.containers[0].image, distributedImage);
			},
		);
	}
	for (const [name, change, reason] of [
		[
			"foreign registry",
			(pod) => {
				pod.spec.containers[0].image = `other.example.invalid/${reviewImage}`;
			},
			/pinned PR-Agent container/u,
		],
		[
			"foreign path",
			(pod) => {
				pod.spec.containers[0].image = distributedImage.replace(
					"/pragent/",
					"/other/",
				);
			},
			/pinned PR-Agent container/u,
		],
		[
			"wrong digest",
			(pod) => {
				pod.spec.containers[0].image = `pragent/pr-agent@sha256:${"c".repeat(64)}`;
			},
			/pinned PR-Agent container/u,
		],
		[
			"wrong initializer digest",
			(pod) => {
				pod.spec.initContainers[0].image = images.runnerImage.replace(
					/b{64}$/u,
					"c".repeat(64),
				);
			},
			/pinned PR-Agent container/u,
		],
		[
			"image cache",
			(pod) => {
				pod.metadata.annotations["k8s.aliyun.com/eci-auto-imc"] = "true";
			},
			/cannot access the ECI image cache/u,
		],
	]) {
		await t.test(`rejects the ${name}`, async () => {
			const invalid = structuredClone(job);
			change(invalid);
			const reply = await submit(invalid);
			assert.equal(reply.status, 422, reply.text);
			assert.match(reply.text, reason);
		});
	}
	const wrongCreator = await submit(job, "");
	assert.equal(wrongCreator.status, 422, wrongCreator.text);
	assert.match(wrongCreator.text, /Only the dedicated runner hook/u);

	const peer = "fixture-peer";
	await installAdmission(call, [
		{ apiVersion: "v1", kind: "Namespace", metadata: { name: peer } },
		...docs
			.filter(
				(doc) =>
					doc.metadata.namespace === jobs &&
					["ServiceAccount", "Role", "RoleBinding"].includes(doc.kind),
			)
			.map((doc) => ({
				...doc,
				metadata: { ...doc.metadata, namespace: peer },
			})),
	]);
	const peerPod = { ...job, metadata: { ...job.metadata, namespace: peer } };
	const untouched = await call(
		`/api/v1/namespaces/${peer}/pods?dryRun=All`,
		peerPod,
		hook,
	);
	assert.equal(untouched.status, 201, untouched.text);
	assert.equal(
		JSON.parse(untouched.text).spec.containers[0].image,
		reviewImage,
	);

	const api = "/apis/admissionregistration.k8s.io/v1";
	const binding = docs.find(
		(doc) => doc.kind === "MutatingAdmissionPolicyBinding",
	);
	const removed = await call(
		`${api}/mutatingadmissionpolicybindings/${binding.metadata.name}`,
		undefined,
		undefined,
		"DELETE",
	);
	assert.equal(removed.status, 200, removed.text);
	await eventually(async () => {
		const reply = await submit(job);
		return (
			reply.status === 422 && reply.text.includes("pinned PR-Agent container")
		);
	}, "without the mutation, the configured validating policy must fail closed");
	const original = documents(t).find(
		(doc) => doc.kind === "ValidatingAdmissionPolicy",
	);
	const policyPath = `${api}/validatingadmissionpolicies/${original.metadata.name}`;
	const current = await call(policyPath);
	assert.equal(current.status, 200, current.text);
	original.metadata.resourceVersion = JSON.parse(
		current.text,
	).metadata.resourceVersion;
	const reverted = await call(policyPath, original, undefined, "PUT");
	assert.equal(reverted.status, 200, reverted.text);
	for (const pod of [job, action]) {
		await eventually(async () => {
			const reply = await submit(pod);
			return (
				reply.status === 201 &&
				JSON.parse(reply.text).spec.containers[0].image === reviewImage
			);
		}, "the original policy did not restore the official image");
		const mirrorPod = structuredClone(pod);
		mirrorPod.spec.containers[0].image = distributedImage;
		const rejected = await submit(mirrorPod);
		assert.equal(rejected.status, 422, rejected.text);
		assert.match(rejected.text, /pinned PR-Agent container/u);
	}
});

test("explicit review image caches require a live, separately selected Kubernetes source", (t) => {
	const result = render(
		t,
		{
			...fixture,
			jobImageCaches: {
				action: {
					name: "fixture-review-action-cache",
					uid: "1b7f352f-5dc0-4577-9222-dbcbf63a1979",
					id: "imc-fixtureaction",
				},
			},
		},
		[],
	);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.match(result.stderr, /provide --cache-kubeconfig/u);
});

test("rejects self-reported cache material and foreign reference shapes before making a request", (t) => {
	const ref = {
		name: "fixture-review-action-cache",
		uid: "1b7f352f-5dc0-4577-9222-dbcbf63a1979",
		id: "imc-fixtureaction",
	};
	for (const jobImageCaches of [
		{},
		{ runner: ref },
		{ action: { ...ref, name: "ordinary-build-cache" } },
		{ action: { ...ref, id: "imc-foo';bar" } },
		{ action: { ...ref, uid: "unknown" } },
		{ action: { ...ref, phase: "Ready" } },
		{ action: ref, job: { ...ref, name: "fixture-review-job-cache" } },
	]) {
		const rejected = render(t, { ...fixture, jobImageCaches }, []);
		assert.equal(rejected.status, 1);
		assert.equal(rejected.stdout, "");
		assert.match(
			rejected.stderr,
			/review image cache reference|review job and action require distinct/u,
		);
	}
});

const cacheApi = "/apis/eci.alibabacloud.com/v1/imagecaches";
const cacheKey = "k8s.aliyun.com/eci-imc-id";
const autoCacheKey = "k8s.aliyun.com/eci-auto-imc";
const cacheOwner = "agent-infra.agora.io/cache-owner";

async function installImageCacheApi(call) {
	const reply = await call(
		"/apis/apiextensions.k8s.io/v1/customresourcedefinitions",
		{
			apiVersion: "apiextensions.k8s.io/v1",
			kind: "CustomResourceDefinition",
			metadata: { name: "imagecaches.eci.alibabacloud.com" },
			spec: {
				group: "eci.alibabacloud.com",
				scope: "Cluster",
				names: {
					kind: "ImageCache",
					plural: "imagecaches",
					singular: "imagecache",
				},
				versions: [
					{
						name: "v1",
						served: true,
						storage: true,
						schema: {
							openAPIV3Schema: {
								type: "object",
								properties: {
									spec: {
										type: "object",
										properties: {
											images: { type: "array", items: { type: "string" } },
											imagePullSecrets: {
												type: "array",
												items: { type: "string" },
											},
										},
									},
									status: {
										type: "object",
										properties: {
											phase: { type: "string" },
											progress: { type: "string" },
											imageCacheId: { type: "string" },
											expireDateTime: { type: "string" },
										},
									},
								},
							},
						},
					},
				],
			},
		},
	);
	assert.equal(reply.status, 201, reply.text);
	await eventually(
		async () => (await call(cacheApi)).status === 200,
		"the synthetic ImageCache API was not established",
	);
}

async function createCache(call, kind, changes = {}) {
	const source = {
		apiVersion: "eci.alibabacloud.com/v1",
		kind: "ImageCache",
		metadata: {
			name: `fixture-review-${kind}-cache`,
			labels: { [cacheOwner]: "fixture-review" },
			annotations: { "k8s.aliyun.com/imc-enable-reuse": "false" },
		},
		spec: {
			images:
				kind === "job"
					? [distributedImage, images.runnerImage]
					: [distributedImage],
		},
		status: {
			phase: "Ready",
			progress: "100%",
			imageCacheId: `imc-fixture${kind}`,
			expireDateTime: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
		},
	};
	for (const field of Object.keys(changes))
		Object.assign(source[field], changes[field]);
	const result = await call(cacheApi, source);
	assert.equal(result.status, 201, result.text);
	return JSON.parse(result.text);
}

function cacheRef(source) {
	return {
		name: source.metadata.name,
		uid: source.metadata.uid,
		id: source.status.imageCacheId,
	};
}

async function updateCache(call, source, change) {
	const current = await call(`${cacheApi}/${source.metadata.name}`);
	assert.equal(current.status, 200, current.text);
	const next = JSON.parse(current.text);
	change(next);
	const result = await call(
		`${cacheApi}/${source.metadata.name}`,
		next,
		undefined,
		"PUT",
	);
	assert.equal(result.status, 200, result.text);
	return JSON.parse(result.text);
}

test("Kubernetes admits exact dedicated cache selections from live sources and retains the cold path", {
	skip:
		(!controllerChart || !scaleSetChart || !hookZip || !kubeAssets) &&
		"requires the pinned local ARC charts, hook ZIP and Kubernetes API assets",
	timeout: 120_000,
}, async (t) => {
	const call = await localApi(t, kubeAssets);
	await installImageCacheApi(call);
	const jobSource = await createCache(call, "job");
	const actionSource = await createCache(call, "action");
	const cacheConfig = {
		...registryConfig,
		jobImageCaches: {
			job: cacheRef(jobSource),
			action: cacheRef(actionSource),
		},
	};
	// Render must reject invalid source data without emitting a partial manifest.
	for (const [label, change, restore, error] of [
		[
			"foreign owner",
			(cache) => {
				cache.metadata.labels[cacheOwner] = "build-pool";
			},
			(cache) => {
				cache.metadata.labels[cacheOwner] = "fixture-review";
			},
			/source or images mismatch/u,
		],
		[
			"layer reuse",
			(cache) => {
				cache.metadata.annotations["k8s.aliyun.com/imc-enable-reuse"] = "true";
			},
			(cache) => {
				cache.metadata.annotations["k8s.aliyun.com/imc-enable-reuse"] = "false";
			},
			/source or images mismatch/u,
		],
		[
			"wrong digest",
			(cache) => {
				cache.spec.images = [reviewImage];
			},
			(cache) => {
				cache.spec.images = [distributedImage, images.runnerImage];
			},
			/source or images mismatch/u,
		],
		[
			"not ready",
			(cache) => {
				cache.status.phase = "Pending";
			},
			(cache) => {
				cache.status.phase = "Ready";
			},
			/not ready/u,
		],
		[
			"expired",
			(cache) => {
				cache.status.expireDateTime = "2020-01-01T00:00:00Z";
			},
			(cache) => {
				cache.status.expireDateTime = jobSource.status.expireDateTime;
			},
			/expired/u,
		],
	]) {
		await t.test(`refuses ${label} cache source`, async () => {
			await updateCache(call, jobSource, change);
			try {
				const rejected = render(t, cacheConfig, undefined, call.kubeconfig);
				assert.equal(rejected.status, 1);
				assert.equal(rejected.stdout, "");
				assert.match(rejected.stderr, error);
			} finally {
				await updateCache(call, jobSource, restore);
			}
		});
	}
	const docs = documents(t, cacheConfig, call.kubeconfig);
	const originalDocs = documents(t, registryConfig);
	await t.test(
		"renders dedicated cache policies and bindings before relaxing general admission",
		() => {
			const general = docs.findIndex(
				(doc) =>
					doc.kind === "ValidatingAdmissionPolicy" &&
					doc.metadata.name.endsWith("-job-pods"),
			);
			const dedicated = docs
				.map((doc, index) => ({ doc, index }))
				.filter(
					({ doc }) =>
						doc.metadata.name?.includes("-cache-") &&
						doc.kind.includes("AdmissionPolicy"),
				);
			assert.equal(dedicated.length, 8);
			assert.ok(dedicated.every(({ index }) => index < general));
		},
	);
	const unchanged = (doc) =>
		[
			"Deployment",
			"AutoscalingRunnerSet",
			"Role",
			"RoleBinding",
			"ServiceAccount",
			"NetworkPolicy",
			"ConfigMap",
		].includes(doc.kind);
	assert.deepEqual(docs.filter(unchanged), originalDocs.filter(unchanged));
	await installAdmission(call, originalDocs);
	const jobs = "fixture-review-jobs";
	const hook = "system:serviceaccount:fixture-review-registration:review-hook";
	const policyApi = "/apis/admissionregistration.k8s.io/v1";
	const path = `/api/v1/namespaces/${jobs}/pods?dryRun=All`;
	const template = docs.find(({ kind }) => kind === "ConfigMap").data[
		"pod.yaml"
	];
	const [job, action] = await captureHookPods(
		t,
		hookZip,
		template,
		{ review: reviewImage, runner: images.runnerImage },
		jobs,
	);
	const submit = (pod, user = hook) => call(path, pod, user);
	const originalPolicy = originalDocs.find(
		(doc) => doc.kind === "ValidatingAdmissionPolicy",
	);
	const enabledPolicy = docs.find(
		(doc) =>
			doc.kind === "ValidatingAdmissionPolicy" &&
			doc.metadata.name === originalPolicy.metadata.name,
	);
	const policyPath = `${policyApi}/validatingadmissionpolicies/${originalPolicy.metadata.name}`;
	async function replaceGeneralPolicy(policy) {
		const current = await call(policyPath);
		assert.equal(current.status, 200, current.text);
		const next = {
			...policy,
			metadata: {
				...policy.metadata,
				resourceVersion: JSON.parse(current.text).metadata.resourceVersion,
			},
		};
		assert.equal((await call(policyPath, next, undefined, "PUT")).status, 200);
	}
	const pairs = [
		[job, jobSource],
		[action, actionSource],
	];
	const prefilled = pairs.map(([pod, source]) => {
		const forged = structuredClone(pod);
		forged.metadata.annotations[cacheKey] = source.status.imageCacheId;
		forged.metadata.labels["agent-infra.agora.io/review-cache-kind"] =
			source.metadata.name.includes("-job-") ? "job" : "action";
		return forged;
	});
	await t.test(
		"enables dedicated guards while the original general policy still rejects cache selections",
		async () => {
			await eventually(async () => {
				const reply = await submit(action);
				return (
					reply.status === 201 &&
					JSON.parse(reply.text).spec.containers[0].image === distributedImage
				);
			}, "the original policy did not become ready");
			for (const pod of prefilled) {
				const rejected = await submit(pod);
				assert.equal(rejected.status, 422, rejected.text);
				assert.match(rejected.text, /cannot access the ECI image cache/u);
			}
			const cacheDocs = docs.filter(
				(doc) =>
					doc.metadata.name?.includes("-cache-") &&
					doc.kind.includes("AdmissionPolicy"),
			);
			await installAdmission(
				call,
				cacheDocs.filter((doc) => doc.kind.startsWith("Validating")),
			);
			// A marker-only request cannot select a cache under the original
			// general policy. The dedicated validation denies it by itself,
			// proving that the new VAP is effective before mutation is enabled.
			for (const [index, pod] of prefilled.entries()) {
				const kind = index === 0 ? "job" : "action";
				const markerOnly = structuredClone(pod);
				delete markerOnly.metadata.annotations[cacheKey];
				await eventually(async () => {
					const reply = await submit(markerOnly);
					return (
						reply.status === 422 &&
						reply.text.includes(`fixture-review-cache-${kind}`)
					);
				}, "the dedicated validating policy did not become active");
			}
			await installAdmission(
				call,
				cacheDocs.filter((doc) => doc.kind.startsWith("Mutating")),
			);
			// A normal request is denied by the still-strict general policy once
			// the specialized mutation has become active. Keep the general policy
			// in this state until both exact source bindings are active.
			for (const [pod] of pairs) {
				await eventually(async () => {
					const reply = await submit(pod);
					return (
						reply.status === 422 &&
						reply.text.includes("cannot access the ECI image cache")
					);
				}, "the dedicated mutation did not become active while the general policy was strict");
			}
			for (const pod of prefilled) {
				const rejected = await submit(pod);
				assert.equal(rejected.status, 422, rejected.text);
			}
			await replaceGeneralPolicy(enabledPolicy);
		},
	);
	for (const [pod, source] of [
		[job, jobSource],
		[action, actionSource],
	]) {
		await eventually(async () => {
			const reply = await submit(pod);
			assert.equal(reply.status, 201, reply.text);
			const admitted = JSON.parse(reply.text);
			assert.equal(
				admitted.metadata.annotations[cacheKey],
				source.status.imageCacheId,
			);
			assert.equal(admitted.metadata.annotations[autoCacheKey], "false");
			assert.equal(
				admitted.metadata.labels["agent-infra.agora.io/review-cache-kind"],
				source.metadata.name.includes("-job-") ? "job" : "action",
			);
			assert.equal(admitted.spec.containers[0].image, distributedImage);
			return true;
		}, "the exact dedicated cache did not bind");
		const exactPrefilled = prefilled[pod === job ? 0 : 1];
		assert.equal((await submit(exactPrefilled)).status, 422);
		for (const id of [
			source.status.imageCacheId,
			"imc-foreign",
			"imc-fixturejob",
			"imc-fixtureaction",
		]) {
			const forged = structuredClone(pod);
			forged.metadata.annotations[cacheKey] = id;
			const reply = await submit(forged);
			assert.equal(reply.status, 422, reply.text);
			assert.match(reply.text, /cannot access the ECI image cache/u);
		}
	}
	const peer = "fixture-peer";
	await installAdmission(call, [
		{ apiVersion: "v1", kind: "Namespace", metadata: { name: peer } },
		...docs
			.filter(
				(doc) =>
					doc.kind === "ServiceAccount" && doc.metadata.namespace === jobs,
			)
			.map((doc) => ({
				...doc,
				metadata: { ...doc.metadata, namespace: peer },
			})),
	]);
	const peerPod = { ...job, metadata: { ...job.metadata, namespace: peer } };
	const untouched = await call(
		`/api/v1/namespaces/${peer}/pods?dryRun=All`,
		peerPod,
	);
	assert.equal(untouched.status, 201, untouched.text);
	assert.equal(
		Object.hasOwn(JSON.parse(untouched.text).metadata.annotations, cacheKey),
		false,
	);
	assert.equal(
		JSON.parse(untouched.text).spec.containers[0].image,
		reviewImage,
	);
	for (const key of [
		autoCacheKey,
		"k8s.aliyun.com/imc-perfect-match",
		"k8s.aliyun.com/imc-match-count-request",
		"k8s.aliyun.com/eci-image-cache",
	]) {
		const overridden = structuredClone(job);
		overridden.metadata.annotations[key] = "true";
		const rejected = await submit(overridden);
		assert.equal(rejected.status, 422, rejected.text);
		assert.match(rejected.text, /cannot access the ECI image cache/u);
	}
	const wrongUser = await submit(job, "");
	assert.equal(wrongUser.status, 422, wrongUser.text);
	const wrongImage = structuredClone(job);
	wrongImage.spec.initContainers[0].image = images.runnerImage.replace(
		/b{64}$/u,
		"c".repeat(64),
	);
	assert.equal((await submit(wrongImage)).status, 422);

	// Re-read source state for each admission. An unavailable cache leaves the
	// original digest-pinned cold pull path intact.
	await updateCache(call, jobSource, (cache) => {
		cache.status.phase = "Pending";
	});
	await eventually(async () => {
		const reply = await submit(job);
		assert.equal(reply.status, 201, reply.text);
		return !Object.hasOwn(
			JSON.parse(reply.text).metadata.annotations,
			cacheKey,
		);
	}, "the job did not return to cold pulls when its cache became unavailable");
	const before = await submit(action);
	assert.equal(
		JSON.parse(before.text).metadata.annotations[cacheKey],
		actionSource.status.imageCacheId,
	);
	const deleted = await call(
		`${cacheApi}/${actionSource.metadata.name}`,
		undefined,
		undefined,
		"DELETE",
	);
	assert.equal(deleted.status, 200, deleted.text);
	await eventually(async () => {
		const reply = await submit(action);
		assert.equal(reply.status, 201, reply.text);
		return !Object.hasOwn(
			JSON.parse(reply.text).metadata.annotations,
			cacheKey,
		);
	}, "a disappeared cache source did not restore the cold path");
	const forged = structuredClone(action);
	forged.metadata.annotations[cacheKey] = actionSource.status.imageCacheId;
	assert.equal((await submit(forged)).status, 422);
	forged.metadata.labels["agent-infra.agora.io/review-cache-kind"] = "action";
	assert.equal((await submit(forged)).status, 422);

	// Restore a valid source to make the interrupted rollback observable.
	await updateCache(call, jobSource, (cache) => {
		cache.status.phase = "Ready";
	});
	await eventually(async () => {
		const reply = await submit(job);
		return (
			reply.status === 201 &&
			JSON.parse(reply.text).metadata.annotations[cacheKey] ===
				jobSource.status.imageCacheId
		);
	}, "the job source did not recover before the rollback test");
	await t.test(
		"restores the general rejection before removing dedicated cache bindings",
		async () => {
			await replaceGeneralPolicy(originalPolicy);
			await eventually(async () => {
				const reply = await submit(job);
				return (
					reply.status === 422 &&
					reply.text.includes("cannot access the ECI image cache")
				);
			}, "general cache rejection was not restored while the mutation remained active");
			for (const pod of prefilled)
				assert.equal((await submit(pod)).status, 422);
			const bindings = docs.filter(
				(doc) =>
					doc.kind.endsWith("PolicyBinding") &&
					doc.metadata.name.includes("-cache-"),
			);
			// Remove mutations first after the strict base guard is active.
			for (const kind of [
				"MutatingAdmissionPolicyBinding",
				"ValidatingAdmissionPolicyBinding",
			]) {
				for (const doc of bindings.filter((doc) => doc.kind === kind)) {
					const collection =
						kind === "MutatingAdmissionPolicyBinding"
							? "mutatingadmissionpolicybindings"
							: "validatingadmissionpolicybindings";
					assert.equal(
						(
							await call(
								`${policyApi}/${collection}/${doc.metadata.name}`,
								undefined,
								undefined,
								"DELETE",
							)
						).status,
						200,
					);
					for (const pod of prefilled)
						assert.equal((await submit(pod)).status, 422);
				}
			}
			for (const [pod] of pairs) {
				await eventually(async () => {
					const reply = await submit(pod);
					return (
						reply.status === 201 &&
						!Object.hasOwn(
							JSON.parse(reply.text).metadata.annotations,
							cacheKey,
						)
					);
				}, "the disabled cache policy did not restore the original cold path");
			}
		},
	);
});

test("a Ready cache naturally reaching its validity cutoff keeps the official Action on the cold path", {
	skip:
		(!controllerChart || !scaleSetChart || !hookZip || !kubeAssets) &&
		"requires the pinned local ARC charts, hook ZIP and Kubernetes API assets",
	timeout: 90_000,
}, async (t) => {
	const call = await localApi(t, kubeAssets);
	await installImageCacheApi(call);
	const validitySeconds = 960;
	const expiresAt = new Date(
		Date.now() + (validitySeconds + 25) * 1000,
	).toISOString();
	const source = await createCache(call, "action", {
		status: { expireDateTime: expiresAt },
	});
	const docs = documents(
		t,
		{ ...registryConfig, jobImageCaches: { action: cacheRef(source) } },
		call.kubeconfig,
	);
	await installAdmission(call, docs);
	const jobs = "fixture-review-jobs";
	const hook = "system:serviceaccount:fixture-review-registration:review-hook";
	const template = docs.find(({ kind }) => kind === "ConfigMap").data[
		"pod.yaml"
	];
	const [, action] = await captureHookPods(
		t,
		hookZip,
		template,
		{ review: reviewImage, runner: images.runnerImage },
		jobs,
	);
	const submit = (pod) =>
		call(`/api/v1/namespaces/${jobs}/pods?dryRun=All`, pod, hook);
	await eventually(async () => {
		const reply = await submit(action);
		assert.equal(reply.status, 201, reply.text);
		return (
			JSON.parse(reply.text).metadata.annotations[cacheKey] ===
			source.status.imageCacheId
		);
	}, "the ready source did not bind before its natural validity cutoff");
	const untilCutoff =
		Date.parse(expiresAt) - Date.now() - validitySeconds * 1000;
	assert.ok(
		untilCutoff > 0,
		"the fixture must first admit with sufficient validity",
	);
	await new Promise((resolve) => setTimeout(resolve, untilCutoff + 1500));
	const current = await call(`${cacheApi}/${source.metadata.name}`);
	assert.equal(current.status, 200, current.text);
	assert.deepEqual(JSON.parse(current.text).status, source.status);
	const cold = await submit(action);
	assert.equal(cold.status, 201, cold.text);
	const actual = JSON.parse(cold.text);
	assert.equal(Object.hasOwn(actual.metadata.annotations, cacheKey), false);
	assert.equal(
		Object.hasOwn(
			actual.metadata.labels,
			"agent-infra.agora.io/review-cache-kind",
		),
		false,
	);
	assert.equal(actual.metadata.annotations[autoCacheKey], "false");
	assert.equal(actual.spec.containers[0].image, distributedImage);
	const staleRequest = structuredClone(action);
	staleRequest.metadata.creationTimestamp = "2020-01-01T00:00:00Z";
	const stale = await submit(staleRequest);
	assert.equal(stale.status, 201, stale.text);
	assert.equal(
		Object.hasOwn(JSON.parse(stale.text).metadata.annotations, cacheKey),
		false,
	);
	const forged = structuredClone(action);
	forged.metadata.annotations[cacheKey] = source.status.imageCacheId;
	forged.metadata.labels["agent-infra.agora.io/review-cache-kind"] = "action";
	forged.metadata.creationTimestamp = "2020-01-01T00:00:00Z";
	assert.equal((await submit(forged)).status, 422);
});
