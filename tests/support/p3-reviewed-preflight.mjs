import assert from "node:assert/strict";
import child from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { historyFixture } from "./p3-executor-history.mjs";
import {
	at,
	fullSchedule,
	mockMeasurementCheckout,
	reviewedP3Fixture,
} from "./p3-reviewed-scope.mjs";

const options = {
	clusterUid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
	installationId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
	materialVersion: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
	configurationVersion: "44444444-4444-4444-8444-444444444444",
};
const put = (file, bytes) => {
	fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	fs.writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
};
const b64 = (v) => Buffer.from(v).toString("base64");
const origin = "https://api.github.com/repos/AgoraIO-Extensions/agent-infra/";
const addition = new URL(
	"../../.github/p3-remaining-6045.json",
	import.meta.url,
);

// All three interpreters run the Git and HTTP checks against the same
// isolated graph. Their simulated requests debit one shared allowance.
export function reviewedTransport(
	root,
	role,
	fault,
	t,
	fakePath,
	input = options,
	otherCommand = null,
) {
	const f = fault?.timeline ? fullSchedule(input) : reviewedP3Fixture(input);
	const history = historyFixture(root, f, {
		role,
		standalone: role === "writer" && !fakePath,
		archive: "unsigned",
	});
	const read = fs.readFileSync;
	const exec = child.execFileSync;
	const replace = (object, name, fn) => {
		// The Host, both children and the writer share one synthetic clock.
		const offset = fault?.fault === "expired-read" ? 31_000 : 17_000;
		const replacement =
			object === Date &&
			(fault?.ordinary?.completedReply || fault?.ordinary?.poll)
				? () =>
						fn() +
						(fs.existsSync(join(root, "renewal-expired"))
							? 30_000
							: fs.existsSync(join(root, "delayed-reply"))
								? offset
								: 0)
				: fn;
		if (t) t.mock.method(object, name, replacement);
		else object[name] = replacement;
	};
	let at = f.now;
	if (fault?.timeline && role !== "writer") {
		const { templateId } = JSON.parse(read(process.argv[2]));
		at = fault.timeline[templateId];
		assert(Number.isSafeInteger(at));
	}
	if (t)
		t.after(() => {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		});
	replace(Date, "now", () => at);
	mockMeasurementCheckout(t);
	replace(fs, "readFileSync", (path, ...args) =>
		path?.href === addition.href
			? read(join(history.location(), ".github/p3-remaining-6045.json"))
			: read(path, ...args),
	);
	replace(child, "execFileSync", (bin, args, opts) => {
		// Use one mock per method. Restoring two stacked mocks on the
		// same tracker can put the first one back on the builtin.
		if (otherCommand && bin !== "git" && bin !== "/usr/bin/curl")
			return otherCommand(bin, args, opts);
		if (opts?.cwd === history.checkout) return history.restore(bin, args, opts);
		if (bin === "git") {
			const result = history.run(args, opts);
			const { supply, path, ms } = history.calls.at(-1);
			fs.appendFileSync(
				join(root, "scope-git"),
				JSON.stringify({
					role,
					pid: process.pid,
					supply,
					ms,
					fetch: args.includes("fetch"),
					archive:
						path === history.bootstrap
							? "A"
							: path === history.checkout
								? "B"
								: "fixture",
				}) + "\n",
			);
			return result;
		}
		if (bin !== "/usr/bin/curl") {
			assert(
				(bin === "helm" && ["lint", "template"].includes(args[0])) ||
					(bin === process.execPath &&
						["--permission", "--check"].includes(args[0])) ||
					(bin === "kubectl" &&
						(t
							? opts.env.PATH === fakePath && args.includes("get")
							: process.env.PATH.startsWith(join(root, "bin") + ":"))),
			);
			const result = exec(bin, args, opts);
			if (
				role === "outer" &&
				fault === "create" &&
				args.includes("--dry-run=client")
			)
				at =
					JSON.parse(read(process.argv[2])).initialRelay.deadline -
					f.record.workMs.model;
			return result;
		}
		assert.deepEqual(opts.env, {});
		assert.equal(
			args.at(-2),
			"\n%{http_code} %header{x-ratelimit-resource} %header{x-ratelimit-limit} %header{x-ratelimit-remaining}",
		);
		assert(args.at(-1).startsWith(origin));
		const route = args.at(-1).slice(origin.length);
		const ledger = join(root, "scope-reads");
		fs.appendFileSync(ledger, role + " " + route + "\n");
		const used = read(ledger, "utf8").trim().split("\n").length;
		// The isolated clock advances at the next writer's first public
		// request, after its predecessor has returned over both pipes.
		if (fault?.timeline && role === "writer" && [19, 28, 37].includes(used))
			at = Object.values(fault.timeline)[(used - 10) / 9];
		if (fault?.budget?.changeAt === used) {
			const first = JSON.parse(
				read(join(root, "preview-template-preflight-p3/codex-r1.json")),
			);
			const path = join(first.outputDirectory, "runtime-capacity.receipt.json");
			if (role === "writer") fs.unlinkSync(path);
			else fs.appendFileSync(path, " ");
		}
		const value = f.get(route);
		if (
			route.includes("/check-runs?") &&
			(fault === role ||
				(fault === "activation" &&
					f.reads.filter((r) => r.includes("/check-runs?")).length === 4))
		)
			value.check_runs[0].id++;
		if (route === "branches/main" && fault === role + "-lost")
			throw new Error("offline");
		// Simulate the headers at the transport boundary. A concurrent reader
		// consumes one unit without changing this job's request sequence.
		const { balance = 60, dropAt, missingAt } = fault?.budget ?? {};
		const remaining =
			balance - used - (dropAt !== undefined && used >= dropAt ? 1 : 0);
		return (
			JSON.stringify(value) +
			"\n200 core 60 " +
			(used === missingAt ? "" : remaining)
		);
	});
	if (role === "runner" && fault === "intent") {
		const mkdir = fs.promises.mkdir;
		const job = JSON.parse(read(process.argv[2]));
		fs.promises.mkdir = async (file, ...args) => {
			const result = await mkdir(file, ...args);
			if (file === job.outputDirectory)
				at = job.initialRelay.deadline - f.record.workMs.model;
			return result;
		};
	}
	syncBuiltinESMExports();
	if (!t) {
		for (const name of ["GH_TOKEN", "GITHUB_TOKEN"])
			assert(!Object.hasOwn(process.env, name));
	}
	return {
		f,
		history,
		setNow: (value) => {
			at = value;
		},
	};
}

export function checkReads(root, expected) {
	const lines = fs
		.readFileSync(join(root, "scope-reads"), "utf8")
		.trim()
		.split("\n");
	const f = reviewedP3Fixture(options);
	const routes = [
		`commits/${f.executorSha}/pulls?per_page=2`,
		`commits/${f.reviewedHead}/check-runs?check_name=PR%20Gate&filter=all&per_page=2`,
		"branches/main",
	];
	assert.deepEqual(
		lines,
		expected.flatMap((role) => routes.map((route) => role + " " + route)),
	);
	const git = fs
		.readFileSync(join(root, "scope-git"), "utf8")
		.trim()
		.split("\n")
		.map((row) => JSON.parse(row));
	const checks = git.filter((row) => !row.supply);
	assert.deepEqual(
		checks.map((row) => row.role),
		expected.flatMap((role) => Array(19).fill(role)),
	);
	if (git.some((row) => row.supply)) {
		assert.equal(git.filter((row) => row.fetch).length, 1);
		assert(
			git.filter((row) => row.supply).every((row) => row.role === "writer"),
		);
		assert(checks.every((row, i) => row.archive === (i < 19 ? "A" : "B")));
	}
	return { checks, git, lines };
}

// Build a sealed synthetic input without publishing, probing or running any
// of the historical probe scenarios. Only project the fixed App chart.
async function sealedNetwork(t, root, app, fault, supply) {
	const { ordinary, liveCluster } = await import("./p3-initial-network.mjs");
	const { cluster } = await import("./networkpolicy-probe-cluster.mjs");
	const { writeNetworkPolicyEvidence } = await import(
		"./networkpolicy-evidence.mjs"
	);
	const { publisher } = await import("./preview-input-publisher.mjs");
	const { decodePreviewConfigurationPackage, packageSha256 } = await import(
		"../../deploy/ack/preview-configuration-package.ts"
	);
	const { initialEvidenceFile, initialProbeSource } = await import(
		"../../deploy/ack/preview-initial-evidence.ts"
	);
	const { initialProbeInputs } = await import(
		"../../deploy/ack/preview-initial-network.ts"
	);
	const { p3Deadline } = await import(
		"../../deploy/ack/preview-p3-sequence.ts"
	);
	const local = publisher(t, "p3", "deploy");
	local.commit();
	const source = JSON.parse(fs.readFileSync(local.sourceFile));
	const previous = decodePreviewConfigurationPackage(
		source.data["configuration-package"],
	).package;
	const { f, setNow, history } = reviewedTransport(
		root,
		"writer",
		fault,
		t,
		local.env.PATH,
	);
	const value = ordinary(
		{ ...previous, version: options.configurationVersion },
		f.namespaceUid,
	);
	supply?.prepare(value, f.now);
	if (fault?.ordinary?.sdk) {
		for (const role of ["worker", "api"]) {
			const file = ".secrets/p3/config/" + role + "/configuration.mjs";
			const original = Buffer.from(value.files[file], "base64").toString(
				"utf8",
			);
			value.files[file] = b64(
				original.replaceAll(
					/("templateId":"(?:opencode|pi)",)("imageRepository":)/g,
					'$1"transport":"paseo-sdk-pod",$2',
				),
			);
		}
	}
	const chart = join(app, "deploy/ack/chart");
	const draft = join(root, ".local/state/agent-infra/private/inbox/draft.json");
	put(draft, JSON.stringify(value));
	const world = cluster();
	world.nodes.splice(1, 1);
	const { kubectl, meta } = liveCluster(value, world, "51381248649/1");
	const { env: proof } = await writeNetworkPolicyEvidence(root, {
		namespace: value.namespace,
		namespaceUid: value.namespaceUid,
		kubeSystemNamespaceUid: options.clusterUid,
	});
	const evidence = JSON.parse(
		fs.readFileSync(proof.ACK_NETWORKPOLICY_EVIDENCE_FILE),
	);
	world.nodes[0].metadata.uid = evidence.nodes[0].uid;
	const home = process.env.HOME;
	// A local chart projection only. No probe command or request is made.
	// Restore the later test clock before constructing the publisher input.
	setNow(p3Deadline - 1);
	try {
		process.env.HOME = root;
		const { initialNetwork, platformAgentAdmissionSha256 } = initialProbeInputs(
			{
				ACK_P3_INITIAL_PACKAGE: draft,
				ACK_P3_DRAFT_SHA256: packageSha256(fs.readFileSync(draft)),
				ACK_P3_EXECUTOR_SHA: f.executorSha,
				ACK_NAMESPACE: value.namespace,
				ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION: "p3",
				ACK_CLUSTER_ID: evidence.cluster.clusterId,
				NP_PROBE_IMAGE: initialProbeSource(value).pull.probeImage,
				NP_PROBE_PULL_SECRET: "registry-reader",
			},
			kubectl,
			() => chart,
		);
		Object.assign(evidence.namespace, {
			initialNetwork,
			platformAgentAdmissionSha256,
		});
	} finally {
		process.env.HOME = home;
		setNow(f.now);
	}
	setInitialProbe(
		evidence,
		f.now,
		fault?.timeline ? 86_400_000 : fault === "complete" ? 3600000 : 1800000,
	);
	meta.labels["agent-infra.agora.io/preview-status"] = "ready";
	meta.finalizers = [];
	value.files[initialEvidenceFile] = b64(JSON.stringify(evidence));
	return {
		f,
		history,
		setNow,
		local,
		supply,
		previous,
		value,
		chart,
		kubectl,
		expiresAt: Date.parse(evidence.expiresAt),
	};
}

export function setInitialProbe(evidence, now, duration) {
	const probe = evidence.probes[0];
	probe.destination.controller.kind = "Deployment";
	probe.runtime = { replicaSetUid: randomUUID() };
	for (const role of ["target", "sourceWorker", "sourceOther"])
		probe.runtime[role] = {
			uid: role === "target" ? probe.destination.uid : randomUUID(),
			nodeName: probe.destination.nodeName,
			imageID: evidence.namespace.initialNetwork.probeImage,
			identitySha256: "1".repeat(64),
		};
	for (const [i, key] of ["allow", "deny", "recovery", "nonWorker"].entries())
		probe[key].at = new Date(now - 10000 + i * 1000).toISOString();
	evidence.observedAt = new Date(now - 1000).toISOString();
	evidence.expiresAt = new Date(now + duration).toISOString();
}

async function readApply(root, network) {
	const { f, local, previous, value, chart, expiresAt } = network;
	const { sourceSha } = previous;
	const { candidateReleaseManifests } = await import(
		"./preview-candidate-archive.mjs"
	);
	const {
		configurationArchiveBytes,
		configurationVersionBytes,
		packageSha256,
		previewConfigurationArchivePath,
		previewConfigurationVersionPath,
		previewConfigurationPackageBinding,
	} = await import("../../deploy/ack/preview-configuration-package.ts");
	const { initialEvidenceFile } = await import(
		"../../deploy/ack/preview-initial-evidence.ts"
	);
	const { p3Application } = await import(
		"../../deploy/ack/preview-p3-sequence.ts"
	);

	const { approvedBytes } = await import("./p3-preview-release.mjs");
	const { readInputs } = await import(
		"../../deploy/ack/preview-deployment-inputs.ts"
	);
	const { readReviewedP3Scope } = await import(
		"../../deploy/ack/preview-p3-scope.ts"
	);
	const env = {
		...local.env,
		GITHUB_WORKSPACE: root,
		GITHUB_RUN_ID: "60000000001",
		GITHUB_RUN_ATTEMPT: "1",
		GITHUB_SHA: f.executorSha,
		PREVIEW_PRIVATE_SHA: sourceSha,
		PREVIEW_CONFIGURATION_VERSION: value.version,
		AGENT_INFRA_KUBECONFIG: join(root, "synthetic-cluster"),
		AGENT_INFRA_CHART_DIR: chart,
		AGENT_INFRA_RELEASE_FILE: join(root, "release.json"),
	};
	fs.writeFileSync(
		local.event,
		JSON.stringify({
			inputs: {
				command: "deploy",
				slot: "p3",
				branch: "main",
				source_sha: p3Application,
				browser_declaration: approvedBytes(),
			},
		}),
	);
	const sourceRecord = {
		repository: "AgoraIO-Extensions/agent-infra",
		sha: p3Application,
		branch: "main",
		previewSlot: "p3",
	};
	put(
		env.AGENT_INFRA_RELEASE_FILE,
		JSON.stringify({
			source: sourceRecord,
			manifests: candidateReleaseManifests(p3Application, {
				codex: undefined,
				claude: undefined,
				opencode: undefined,
				pi: undefined,
			}),
		}),
	);
	// Only the earlier publisher's output is synthetic. The protected Apply
	// receiver must match that input and open its own live window.
	const files = gzipSync(
		JSON.stringify({
			...value.files,
			[previewConfigurationVersionPath]: b64(configurationVersionBytes(value)),
			[previewConfigurationArchivePath]: b64(configurationArchiveBytes(value)),
		}),
	);
	const original = JSON.parse(fs.readFileSync(local.secretFile));
	const binding = {
		run: env.GITHUB_RUN_ID,
		attempt: "1",
		slot: "p3",
		commit: sourceSha,
		sha256: packageSha256(files),
		p3Stage: "install",
		previousRun: f.record.prepared.run,
		previousAttempt: f.record.prepared.attempt,
		previousVersion: previous.version,
		configurationVersion: value.version,
		configurationSha256:
			previewConfigurationPackageBinding(value).packageSha256,
		sourceIdentity: { uid: "fixture", resourceVersion: "2" },
		reviewId: readReviewedP3Scope(
			(f.record.workMs.model === 30_000
				? reviewedP3Fixture(options)
				: fullSchedule(options)
			).get,
			f.executorSha,
			"publish",
			f.now,
		).reviewId,
	};
	network.supply?.publish(value, binding, f.executorSha);
	original.data = {
		"inputs.gz": b64(files),
		"binding.json": b64(JSON.stringify(binding)),
	};
	fs.writeFileSync(local.secretFile, JSON.stringify(original));
	let record;
	const laneRoot = readInputs(
		root,
		env.AGENT_INFRA_KUBECONFIG,
		sourceSha,
		env,
		"p3",
		(r) => {
			record = r;
		},
	);
	const window = record.initialWindow;
	assert.equal(record.stage, "install");
	// Four 30-second stages and one 60-second closeout. The network can
	// shorten that common bound but no stage can renew it.
	assert.equal(
		window.deadline,
		Math.min(
			f.record.expiresAt -
				f.record.closeoutMs -
				["apply", "pending", "model", "final"].reduce(
					(ms, step) => ms + f.record.workMs[step],
					0,
				),
			expiresAt,
		),
	);
	env.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE = join(
		laneRoot,
		initialEvidenceFile,
	);
	for (const [file, bytes] of Object.entries({
		"node.json": JSON.stringify({
			auths: { "registry.example": { auth: b64("isolated-node") } },
		}),
		"app.json": JSON.stringify({ synthetic: "application" }),
		"oidc-client-secret": "isolated-material-sentinel",
		"relay-key": "synthetic-relay-credential-0123456789012345",
	}))
		put(join(laneRoot, ".secrets/p3/material", file), bytes);
	return { env, record, window, laneRoot };
}

export async function reviewedInstall(t, root, app, fault, supply) {
	const { applyPreviewHelm } = await import(
		"../../deploy/ack/preview-helm-write.ts"
	);
	const network = await sealedNetwork(t, root, app, fault, supply);
	const { value, kubectl, f, setNow } = network;
	const { env, record, window, laneRoot } = await readApply(root, network);
	if (fault?.timeline) setNow(at(25, 54));
	const { checkoutReviewedExecutor } = await import(
		"../../deploy/ack/preview-deploy.ts"
	);
	checkoutReviewedExecutor(f.executorSha, network.history.checkout, window);
	assert.deepEqual(network.history.downloads, ["metadata", "archive"]);
	const kube = (args) => {
		if (
			args[0] === "get" &&
			args[1] === "secret" &&
			args.includes("--ignore-not-found")
		)
			return "";
		if (args[0] === "get" && args[1] === "namespace")
			return args[2] === "kube-system" ? options.clusterUid : kubectl(args);
		if (args[0] === "get" && args[1] === "ingress")
			return JSON.stringify({ items: [] });
		if (args[0] === "version")
			return JSON.stringify({ serverVersion: { gitVersion: "v1.36.0" } });
		if (args[0] === "get" && args[1] === "validatingadmissionpolicy") return "";
		assert.deepEqual(args.slice(0, 2), ["--namespace", value.namespace]);
		return kubectl(args.slice(2));
	};
	const phases = [];
	const requests = [];
	t.mock.method(globalThis, "fetch", async (input, init) => {
		const url = new URL(input);
		assert.equal(url.origin, "https://registry.example");
		assert.equal(init.redirect, "error");
		requests.push(url.pathname);
		if (url.pathname === "/v2/") {
			if (fault?.budget?.materials && requests.length === 1) setNow(at(26, 4));
			if (fault === "expired")
				setNow(
					window.deadline - f.record.workMs.pending - f.record.workMs.model,
				);
			return new Response(null, {
				status: 401,
				headers: {
					"www-authenticate":
						'Bearer realm="https://registry.example/token",service="fixture"',
				},
			});
		}
		if (url.pathname === "/token") {
			assert.match(
				url.searchParams.get("scope"),
				/^repository:project\/agent-infra\/preview\/p3\/[\w.-]+:pull$/,
			);
			return Response.json({ token: "synthetic" });
		}
		assert.equal(init.method, "HEAD");
		assert.match(
			url.pathname,
			/^\/v2\/project\/agent-infra\/preview\/p3\/[\w.-]+\/manifests\/sha256:[\da-f]{64}$/,
		);
		return new Response(null, {
			headers: { "docker-content-digest": url.pathname.split("/").at(-1) },
		});
	});
	const gate = [...f.responses.values()].find((value) => value.check_runs)
		.check_runs[0];
	if (fault === "pending") gate.id++;
	if (fault === "material") {
		const file = join(laneRoot, "environments/p3/deploy-materials.json");
		fs.writeFileSync(
			file,
			JSON.stringify({
				...JSON.parse(fs.readFileSync(file)),
				version: randomUUID(),
			}),
		);
	}
	const stop = new Error("isolated final gate");
	const input = {
		env,
		work: root,
		log: join(root, "phase.log"),
		namespaceUid: value.namespaceUid,
		slot: { id: "p3", laneRoot, kubeconfig: join(root, "synthetic-cluster") },
		approved: { ingressClassName: "fixture-nginx", skillHubEnabled: false },
		kube,
		initialConfigurationSha256: record.configuration,
		initialWindow: window,
		helm(args) {
			if (args[0] === "list") return "";
			assert(["lint", "template"].includes(args[0]));
			return child.execFileSync("helm", args, {
				encoding: "utf8",
				stdio: "pipe",
			});
		},
	};
	put(input.slot.kubeconfig, "{}");
	const { initialMaterialWindow } = await import(
		"../../deploy/ack/preview-initial-evidence.ts"
	);
	const material = initialMaterialWindow(window);
	const materialReads = [];
	const apply = (measure, suppliedMaterials) => {
		// Stop after a late read through the same projection as bootstrap.
		// Neither the fake inventory nor this source can perform a write.
		const assertMaterialsCurrent = fault?.budget?.materials
			? () => {
					material.read(() => materialReads.push(requests.length));
					if (requests.length === 42) throw stop;
				}
			: suppliedMaterials;
		const request = {
			...input,
			assertMaterialsCurrent,
			useMaterialWindow: material.select,
		};
		return applyPreviewHelm(request, {
			verifyPreviewPlatformAccess: () => true,
			previewClusterInventory: () => ({ objects: [] }),
			previewSingleAgentRelease: () => undefined,
			bootstrapPreviewRegistryPull: () => {
				phases.push("bootstrap");
			},
			runPreviewNetworkPolicy() {
				const groups = phases.length ? 2 : 1;
				assert.equal(requests.filter((path) => path === "/v2/").length, groups);
				assert.equal(
					requests.filter((path) => path === "/token").length,
					10 * groups,
				);
				assert.equal(requests.length, 21 * groups);
				if (phases.length) {
					if (fault?.budget?.materials) return;
					throw stop;
				}
				phases.push("pending");
			},
			measurePreviewTemplatePreflight(args) {
				phases.push("model");
				if (fault?.timeline) setNow(fault.timeline.codex);
				assert.equal(args.initialDeadline, window.deadline);
				assert.equal(args.initialRelay.reviewId, window.reviewId);
				if (fault === "batch") gate.id++;
				if (fault === "bare") delete args.initialRelay.reviewId;
				if (measure) return measure(args);
				if (fault === "final") gate.id++;
				put(
					join(
						laneRoot,
						".secrets/p3/config/worker/execution-capacity-profiles.json",
					),
					"{}",
				);
			},
		});
	};
	return {
		apply,
		materialReads,
		materials: { slot: input.slot, env },
		history: network.history,
		phases,
		requests,
		window,
		stop,
		context: {
			clusterUid: f.clusterUid,
			namespaceUid: f.namespaceUid,
			installationId: f.installationId,
		},
		runId: env.GITHUB_RUN_ID,
		now: f.now,
	};
}
