import assert from "node:assert/strict";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	historyInstallClient,
	protectedSource,
} from "../deploy/ack/runners/history-install-client.ts";
import { installCiRunners } from "../deploy/ack/runners/install-scale-sets.ts";
import { installRunnerLogStorage } from "../deploy/ack/runners/install-storage.ts";

const context = "fixture-selected";
const server = "https://api.fixture.invalid";
const logNamespace = "agent-infra-deploy-logs";
const runnerNamespace = "agent-infra-runners";
const logPath = `/api/v1/namespaces/${logNamespace}/secrets`;
const historyPath = "/api/v1/namespaces/agent-infra-helm-history/secrets";
const appPath = `/api/v1/namespaces/${runnerNamespace}/secrets/arc-github-app`;
const policyPath = `/apis/networking.k8s.io/v1/namespaces/${runnerNamespace}/networkpolicies/ci-runner-egress`;
const logRecord = "deploy-log-17-1-plan";
const tableMedia = "application/json;as=Table;g=meta.k8s.io;v=v1";
const metadataMedia =
	"application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1";
const marker = "SYNTHETIC_PRIVATE_METADATA_DIAGNOSTIC";
const transportError = { message: "RUNNER_INSTALL_METADATA_TRANSPORT_FAILED" };
const list = {
	method: "GET",
	path: logPath + "?includeObject=None",
	headers: { Accept: tableMedia },
};
const patch = {
	method: "PATCH",
	path:
		logPath +
		"/" +
		logRecord +
		"?dryRun=All&fieldManager=deploy-log-install-probe",
	headers: {
		Accept: metadataMedia,
		"Content-Type": "application/apply-patch+yaml",
	},
	body: JSON.stringify({
		apiVersion: "v1",
		kind: "Secret",
		metadata: {
			name: logRecord,
			namespace: logNamespace,
			annotations: {
				"agent-infra.agora.io/deploy-log-install-probe": "validated",
			},
		},
	}),
};
const arcApp = {
	method: "GET",
	path: appPath,
	headers: { Accept: metadataMedia },
};
const arcPolicy = {
	method: "GET",
	path: policyPath,
	headers: { Accept: metadataMedia },
};
const historyList = { ...list, path: historyPath + "?includeObject=None" };

function stub() {
	const [conf, config, timeout, ...args] = process.argv.slice(2);
	assert.deepEqual(
		[conf, config, timeout],
		["--kubeconfig", process.env.CONFIG, "--request-timeout=30s"],
	);
	const trace = (row) =>
		appendFileSync(process.env.TRACE, JSON.stringify(row) + "\n");
	assert.equal(process.env.HTTPS_PROXY, undefined);
	assert.equal(process.env.KUBECONFIG, undefined);
	if (args[0] === "config") {
		assert.deepEqual(args, ["config", "view", "--minify", "-o", "json"]);
		trace({ kind: "view" });
		console.log(
			JSON.stringify({
				apiVersion: "v1",
				kind: "Config",
				"current-context": context,
				contexts: [
					{
						name: context,
						context: { cluster: "fixture-cluster", user: "fixture-installer" },
					},
				],
				clusters: [
					{
						name: "fixture-cluster",
						cluster: { server, "certificate-authority": "fixture-ca" },
					},
				],
				users: [{ name: "fixture-installer", user: {} }],
			}),
		);
		return;
	}

	assert.deepEqual(args.splice(0, 4), [
		"--context",
		context,
		"--server",
		server,
	]);
	if (args[0] !== "proxy") {
		trace({ kind: "command", args });
		if (args[0] === "get" && args[2] === "kube-system")
			console.log("fixture-uid");
		else if (
			args.join(" ") ===
			'get namespace agent-infra-deploy-logs --ignore-not-found -o go-template={{.metadata.name}}/{{index .metadata.labels "agent-infra.agora.io/log-owner"}}'
		) {
			console.log("agent-infra-deploy-logs/production-deployer");
		} else if (args[0] === "get" && args[1] === "endpointslices") {
			console.log(
				JSON.stringify({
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
							endpoints: [{ addresses: ["192.0.2.11"] }],
						},
					],
				}),
			);
		} else if (args.includes("--dry-run=server")) {
			console.error(
				"agent-infra-deploy-log-secrets This namespace accepts only deploy executor run logs.",
			);
			process.exitCode = 1;
		} else if (args.includes("--dry-run=client")) {
			let input = "";
			process.stdin.setEncoding("utf8");
			process.stdin.on("data", (chunk) => {
				input += chunk;
			});
			process.stdin.on("end", () => console.log(input));
		} else {
			process.stdin.resume();
		}
		return;
	}
	const [
		,
		socketFlag,
		socket,
		append,
		acceptedPaths,
		acceptedHosts,
		rejectedMethods,
	] = args;
	assert.equal(socketFlag, "--unix-socket");
	assert.equal(append, "--append-server-path");
	assert.equal(acceptedHosts, "--accept-hosts=^localhost$");
	const allows = new RegExp(acceptedPaths.split("=").slice(1).join("="), "u");
	const rejects = new RegExp(
		rejectedMethods.split("=").slice(1).join("="),
		"u",
	);
	trace({ kind: "open", socket, acceptedPaths, rejectedMethods });
	const http = createServer(async (req, res) => {
		const url = new URL(req.url, "http://localhost");
		assert.ok(allows.test(url.pathname));
		assert.ok(!rejects.test(req.method));
		assert.equal(req.headers.host, "localhost");
		const parts = [];
		for await (const chunk of req) parts.push(chunk);
		trace({
			kind: "request",
			method: req.method,
			url: req.url,
			accept: req.headers.accept,
			contentType: req.headers["content-type"],
			body: Buffer.concat(parts).toString("utf8"),
		});
		if (process.env.SCENARIO === "drift")
			writeFileSync(process.env.CONFIG, marker);
		if (process.env.SCENARIO === "slow") return;
		const [name, namespace] = [
			url.pathname.split("/").at(-1),
			url.pathname.split("/").at(-3),
		];
		const response = url.searchParams.has("includeObject")
			? {
					apiVersion: "meta.k8s.io/v1",
					kind: "Table",
					metadata: {},
					columnDefinitions: ["Name", "Type", "Data", "Age"].map((name) => ({
						name,
					})),
					rows:
						url.pathname === historyPath
							? []
							: [
									{
										cells: [logRecord, "Opaque", 1, "1m"],
										...(process.env.SCENARIO === "embedded" && {
											object: { data: { protected: marker } },
										}),
									},
								],
				}
			: {
					apiVersion: "meta.k8s.io/v1",
					kind: "PartialObjectMetadata",
					metadata: { name, namespace, annotations: { synthetic: marker } },
					...(process.env.SCENARIO === "full" && {
						data: { protected: marker },
					}),
				};
		res.writeHead(process.env.SCENARIO === "http-error" ? 403 : 200, {
			"content-type": "application/json",
		});
		res.end(JSON.stringify(response));
	});
	http.listen(socket);
	process.on("SIGTERM", () =>
		http.close(() => {
			trace({ kind: "closed", socket });
			process.exit(0);
		}),
	);
}

async function fixture(t, scenario = "normal") {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "runner-metadata-")));
	let io;
	t.after(async () => {
		try {
			await io?.close();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	const config = join(root, "config");
	const trace = join(root, "calls");
	const bin = join(root, "bin");
	mkdirSync(bin);
	writeFileSync(config, "synthetic selected config", { mode: 0o600 });
	writeFileSync(join(root, "fixture-ca"), "synthetic trust", { mode: 0o600 });
	writeFileSync(trace, "", { mode: 0o600 });
	writeFileSync(
		join(bin, "kubectl"),
		`#!${process.execPath}
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
const [context, server, logRecord, historyPath, marker] = ${JSON.stringify([context, server, logRecord, historyPath, marker])};
(${stub.toString()})();
`,
		{ mode: 0o700 },
	);
	const abort = new AbortController();
	const source = protectedSource(config, "RUNNER_INSTALL_KUBECONFIG_INVALID");
	io = await historyInstallClient(
		config,
		{
			HOME: root,
			PATH: bin,
			CONFIG: config,
			TRACE: trace,
			SCENARIO: scenario,
			KUBECONFIG: "/decoy",
			HTTPS_PROXY: "https://fixture-forbidden.invalid",
		},
		abort.signal,
		source.requireUnchanged,
	);
	const events = () =>
		readFileSync(trace, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((row) => JSON.parse(row));
	return { io, events, abort };
}

test("log storage uses only its bound Table and exact dry-run metadata PATCH", async (t) => {
	const { io, events } = await fixture(t);
	await installRunnerLogStorage(io.logStorage);
	const sent = events().filter((row) => row.kind === "request");
	assert.deepEqual(
		sent.map(({ method, url, accept, contentType, body }) => ({
			method,
			url,
			accept,
			contentType,
			body,
		})),
		[
			{
				method: "GET",
				url: list.path,
				accept: tableMedia,
				contentType: undefined,
				body: "",
			},
			{
				method: "PATCH",
				url: patch.path,
				accept: metadataMedia,
				contentType: patch.headers["Content-Type"],
				body: patch.body,
			},
		],
	);
	assert.ok(events().some((row) => row.args?.includes("--overwrite")));
	await io.close();
	assert.equal(events().filter((row) => row.kind === "closed").length, 1);
});

test("ARC reads the two named objects through its bound metadata channel", async (t) => {
	const { io, events } = await fixture(t);
	const secret = await io.arcMetadata.request(arcApp);
	const policy = await io.arcMetadata.request(arcPolicy);
	assert.equal(secret.body.metadata.name, "arc-github-app");
	assert.equal(policy.body.metadata.name, "ci-runner-egress");
	assert.ok(!JSON.stringify([secret, policy]).includes(marker));
	assert.deepEqual(
		events()
			.filter((row) => row.kind === "request")
			.map((row) => row.url),
		[appPath, policyPath],
	);
});

test("each metadata capability rejects foreign paths, bodies, methods, headers and options before starting a proxy", async (t) => {
	const { io, events } = await fixture(t);
	for (const [request, input] of [
		[io.request, list],
		[io.request, arcApp],
		[io.logStorage.request, historyList],
		[io.logStorage.request, arcApp],
		[
			io.logStorage.request,
			{ ...list, path: logPath + "?includeObject=Object" },
		],
		[
			io.logStorage.request,
			{ ...patch, path: patch.path.replace("dryRun=All&", "") },
		],
		[
			io.logStorage.request,
			{
				...patch,
				path: patch.path.replace("deploy-log-install-probe", "other"),
			},
		],
		[
			io.logStorage.request,
			{ ...patch, path: patch.path.replace(logRecord, "other-secret") },
		],
		[
			io.logStorage.request,
			{
				...patch,
				headers: {
					...patch.headers,
					"Content-Type": "application/merge-patch+json",
				},
			},
		],
		[
			io.logStorage.request,
			{
				...patch,
				body: JSON.stringify({
					...JSON.parse(patch.body),
					data: { protected: marker },
				}),
			},
		],
		[io.logStorage.request, { ...patch, body: "{" + marker }],
		[io.arcMetadata.request, { ...arcApp, path: appPath + "?other=true" }],
		[
			io.arcMetadata.request,
			{
				...arcPolicy,
				path: policyPath.replace("ci-runner-egress", "another-policy"),
			},
		],
		[io.arcMetadata.request, { ...arcApp, method: "PATCH" }],
		[io.arcMetadata.request, { ...arcApp, body: "" }],
		[
			io.arcMetadata.request,
			{ ...arcPolicy, headers: { Accept: "application/json" } },
		],
		[io.arcMetadata.request, patch],
	]) {
		await assert.rejects(request(input), transportError);
	}
	assert.deepEqual(events(), [{ kind: "view" }]);
});

test("legacy history inventory uses its original private proxy independently", async (t) => {
	const { io, events } = await fixture(t);
	const history = await io.request(historyList);
	assert.equal(history.body.kind, "Table");
	assert.deepEqual(history.body.rows, []);
	await io.logStorage.request(list);
	const opens = events().filter((row) => row.kind === "open");
	assert.equal(opens.length, 2);
	assert.notEqual(opens[0].socket, opens[1].socket);
	assert.match(opens[0].acceptedPaths, /agent-infra-helm-history/u);
	assert.deepEqual(
		events()
			.filter((row) => row.kind === "request")
			.map((row) => row.url),
		[historyList.path, list.path],
	);
});

test("log inventory refuses an embedded object and does not reach log access", async (t) => {
	const { io, events } = await fixture(t, "embedded");
	await assert.rejects(installRunnerLogStorage(io.logStorage), {
		message: "RUNNER_STORAGE_INVENTORY_INVALID",
	});
	assert.deepEqual(
		events()
			.filter((row) => row.kind === "request")
			.map((row) => row.url),
		[list.path],
	);
	assert.equal(
		events().some((row) => row.args?.includes("--overwrite")),
		false,
	);
});

test("a full object or HTTP error is never forwarded by the dedicated metadata client", async (t) => {
	for (const failure of ["full", "http-error"]) {
		await t.test(failure, async (child) => {
			const { io } = await fixture(child, failure);
			await assert.rejects(io.arcMetadata.request(arcApp), transportError);
			await assert.rejects(io.logStorage.request(patch), transportError);
		});
	}
});

test("selected kubeconfig drift during metadata read prevents any later request", async (t) => {
	const { io, events } = await fixture(t, "drift");
	const changed = { message: "RUNNER_INSTALL_SOURCE_CHANGED" };
	await assert.rejects(io.logStorage.request(list), changed);
	await assert.rejects(io.arcMetadata.request(arcApp), changed);
	assert.deepEqual(
		events()
			.filter((row) => row.kind === "request")
			.map((row) => row.url),
		[list.path],
	);
});

test("an interrupted in-flight metadata request does not replay and close reaps the proxy", async (t) => {
	const { io, events, abort } = await fixture(t, "slow");
	const pending = assert.rejects(
		io.arcMetadata.request(arcApp),
		transportError,
	);
	for (
		let attempt = 0;
		attempt < 100 && !events().some((row) => row.kind === "request");
		attempt++
	)
		await delay(10);
	assert.equal(events().filter((row) => row.kind === "request").length, 1);
	abort.abort(new Error(marker));
	await pending;
	await io.close();
	assert.equal(events().filter((row) => row.kind === "closed").length, 1);
	assert.equal(events().filter((row) => row.kind === "request").length, 1);
});

// biome-ignore lint/suspicious/noUndeclaredEnvVars: the isolated ARC suite supplies the local pinned archive.
const scaleArchive = process.env.ARC_SCALE_SET_CHART;
test("the actual ci-runners steps consume ARC metadata before completing the chart and cache actions", {
	skip: !scaleArchive,
}, async (t) => {
	const { io, events } = await fixture(t);
	const image =
		"registry.example.test/test/base-runner@sha256:" + "8".repeat(64);
	const clusterManifest = JSON.stringify({
		apiVersion: "networking.k8s.io/v1",
		kind: "NetworkPolicy",
		metadata: { name: "runner-egress", namespace: runnerNamespace },
		spec: { egress: [{ to: [{ ipBlock: { cidr: "192.0.2.11/32" } }] }] },
	});
	const ciCacheManifest = JSON.stringify({
		apiVersion: "eci.alibabacloud.com/v1",
		kind: "ImageCache",
		metadata: { name: "agent-infra-ci-runner-88888888" },
		spec: { images: [image] },
	});
	const helm = [];
	await installCiRunners(
		{
			kubeSystemUid: "fixture-uid",
			clusterManifest,
			chartRepository: "oci://registry.example.test/charts",
			ciValues: "fixture: true",
			ciCacheManifest,
		},
		{
			request: io.arcMetadata.request,
			kubectl([timeout, ...args], body) {
				assert.equal(timeout, "--request-timeout=30s");
				return io.kubectl(args, body);
			},
			async helm(args) {
				// All Helm commands are local replacements; the original ARC installer checks the pinned archive.
				helm.push(args[0]);
				if (args[0] === "pull")
					copyFileSync(scaleArchive, join(args[3], "scale.tgz"));
				const stdout =
					args[0] === "template"
						? JSON.stringify({
								apiVersion: "actions.github.com/v1alpha1",
								kind: "AutoscalingRunnerSet",
								metadata: { name: "ack-eci", namespace: runnerNamespace },
								spec: {
									template: {
										spec: { containers: [{ name: "runner", image }] },
									},
								},
							})
						: "";
				return { status: 0, stdout, stderr: "" };
			},
		},
	);
	assert.deepEqual(
		events()
			.filter((row) => row.kind === "request")
			.map((row) => row.url),
		[appPath, policyPath],
	);
	assert.deepEqual(helm, ["pull", "template", "upgrade"]);
});
