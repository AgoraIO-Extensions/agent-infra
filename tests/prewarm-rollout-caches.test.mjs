import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deployOrdinaryWrite } from "../deploy/ack/deploy-ordinary-write.ts";
import {
	prewarm,
	rolloutCaches,
} from "../deploy/ack/prewarm-rollout-caches.ts";
import { renderAckChart } from "./support/ack-chart.ts";

const image = (name, digit) =>
	`hub.example.com/eep/${name}@sha256:${digit.repeat(64)}`;
const [worker, api, web, runtime] = [
	image("platform-worker", "1"),
	image("platform-api", "2"),
	image("web", "3"),
	image("agent-runtime-codex", "4"),
];
const cache = (name, images) => `---
# Source: agent-infra/templates/image-caches.yaml
apiVersion: eci.alibabacloud.com/v1
kind: ImageCache
metadata:
  name: ${name}
  labels:
    app.kubernetes.io/name: agent-infra
    app.kubernetes.io/managed-by: Helm
    agent-infra.agora.io/cache-owner: "agent-infra"
  annotations:
    k8s.aliyun.com/imc-enable-reuse: "true"
    k8s.aliyun.com/imc-enable-flash: "true"
spec:
  images: [${images.map((value) => JSON.stringify(value)).join(", ")}]
  imagePullSecrets: ["agent-infra:registry-pull"]
  imageCacheSize: 30
`;
const deployment = (name, images) => `---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  template:
    spec:
      initContainers:
        - name: init
          image: "${images[0]}"
      containers:
${images.map((value, index) => `        - name: c${index}\n          image: ${value}`).join("\n")}
`;
const rendered =
	deployment("agent-infra-worker", [worker]) +
	deployment("agent-infra-api", [api, web]) +
	cache("c-worker", [worker]) +
	cache("c-api", [api]) +
	cache("c-combined", [runtime, worker]) +
	cache("c-runtime", [runtime]);
const caches = rolloutCaches(rendered);
const [cacheApi] = caches;
const annotations = {
	"meta.helm.sh/release-name": "agent-infra",
	"meta.helm.sh/release-namespace": "agent-infra-helm-history",
};
const labels = {
	"app.kubernetes.io/name": "agent-infra",
	"app.kubernetes.io/managed-by": "Helm",
	"agent-infra.agora.io/cache-owner": "agent-infra",
};
const options = {
	release: "agent-infra",
	releaseNamespace: "agent-infra-helm-history",
	caches,
	timeoutMs: 60_000,
	pollMs: 1,
	sleep: async () => {},
	log: () => {},
};
const kubeError = (stderr) =>
	Object.assign(new Error("unredacted error"), { stderr });

test("selects only the caches made of API and Worker images", () => {
	assert.deepEqual(
		caches.map((entry) => entry.name),
		["c-api", "c-worker"],
	);
	assert.deepEqual(rolloutCaches(cache("c-worker", [worker])), []);
});

function owned(
	name,
	phase = "Ready",
	images = [name === "c-api" ? api : worker],
) {
	return {
		apiVersion: "eci.alibabacloud.com/v1",
		kind: "ImageCache",
		metadata: {
			name,
			uid: `uid-${name}`,
			labels: { ...labels },
			annotations: { ...annotations },
		},
		spec: {
			images,
			imagePullSecrets: ["agent-infra:registry-pull"],
			imageCacheSize: 30,
		},
		status: { phase },
	};
}

function cluster(initial, hook = () => {}) {
	const objects = new Map(Object.entries(initial));
	const calls = [];
	const kc = (argv, input) => {
		calls.push(argv[0]);
		const override = hook(argv, objects);
		if (override !== undefined) return override;
		if (argv[0] === "create") {
			assert.deepEqual(argv, ["create", "-f", "-", "-o", "json"]);
			const declared = JSON.parse(input);
			const { name } = declared.metadata;
			assert.deepEqual(declared.metadata.annotations, {
				"k8s.aliyun.com/imc-enable-reuse": "true",
				"k8s.aliyun.com/imc-enable-flash": "true",
				...annotations,
			});
			assert.deepEqual(declared.metadata.labels, labels);
			assert.equal(declared.metadata.namespace, undefined);
			const object = owned(name, "Creating", declared.spec.images);
			objects.set(name, object);
			return JSON.stringify(object);
		}
		assert.deepEqual(argv, [
			"get",
			"imagecaches.eci.alibabacloud.com",
			argv[2],
			"-o",
			"json",
		]);
		const object = objects.get(argv[2]);
		if (object === undefined)
			throw kubeError(
				`Error from server (NotFound): imagecaches.eci.alibabacloud.com "${argv[2]}" not found\n`,
			);
		return JSON.stringify(object);
	};
	return { kc, calls };
}

test("creates missing caches with Helm ownership and waits until they are Ready", async () => {
	let polls = 0;
	const fake = cluster(
		{ "c-api": owned("c-api") },
		([verb, , name], objects) => {
			if (verb === "get" && name === "c-worker" && ++polls > 3)
				objects.get(name).status.phase = "Ready";
		},
	);
	assert.equal(await prewarm({ ...options, kc: fake.kc }), "ready");
	assert.equal(fake.calls.filter((call) => call === "create").length, 1);
});

test("retries a transient initial read and reuses the verified object", async () => {
	const timeout =
		'Unable to connect to the server: Get "https://private.example": dial tcp: i/o timeout';
	let reads = 0;
	const fake = cluster({ "c-api": owned("c-api") }, () => {
		if (++reads === 1) throw kubeError(timeout);
	});
	assert.equal(
		await prewarm({ ...options, caches: [cacheApi], kc: fake.kc }),
		"ready",
	);
	assert.deepEqual(fake.calls, ["get", "get", "get"]);
});

test("read failures and bad responses cannot be mistaken for absence", async (t) => {
	const cases = [
		[
			"persistent timeout",
			() => {
				throw kubeError("Error from server (Timeout): private data");
			},
			"READ_FAILED",
			2,
		],
		[
			"forbidden",
			() => {
				throw kubeError("Error from server (Forbidden): private data");
			},
			"READ_FAILED",
			1,
		],
		[
			"missing endpoint",
			() => {
				throw kubeError(
					"Error from server (NotFound): the server could not find the requested resource",
				);
			},
			"READ_FAILED",
			1,
		],
		[
			"other object absent",
			() => {
				throw kubeError(
					'Error from server (NotFound): imagecaches.eci.alibabacloud.com "c-worker" not found',
				);
			},
			"READ_FAILED",
			1,
		],
		["invalid response", () => "private data", "JSON_INVALID", 1],
		["empty response", () => "", "JSON_INVALID", 1],
		["whitespace response", () => " ", "JSON_INVALID", 1],
		[
			"unexpected object",
			() => '{"kind":"List","items":[]}',
			"IDENTITY_INVALID",
			1,
		],
	];
	for (const [label, hook, code, reads] of cases) {
		await t.test(label, async () => {
			const fake = cluster({}, hook);
			await assert.rejects(
				prewarm({ ...options, caches: [cacheApi], kc: fake.kc }),
				{ message: `PREWARM_CACHE_${code} c-api` },
			);
			assert.deepEqual(fake.calls, Array(reads).fill("get"));
		});
	}
});

test("reads back an AlreadyExists race without retrying the create", async (t) => {
	const foreign = owned("c-api");
	foreign.metadata.labels["agent-infra.agora.io/cache-owner"] = "other";
	const cases = [
		["matching object", owned("c-api"), null],
		["wrong spec", owned("c-api", "Ready", [worker]), "SPEC_MISMATCH"],
		["wrong cache owner", foreign, "FOREIGN"],
		["missing object", undefined, "MISSING"],
	];
	for (const [label, live, code] of cases) {
		await t.test(label, async () => {
			const fake = cluster({}, ([verb], objects) => {
				if (verb !== "create") return;
				if (live) objects.set("c-api", live);
				throw kubeError(
					'Error from server (AlreadyExists): error when creating "STDIN": private data',
				);
			});
			const result = prewarm({ ...options, caches: [cacheApi], kc: fake.kc });
			if (code)
				await assert.rejects(result, {
					message: `PREWARM_CACHE_${code} c-api`,
				});
			else assert.equal(await result, "ready");
			assert.deepEqual(
				fake.calls,
				code ? ["get", "create", "get"] : ["get", "create", "get", "get"],
			);
		});
	}
});

test("does not retry a failed create with an uncertain outcome", async () => {
	const fake = cluster({}, ([verb]) => {
		if (verb === "create")
			throw kubeError(
				"Error from server (Timeout): private data mentioning AlreadyExists",
			);
	});
	await assert.rejects(
		prewarm({ ...options, caches: [cacheApi], kc: fake.kc }),
		{ message: "PREWARM_CACHE_CREATE_FAILED c-api" },
	);
	assert.deepEqual(fake.calls, ["get", "create"]);
});

test("rejects a replacement between create and readback", async () => {
	let reads = 0;
	const fake = cluster({}, ([verb], objects) => {
		if (verb === "get" && ++reads === 2)
			objects.get("c-api").metadata.uid = "replacement";
	});
	await assert.rejects(
		prewarm({ ...options, caches: [cacheApi], kc: fake.kc }),
		{ message: "PREWARM_CACHE_REPLACED c-api" },
	);
	assert.deepEqual(fake.calls, ["get", "create", "get"]);
});

test("rejects a mismatched object even when it reports Ready", async (t) => {
	const cases = [
		[
			"wrong kind",
			(live) => {
				live.kind = "List";
			},
			"IDENTITY_INVALID",
		],
		[
			"wrong API version",
			(live) => {
				live.apiVersion = "v1";
			},
			"IDENTITY_INVALID",
		],
		[
			"wrong name",
			(live) => {
				live.metadata.name = "c-worker";
			},
			"IDENTITY_INVALID",
		],
		[
			"unexpected namespace",
			(live) => {
				live.metadata.namespace = "agent-infra";
			},
			"IDENTITY_INVALID",
		],
		[
			"missing UID",
			(live) => {
				delete live.metadata.uid;
			},
			"IDENTITY_INVALID",
		],
		[
			"wrong release",
			(live) => {
				live.metadata.annotations["meta.helm.sh/release-name"] = "other";
			},
			"FOREIGN",
		],
		[
			"wrong release namespace",
			(live) => {
				live.metadata.annotations["meta.helm.sh/release-namespace"] = "other";
			},
			"FOREIGN",
		],
		[
			"missing Helm label",
			(live) => {
				delete live.metadata.labels;
			},
			"FOREIGN",
		],
		[
			"wrong application label",
			(live) => {
				live.metadata.labels["app.kubernetes.io/name"] = "other";
			},
			"FOREIGN",
		],
		[
			"missing application label",
			(live) => {
				delete live.metadata.labels["app.kubernetes.io/name"];
			},
			"FOREIGN",
		],
		[
			"wrong cache owner label",
			(live) => {
				live.metadata.labels["agent-infra.agora.io/cache-owner"] = "other";
			},
			"FOREIGN",
		],
		[
			"missing cache owner label",
			(live) => {
				delete live.metadata.labels["agent-infra.agora.io/cache-owner"];
			},
			"FOREIGN",
		],
		[
			"being deleted",
			(live) => {
				live.metadata.deletionTimestamp = "2026-12-14T12:34:56Z";
			},
			"DELETING",
		],
		[
			"wrong image digest",
			(live) => {
				live.spec.images = [image("platform-api", "5")];
			},
			"SPEC_MISMATCH",
		],
		[
			"duplicate image",
			(live) => {
				live.spec.images.push(api);
			},
			"SPEC_MISMATCH",
		],
		[
			"wrong size",
			(live) => {
				live.spec.imageCacheSize = 10;
			},
			"SPEC_MISMATCH",
		],
		[
			"wrong pull secret",
			(live) => {
				live.spec.imagePullSecrets = ["private data"];
			},
			"SPEC_MISMATCH",
		],
		[
			"extra spec field",
			(live) => {
				live.spec.retentionDays = 2;
			},
			"SPEC_MISMATCH",
		],
	];
	for (const [label, mutate, code] of cases) {
		await t.test(label, async () => {
			const live = owned("c-api");
			mutate(live);
			const fake = cluster({ "c-api": live });
			await assert.rejects(
				prewarm({ ...options, caches: [cacheApi], kc: fake.kc }),
				{ message: `PREWARM_CACHE_${code} c-api` },
			);
			assert.deepEqual(fake.calls, ["get"]);
		});
	}
});

test("compares the entire digest set regardless of image order", async () => {
	const combination = rolloutCaches(
		rendered + cache("c-pair", [worker, api]),
	).find(({ name }) => name === "c-pair");
	const fake = cluster({ "c-pair": owned("c-pair", "Ready", [api, worker]) });
	assert.equal(
		await prewarm({ ...options, caches: [combination], kc: fake.kc }),
		"ready",
	);
	assert.deepEqual(fake.calls, ["get", "get"]);
});

test("checks the rendered cache owner independently of the Helm history namespace", async () => {
	const cacheOwner = "test-workloads";
	const [expected] = rolloutCaches(
		deployment("agent-infra-api", [api]) +
			cache("c-api", [api]).replace(
				'cache-owner: "agent-infra"',
				`cache-owner: "${cacheOwner}"`,
			),
	);
	const live = owned("c-api");
	live.metadata.labels["agent-infra.agora.io/cache-owner"] = cacheOwner;
	const fake = cluster({ "c-api": live });
	assert.equal(
		await prewarm({ ...options, caches: [expected], kc: fake.kc }),
		"ready",
	);
	assert.deepEqual(fake.calls, ["get", "get"]);
});

test("rechecks identity and spec every time it polls", async (t) => {
	const cases = [
		[
			"replaced UID",
			(live) => {
				live.metadata.uid = "replacement";
			},
			"REPLACED",
		],
		[
			"changed image",
			(live) => {
				live.spec.images = [worker];
			},
			"SPEC_MISMATCH",
		],
		[
			"changed ownership",
			(live) => {
				live.metadata.annotations = {};
			},
			"FOREIGN",
		],
		[
			"changed application label",
			(live) => {
				live.metadata.labels["app.kubernetes.io/name"] = "other";
			},
			"FOREIGN",
		],
		[
			"changed cache owner label",
			(live) => {
				live.metadata.labels["agent-infra.agora.io/cache-owner"] = "other";
			},
			"FOREIGN",
		],
		[
			"disappeared",
			(_, objects) => {
				objects.delete("c-api");
			},
			"MISSING",
		],
	];
	for (const [label, mutate, code] of cases) {
		await t.test(label, async () => {
			let reads = 0;
			const fake = cluster(
				{ "c-api": owned("c-api", "Creating") },
				(_, objects) => {
					if (++reads !== 3) return;
					const live = objects.get("c-api");
					live.status.phase = "Ready";
					mutate(live, objects);
				},
			);
			await assert.rejects(
				prewarm({ ...options, caches: [cacheApi], kc: fake.kc }),
				{ message: `PREWARM_CACHE_${code} c-api` },
			);
			assert.deepEqual(fake.calls, ["get", "get", "get"]);
		});
	}
});

test("continues without waiting further on a failed cache or a timeout", async () => {
	const fake = cluster({
		"c-api": owned("c-api", "ProviderFailed"),
		"c-worker": owned("c-worker"),
	});
	assert.equal(await prewarm({ ...options, kc: fake.kc }), "failed");
	assert.deepEqual(fake.calls, ["get", "get", "get", "get"]);
	let clock = 0;
	assert.equal(
		await prewarm({
			...options,
			kc: cluster({
				"c-api": owned("c-api", "Creating"),
				"c-worker": owned("c-worker"),
			}).kc,
			timeoutMs: 10,
			now: () => clock,
			sleep: async () => {
				clock += 20;
			},
		}),
		"timeout",
	);
});

test("only actual Pod container images qualify in a Helm render with split history", async () => {
	const chart = renderAckChart(
		{
			agentVersion: "1.0.0",
			workloadNamespace: "workloads",
			images: { api, worker, admin: web },
			imageCaches: {
				enabled: true,
				images: [api, worker, web, runtime],
				retainedGroups: [
					[worker, api],
					[worker, runtime],
				],
			},
		},
		"release-history",
	);
	assert.equal(chart.status, 0, chart.stderr);
	const candidates = rolloutCaches(chart.stdout);
	assert.equal(candidates.length, 3);
	assert.deepEqual(
		candidates.map(({ object }) => object.spec.images.join(",")).sort(),
		[api, worker, `${worker},${api}`].sort(),
	);
	assert.ok(
		candidates.every(
			({ object }) =>
				object.metadata.labels["agent-infra.agora.io/cache-owner"] ===
				"workloads",
		),
	);
	if (process.env.AGENT_INFRA_PREWARM_LEGACY) {
		const old = await import(
			pathToFileURL(process.env.AGENT_INFRA_PREWARM_LEGACY).href
		);
		assert.deepEqual(
			candidates.map(({ name }) => name),
			old.rolloutCaches(chart.stdout).map(({ name }) => name),
		);
	}
});

test("an unrelated image key cannot select a cache; malformed selected objects fail closed", () => {
	const workerOnly = deployment("agent-infra-worker", [worker]);
	const decoy = workerOnly.replace(
		"metadata:\n",
		`metadata:\n  annotations:\n    image: ${api}\n`,
	);
	assert.deepEqual(rolloutCaches(decoy + cache("c-api", [api])), []);
	const cases = [
		cache("c-worker", [worker]).replace(
			"  imageCacheSize: 30",
			"  imageCacheSize: 30\n  unknownField: true",
		),
		cache("c-worker", [worker]).replace(
			"  name: c-worker",
			"  name: c-worker\n  namespace: unrelated",
		),
		cache("c-worker", [worker]).replace(
			"  annotations:",
			"  annotations:\n    meta.helm.sh/release-name: another",
		),
		cache("c-worker", [worker]) + cache("c-worker", [worker]),
	];
	for (const invalid of cases)
		assert.throws(() => rolloutCaches(workerOnly + invalid), {
			message: "PREWARM_CACHE_RENDER_INVALID",
		});
});

test("the entry point preserves arguments, redaction and create-once behavior", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "rollout-cache-cli-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "manifest.yaml");
	const kubeconfig = join(dir, "kubeconfig");
	const trace = join(dir, "trace");
	const state = join(dir, "cache.json");
	writeFileSync(
		file,
		deployment("agent-infra-api", [api]) + cache("c-api", [api]),
	);
	writeFileSync(
		join(dir, "kubectl"),
		"#!/bin/sh\nexec " +
			JSON.stringify(process.execPath) +
			" " +
			JSON.stringify(join(dir, "fixture.mjs")) +
			' "$@"\n',
		{ mode: 0o755 },
	);
	writeFileSync(
		join(dir, "fixture.mjs"),
		`
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
const operation = argv.slice(3);
appendFileSync(${JSON.stringify(trace)}, JSON.stringify(argv) + "\\n");
if (operation[0] === "get") {
	if (existsSync(${JSON.stringify(state)})) process.stdout.write(readFileSync(${JSON.stringify(state)}));
	else {
		console.error('Error from server (NotFound): imagecaches.eci.alibabacloud.com "c-api" not found');
		process.exitCode = 1;
	}
} else if (operation[0] === "create") {
	if (process.env.PREWARM_TEST_MODE === "unknown") {
		console.error("Error from server (Timeout): private error detail");
		process.exitCode = 1;
	} else {
		const object = JSON.parse(readFileSync(0, "utf8"));
		object.metadata.uid = "fixture-api";
		object.status = { phase: "ProviderFailed" };
		const output = JSON.stringify(object);
		writeFileSync(${JSON.stringify(state)}, output);
		process.stdout.write(output);
	}
} else {
	process.exitCode = 9;
}
`,
	);
	const entry = fileURLToPath(
		new URL("../deploy/ack/prewarm-rollout-caches.ts", import.meta.url),
	);
	const run = (mode, extra = []) =>
		spawnSync(
			process.execPath,
			[
				entry,
				"--rendered",
				file,
				"--release",
				"release-name",
				"--release-namespace",
				"release-history",
				...extra,
			],
			{
				cwd: dir,
				env: {
					PATH: dir + ":/usr/bin:/bin",
					AGENT_INFRA_KUBECONFIG: kubeconfig,
					PREWARM_TEST_MODE: mode,
				},
				encoding: "utf8",
				timeout: 10_000,
			},
		);
	const args = ["--kubeconfig", kubeconfig, "--request-timeout=30s"];
	const get = [
		...args,
		"get",
		"imagecaches.eci.alibabacloud.com",
		"c-api",
		"-o",
		"json",
	];
	const create = [...args, "create", "-f", "-", "-o", "json"];
	const attempts = () =>
		readFileSync(trace, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	const apply = (mode) => {
		const steps = [];
		let prewarmResult;
		const status = deployOrdinaryWrite(
			{
				release: "release-name",
				namespace: "agent-infra",
				helmHistoryNamespace: "release-history",
				chart: "fixture-chart",
			},
			[],
			undefined,
			{
				helm: (verb) => {
					steps.push(verb);
					return { status: 0, stdout: "" };
				},
				singleAgent: () => 0,
				planPublication: () => ({ status: 0, stdout: "[]" }),
				publication: () => assert.fail("empty publication plan"),
				confirmApproval: () => 0,
				bootstrapRegistry: () => 0,
				prewarm: () => {
					steps.push("prewarm");
					prewarmResult = run(mode);
					return prewarmResult.status ?? 2;
				},
			},
		);
		return { status, steps, prewarmResult };
	};

	const failed = apply("unknown");
	assert.equal(failed.status, 2);
	assert.deepEqual(failed.steps, ["prewarm"]);
	assert.equal(
		failed.prewarmResult.stderr.trim(),
		"prewarm-rollout-caches: PREWARM_CACHE_CREATE_FAILED c-api",
	);
	assert.deepEqual(attempts(), [get, create]);

	writeFileSync(trace, "");
	const passed = apply("failed");
	assert.equal(passed.status, 0, passed.prewarmResult.stderr);
	assert.deepEqual(passed.steps, ["prewarm", "upgrade", "test"]);
	assert.match(
		passed.prewarmResult.stdout,
		/continuing without ready caches: c-api=ProviderFailed/u,
	);
	assert.deepEqual(attempts(), [get, create, get, get]);
	const live = JSON.parse(readFileSync(state, "utf8"));
	assert.equal(
		live.metadata.labels["agent-infra.agora.io/cache-owner"],
		"agent-infra",
	);
	assert.equal(
		live.metadata.annotations["meta.helm.sh/release-name"],
		"release-name",
	);
	assert.equal(
		live.metadata.annotations["meta.helm.sh/release-namespace"],
		"release-history",
	);

	writeFileSync(trace, "");
	live.metadata.annotations["meta.helm.sh/release-namespace"] = "wrong-history";
	writeFileSync(state, JSON.stringify(live));
	const foreign = apply("foreign");
	assert.equal(foreign.status, 2);
	assert.deepEqual(foreign.steps, ["prewarm"]);
	assert.equal(
		foreign.prewarmResult.stderr.trim(),
		"prewarm-rollout-caches: PREWARM_CACHE_FOREIGN c-api",
	);
	assert.deepEqual(attempts(), [get]);

	writeFileSync(trace, "");
	const invalid = run("invalid", ["--timeout-minutes", "121"]);
	assert.equal(invalid.status, 2);
	assert.match(invalid.stderr, /usage: prewarm-rollout-caches\.ts/u);
	assert.equal(readFileSync(trace, "utf8"), "");
	writeFileSync(file, cache("c-api", [api]));
	assert.match(run("empty").stdout, /no rollout-only ImageCache/u);
	assert.equal(readFileSync(trace, "utf8"), "");
});
