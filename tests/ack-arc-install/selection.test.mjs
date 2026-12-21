import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { protectedSource } from "../../deploy/ack/runners/history-install-client.ts";
import { installationHelm } from "../../deploy/ack/runners/installation-helm.ts";
import { scaleSetOciDigest } from "../../deploy/ack/runners/scale-set-contract.ts";
import { prepareRunnerScaleSetsFromDeployment } from "../../deploy/ack/runners/scale-set-installation.ts";

// biome-ignore lint/suspicious/noUndeclaredEnvVars: The standalone ARC test takes the same local archive as install.test.mjs.
const archive = process.env.ARC_SCALE_SET_CHART;
const lane = "environments/prod/lane.json";
const repository = "runners/arc-chart-repository.txt";
const cluster = "runners/cluster.yaml";
const values = "runners/values-ci-runner.yaml";
const cache = "runners/ci-runner-image-cache.yaml";
const controller = "runners/values-controller.yaml";
const runner = "runners/values-runner.yaml";
const image = "runners/deploy-runner-image.txt";
const chartRepository =
	"oci://registry.fixture.invalid:5000/approved.charts/a__b/a--b";
const uid = "fixture-kube-system";
const address = "192.0.2.11";
const ciImage = "images.fixture.invalid/ci@sha256:" + "8".repeat(64);
const deployImage = "images.fixture.invalid/deploy@sha256:" + "9".repeat(64);
const arcNamespace = "agent-infra-runners";
const logNamespace = "agent-infra-deploy-logs";
const opaque = "synthetic-private-diagnostic";
const scale = chartRepository + "/gha-runner-scale-set@" + scaleSetOciDigest;
const controllerChart =
	chartRepository +
	"/gha-runner-scale-set-controller@sha256:c2497a6dedaaa723322abfe9ea2f5a81b9b8fbb90b38e45d7835b6c7629a3aae";
const invalid = { message: "RUNNER_ARC_DEPLOYMENT_INPUT_INVALID" };
const changed = { message: "RUNNER_ARC_DEPLOYMENT_INPUT_CHANGED" };
const outcome = (stdout = "") => ({ status: 0, stdout, stderr: "" });
const metadataMedia =
	"application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1";
const tableMedia = "application/json;as=Table;g=meta.k8s.io;v=v1";
const common = {
	[lane]: JSON.stringify({ cluster: { kubeSystemUid: uid } }),
	[repository]: chartRepository + "\n",
	[cluster]: `apiVersion: networking.k8s.io/v1\r\nkind: NetworkPolicy\r\nmetadata: { name: runner-egress }\r\nspec: { egress: [{ to: [{ ipBlock: { cidr: ${address}/32 } }] }] }\r\n`,
	[values]:
		JSON.stringify({
			githubConfigUrl: "https://github.com/render-fixture/arc",
			githubConfigSecret: "fixture-github-app",
			controllerServiceAccount: { namespace: "arc-systems", name: "arc" },
			template: { spec: { containers: [{ name: "runner", image: ciImage }] } },
		}) + "\r\n",
	[cache]:
		JSON.stringify({
			apiVersion: "eci.alibabacloud.com/v1",
			kind: "ImageCache",
			metadata: { name: "agent-infra-ci-runner-88888888" },
			spec: { images: [ciImage] },
		}) + "\n",
};
const full = {
	...common,
	[controller]: "# selected controller values\r\n{}\r\n",
	[runner]: "# selected runner values\n{}\n",
	[image]: deployImage + "\n\n",
};

function fixture(t, action = "ci-runners") {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "arc-selected-")));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const root = join(directory, "deployment");
	const files = action === "apply" ? full : common;
	for (const [name, bytes] of Object.entries(files)) {
		const path = join(root, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, bytes);
	}
	const opened = [];
	const abort = new AbortController();
	const source = {
		signal: abort.signal,
		protectedSource(path, error) {
			opened.push(path.slice(root.length + 1));
			return protectedSource(path, error);
		},
		requireUnchanged() {},
	};
	return { directory, root, files, opened, source, abort };
}

function replace(path) {
	writeFileSync(path + ".next", readFileSync(path));
	renameSync(path + ".next", path);
}

function bindFixture(h, action, archive, mode) {
	const trace = [];
	const staged = [];
	const selections = [];
	const bind = (selection, requireUnchanged) => {
		selections.push(selection);
		assert.ok(Object.isFrozen(selection));
		assert.deepEqual(
			selection,
			action === "apply"
				? {
						action,
						chartRepository,
						ciValues: common[values],
						controllerValues: full[controller],
						runnerValues: full[runner],
						deployRunnerImage: deployImage,
					}
				: { action, chartRepository, ciValues: common[values] },
		);
		requireUnchanged();
		return {
			helm: installationHelm(selection, {
				signal: h.abort.signal,
				requireUnchanged,
				async runHelm(args, stdin) {
					if (args[0] === "pull") {
						staged.push(dirname(args[3]));
						trace.push(args[1] === scale ? "scale" : "controller");
						assert.equal(stdin, undefined);
						if (args[1] === scale)
							copyFileSync(archive, join(args[3], "selected.tgz"));
						else {
							assert.equal(args[1], controllerChart);
							writeFileSync(
								join(args[3], "controller.tgz"),
								"synthetic controller receipt",
							);
						}
						if (mode === "change-during-pull")
							replace(join(h.root, repository));
					} else if (args[0] === "template") {
						trace.push("template");
						assert.equal(stdin, common[values]);
						const result = spawnSync("helm", args, {
							input: stdin,
							encoding: "utf8",
							env: { PATH: process.env.PATH, HOME: h.directory },
						});
						assert.equal(result.status, 0, result.stderr);
						return outcome(result.stdout);
					} else {
						assert.equal(args[0], "upgrade");
						trace.push("upgrade-" + args[2]);
						assert.equal(
							stdin,
							args[2] === "arc"
								? full[controller]
								: args[2] === "ack-eci"
									? common[values]
									: full[runner],
						);
						if (mode === "unknown-upgrade") throw new Error(opaque);
					}
					return outcome();
				},
			}),
			async kubectl(args, stdin) {
				assert.equal(args[0], "--request-timeout=30s");
				const [, verb, kind, name] = args;
				if (verb === "get" && kind === "namespace") {
					trace.push(name === "kube-system" ? "uid" : "log-namespace");
					return outcome(
						name === "kube-system"
							? uid
							: `${logNamespace}/production-deployer`,
					);
				}
				if (verb === "get" && kind === "endpointslices") {
					trace.push("endpoints");
					return outcome(
						JSON.stringify({
							apiVersion: "v1",
							kind: "List",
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
									endpoints: [{ addresses: [address] }],
								},
							],
						}),
					);
				}
				if (
					verb === "-n" &&
					kind === logNamespace &&
					args.includes("--dry-run=server")
				) {
					trace.push("log-denial");
					return {
						status: 1,
						stdout: "",
						stderr:
							"agent-infra-deploy-log-secrets: This namespace accepts only deploy executor run logs.",
					};
				}
				if (verb === "label" && name === logNamespace) {
					trace.push("log-ready");
					return outcome();
				}
				const body = parse(stdin);
				if (verb === "apply") {
					if (body.kind === "NetworkPolicy")
						assert.equal(stdin, common[cluster]);
					if (body.kind === "ImageCache") assert.equal(stdin, common[cache]);
					trace.push("apply-" + body.kind);
					return outcome();
				}
				assert.deepEqual(args.slice(1), [
					"create",
					"--dry-run=client",
					"-f",
					"-",
					"-o",
					"json",
				]);
				trace.push("parse-" + body.kind);
				return outcome(JSON.stringify(body));
			},
			async request({ method, path, headers, body }) {
				assert.equal(method, "GET");
				assert.equal(body, undefined);
				const name = path.split("/").at(-1);
				if (name === "secrets?includeObject=None") {
					assert.equal(
						path,
						`/api/v1/namespaces/${logNamespace}/secrets?includeObject=None`,
					);
					assert.equal(headers.Accept, tableMedia);
					trace.push("log-inventory");
					return {
						status: 200,
						body: {
							apiVersion: "meta.k8s.io/v1",
							kind: "Table",
							rows: [],
							columnDefinitions: ["Name", "Type", "Data", "Age"].map(
								(name) => ({ name }),
							),
						},
					};
				}
				assert.ok(name === "arc-github-app" || name === "ci-runner-egress");
				assert.equal(headers.Accept, metadataMedia);
				trace.push(name);
				return {
					status: 200,
					body: {
						apiVersion: "meta.k8s.io/v1",
						kind: "PartialObjectMetadata",
						metadata: { name, namespace: arcNamespace },
					},
				};
			},
		};
	};
	return { bind, trace, staged, selections };
}

const start = ["uid", "endpoints", "apply-NetworkPolicy"];
const ci = [
	"arc-github-app",
	"ci-runner-egress",
	"template",
	"parse-AutoscalingRunnerSet",
	"parse-ImageCache",
	"apply-ImageCache",
	"upgrade-ack-eci",
];

for (const action of ["ci-runners", "apply"]) {
	test(`${action} uses one protected selection for the original installer and bound Helm`, async (t) => {
		assert.ok(archive, "provide the pinned local ARC_SCALE_SET_CHART archive");
		const h = fixture(t, action);
		const bound = bindFixture(h, action, archive);
		const selected = prepareRunnerScaleSetsFromDeployment(
			action,
			h.root,
			h.source,
		);
		assert.equal(selected.kubeSystemUid, uid);
		assert.deepEqual(h.opened, Object.keys(h.files));
		assert.deepEqual(bound.trace, []);
		assert.deepEqual(bound.selections, []);
		selected.requireUnchanged();
		await selected.install(bound.bind);
		assert.equal(bound.selections.length, 1);
		assert.deepEqual(h.opened, Object.keys(h.files));
		assert.deepEqual(
			bound.trace,
			action === "apply"
				? [
						...start,
						"log-namespace",
						"apply-List",
						"log-denial",
						"log-inventory",
						"apply-List",
						"log-ready",
						"scale",
						"controller",
						"upgrade-arc",
						"arc-github-app",
						"upgrade-agent-infra-deploy",
						"upgrade-agent-infra-mirror",
						...ci,
					]
				: [...start, "scale", ...ci],
		);
		for (const path of bound.staged) assert.equal(existsSync(path), false);
	});
}

test("the chart declaration must contain exactly one canonical OCI repository and one LF", async (t) => {
	for (const [name, text] of Object.entries({
		"missing LF": chartRepository,
		"extra LF": chartRepository + "\n\n",
		CRLF: chartRepository + "\r\n",
		whitespace: chartRepository + " \n",
		"wrong scheme": "https://registry.fixture.invalid/charts\n",
		"user info": "oci://fixture:password@registry.fixture.invalid/charts\n",
		"URI escape": chartRepository + "/%2f\n",
		"invalid host": "oci://registry..fixture.invalid/charts\n",
		"invalid port": "oci://registry.fixture.invalid:65536/charts\n",
		"noncanonical path": chartRepository + "/../other\n",
		query: chartRepository + "?x=synthetic\n",
		fragment: chartRepository + "#synthetic\n",
		"extra line": chartRepository + "\nother\n",
		"invalid UTF-8": Buffer.from([0xff, 0x0a]),
	})) {
		await t.test(name, (t) => {
			const h = fixture(t);
			writeFileSync(join(h.root, repository), text);
			assert.throws(
				() =>
					prepareRunnerScaleSetsFromDeployment("ci-runners", h.root, h.source),
				invalid,
			);
			assert.deepEqual(h.opened, [lane, repository]);
		});
	}
});

test("the repository file and its selected parent reject links", async (t) => {
	for (const [name, redirect] of Object.entries({
		symlink: symlinkSync,
		"hard link": linkSync,
	})) {
		await t.test(name, (t) => {
			const h = fixture(t);
			const path = join(h.root, repository);
			renameSync(path, path + ".outside");
			redirect(path + ".outside", path);
			assert.throws(
				() =>
					prepareRunnerScaleSetsFromDeployment("ci-runners", h.root, h.source),
				invalid,
			);
			assert.deepEqual(h.opened, [lane]);
		});
	}
	const h = fixture(t);
	const directory = join(h.root, "runners");
	renameSync(directory, directory + ".outside");
	symlinkSync(directory + ".outside", directory);
	assert.throws(
		() => prepareRunnerScaleSetsFromDeployment("ci-runners", h.root, h.source),
		invalid,
	);
	assert.deepEqual(h.opened, []);
});

test("same-byte replacement detected while reading leaves no prepared action", (t) => {
	const h = fixture(t);
	const read = h.source.protectedSource;
	h.source.protectedSource = (path, error) => {
		const loaded = read(path, error);
		if (path === join(h.root, repository)) replace(path);
		return loaded;
	};
	assert.throws(
		() => prepareRunnerScaleSetsFromDeployment("ci-runners", h.root, h.source),
		changed,
	);
});

test("a change after discovery prevents binding and stays rejected", async (t) => {
	const h = fixture(t, "apply");
	const selected = prepareRunnerScaleSetsFromDeployment(
		"apply",
		h.root,
		h.source,
	);
	replace(join(h.root, controller));
	assert.throws(() => selected.requireUnchanged(), changed);
	await assert.rejects(
		selected.install(() => assert.fail("unexpected binding")),
		changed,
	);
});

test("cancellation before binding never leaks the original reason", async (t) => {
	const h = fixture(t);
	const selected = prepareRunnerScaleSetsFromDeployment(
		"ci-runners",
		h.root,
		h.source,
	);
	h.abort.abort(new Error(opaque));
	await assert.rejects(
		selected.install(() => assert.fail("unexpected binding")),
		{
			message: "RUNNER_ARC_INSTALL_INTERRUPTED",
		},
	);
});

for (const [mode, error, expected] of [
	["change-during-pull", changed, [...start, "scale"]],
	[
		"unknown-upgrade",
		{ message: "RUNNER_ARC_UPGRADE_FAILED" },
		[...start, "scale", ...ci],
	],
]) {
	test(`${mode} stops the bound action, cleans staging and cannot replay`, async (t) => {
		assert.ok(archive, "provide the pinned local ARC_SCALE_SET_CHART archive");
		const h = fixture(t);
		const selected = prepareRunnerScaleSetsFromDeployment(
			"ci-runners",
			h.root,
			h.source,
		);
		const bound = bindFixture(h, "ci-runners", archive, mode);
		await assert.rejects(selected.install(bound.bind), error);
		assert.deepEqual(bound.trace, expected);
		assert.equal(bound.staged.length, 1);
		assert.equal(existsSync(bound.staged[0]), false);
		await assert.rejects(
			selected.install(() => assert.fail("unexpected second binding")),
			mode === "change-during-pull"
				? changed
				: { message: "RUNNER_ARC_INSTALL_FAILED" },
		);
		assert.deepEqual(bound.trace, expected);
	});
}
