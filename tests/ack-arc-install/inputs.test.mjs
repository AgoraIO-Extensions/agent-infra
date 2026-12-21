import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installRunnerScaleSetsFromDeployment } from "../../deploy/ack/runners/scale-set-installation.ts";

const lane = "environments/prod/lane.json";
const repository = "runners/arc-chart-repository.txt";
const cluster = "runners/cluster.yaml";
const ciValues = "runners/values-ci-runner.yaml";
const cache = "runners/ci-runner-image-cache.yaml";
const controller = "runners/values-controller.yaml";
const runner = "runners/values-runner.yaml";
const image = "runners/deploy-runner-image.txt";
const common = [lane, repository, cluster, ciValues, cache];
const full = [...common, controller, runner, image];
const sensitive = "fixture-sensitive-detail";
const uid = "reviewed-cluster-uid";
const chartRepository = "oci://registry.example.invalid/approved/charts";
const deployImage =
	"registry.example.invalid/runners/deploy@sha256:" + "9".repeat(64);
const clusterBody = `# keep comments, separators and line endings
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: runner-egress
  namespace: agent-infra-runners
spec:
  egress:
    - to:
        - ipBlock:
            cidr: 192.0.2.11/32
`.replaceAll("\n", "\r\n");
const manifests = {
	[lane]: JSON.stringify({
		environment: "prod",
		namespace: "agent-infra",
		release: "agent-infra",
		cluster: { kubeSystemUid: uid },
	}),
	[repository]: `${chartRepository}\n`,
	[cluster]: clusterBody,
	[ciValues]: "runnerScaleSetName: ack-eci\r\n",
	[cache]: "kind: ImageCache\n",
	[controller]: "{}\n",
	[runner]: "{}\n",
	[image]: deployImage + "\n\n",
};
const endpoints = {
	apiVersion: "v1",
	kind: "List",
	metadata: {},
	items: [
		{
			apiVersion: "discovery.k8s.io/v1",
			kind: "EndpointSlice",
			addressType: "IPv4",
			metadata: {
				name: "kubernetes-fixture",
				namespace: "default",
				labels: { "kubernetes.io/service-name": "kubernetes" },
			},
			endpoints: [{ addresses: ["192.0.2.11"] }],
		},
	],
};
const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });

function fixture(t, files = full) {
	const deploymentRoot = realpathSync(
		mkdtempSync(join(tmpdir(), "arc-inputs-")),
	);
	t.after(() => rmSync(deploymentRoot, { recursive: true, force: true }));
	mkdirSync(join(deploymentRoot, "environments/prod"), { recursive: true });
	mkdirSync(join(deploymentRoot, "runners"));
	for (const name of files)
		writeFileSync(join(deploymentRoot, name), manifests[name]);

	const opened = [];
	const trace = [];
	const abort = new AbortController();
	const io = {
		signal: abort.signal,
		requireUnchanged() {},
		installation() {
			return this;
		},
		protectedSource(path, error) {
			opened.push(path.slice(deploymentRoot.length + 1));
			const text = readFileSync(path, "utf8");
			const identity = statSync(path).ino;
			return {
				path: realpathSync(path),
				text,
				requireUnchanged() {
					if (
						statSync(path).ino !== identity ||
						readFileSync(path, "utf8") !== text
					)
						throw new Error(error);
				},
			};
		},
		async kubectl(args, body) {
			const [, verb, kind] = args;
			if (verb === "get" && kind === "namespace" && args[3] === "kube-system") {
				trace.push("uid");
				return ok(uid + "\n");
			}
			if (verb === "get" && kind === "endpointslices") {
				trace.push("endpoints");
				return ok(JSON.stringify(endpoints));
			}
			if (
				verb === "apply" &&
				args.includes("--field-manager=agent-infra-runners")
			) {
				trace.push("cluster-apply");
				assert.equal(body, clusterBody);
				return ok();
			}
			if (
				verb === "get" &&
				kind === "namespace" &&
				args[3] === "agent-infra-deploy-logs"
			) {
				trace.push("log-storage");
				return { status: 1, stdout: "", stderr: sensitive };
			}
			assert.fail("unexpected kubectl command");
		},
		async helm(args) {
			trace.push("scale-pull");
			assert.match(
				args[1],
				/^oci:\/\/registry\.example\.invalid\/approved\/charts\/gha-runner-scale-set@sha256:[a-f0-9]{64}$/u,
			);
			return { status: 1, stdout: "", stderr: sensitive };
		},
		async request() {
			assert.fail("unexpected metadata request");
		},
	};
	return {
		input: { deploymentRoot },
		io,
		trace,
		opened,
		abort,
	};
}

test("CI reads only its selected files and calls the existing ARC steps", async (t) => {
	const h = fixture(t, common);
	await assert.rejects(
		installRunnerScaleSetsFromDeployment("ci-runners", h.input, h.io),
		{ message: "RUNNER_ARC_CHART_PULL_FAILED" },
	);
	assert.deepEqual(h.opened, common);
	assert.deepEqual(h.trace, [
		"uid",
		"endpoints",
		"cluster-apply",
		"scale-pull",
	]);
});

for (const action of ["ci-runners", "apply"]) {
	test(`${action} rejects a missing repository declaration before any command`, async (t) => {
		const h = fixture(t);
		rmSync(join(h.input.deploymentRoot, repository));
		await assert.rejects(
			installRunnerScaleSetsFromDeployment(
				action,
				{ ...h.input, chartRepository },
				h.io,
			),
			{ message: "RUNNER_ARC_DEPLOYMENT_INPUT_INVALID" },
		);
		assert.deepEqual(h.trace, []);
	});

	for (const component of ["-foo", "foo..bar", "bad_", "a___b"]) {
		test(`${action} rejects OCI component ${component} before binding or commands`, async (t) => {
			const h = fixture(t);
			writeFileSync(
				join(h.input.deploymentRoot, repository),
				`${chartRepository}/${component}\n`,
			);
			let bindings = 0;
			h.io.installation = () => {
				bindings++;
				return h.io;
			};
			await assert.rejects(
				installRunnerScaleSetsFromDeployment(action, h.input, h.io),
				{
					message: "RUNNER_ARC_DEPLOYMENT_INPUT_INVALID",
				},
			);
			assert.deepEqual(h.opened, [lane, repository]);
			assert.equal(bindings, 0);
			assert.deepEqual(h.trace, []);
		});
	}
}

test("full apply requires controller, runner and deployment image before the first command", async (t) => {
	const missing = fixture(t, common);
	await assert.rejects(
		installRunnerScaleSetsFromDeployment("apply", missing.input, missing.io),
		{ message: "RUNNER_ARC_DEPLOYMENT_INPUT_INVALID" },
	);
	assert.deepEqual(missing.opened, [...common, controller]);
	assert.deepEqual(missing.trace, []);

	const present = fixture(t);
	await assert.rejects(
		installRunnerScaleSetsFromDeployment("apply", present.input, present.io),
		{ message: "RUNNER_ARC_LOG_STORAGE_FAILED" },
	);
	assert.deepEqual(present.opened, full);
	assert.deepEqual(present.trace, [
		"uid",
		"endpoints",
		"cluster-apply",
		"log-storage",
	]);
});

test("same bytes at a new file identity stop after the in-flight result", async (t) => {
	const h = fixture(t);
	const kubectl = h.io.kubectl;
	h.io.kubectl = async (...args) => {
		const result = await kubectl(...args);
		if (h.trace.at(-1) === "cluster-apply") {
			const path = join(h.input.deploymentRoot, cache);
			writeFileSync(path + ".next", manifests[cache]);
			renameSync(path + ".next", path);
		}
		return result;
	};
	await assert.rejects(
		installRunnerScaleSetsFromDeployment("ci-runners", h.input, h.io),
		{ message: "RUNNER_ARC_DEPLOYMENT_INPUT_CHANGED" },
	);
	assert.deepEqual(h.trace, ["uid", "endpoints", "cluster-apply"]);
});

test("cancellation during an in-flight command stops further operations without exposing the abort reason", async (t) => {
	const h = fixture(t);
	const kubectl = h.io.kubectl;
	h.io.kubectl = async (...args) => {
		const result = await kubectl(...args);
		h.abort.abort(new Error(sensitive));
		return result;
	};
	await assert.rejects(
		installRunnerScaleSetsFromDeployment("apply", h.input, h.io),
		{ message: "RUNNER_ARC_INSTALL_INTERRUPTED" },
	);
	assert.deepEqual(h.trace, ["uid"]);
});

test("invalid selected input never reaches ARC commands", async (t) => {
	for (const [name, replace] of [
		[
			"wrong production lane",
			(h) =>
				writeFileSync(
					join(h.input.deploymentRoot, lane),
					'{"environment":"p1","cluster":{"kubeSystemUid":"fixture"}}',
				),
		],
		[
			"blank UID",
			(h) =>
				writeFileSync(
					join(h.input.deploymentRoot, lane),
					'{"cluster":{"kubeSystemUid":" "}}',
				),
		],
		[
			"invalid UTF-8",
			(h) =>
				writeFileSync(
					join(h.input.deploymentRoot, ciValues),
					Buffer.from([0xff]),
				),
		],
		[
			"wrong canonical path",
			(h) => {
				const load = h.io.protectedSource;
				h.io.protectedSource = (path, error) => ({
					...load(path, error),
					path:
						path === join(h.input.deploymentRoot, ciValues)
							? join(h.input.deploymentRoot, controller)
							: path,
				});
			},
		],
		["missing cache", (h) => rmSync(join(h.input.deploymentRoot, cache))],
	]) {
		await t.test(name, async (t) => {
			const h = fixture(t);
			replace(h);
			await assert.rejects(
				installRunnerScaleSetsFromDeployment("ci-runners", h.input, h.io),
				{ message: "RUNNER_ARC_DEPLOYMENT_INPUT_INVALID" },
			);
			assert.deepEqual(h.trace, []);
		});
	}
});

test("source approval before any command and unknown results stop the existing sequence", async (t) => {
	const changed = fixture(t);
	changed.io.requireUnchanged = () => {
		throw new Error(sensitive);
	};
	await assert.rejects(
		installRunnerScaleSetsFromDeployment("apply", changed.input, changed.io),
		{ message: "RUNNER_ARC_DEPLOYMENT_INPUT_CHANGED" },
	);
	assert.deepEqual(changed.opened, []);
	assert.deepEqual(changed.trace, []);

	const unknown = fixture(t);
	const kubectl = unknown.io.kubectl;
	unknown.io.kubectl = async (...args) => {
		await kubectl(...args);
		throw new Error(sensitive);
	};
	await assert.rejects(
		installRunnerScaleSetsFromDeployment(
			"ci-runners",
			unknown.input,
			unknown.io,
		),
		{ message: "RUNNER_ARC_CLUSTER_UID_INVALID" },
	);
	assert.deepEqual(unknown.trace, ["uid"]);
});

test("full apply trims only trailing LF from the deploy runner image", async (t) => {
	for (const suffix of ["\r\n", " \n", "\nextra\n"]) {
		const h = fixture(t);
		writeFileSync(join(h.input.deploymentRoot, image), deployImage + suffix);
		await assert.rejects(
			installRunnerScaleSetsFromDeployment("apply", h.input, h.io),
			{ message: "RUNNER_ARC_INPUT_INVALID" },
		);
		assert.deepEqual(h.opened, full);
		assert.deepEqual(h.trace, []);
	}
});

test("a failed source check stays failed for later storage cleanup calls", async (t) => {
	const h = fixture(t);
	const kubectl = h.io.kubectl;
	let changed = false;
	h.io.requireUnchanged = () => {
		if (h.trace.at(-1) === "storage-admission" && !changed) {
			changed = true;
			throw new Error(sensitive);
		}
	};
	h.io.kubectl = async (args, body) => {
		const [, verb, kind, name] = args;
		if (
			verb === "get" &&
			kind === "namespace" &&
			name === "agent-infra-deploy-logs"
		) {
			h.trace.push("storage-read");
			return ok("agent-infra-deploy-logs/production-deployer");
		}
		if (verb === "apply" && body !== clusterBody) {
			h.trace.push("storage-admission");
			return ok();
		}
		if (verb === "label" || verb === "-n") {
			h.trace.push("storage-cleanup");
			return ok();
		}
		return kubectl(args, body);
	};
	await assert.rejects(
		installRunnerScaleSetsFromDeployment("apply", h.input, h.io),
		{ message: "RUNNER_ARC_DEPLOYMENT_INPUT_CHANGED" },
	);
	assert.deepEqual(h.trace, [
		"uid",
		"endpoints",
		"cluster-apply",
		"storage-read",
		"storage-admission",
	]);
});
