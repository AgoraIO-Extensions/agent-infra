import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(
	new URL("../../deploy/ack/runners/install.ts", import.meta.url),
);
const yaml = createRequire(import.meta.url).resolve("yaml");
export const repository =
	"oci://registry.fixture.invalid:5000/approved.charts/a__b/a--b";
export const files = {
	lane: "environments/prod/lane.json",
	repository: "runners/arc-chart-repository.txt",
	cluster: "runners/cluster.yaml",
	values: "runners/values-ci-runner.yaml",
	cache: "runners/ci-runner-image-cache.yaml",
	controller: "runners/values-controller.yaml",
	runner: "runners/values-runner.yaml",
	image: "runners/deploy-runner-image.txt",
};
const uid = "fixture-kube-system-uid";
const address = "192.0.2.11";
const ciImage = `images.fixture.invalid/runner@sha256:${"8".repeat(64)}`;
const deployImage = `images.fixture.invalid/deploy@sha256:${"9".repeat(64)}`;
const write = (path, data, mode = 0o600) => {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(path, data, { mode, flag: "wx" });
};

function tool() {
	const assert = require("node:assert/strict");
	const { execFileSync } = require("node:child_process");
	const {
		appendFileSync,
		copyFileSync,
		readFileSync,
		renameSync,
		writeFileSync,
	} = require("node:fs");
	const { createServer } = require("node:http");
	const { join } = require("node:path");
	const { parse } = require(process.env.FIXTURE_YAML);
	const root = process.env.FIXTURE_ROOT;
	const trace = join(root, "trace");
	const data = JSON.parse(process.env.FIXTURE_SELECTION);
	const { mode, changedFile, uid, address, repository, files, archive, helm } =
		data;
	const args = process.argv.slice(2);
	const isHelm = process.argv[1].endsWith("/helm");
	const context = "fixture-context";
	const server = "https://target.fixture.invalid";
	const runnerNamespace = "agent-infra-runners";
	const logNamespace = "agent-infra-deploy-logs";
	const logTable = "application/json;as=Table;g=meta.k8s.io;v=v1";
	const objectMedia =
		"application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1";
	const logUrl = `/api/v1/namespaces/${logNamespace}/secrets?includeObject=None`;
	const metadataPaths = {
		[`/api/v1/namespaces/${runnerNamespace}/secrets/arc-github-app`]:
			"arc-github-app",
		[`/apis/networking.k8s.io/v1/namespaces/${runnerNamespace}/networkpolicies/ci-runner-egress`]:
			"ci-runner-egress",
	};
	const read = (path) => readFileSync(join(root, path), "utf8");
	const json = (value) => console.log(JSON.stringify(value));
	const mark = (step) => {
		appendFileSync(trace, step + "\n");
		if (mode === step) {
			const path = join(root, changedFile);
			copyFileSync(path, path + ".replace");
			renameSync(path + ".replace", path);
		}
	};
	const fail = () => {
		console.error("private-fixture payload");
		process.exitCode = 22;
	};
	assert.deepEqual(args.splice(0, 2), ["--kubeconfig", join(root, "config")]);
	if (!isHelm) assert.equal(args.shift(), "--request-timeout=30s");
	if (!isHelm && args[0] === "config") {
		assert.deepEqual(args, ["config", "view", "--minify", "-o", "json"]);
		mark("view");
		json({
			apiVersion: "v1",
			kind: "Config",
			"current-context": context,
			contexts: [
				{ name: context, context: { cluster: "fixture", user: "operator" } },
			],
			clusters: [
				{ name: "fixture", cluster: { server, "certificate-authority": "ca" } },
			],
			users: [{ name: "operator", user: {} }],
		});
		return;
	}
	assert.deepEqual(
		args.splice(0, 4),
		isHelm
			? ["--kube-context", context, "--kube-apiserver", server]
			: ["--context", context, "--server", server],
	);
	if (isHelm) {
		assert.equal(process.env.HELM_DRIVER, "secret");
		const body = readFileSync(0, "utf8");
		if (args[0] === "pull") {
			assert.equal(args.length, 4);
			assert.equal(args[2], "-d");
			assert.equal(body, "");
			const scale =
				args[1] ===
				repository +
					"/gha-runner-scale-set@sha256:2ae7e43db61047aa3c4182e73c8f58ace35e796fa07d41b64fb3c39e81e1f365";
			assert.ok(
				scale ||
					args[1] ===
						repository +
							"/gha-runner-scale-set-controller@sha256:c2497a6dedaaa723322abfe9ea2f5a81b9b8fbb90b38e45d7835b6c7629a3aae",
			);
			mark(scale ? "pull" : "controller");
			if (!archive) return fail();
			if (scale) copyFileSync(archive, join(args[3], "scale.tgz"));
			else
				writeFileSync(
					join(args[3], "controller.tgz"),
					"synthetic controller fixture",
				);
			return;
		}
		if (args[0] === "template") {
			assert.equal(args[1], "ack-eci");
			assert.equal(body, read(files.values));
			mark("template");
			process.stdout.write(
				execFileSync(helm, args, { input: body, encoding: "utf8" }),
			);
			return;
		}
		assert.deepEqual(args.slice(0, 2), ["upgrade", "--install"]);
		assert.deepEqual(args.slice(-6), [
			"--atomic",
			"--wait",
			"--timeout",
			"5m",
			"--history-max",
			"5",
		]);
		const name = args[2];
		assert.ok(
			["arc", "agent-infra-deploy", "agent-infra-mirror", "ack-eci"].includes(
				name,
			),
		);
		assert.equal(
			args[args.indexOf("-n") + 1],
			name === "arc" ? "arc-systems" : runnerNamespace,
		);
		assert.equal(
			body,
			read(
				name === "arc"
					? files.controller
					: name === "ack-eci"
						? files.values
						: files.runner,
			),
		);
		mark("upgrade-" + name);
		return;
	}
	if (args[0] === "auth") {
		assert.deepEqual(args, ["auth", "whoami", "-o", "json"]);
		mark("auth");
		json({
			kind: "SelfSubjectReview",
			apiVersion: "authentication.k8s.io/v1",
			status: {
				userInfo: {
					username:
						mode === "bad-identity" ? "system:anonymous" : "fixture-installer",
				},
			},
		});
		return;
	}
	if (args[0] === "get" && args[1] === "namespace") {
		if (args[2] === "kube-system") {
			mark(read("trace").includes("uid\n") ? "recheck" : "uid");
			console.log(mode === "bad-uid" ? "other-cluster" : uid);
			return;
		}
		assert.equal(args[2], logNamespace);
		mark("logs");
		if (!archive) return fail();
		console.log(`${logNamespace}/production-deployer`);
		return;
	}
	if (args[0] === "get" && args[1] === "endpointslices") {
		mark("slices");
		json({
			apiVersion: "discovery.k8s.io/v1",
			kind: "EndpointSliceList",
			metadata: {},
			items: [
				{
					apiVersion: "discovery.k8s.io/v1",
					kind: "EndpointSlice",
					addressType: "IPv4",
					metadata: {
						name: "fixture",
						namespace: "default",
						labels: { "kubernetes.io/service-name": "kubernetes" },
					},
					endpoints: [
						{ addresses: [mode === "wrong-slices" ? "192.0.2.12" : address] },
					],
				},
			],
		});
		return;
	}
	if (args[0] === "proxy") {
		const path = args[args.indexOf("--unix-socket") + 1];
		assert.ok(path.startsWith(join(root, "scratch") + "/"));
		assert.ok(
			args.includes("--append-server-path") &&
				args.includes("--accept-hosts=^localhost$"),
		);
		const proxy = createServer((request, response) => {
			assert.equal(request.method, "GET");
			response.setHeader("Content-Type", "application/json");
			if (request.url === logUrl) {
				assert.equal(request.headers.accept, logTable);
				mark("log-inventory");
				return response.end(
					JSON.stringify({
						apiVersion: "meta.k8s.io/v1",
						kind: "Table",
						rows: [],
						columnDefinitions: ["Name", "Type", "Data", "Age"].map((name) => ({
							name,
						})),
					}),
				);
			}
			assert.ok(Object.hasOwn(metadataPaths, request.url));
			assert.equal(request.headers.accept, objectMedia);
			const name = metadataPaths[request.url];
			mark(name);
			response.end(
				JSON.stringify({
					apiVersion: "meta.k8s.io/v1",
					kind: "PartialObjectMetadata",
					metadata: { name, namespace: runnerNamespace },
				}),
			);
		});
		proxy.listen(path);
		process.on("SIGTERM", () => proxy.close());
		return;
	}
	if (args[0] === "label" && args[2] === logNamespace) {
		mark("log-ready");
		return;
	}
	const body = readFileSync(0, "utf8");
	if (
		args[0] === "-n" &&
		args[1] === logNamespace &&
		args.includes("--dry-run=server")
	) {
		mark("log-denial");
		console.error(
			"agent-infra-deploy-log-secrets: This namespace accepts only deploy executor run logs.",
		);
		process.exitCode = 1;
		return;
	}
	const object = parse(body);
	if (args[0] === "create" && args.includes("--dry-run=client")) {
		assert.deepEqual(args, [
			"create",
			"--dry-run=client",
			"-f",
			"-",
			"-o",
			"json",
		]);
		mark("parse-" + object.kind);
		json(object);
		return;
	}
	assert.equal(args[0], "apply");
	if (object.kind === "NetworkPolicy") {
		assert.ok(args.includes("--field-manager=agent-infra-runners"));
		assert.equal(body, read(files.cluster));
		mark("apply");
		if (mode === "unknown-apply") process.kill(process.pid, "SIGKILL");
		if (mode === "cancel-apply") process.kill(process.ppid, "SIGTERM");
	} else {
		if (object.kind === "ImageCache") assert.equal(body, read(files.cache));
		mark("apply-" + object.kind);
	}
}

export function runArcEntry(
	t,
	action,
	{
		mode,
		changedFile = files.repository,
		repositoryText = repository + "\n",
		archive,
	} = {},
) {
	const root = realpathSync(mkdtempSync("/tmp/arc-entry-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const put = (file, value, fileMode) =>
		write(join(root, file), value, fileMode);
	const scratch = join(root, "scratch");
	mkdirSync(scratch, { mode: 0o700 });
	const script = `#!${process.execPath}\n(${tool.toString()})();\n`;
	for (const name of ["kubectl", "helm"]) put("tools/" + name, script, 0o700);
	put("trace", "");
	put("config", "synthetic-private-kubeconfig");
	put("ca", "synthetic-ca");
	put(files.lane, JSON.stringify({ cluster: { kubeSystemUid: uid } }));
	if (mode === "linked-repository") {
		put("unselected-oci-source", repositoryText);
		mkdirSync(join(root, "runners"), { mode: 0o700 });
		symlinkSync("../unselected-oci-source", join(root, files.repository));
	} else if (mode !== "missing-repository")
		put(files.repository, repositoryText);
	put(
		files.cluster,
		`apiVersion: networking.k8s.io/v1\r\nkind: NetworkPolicy\r\nmetadata: { name: runner-egress }\r\nspec: { egress: [{ to: [{ ipBlock: { cidr: ${address}/32 } }] }] }\r\n`,
	);
	put(
		files.values,
		JSON.stringify({
			githubConfigUrl: "https://github.com/synthetic/arc",
			githubConfigSecret: "fixture-app-secret",
			controllerServiceAccount: { namespace: "arc-systems", name: "arc" },
			template: { spec: { containers: [{ name: "runner", image: ciImage }] } },
		}) + "\r\n",
	);
	put(
		files.cache,
		JSON.stringify({
			apiVersion: "eci.alibabacloud.com/v1",
			kind: "ImageCache",
			metadata: { name: "agent-infra-ci-runner-88888888" },
			spec: { images: [ciImage] },
		}) + "\n",
	);
	if (action === "apply") {
		put(files.controller, "# selected controller values\r\n{}\r\n");
		put(files.runner, "# selected runner values\n{}\n");
		put(files.image, deployImage + "\n\n");
	}
	const helm =
		archive &&
		execFileSync("/bin/sh", ["-c", "command -v helm"], {
			encoding: "utf8",
		}).trim();
	const result = spawnSync(
		process.execPath,
		[entry, action, "--deployment-root", root],
		{
			env: {
				HOME: root,
				PATH: join(root, "tools"),
				TMPDIR: scratch,
				AGENT_INFRA_KUBECONFIG: join(root, "config"),
				FIXTURE_ROOT: root,
				FIXTURE_YAML: yaml,
				FIXTURE_SELECTION: JSON.stringify({
					mode,
					changedFile,
					uid,
					address,
					repository,
					files,
					archive,
					helm,
				}),
			},
			encoding: "utf8",
			timeout: 30_000,
		},
	);
	assert.ifError(result.error);
	assert.equal(result.signal, null);
	assert.equal(result.stdout, "");
	assert.doesNotMatch(
		result.stderr,
		/private-fixture|synthetic-private|fixture\.invalid|arc-entry-/u,
	);
	assert.deepEqual(readdirSync(scratch), []);
	return {
		status: result.status,
		error: result.stderr.trim(),
		calls: readFileSync(join(root, "trace"), "utf8")
			.trimEnd()
			.split("\n")
			.filter(Boolean),
	};
}
