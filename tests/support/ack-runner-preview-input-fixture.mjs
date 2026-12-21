import assert from "node:assert/strict";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export const uid = "bound-runner-fixture";
const context = "reviewed-context";
const server = "https://cluster.example.invalid:7443";
export const marker = "SYNTHETIC_PRIVATE_RUNNER_VALUE";
export const control = "agent-infra-preview-control";
export const namespace = "agent-infra-runners";
const app = "arc-github-app";
const deployer = "production-deployer";
export const observer = "p1-pi-checkpoint-readonly";
export const repository = "ssh://git@git.example.invalid/ai/helm.git";
export const desiredKey = "pi-checkpoint-readonly.json";
function stub() {
	const env = process.env;
	const scenario = env.SCENARIO;
	const operation = basename(process.argv[1]);
	const args = process.argv.slice(2);
	const trace = existsSync(env.TRACE) ? readFileSync(env.TRACE, "utf8") : "";
	const command =
		operation === "helm" ? args.slice(6) : args.slice(trace ? 7 : 3);
	const timeout = operation === "kubectl" ? args[2] : null;
	assert.deepEqual(args.slice(0, 2), ["--kubeconfig", env.CONFIG]);
	assert.deepEqual(
		args.filter((arg) => arg.startsWith("--request-timeout")),
		timeout ? [timeout] : [],
	);
	assert.equal(env.KUBECTL_KUBERC, "false");
	assert.equal(env.KUBECONFIG, undefined);
	assert.equal(env.HTTPS_PROXY, undefined);
	assert.equal(env.KUBE_CONTEXT, undefined);
	assert.equal(env.HELM_DRIVER, operation === "helm" ? "secret" : undefined);
	if (trace) {
		assert.deepEqual(args.slice(timeout ? 3 : 2, timeout ? 7 : 6), [
			timeout ? "--context" : "--kube-context",
			context,
			timeout ? "--server" : "--kube-apiserver",
			server,
		]);
	}
	const log = (step, next = "30s") => {
		appendFileSync(env.TRACE, step + "\n");
		if (operation === "kubectl")
			assert.equal(timeout, "--request-timeout=" + next);
	};
	const send = (value) =>
		process.stdout.write(
			typeof value === "string" ? value : JSON.stringify(value),
		);
	const fail = () => {
		process.stderr.write(marker);
		process.exitCode = 19;
	};
	const read = () => JSON.parse(readFileSync(0, "utf8"));
	if (!trace) {
		log("config");
		assert.deepEqual(command, ["config", "view", "--minify", "-o", "json"]);
		return send({
			apiVersion: "v1",
			kind: "Config",
			"current-context": context,
			contexts: [
				{ name: context, context: { cluster: "approved", user: "installer" } },
			],
			clusters: [
				{
					name: "approved",
					cluster: { server, "certificate-authority": "authority" },
				},
			],
			users: [{ name: "installer", user: {} }],
		});
	}
	if (operation === "helm") {
		log("helm:" + command[2]);
		assert.equal(command.length, 3);
		assert.deepEqual(command.slice(0, 2), ["list", "-n"]);
		assert.ok(["arc-systems", namespace].includes(command[2]));
		return scenario === "helm" && command[2] === namespace
			? fail()
			: send("NAME\tNAMESPACE\n");
	}
	if (command[0] === "auth") {
		log("identity");
		assert.deepEqual(command, ["auth", "whoami", "-o", "json"]);
		return send({
			apiVersion: "authentication.k8s.io/v1",
			kind: "SelfSubjectReview",
			status: {
				userInfo: {
					username: scenario === "anonymous" ? "system:anonymous" : "installer",
					groups: ["system:authenticated"],
				},
			},
		});
	}
	if (command[0] === "get") {
		log("uid");
		assert.deepEqual(command, [
			"get",
			"namespace",
			"kube-system",
			"-o",
			"jsonpath={.metadata.uid}",
		]);
		return send(scenario === "wrong" ? "wrong" : uid + "\n");
	}
	if (command[0] === "-n" && command.at(-1) === "wide") {
		log("objects:" + command[1]);
		assert.deepEqual(command.slice(2), [
			"get",
			command[1] === namespace
				? "autoscalingrunnersets,ephemeralrunners,pods"
				: "pods",
			"-o",
			"wide",
		]);
		return scenario === "objects" ? fail() : send("NAME\tREADY\n");
	}
	if (
		command[0] === "-n" &&
		command.includes("--ignore-not-found") &&
		command.at(-1).startsWith("go-template=")
	) {
		const name = command[4];
		log("keys:" + name);
		assert.ok(command.at(-1).includes('eq .metadata.name "' + name + '"'));
		assert.ok([app, deployer].includes(name));
		if (
			(scenario === "first-secret" && name === app) ||
			(scenario === "last-secret" && name === deployer)
		)
			return fail();
		if (scenario === "missing" && name === app) return send("");
		if (scenario === "duplicate" && name === app) return send("keys\na\na");
		if (scenario === "badkeys" && name === app)
			return send("keys\ninvalid key");
		if (
			(scenario === "first-ca" && name === app) ||
			(scenario === "last-ca" && name === deployer)
		)
			appendFileSync(env.CA, "changed");
		if (scenario === "last-lane" && name === deployer)
			appendFileSync(env.LANE, "changed");
		if (scenario === "last-config" && name === deployer)
			appendFileSync(env.CONFIG, "changed");
		if (scenario === "cancel" && name === deployer)
			return process.kill(process.ppid, "SIGTERM");
		return send("keys\nb\na");
	}
	if (command[0] === "create" && command[1] === "namespace") {
		log("draft");
		assert.deepEqual(command, [
			"create",
			"namespace",
			control,
			"--dry-run=client",
			"-o",
			"json",
		]);
		return send({
			apiVersion: "v1",
			kind: "Namespace",
			metadata: { name: control },
		});
	}
	if (command[0] === "apply") {
		if (command[2] === "--field-manager=preview-inputs-installer") {
			log("access");
			assert.ok(readFileSync(0, "utf8").includes("p1-input-source"));
		} else {
			log("namespace");
			assert.deepEqual(read(), {
				apiVersion: "v1",
				kind: "Namespace",
				metadata: { name: control },
			});
		}
		return send(marker);
	}
	if (command[0] === "-n" && command[4] === deployer) {
		log("repository", "20s");
		assert.ok(command.at(-1).includes("helm-deploy-key"));
		if (scenario === "origin-drift") {
			renameSync(env.ORIGIN, env.ORIGIN + ".before");
			writeFileSync(env.ORIGIN, readFileSync(env.ORIGIN + ".before"), {
				mode: 0o600,
			});
		}
		const source =
			scenario === "wrong-repository"
				? "ssh://git@wrong.fixture.invalid/ai/helm.git"
				: repository;
		return send(
			[source, marker, "synthetic known hosts"]
				.map((value) => Buffer.from(value).toString("base64"))
				.join("\n"),
		);
	}
	const store = existsSync(env.STORE)
		? JSON.parse(readFileSync(env.STORE, "utf8"))
		: {};
	if (command[0] === "-n") {
		const name = command[4];
		log("read:" + name, "20s");
		assert.deepEqual(command, [
			"-n",
			control,
			"get",
			"secret",
			name,
			"--ignore-not-found",
			"-o",
			"json",
		]);
		return send(store[name] ?? "");
	}
	assert.ok(["create", "replace"].includes(command[0]));
	const resource = read();
	const name = resource.metadata.name;
	log(command[0] + ":" + name, "20s");
	assert.deepEqual(command.slice(1), ["-f", "-", "-o", "json"]);
	if (command[0] === "replace")
		assert.equal(
			resource.metadata.resourceVersion,
			store[name].metadata.resourceVersion,
		);
	if (name === observer && resource.data?.[desiredKey]) {
		assert.equal(
			JSON.parse(Buffer.from(resource.data[desiredKey], "base64")).password,
			marker,
		);
		if (scenario === "observer-drift") appendFileSync(env.OBSERVER, " ");
	}
	if (name === "p1-input-source")
		assert.equal(
			Buffer.from(resource.data["helm-deploy-key"], "base64").toString(),
			marker,
		);
	resource.metadata.uid = "11111111-2222-3333-4444-555555555555";
	resource.metadata.resourceVersion = String(
		Number(resource.metadata.resourceVersion ?? "0") + 1,
	);
	store[name] = resource;
	writeFileSync(env.STORE, JSON.stringify(store), { mode: 0o600 });
	if (scenario === "observer-cancel" && name === observer) {
		assert.ok(process.ppid > 1);
		process.kill(process.ppid, "SIGTERM");
		return;
	}
	return scenario === "unknown-write" ? fail() : send(resource);
}

export function boundRunnerFixture(t, scenario, deployment = false) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "bound-runner-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const bin = join(root, "bin");
	mkdirSync(bin);
	const deploymentRoot = join(root, "agent-infra");
	const paths = Object.fromEntries(
		["CONFIG", "CA", "LANE", "TRACE", "STORE", "OBSERVER"].map((name) => [
			name,
			join(root, name === "CA" ? "authority" : name.toLowerCase()),
		]),
	);
	if (deployment) {
		paths.LANE = join(deploymentRoot, "environments/prod/lane.json");
		mkdirSync(dirname(paths.LANE), { recursive: true });
	}
	for (const name of ["CONFIG", "CA", "LANE"])
		writeFileSync(paths[name], "synthetic", { mode: 0o600 });
	if (deployment)
		writeFileSync(
			paths.LANE,
			JSON.stringify({ cluster: { kubeSystemUid: uid } }),
			{ mode: 0o600 },
		);
	writeFileSync(
		paths.OBSERVER,
		JSON.stringify({
			schemaVersion: 1,
			host: "agent-infra-postgres.agent-infra-preview-p1.svc",
			port: 5432,
			database: "postgres",
			user: "observer",
			password: marker,
			caCertificate: "fixture",
		}),
		{ mode: 0o600 },
	);
	if (scenario === "existing-observer") {
		writeFileSync(
			paths.STORE,
			JSON.stringify({
				[observer]: {
					apiVersion: "v1",
					kind: "Secret",
					type: "Opaque",
					metadata: {
						name: observer,
						namespace: control,
						labels: { "agent-infra.agora.io/preview-input": observer },
						uid: "11111111-2222-3333-4444-555555555555",
						resourceVersion: "42",
					},
					data: { [desiredKey]: Buffer.from(marker).toString("base64") },
				},
			}),
			{ mode: 0o600 },
		);
	}
	const script = `#!${process.execPath}
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const [uid,context,server,marker,control,namespace,app,deployer,observer,repository,desiredKey] = ${JSON.stringify([uid, context, server, marker, control, namespace, app, deployer, observer, repository, desiredKey])};
(${stub.toString()})();
`;
	for (const name of ["kubectl", "helm"])
		writeFileSync(join(bin, name), script, { mode: 0o700 });
	return {
		root,
		bin,
		deploymentRoot,
		paths,
		env: {
			PATH: bin,
			HOME: root,
			TMPDIR: root,
			...paths,
			SCENARIO: scenario,
			KUBECONFIG: "/decoy",
			KUBE_CONTEXT: "other",
			HTTPS_PROXY: "https://forbidden.invalid",
			HELM_DRIVER: "sql",
		},
	};
}

export function boundRunnerEvents(paths) {
	return existsSync(paths.TRACE)
		? readFileSync(paths.TRACE, "utf8").trim().split("\n")
		: [];
}
