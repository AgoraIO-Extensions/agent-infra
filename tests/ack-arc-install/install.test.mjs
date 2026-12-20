import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseAllDocuments, stringify } from "yaml";
import {
	applyRunnerClusterManifest,
	installCiRunners,
	installRunnerScaleSets,
} from "../../deploy/ack/runners/install-scale-sets.ts";

const archive = process.env.ARC_SCALE_SET_CHART;
assert.ok(archive, "provide the pinned local ARC_SCALE_SET_CHART archive");
const chartRepo = "oci://registry.example.test/charts";
const scaleDigest =
	"sha256:2ae7e43db61047aa3c4182e73c8f58ace35e796fa07d41b64fb3c39e81e1f365";
const controllerDigest =
	"sha256:c2497a6dedaaa723322abfe9ea2f5a81b9b8fbb90b38e45d7835b6c7629a3aae";
const runnerNamespace = "agent-infra-runners";
const ciRelease = "ack-eci";
const cacheName = "agent-infra-ci-runner-88888888";
const ciImage =
	"registry.example.test/test/base-runner@sha256:" + "8".repeat(64);
const deployRunnerImage =
	"registry.example.test/test/deployment-runner@sha256:" + "9".repeat(64);
const metadataMedia =
	"application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1";
const start = ["uid", "ips", "cluster"];
const expectedCi = [
	"app",
	"egress",
	"render",
	"parsed",
	"cache-check",
	"cache-write",
	"upgrade-ack-eci",
];

const addresses = ["192.0.2.11", "192.0.2.12"];
const cluster = {
	apiVersion: "networking.k8s.io/v1",
	kind: "NetworkPolicy",
	metadata: { name: "runner-egress", namespace: runnerNamespace },
	spec: {
		podSelector: {},
		policyTypes: ["Egress"],
		egress: [
			{
				to: addresses.map((address) => ({
					ipBlock: { cidr: address + "/32" },
				})),
			},
		],
	},
};
function values(image = ciImage) {
	return JSON.stringify({
		githubConfigUrl: "https://github.com/render-fixture/repository",
		githubConfigSecret: "fixture-github-app",
		controllerServiceAccount: {
			namespace: "fixture-controller",
			name: "fixture-controller",
		},
		minRunners: 0,
		maxRunners: 4,
		template: {
			spec: {
				containers: [
					{ name: "runner", image, command: ["/home/runner/run.sh"] },
				],
			},
		},
	});
}
function fixture(t, mode = "") {
	const work = mkdtempSync(join(tmpdir(), "arc-install-fixture-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const declared = structuredClone(cluster);
	if (mode === "bad-cidr")
		declared.spec.egress[0].to[1].ipBlock.cidr = "999.0.2.12/32";
	if (mode === "no-cidr") declared.spec.egress = [];
	const cache = {
		apiVersion: "eci.alibabacloud.com/v1",
		kind: "ImageCache",
		metadata: {
			name: mode === "name" ? "agent-infra-ci-runner-00000000" : cacheName,
		},
		spec: {
			images:
				mode === "extra"
					? [ciImage, ciImage]
					: [mode === "cache" ? deployRunnerImage : ciImage],
		},
	};
	if (mode === "cache-namespace") cache.metadata.namespace = "other";
	const input = {
		kubeSystemUid: "test-uid",
		clusterManifest: JSON.stringify(declared),
		chartRepository: chartRepo,
		ciValues: values(
			mode === "tag"
				? "registry.example.test/test/base-runner:latest"
				: undefined,
		),
		ciCacheManifest: JSON.stringify(cache),
		controllerValues: '{"mockController":"reviewed-values"}',
		runnerValues: values(),
		deployRunnerImage,
	};
	const trace = [];
	const dirs = [];
	const upgrades = [];
	const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
	const fail = () => ({
		status: 1,
		stdout: "",
		stderr: "synthetic-private-diagnostic",
	});
	const metadata = (name) => ({
		apiVersion: "meta.k8s.io/v1",
		kind: "PartialObjectMetadata",
		metadata: { name, namespace: runnerNamespace },
	});
	let reads = 0;
	const io = {
		async kubectl(args, text) {
			assert.equal(args[0], "--request-timeout=30s");
			const command = args.slice(1);
			const [verb, kind] = command;
			if (verb === "get" && kind === "namespace") {
				if (command[2] === "kube-system") {
					trace.push("uid");
					assert.deepEqual(command, [
						"get",
						"namespace",
						"kube-system",
						"-o",
						"jsonpath={.metadata.uid}",
					]);
					return ok(mode === "cluster" ? "other-uid" : "test-uid");
				}
				trace.push("storage");
				assert.equal(command[2], "agent-infra-deploy-logs");
				if (mode === "storage-fails") return fail();
				return ok("agent-infra-deploy-logs/production-deployer");
			}
			if (verb === "get" && kind === "endpointslices") {
				trace.push("ips");
				assert.deepEqual(command, [
					"get",
					"endpointslices",
					"-n",
					"default",
					"-l",
					"kubernetes.io/service-name=kubernetes",
					"-o",
					"json",
				]);
				const list = {
					apiVersion: "v1",
					kind: "List",
					metadata: {},
					items: [
						{
							apiVersion: "discovery.k8s.io/v1",
							kind: mode === "wrong-object" ? "Pod" : "EndpointSlice",
							metadata: {
								name: "kubernetes-fixture",
								namespace: mode === "wrong-namespace" ? "untrusted" : "default",
								labels: {
									"kubernetes.io/service-name":
										mode === "wrong-service" ? "other" : "kubernetes",
								},
							},
							addressType: mode === "wrong-address-type" ? "IPv6" : "IPv4",
							endpoints:
								mode === "second-address"
									? [
											{ addresses: [addresses[0], "192.0.2.25"] },
											{ addresses: [addresses[1]] },
										]
									: [
											{ addresses: [addresses[1]] },
											{
												addresses: [
													mode === "stale" ? "192.0.2.33" : addresses[0],
												],
											},
										],
						},
					],
				};
				if (mode === "multi-address") {
					list.apiVersion = "discovery.k8s.io/v1";
					list.kind = "EndpointSliceList";
					list.items[0].endpoints = [{ addresses }];
				}
				if (mode === "empty-list") list.items = [];
				if (mode === "paged-list") list.metadata.continue = "synthetic-page";
				if (mode === "wrong-list") list.kind = "OtherList";
				if (mode === "invalid-endpoints") return ok("synthetic-not-json");
				return ok(JSON.stringify(list));
			}
			if (verb === "apply") {
				assert.deepEqual(command, [
					"apply",
					"--server-side",
					"--field-manager=agent-infra-runners",
					"-f",
					"-",
				]);
				if (text === input.clusterManifest) {
					trace.push("cluster");
					return mode === "cluster-apply" ? fail() : ok();
				}
				const resource = JSON.parse(text);
				if (resource.kind === "ImageCache") {
					trace.push("cache-write");
					if (mode === "tampered-after-cache")
						writeFileSync(join(dirs[0], "scale.tgz"), "synthetic drift");
					assert.equal(text, input.ciCacheManifest);
					return mode === "cacheloss" ? fail() : ok();
				}
				assert.equal(resource.kind, "List");
				assert.ok(resource.items.length > 0);
				return ok();
			}
			if (verb === "-n" && kind === "agent-infra-deploy-logs") {
				assert.ok(command.includes("--dry-run=server"));
				return {
					...fail(),
					stderr:
						"agent-infra-deploy-log-secrets: This namespace accepts only deploy executor run logs.",
				};
			}
			if (verb === "label") {
				assert.deepEqual(command, [
					"label",
					"namespace",
					"agent-infra-deploy-logs",
					"agent-infra.agora.io/role=deploy-executor-logs",
					"--overwrite",
				]);
				return ok();
			}
			assert.deepEqual(command, [
				"create",
				"--dry-run=client",
				"-f",
				"-",
				"-o",
				"json",
			]);
			const [object] = parseAllDocuments(text).map((document) =>
				document.toJS(),
			);
			if (object.kind === "ImageCache") {
				trace.push("cache-check");
				if (mode === "tampered-after-render")
					writeFileSync(join(dirs[0], "scale.tgz"), "synthetic drift");
				assert.equal(text, input.ciCacheManifest);
				if (mode === "bad-client-cache")
					object.spec.images = [deployRunnerImage];
			} else {
				trace.push("parsed");
				assert.equal(object.kind, "AutoscalingRunnerSet");
				if (mode === "bad-client-runner")
					object.spec.template.spec.containers.find(
						(c) => c.name === "runner",
					).image = deployRunnerImage;
			}
			return ok(JSON.stringify(object));
		},
		async request(request) {
			assert.equal(request.method, "GET");
			assert.equal(request.body, undefined);
			if (request.path.includes("/agent-infra-deploy-logs/")) {
				assert.equal(
					request.path,
					"/api/v1/namespaces/agent-infra-deploy-logs/secrets?includeObject=None",
				);
				assert.equal(
					request.headers.Accept,
					"application/json;as=Table;g=meta.k8s.io;v=v1",
				);
				return {
					status: 200,
					body: {
						kind: "Table",
						apiVersion: "meta.k8s.io/v1",
						rows: [],
						columnDefinitions: ["Name", "Type", "Data", "Age"].map((name) => ({
							name,
						})),
					},
				};
			}
			assert.deepEqual(request.headers, { Accept: metadataMedia });
			if (request.path.endsWith("/secrets/arc-github-app")) {
				reads++;
				trace.push("app");
				assert.equal(
					request.path,
					"/api/v1/namespaces/agent-infra-runners/secrets/arc-github-app",
				);
				if (mode === "app" || (mode === "app-twice" && reads > 1))
					return { status: 404, body: {} };
				if (mode === "app-unprojected")
					return {
						status: 200,
						body: {
							...metadata("arc-github-app"),
							data: { private: "synthetic" },
						},
					};
				return { status: 200, body: metadata("arc-github-app") };
			}
			trace.push("egress");
			assert.equal(
				request.path,
				"/apis/networking.k8s.io/v1/namespaces/agent-infra-runners/networkpolicies/ci-runner-egress",
			);
			return mode === "egress"
				? { status: 404, body: {} }
				: { status: 200, body: metadata("ci-runner-egress") };
		},
		async helm(args, text) {
			if (args[0] === "pull") {
				assert.equal(text, undefined);
				assert.equal(args.length, 4);
				assert.equal(args[2], "-d");
				const path = args[3];
				dirs.push(path);
				if (args[1] === chartRepo + "/gha-runner-scale-set@" + scaleDigest) {
					trace.push("scale");
					if (mode === "pull") return fail();
					if (mode === "corrupt")
						writeFileSync(join(path, "scale.tgz"), "wrong bytes");
					else if (mode === "archive-link")
						symlinkSync(archive, join(path, "scale.tgz"));
					else copyFileSync(archive, join(path, "scale.tgz"));
					if (mode === "duplicate-archive")
						copyFileSync(archive, join(path, "second.tgz"));
				} else {
					trace.push("controller");
					assert.equal(
						args[1],
						chartRepo + "/gha-runner-scale-set-controller@" + controllerDigest,
					);
					assert.notEqual(path, dirs[0]);
					writeFileSync(
						join(path, "controller.tgz"),
						"synthetic-controller-package",
					);
				}
				return ok();
			}
			if (args[0] === "template") {
				trace.push("render");
				assert.deepEqual(args, [
					"template",
					ciRelease,
					join(dirs[0], "scale.tgz"),
					"-n",
					runnerNamespace,
					"-f",
					"-",
					"--show-only",
					"templates/autoscalingrunnerset.yaml",
				]);
				assert.equal(text, input.ciValues);
				if (mode === "render") return fail();
				const response = spawnSync(
					"helm",
					[...args, "--kubeconfig", join(work, "nonexistent")],
					{
						encoding: "utf8",
						input: text,
						env: {
							...process.env,
							HELM_CONFIG_HOME: join(work, "config"),
							HELM_DATA_HOME: join(work, "data"),
							HELM_CACHE_HOME: join(work, "cache"),
						},
					},
				);
				assert.equal(response.status, 0, response.stderr);
				if (mode === "second-render-resource")
					return ok(
						response.stdout +
							"\n---\napiVersion: v1\nkind: Namespace\nmetadata: {name: unrelated}\n",
					);
				return ok(response.stdout);
			}
			assert.equal(args[0], "upgrade");
			assert.equal(args[1], "--install");
			trace.push("upgrade-" + args[2]);
			upgrades.push([args, text]);
			if (
				mode === "upgrade" ||
				(mode === "controller-apply" && args[2] === "arc")
			)
				return fail();
			return ok();
		},
	};
	return { input, io, trace, dirs, upgrades };
}

function upgraded(release, chart, namespace, extra = []) {
	return [
		"upgrade",
		"--install",
		release,
		chart,
		"-n",
		namespace,
		...extra,
		"--atomic",
		"--wait",
		"--timeout",
		"5m",
		"--history-max",
		"5",
	];
}

test("cluster-only step writes just the declared manifest after exact UID and endpoint evidence", async (t) => {
	const h = fixture(t, "multi-address");
	await applyRunnerClusterManifest(h.input, h.io);
	assert.deepEqual(h.trace, start);
	assert.deepEqual(h.dirs, []);
});

test("both paths retain the installation order, exact chart references and upgrade options", async (t) => {
	for (const full of [false, true]) {
		await t.test(full ? "full" : "CI only", async (t) => {
			const { io, input, trace, dirs, upgrades } = fixture(t);
			await (full ? installRunnerScaleSets : installCiRunners)(input, io);
			const scale = join(dirs[0], "scale.tgz");
			const expected = [
				[
					upgraded(ciRelease, scale, runnerNamespace, ["-f", "-"]),
					input.ciValues,
				],
			];
			if (full) {
				expected.unshift(
					[
						upgraded("arc", join(dirs[1], "controller.tgz"), "arc-systems", [
							"--create-namespace",
							"-f",
							"-",
						]),
						input.controllerValues,
					],
					[
						upgraded("agent-infra-deploy", scale, runnerNamespace, [
							"-f",
							"-",
							"--set",
							"runnerScaleSetName=agent-infra-deploy",
							"--set-string",
							"template.spec.containers[0].image=" + deployRunnerImage,
						]),
						input.runnerValues,
					],
					[
						upgraded("agent-infra-mirror", scale, runnerNamespace, [
							"-f",
							"-",
							"--set",
							"runnerScaleSetName=agent-infra-mirror",
						]),
						input.runnerValues,
					],
				);
			}
			assert.deepEqual(upgrades, expected);
			assert.ok(dirs.every((path) => !existsSync(path)));
			assert.deepEqual(trace, [
				...start,
				...(full ? ["storage"] : []),
				"scale",
				...(full
					? [
							"controller",
							"upgrade-arc",
							"app",
							"upgrade-agent-infra-deploy",
							"upgrade-agent-infra-mirror",
						]
					: []),
				...expectedCi,
			]);
		});
	}
});

test("cluster, EndpointSlice and installation failures stop the next stage", async (t) => {
	for (const [mode, last] of [
		["cluster", "uid"],
		["stale", "ips"],
		["bad-cidr", "ips"],
		["no-cidr", "ips"],
		["wrong-list", "ips"],
		["wrong-object", "ips"],
		["wrong-namespace", "ips"],
		["wrong-service", "ips"],
		["wrong-address-type", "ips"],
		["second-address", "ips"],
		["empty-list", "ips"],
		["paged-list", "ips"],
		["invalid-endpoints", "ips"],
		["cluster-apply", "cluster"],
		["pull", "scale"],
		["corrupt", "scale"],
		["archive-link", "scale"],
		["duplicate-archive", "scale"],
		["app", "app"],
		["app-unprojected", "app"],
		["egress", "egress"],
		["render", "render"],
		["second-render-resource", "render"],
		["tag", "cache-check"],
		["cache", "cache-check"],
		["extra", "cache-check"],
		["name", "cache-check"],
		["cache-namespace", "cache-check"],
		["bad-client-cache", "cache-check"],
		["bad-client-runner", "cache-check"],
		["tampered-after-render", "cache-check"],
		["tampered-after-cache", "cache-write"],
		["cacheloss", "cache-write"],
		["upgrade", "upgrade-ack-eci"],
	]) {
		await t.test(mode, async (t) => {
			const h = fixture(t, mode);
			await assert.rejects(
				installCiRunners(h.input, h.io),
				/^Error: RUNNER_ARC_[A-Z_]+$/u,
			);
			assert.equal(h.trace.at(-1), last);
			assert.equal(h.trace.includes("storage"), false);
			assert.ok(h.dirs.every((path) => !existsSync(path)));
			assert.equal(
				h.trace.includes("cache-write"),
				["cacheloss", "upgrade", "tampered-after-cache"].includes(mode),
			);
		});
	}
	for (const [mode, expected] of [
		["storage-fails", [...start, "storage"]],
		[
			"controller-apply",
			[...start, "storage", "scale", "controller", "upgrade-arc"],
		],
		[
			"app-twice",
			[
				...start,
				"storage",
				"scale",
				"controller",
				"upgrade-arc",
				"app",
				"upgrade-agent-infra-deploy",
				"upgrade-agent-infra-mirror",
				"app",
			],
		],
	]) {
		await t.test(mode, async (t) => {
			const h = fixture(t, mode);
			await assert.rejects(
				installRunnerScaleSets(h.input, h.io),
				/^Error: RUNNER_ARC_[A-Z_]+$/u,
			);
			assert.deepEqual(h.trace, expected);
		});
	}
});

test("the endpoint check covers the same objects in flat, typed and generic lists as the write", async (t) => {
	const list = (items) => ({ apiVersion: "v1", kind: "List", items });
	const typed = (items) => ({
		apiVersion: "networking.k8s.io/v1",
		kind: "NetworkPolicyList",
		items,
	});
	const extra = structuredClone(cluster);
	extra.metadata.name = "extra-egress";
	extra.spec.egress[0].to = [{ ipBlock: { cidr: "192.0.2.33/32" } }];
	const [first, second] = addresses.map((address, index) => ({
		...cluster,
		metadata: { ...cluster.metadata, name: "fixture-" + index },
		spec: {
			...cluster.spec,
			egress: [{ to: [{ ipBlock: { cidr: address + "/32" } }] }],
		},
	}));
	const { apiVersion, kind, ...implicitPolicy } = cluster;
	for (const [name, docs, expected] of [
		["flat supported", [cluster], true],
		["flat stale", [cluster, extra], false],
		["generic list stale", [cluster, list([extra])], false],
		["generic list supported", [list([cluster])], true],
		["typed list stale", [cluster, typed([extra])], false],
		["typed list supported", [typed([cluster])], true],
		["nested list stale", [cluster, list([list([extra])])], false],
		[
			"nested generic and typed lists supported",
			[list([list([typed([cluster])])])],
			true,
		],
		[
			"adjacent generic and typed lists supported",
			[list([first]), typed([second])],
			true,
		],
		[
			"adjacent lists stale",
			[list([first]), typed([second]), list([extra])],
			false,
		],
		["typed list with implicit item GVK", [typed([implicitPolicy])], true],
		[
			"typed list with partial item GVK",
			[cluster, typed([{ ...implicitPolicy, kind }])],
			false,
		],
		[
			"typed list with mismatched item",
			[cluster, typed([{ apiVersion: "v1", kind: "Secret" }])],
			false,
		],
		[
			"unknown items container",
			[cluster, { apiVersion: "v1", kind: "Unknown", items: [extra] }],
			false,
		],
		[
			"unknown typed list",
			[cluster, { apiVersion: "v1", kind: "SecretList", items: [] }],
			false,
		],
		[
			"invalid list version",
			[cluster, { ...list([extra]), apiVersion: "networking.k8s.io/v1" }],
			false,
		],
		[
			"list with non-array items",
			[cluster, { ...list([]), items: { first: extra } }],
			false,
		],
		["list with null member", [cluster, list([null])], false],
		[
			"list missing items",
			[cluster, { apiVersion: "v1", kind: "List" }],
			false,
		],
		[
			"generic list with untyped policy",
			[cluster, list([implicitPolicy])],
			false,
		],
		[
			"generic list with incomplete resource",
			[cluster, list([{ apiVersion, kind, metadata: cluster.metadata }])],
			false,
		],
		[
			"paginated list",
			[cluster, { ...list([]), metadata: { continue: "another-page" } }],
			false,
		],
	]) {
		await t.test(name, async (t) => {
			const h = fixture(t);
			h.input.clusterManifest = docs.map((doc) => stringify(doc)).join("---\n");
			const result = applyRunnerClusterManifest(h.input, h.io);
			if (expected) await result;
			else
				await assert.rejects(result, {
					message: "RUNNER_ARC_API_ENDPOINTS_INVALID",
				});
			assert.deepEqual(h.trace, expected ? start : ["uid", "ips"]);
		});
	}
});

test("address evidence follows YAML merges without altering the bytes sent to kubectl", async (t) => {
	const h = fixture(t);
	h.input.clusterManifest =
		[
			"apiVersion: v1",
			"kind: List",
			"items:",
			"  - <<: " + JSON.stringify(cluster),
		].join("\n") + "\n";
	await applyRunnerClusterManifest(h.input, h.io);
	assert.deepEqual(h.trace, start);
});
