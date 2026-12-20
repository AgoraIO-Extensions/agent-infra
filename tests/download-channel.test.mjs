import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseAllDocuments } from "yaml";

const chart = "deploy/helm/download-channel";
const example = (role) => `${chart}/examples/${role}.yaml`;

function bundle(t) {
	const dir = mkdtempSync(join(tmpdir(), "channel-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	execFileSync("helm", ["package", chart, "-d", dir]);
	return join(dir, "download-channel-1.0.0.tgz");
}

function flags(role) {
	return [
		"-f",
		example(role),
		"--set-string",
		`target=${role}`,
		"-n",
		`sample-${role}`,
	];
}

function render(file, role, ...more) {
	const yaml = execFileSync(
		"helm",
		["template", "sample", file, ...flags(role), ...more],
		{ encoding: "utf8" },
	);
	return parseAllDocuments(yaml).map((d) => d.toJS());
}

test("packaged chart installs and upgrades both roles with the same availability and isolation", (t) => {
	const file = bundle(t);
	for (const role of ["client", "egress"]) {
		execFileSync("helm", [
			"lint",
			chart,
			...flags(role),
			"--set-string",
			"release=test-release",
			"--strict",
		]);
		const docs = render(file, role);
		assert.deepEqual(render(file, role, "--is-upgrade"), docs);
		const byKind = (kind) => docs.find((d) => d.kind === kind);
		const deployment = byKind("Deployment").spec;
		assert.ok(deployment.replicas >= 2);
		assert.equal(deployment.strategy.rollingUpdate.maxUnavailable, 0);
		assert.equal(byKind("PodDisruptionBudget").spec.minAvailable, 1);
		const pod = deployment.template.spec;
		assert.equal(pod.automountServiceAccountToken, false);
		assert.equal(pod.securityContext.runAsNonRoot, true);
		for (const container of [
			...pod.containers,
			...(pod.initContainers ?? []),
		]) {
			assert.match(container.image, /@sha256:[a-f0-9]{64}$/);
			assert.equal(container.securityContext.allowPrivilegeEscalation, false);
			assert.equal(container.securityContext.readOnlyRootFilesystem, true);
			assert.deepEqual(container.securityContext.capabilities.drop, ["ALL"]);
		}
		assert.equal(byKind("Service").spec.type, "ClusterIP");
	}
});

test("render requires an explicit matching target and complete data-only inputs", (t) => {
	const file = bundle(t);
	function denied(args) {
		const p = spawnSync("helm", ["template", ...args], { encoding: "utf8" });
		assert.equal(p.status, 1, `accepted ${args.join(" ")}`);
		assert.equal(p.stdout, "");
	}
	denied(["sample", file]);
	for (const role of ["client", "egress"]) {
		denied(["sample", file, "-f", example(role), "-n", `sample-${role}`]);
		denied(["other", file, ...flags(role)]);
		denied(["sample", file, ...flags(role), "-n", "other"]);
		denied([
			"sample",
			file,
			...flags(role),
			"--set-string",
			`target=${role === "client" ? "egress" : "client"}`,
		]);
		for (const input of [
			"image=registry.example.invalid/unsafe:latest",
			"path=/",
			"host=site.invalid/a",
			"replicas=1",
			"servicePort=0",
			"unknown=anything",
			"podAnnotation.key=checksum/config",
			...(role === "client"
				? [
						"client.secret=null",
						"client.podLabel=app.kubernetes.io/instance",
						"client.channels[0].port=18081",
						"client.runner.namespace=sample-client",
						"client.runner.repository=example/.*",
						"client.runner.hintPrefix=../../outside",
						"client.runner.selectors.gitV3=sample-git-first",
						"client.runner.clientAlias=invalid name",
						"client.runner.artifactJob=invalid/job",
						"client.clusterDomain=example.invalid;env",
						"egress.enabled=true",
					]
				: [
						"egress.exits=null",
						"egress.exits[0].host=bad host",
						"egress.healthPort=18443",
						"egress.ingress.className=null",
						"egress.proxySecret=null",
						"egress.policyImage=unstable",
						"client.enabled=true",
					]),
		]) {
			denied(["sample", file, ...flags(role), "--set", input]);
		}
	}
});

test("restricted client network, verified bootstrap and authenticated egress survive packaging", (t) => {
	const file = bundle(t);
	const docs = render(file, "client");
	const policies = docs.filter((o) => o.kind === "NetworkPolicy");
	assert.equal(policies.length, 2);
	const inbound = policies.find((o) => !o.metadata.namespace).spec;
	const outbound = policies.find(
		(o) => o.metadata.namespace === "sample-runners",
	).spec;
	assert.deepEqual(inbound.podSelector, {});
	assert.deepEqual(
		inbound.ingress[0].from[0].podSelector,
		outbound.podSelector,
	);
	assert.deepEqual(inbound.ingress[0].ports, [
		{ protocol: "TCP", port: 18081 },
	]);
	assert.equal(outbound.egress.length, 1);
	assert.deepEqual(outbound.egress[0].to, [
		{
			namespaceSelector: {
				matchLabels: { "kubernetes.io/metadata.name": "sample-client" },
			},
			podSelector: { matchLabels: { "app.kubernetes.io/instance": "sample" } },
		},
	]);
	assert.deepEqual(outbound.egress[0].ports, inbound.ingress[0].ports);
	assert.equal(inbound.egress.length, 3);
	const external = inbound.egress.find((x) => x.to[0].ipBlock);
	assert.deepEqual(external.ports, [{ port: 443, protocol: "TCP" }]);
	assert.deepEqual(
		external.to[0].ipBlock.except.sort(),
		[
			"10.0.0.0/8",
			"172.16.0.0/12",
			"192.168.0.0/16",
			"100.64.0.0/10",
			"169.254.0.0/16",
			"127.0.0.0/8",
		].sort(),
	);
	const pod = docs.find((o) => o.kind === "Deployment").spec.template;
	const installer = pod.spec.initContainers[0].args[0];
	assert.equal(
		pod.metadata.annotations["checksum/config"],
		sha(`${installer}\n`),
	);
	assert.match(installer, /--proto '=https' --proto-redir '=https'/);
	assert.match(
		installer,
		/valid "\$archive".*exit 2;[\s\S]*valid "\$binary".*exit 2;[\s\S]*mv [^\n]+ client/,
	);
	assert.ok(!docs.some((o) => ["Secret", "Ingress"].includes(o.kind)));
	assert.deepEqual(
		pod.spec.containers[0].env.map((entry) => entry.valueFrom.secretKeyRef),
		[
			{ name: "example-client-identity", key: "auth" },
			{ name: "example-client-identity", key: "fingerprint" },
		],
	);

	const exit = render(file, "egress");
	const cfg = exit.find((o) => o.kind === "ConfigMap").data["haproxy.cfg"];
	const server = exit.find((o) => o.kind === "Deployment").spec.template;
	assert.equal(
		server.metadata.annotations["checksum/config"],
		sha(`${cfg}\n\n`),
	);
	assert.match(cfg, /deny deny_status 403 unless \{ method CONNECT \}/);
	assert.match(
		cfg,
		/deny deny_status 403 unless \{ url -m str github\.com:443 release-assets\.githubusercontent\.com:443 \}\n/,
	);
	assert.match(
		cfg,
		/deny deny_status 403 unless \{ req.hdr_cnt\(host\) eq 1 \}/,
	);
	assert.match(
		cfg,
		/del-header Proxy-Authorization\n {2}http-request del-header Authorization/,
	);
	assert.match(cfg, /server alpha first.example.invalid:17443/);
	assert.ok(!exit.some((o) => o.kind === "Secret"));
	assert.equal(
		server.spec.volumes[1].secret.secretName,
		"example-server-identity",
	);
	assert.equal(
		server.spec.containers[1].env[0].valueFrom.secretKeyRef.name,
		"example-exit-identity",
	);
	for (const version of ["1.16.0", "1.29.0"]) {
		const items = render(file, "egress", "--kube-version", version);
		const ingress = items.find((o) => o.kind === "Ingress");
		const current = version === "1.29.0";
		assert.equal(
			ingress.apiVersion,
			`networking.k8s.io/${current ? "v1" : "v1beta1"}`,
		);
		assert.equal(
			items.find((o) => o.kind === "PodDisruptionBudget").apiVersion,
			`policy/${current ? "v1" : "v1beta1"}`,
		);
		assert.equal(
			ingress.metadata.annotations["example.invalid/methods"],
			"GET",
		);
		assert.equal(
			ingress.metadata.annotations["example.invalid/protocols"],
			"https",
		);
		assert.equal(ingress.spec.rules[0].host, "gateway.example.invalid");
		assert.equal(ingress.spec.rules[0].http.paths[0].path, "/sample-path");
	}
});

function sha(data) {
	return createHash("sha256").update(data).digest("hex");
}

test("immutable selectors preserve the runner mounts and route only release downloads", (t) => {
	const docs = render(bundle(t), "client");
	const maps = docs.filter((o) => o.kind === "ConfigMap");
	assert.equal(maps.length, 4);
	for (const map of maps) {
		assert.equal(map.immutable, true);
		assert.equal(map.metadata.namespace, "sample-runners");
		assert.deepEqual(Object.keys(map.data), [
			map.metadata.name === "sample-curl" ? "curl" : "git",
		]);
	}
	const selector = maps.find((o) => o.metadata.name === "sample-curl").data
		.curl;
	// Replace the final executable with a local recorder. Never contact an upstream.
	const probe = selector.replace(
		'exec /usr/bin/curl "$@"',
		'printf "%s|%s|%s" "$https_proxy" "$HTTPS_PROXY" "$NO_PROXY"',
	);
	assert.notEqual(probe, selector);
	const service = "http://sample.sample-client.svc.example.invalid:18081";
	for (const url of [
		"https://github.com/example/project/releases/download/v1/item",
		"--url=https://github.com/example/project/releases/latest/download/item",
		"https://release-assets.githubusercontent.com/item",
	]) {
		assert.equal(
			execFileSync(
				"bash",
				["--noprofile", "--norc", "-c", probe, "curl", url],
				{ env: { NO_PROXY: "keep" }, encoding: "utf8" },
			),
			`${service}|${service}|`,
		);
	}
	for (const url of [
		"https://github.com/example/project.git",
		"https://github.com/example/project/archive/main.zip",
		"https://api.github.com/repos/example/project",
		"https://github.com.invalid/example/project/releases/download/v1/item",
		"http://github.com/example/project/releases/latest/download/item",
		"https://release-assets.githubusercontent.com.invalid/item",
	]) {
		assert.equal(
			execFileSync(
				"bash",
				["--noprofile", "--norc", "-c", probe, "curl", url],
				{ env: { NO_PROXY: "keep" }, encoding: "utf8" },
			),
			"||keep",
		);
	}
});

test("checkout stays direct except a transient pinned read and one scoped recovery", (t) => {
	const docs = render(bundle(t), "client");
	const dir = mkdtempSync(join(tmpdir(), "selector-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const git = join(dir, "git");
	// The only external operation is Git. Record the route, validate TLS settings and simulate transport errors.
	writeFileSync(
		git,
		`#!/bin/sh
if [ "$1" = config ]; then
 printf 'remote.origin.url %s\\n' "$ORIGIN"
 exit 0
fi
if [ "$2" = "http.$ORIGIN.proxy=http://sample.sample-client.svc.example.invalid:18081" ]; then
 test "$4" = "http.$ORIGIN.sslVerify=true" || exit 3
 echo channel
 if [ -n "$REFUSED" ]; then
  echo 'failed to connect to sample.sample-client.svc.example.invalid port 18081: refused' >&2
  exit 128
 fi
else
 echo direct
 if [ -n "$ERROR" ]; then
  echo "$ERROR" >&2
  exit 128
 fi
fi
case "$*" in *--stdin*) cat ;; esac
`,
		{ mode: 0o700 },
	);
	const fetch = [
		"-c",
		"protocol.version=2",
		"fetch",
		"--no-tags",
		"--prune",
		"--no-recurse-submodules",
		"--filter=blob:none",
		"origin",
		"+refs/pull/7/merge:refs/remotes/pull/7/merge",
	];
	const checkout = [
		"checkout",
		"--progress",
		"--force",
		"refs/remotes/pull/7/merge",
	];
	const blobs = [
		"-c",
		"fetch.negotiationAlgorithm=noop",
		"fetch",
		"--quiet",
		"--no-tags",
		"--no-write-fetch-head",
		"--no-recurse-submodules",
		"--filter=blob:none",
		"--stdin",
		"origin",
	];
	const transient = { ERROR: "operation timed out" };
	const objectJob = {
		GITHUB_ACTION_REPOSITORY: "",
		GITHUB_JOB: "sample-objects",
	};
	for (const version of ["first", "second", "third"]) {
		const raw = docs.find((d) => d.metadata.name === `sample-git-${version}`)
			.data.git;
		const script = raw.replace(
			'GIT = "/usr/bin/git"',
			`GIT = ${JSON.stringify(git)}`,
		);
		assert.notEqual(script, raw);
		function run(args, env = {}, status = 0) {
			const result = spawnSync("python3", ["-I", "-c", script, ...args], {
				cwd: dir,
				encoding: "utf8",
				timeout: 8000,
				input: "sample-object\n",
				env: {
					PATH: process.env.PATH,
					ORIGIN: "https://github.com/example/project",
					GITHUB_REPOSITORY: "example/project",
					GITHUB_ACTIONS: "true",
					GITHUB_EVENT_NAME: "pull_request",
					GITHUB_SERVER_URL: "https://github.com",
					GITHUB_ACTION_REPOSITORY: "actions/checkout",
					GIT_HTTP_USER_AGENT: "git (github-actions-checkout)",
					RUNNER_TEMP: dir,
					GITHUB_RUN_ID: "7",
					GITHUB_RUN_ATTEMPT: "1",
					GITHUB_JOB: "sample-build",
					GITHUB_ACTION: `checkout-${version}`,
					...env,
				},
			});
			assert.equal(result.status, status, result.stderr);
			return result.stdout.trim().split("\n");
		}
		assert.deepEqual(run(fetch), ["direct"]);
		assert.deepEqual(
			run(
				fetch,
				{ ERROR: "operation timed out: certificate verification failed" },
				128,
			),
			["direct"],
		);
		assert.deepEqual(
			run(
				fetch,
				{ ...transient, ORIGIN: "https://github.com/example/another" },
				128,
			),
			["direct"],
		);
		assert.deepEqual(
			run(fetch, { ...transient, GITHUB_EVENT_NAME: "push" }, 128),
			["direct"],
		);
		assert.deepEqual(
			run(fetch, { ...transient, HTTPS_PROXY: "https://other.invalid" }, 128),
			["direct"],
		);
		assert.deepEqual(run(["push", "origin", "main"], transient, 128), [
			"direct",
		]);
		assert.deepEqual(run(fetch, transient), ["direct", "channel"]);
		assert.deepEqual(run(checkout, { GITHUB_JOB: "another" }), ["direct"]);
		assert.deepEqual(run(checkout), [
			version === "first" ? "direct" : "channel",
		]);
		assert.deepEqual(run(checkout), ["direct"]);
		assert.deepEqual(run(blobs, { ...objectJob, GITHUB_JOB: "another" }), [
			"direct",
			"sample-object",
		]);
		assert.deepEqual(run(blobs, objectJob), [
			version === "first" ? "direct" : "channel",
			"sample-object",
		]);
		if (version === "third") {
			assert.deepEqual(run(fetch, transient), ["direct", "channel"]);
			assert.deepEqual(run(checkout, { REFUSED: "yes" }), [
				"channel",
				"direct",
			]);
		}
	}
});

test("archive contains only the reviewed chart, runtime files, instructions and synthetic inputs", (t) => {
	const file = bundle(t);
	const names = execFileSync("tar", ["-tzf", file], { encoding: "utf8" })
		.trim()
		.split("\n");
	const expected = [
		"Chart.yaml",
		"values.yaml",
		"values.schema.json",
		"README.md",
		"examples/client.yaml",
		"examples/egress.yaml",
		"files/bootstrap.sh",
		"files/curl.sh",
		"files/git.py",
		"files/haproxy.cfg",
		"files/select-channel.py",
		"templates/_helpers.tpl",
		"templates/availability.yaml",
		"templates/ingress.yaml",
		"templates/network.yaml",
		"templates/selectors.yaml",
		"templates/service.yaml",
		"templates/validate.yaml",
		"templates/workload.yaml",
	];
	assert.deepEqual(
		names.sort(),
		expected.map((name) => `download-channel/${name}`).sort(),
	);
	for (const name of expected.filter((name) => name !== "Chart.yaml")) {
		const entry = execFileSync("tar", [
			"-xOzf",
			file,
			`download-channel/${name}`,
		]);
		assert.deepEqual(entry, readFileSync(join(chart, name)));
	}
});

test("client recognizes only the two TLS destinations and readiness GET", (t) => {
	const docs = render(bundle(t), "client");
	const pod = docs.find((o) => o.kind === "Deployment").spec.template.spec;
	const script = pod.containers.find((c) => c.name === "balance").args[0];
	const allowed = execFileSync(
		"python3",
		[
			"-I",
			"-c",
			`__name__ = "probe"
${script}
for req in sorted(ALLOWED):
    print(req.decode("ascii").strip())
`,
		],
		{ encoding: "utf8", timeout: 5000 },
	);
	assert.deepEqual(allowed.trim().split("\n"), [
		"CONNECT github.com:443 HTTP/1.0",
		"CONNECT github.com:443 HTTP/1.1",
		"CONNECT release-assets.githubusercontent.com:443 HTTP/1.0",
		"CONNECT release-assets.githubusercontent.com:443 HTTP/1.1",
		"GET /ready HTTP/1.0",
		"GET /ready HTTP/1.1",
	]);
});
