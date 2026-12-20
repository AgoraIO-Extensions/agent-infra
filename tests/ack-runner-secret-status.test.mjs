import assert from "node:assert/strict";
import {
	chmodSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installRunnerSecrets } from "../deploy/ack/runners/install-runner-secrets.ts";
import { readRunnerStatus } from "../deploy/ack/runners/runner-status.ts";

const uid = "synthetic-uid";
const privateMarker = "SYNTHETIC_NO_ECHO_5312";
const repository = "ssh://git@repository.invalid/ai/helm.git";
const appTarget = { namespace: "agent-infra-runners", name: "arc-github-app" };
const deployerTarget = {
	namespace: "agent-infra-deployer",
	name: "production-deployer",
};
const statusNamespaces = ["arc-systems", appTarget.namespace];
const b64 = (value) => Buffer.from(value).toString("base64");
const publicHosts =
	"repository.invalid ssh-ed25519 SYNTHETIC_PUBLIC_HOST_KEY\n";
const keysTrace = [
	"uid",
	"list:arc-systems",
	"list:agent-infra-runners",
	"get:agent-infra-runners/autoscalingrunnersets,ephemeralrunners,pods",
	"get:arc-systems/pods",
	"keys:agent-infra-runners/arc-github-app",
	"keys:agent-infra-deployer/production-deployer",
];
function fixture(t, mode) {
	const root = mode === "readOnlyHosts" ? "/tmp" : tmpdir();
	const dir = mkdtempSync(join(root, "runner-secrets-fixture-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const trace = [];
	const attempted = [];
	const writes = [];
	const file = (name, contents, permission = 0o600) => {
		const path = join(dir, name);
		writeFileSync(path, contents, { mode: permission });
		chmodSync(path, permission);
		return path;
	};
	const validAcceptance =
		JSON.stringify(
			{
				owner: {
					username: privateMarker,
					password: "synthetic-owner-password",
				},
				other: {
					username: "synthetic-second-user",
					password: "synthetic-other-password",
				},
				relayKey: mode === "badOptional" ? null : privateMarker,
				taskApi: { existingAdditionalField: true },
			},
			null,
			2,
		) + "\n";
	const githubAppJson = JSON.stringify({
		id:
			mode === "invalidApp"
				? "12"
				: mode === "unsafeApp"
					? Number.MAX_SAFE_INTEGER + 1
					: 12,
		installation_id: 34,
		unusedField: privateMarker,
	});
	const key = privateMarker + "\n";
	const appKey = mode === "appKeyNul" ? "\0" : key;
	const deployerKey = mode === "deployerKeyUtf8" ? Buffer.of(0xfe) : key;
	const hostKey = mode === "blankHosts" ? "\t \r\n" : publicHosts;
	const hostMode =
		mode === "writableHosts" ? 0o666 : mode === "readOnlyHosts" ? 0o444 : 0o644;
	const acceptance =
		mode === "badOptionalBom" ? "\uFEFF" + validAcceptance : validAcceptance;
	const githubAppKey = file("app-key", appKey, mode === "mode" ? 0o644 : 0o600);
	const input = {
		kubeSystemUid: uid,
		repository:
			mode === "bad-repository"
				? "ssh://token:password@repository.invalid/ai/helm.git"
				: repository,
		githubAppJson: file(
			"app-json",
			mode === "appJsonBom" ? "\uFEFF" + githubAppJson : githubAppJson,
		),
		githubAppKey,
		deployerKey:
			mode === "relative" ? "relative" : file("deployer-key", deployerKey),
		knownHosts:
			mode === "missingHosts"
				? join(dir, "absent")
				: file("known-hosts", hostKey, hostMode),
	};
	if (mode === "link" || mode === "hosts-link") {
		const field = mode === "link" ? "githubAppKey" : "knownHosts";
		const path = join(dir, "symlink");
		symlinkSync(input[field], path);
		input[field] = path;
	}
	if (mode === "parentLink") {
		const path = join(dir, "parent-link");
		symlinkSync(dir, path);
		input.githubAppKey = join(path, "app-key");
	}
	if (mode === "optional" || mode.startsWith("badOptional"))
		input.acceptanceJson = file(
			"acceptance",
			acceptance,
			mode === "badOptionalMode" ? 0o644 : 0o600,
		);

	const sourceNames = readdirSync(dir).sort();
	const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
	const fail = () => ({
		status: 1,
		stdout: privateMarker,
		stderr: privateMarker,
	});
	const io = {
		async prepareClusterManifest() {
			trace.push("cluster");
			if (mode === "cluster" || mode === "ips") throw Error(privateMarker);
			if (mode === "rotation")
				writeFileSync(input.githubAppKey, "UNREQUESTED_REPLACEMENT");
		},
		async prepareLogStorage() {
			trace.push("log-storage");
			if (mode === "log-storage") throw Error(privateMarker);
		},
		async helm(args) {
			assert.equal(args.length, 3);
			assert.deepEqual(args.slice(0, 2), ["list", "-n"]);
			assert.ok(statusNamespaces.includes(args[2]));
			trace.push("list:" + args[2]);
			return mode === "helm"
				? fail()
				: ok("synthetic Helm status for " + args[2]);
		},
		async kubectl(args, input) {
			assert.equal(args[0], "--request-timeout=30s");
			const command = args.slice(1);
			assert.ok(!args.some((argument) => argument.includes(privateMarker)));
			if (command[0] === "get") {
				trace.push("uid");
				assert.deepEqual(command, [
					"get",
					"namespace",
					"kube-system",
					"-o",
					"jsonpath={.metadata.uid}",
				]);
				assert.equal(input, undefined);
				return ok(mode === "uid" ? "different-cluster" : uid + "\n");
			}
			if (command[0] === "apply") {
				assert.deepEqual(command, [
					"apply",
					"--server-side",
					"--force-conflicts",
					"--field-manager=agent-infra-runners",
					"-f",
					"-",
					"-o",
					"name",
				]);
				const secret = JSON.parse(input);
				const target =
					secret.metadata.name === appTarget.name ? appTarget : deployerTarget;
				assert.deepEqual(secret.metadata, target);
				assert.equal(secret.kind, "Secret");
				assert.equal(secret.apiVersion, "v1");
				assert.equal(secret.type, "Opaque");
				assert.deepEqual(
					secret.data,
					target === appTarget
						? {
								github_app_id: b64("12"),
								github_app_installation_id: b64("34"),
								github_app_private_key: b64(appKey),
							}
						: {
								"helm-repository": b64(repository),
								"helm-deploy-key": b64(deployerKey),
								"known-hosts": b64(hostKey),
								...((mode === "optional" || mode === "badOptionalBom") && {
									"acceptance.json": b64(acceptance),
								}),
							},
				);
				const label = target === appTarget ? "app" : "deployer";
				trace.push("apply:" + label);
				attempted.push(label);
				if (mode === "apply-" + label) return fail();
				writes.push(secret);
				if (mode === "lost-" + label) throw Error(privateMarker);
				if (mode === "unknown-ack-" + label) return ok("");
				return ok("secret/" + target.name + "\n");
			}
			const [, namespace, verb, resource, name] = command;
			assert.equal(command[0], "-n");
			assert.equal(verb, "get");
			assert.equal(input, undefined);
			if (resource === "secret") {
				const target =
					namespace === appTarget.namespace ? appTarget : deployerTarget;
				assert.equal(name, target.name);
				const template =
					'go-template={{if and (eq .kind "Secret") (eq .metadata.namespace "' +
					target.namespace +
					'") (eq .metadata.name "' +
					target.name +
					'")}}keys{{range $key, $_ := .data}}{{"\\n"}}{{$key}}{{end}}{{else}}unknown{{end}}';
				assert.deepEqual(command, [
					"-n",
					namespace,
					"get",
					"secret",
					name,
					"--ignore-not-found",
					"-o",
					template,
				]);
				trace.push("keys:" + namespace + "/" + name);
				if (target === appTarget) {
					if (mode === "missing") return ok();
					if (mode === "unknown") return fail();
					if (mode === "throwKeys") throw Error(privateMarker);
					if (mode === "unprojected")
						return ok(
							JSON.stringify({
								kind: "Secret",
								data: { value: privateMarker },
							}),
						);
					if (mode === "invalidKey") return ok("keys\nkey-a\nnot a key");
					if (mode === "duplicateKey") return ok("keys\nkey-a\nkey-a");
					if (mode === "emptyKeys") return ok("keys");
				}
				return ok(
					"keys\n" +
						(target === appTarget
							? "github_app_id\ngithub_app_private_key"
							: "helm-deploy-key\nknown-hosts"),
				);
			}
			assert.deepEqual(command, [
				"-n",
				namespace,
				"get",
				namespace === appTarget.namespace
					? "autoscalingrunnersets,ephemeralrunners,pods"
					: "pods",
				"-o",
				"wide",
			]);
			trace.push("get:" + namespace + "/" + resource);
			return (mode === "pods" && namespace === appTarget.namespace) ||
				(mode === "controller-pods" && namespace === "arc-systems")
				? fail()
				: ok("synthetic wide status for " + namespace);
		},
	};
	return {
		io,
		input,
		trace,
		attempted,
		writes,
		noLocalCopies: () => assert.deepEqual(readdirSync(dir).sort(), sourceNames),
	};
}

test("runner installation writes the two original Opaque Secret contracts in order through stdin", async (t) => {
	for (const mode of ["normal", "optional", "rotation", "readOnlyHosts"]) {
		await t.test(mode, async (t) => {
			const h = fixture(t, mode);
			assert.equal(await installRunnerSecrets(h.input, h.io), undefined);
			assert.deepEqual(h.trace, [
				"uid",
				"cluster",
				"log-storage",
				"apply:app",
				"apply:deployer",
			]);
			assert.deepEqual(
				h.writes.map((secret) => secret.metadata),
				[appTarget, deployerTarget],
			);
			h.noLocalCopies();
		});
	}
});

test("all local validation completes before cluster preparation and unsupported materials are redacted", async (t) => {
	for (const mode of [
		"uid",
		"missingHosts",
		"link",
		"hosts-link",
		"parentLink",
		"mode",
		"relative",
		"writableHosts",
		"invalidApp",
		"appJsonBom",
		"appKeyNul",
		"deployerKeyUtf8",
		"blankHosts",
		"unsafeApp",
		"badOptional",
		"badOptionalMode",
		"badOptionalBom",
		"bad-repository",
	]) {
		await t.test(mode, async (t) => {
			const h = fixture(t, mode);
			await assert.rejects(installRunnerSecrets(h.input, h.io), {
				message:
					mode === "uid"
						? "RUNNER_CLUSTER_UID_INVALID"
						: "RUNNER_SECRET_MATERIAL_INVALID",
			});
			assert.deepEqual(h.trace, ["uid"]);
			assert.deepEqual(h.attempted, []);
			h.noLocalCopies();
		});
	}
});

test("preparation, apply errors and unknown writes stop at the original authority boundary", async (t) => {
	for (const [mode, trace, error, persisted] of [
		["ips", ["uid", "cluster"], "CLUSTER_PREPARE_FAILED", []],
		["cluster", ["uid", "cluster"], "CLUSTER_PREPARE_FAILED", []],
		[
			"log-storage",
			["uid", "cluster", "log-storage"],
			"LOG_PREPARE_FAILED",
			[],
		],
		[
			"apply-app",
			["uid", "cluster", "log-storage", "apply:app"],
			"APP_APPLY_FAILED",
			[],
		],
		[
			"unknown-ack-app",
			["uid", "cluster", "log-storage", "apply:app"],
			"APP_APPLY_FAILED",
			[appTarget],
		],
		[
			"lost-app",
			["uid", "cluster", "log-storage", "apply:app"],
			"APP_APPLY_FAILED",
			[appTarget],
		],
		[
			"apply-deployer",
			["uid", "cluster", "log-storage", "apply:app", "apply:deployer"],
			"DEPLOYER_APPLY_FAILED",
			[appTarget],
		],
		[
			"unknown-ack-deployer",
			["uid", "cluster", "log-storage", "apply:app", "apply:deployer"],
			"DEPLOYER_APPLY_FAILED",
			[appTarget, deployerTarget],
		],
		[
			"lost-deployer",
			["uid", "cluster", "log-storage", "apply:app", "apply:deployer"],
			"DEPLOYER_APPLY_FAILED",
			[appTarget, deployerTarget],
		],
	]) {
		await t.test(mode, async (t) => {
			const h = fixture(t, mode);
			await assert.rejects(installRunnerSecrets(h.input, h.io), {
				message: "RUNNER_SECRET_" + error,
			});
			assert.deepEqual(h.trace, trace);
			assert.deepEqual(
				h.writes.map((secret) => secret.metadata),
				persisted,
			);
			h.noLocalCopies();
		});
	}
});

test("runner status preserves report order and distinguishes present, missing and unknown keys", async (t) => {
	for (const [mode, first] of [
		[
			"status",
			{ state: "present", keys: ["github_app_id", "github_app_private_key"] },
		],
		["emptyKeys", { state: "present", keys: [] }],
		["missing", { state: "missing" }],
		["unknown", { state: "unknown" }],
		["throwKeys", { state: "unknown" }],
		["unprojected", { state: "unknown" }],
		["invalidKey", { state: "unknown" }],
		["duplicateKey", { state: "unknown" }],
	]) {
		await t.test(mode, async (t) => {
			const h = fixture(t, mode);
			const report = await readRunnerStatus({ kubeSystemUid: uid }, h.io);
			assert.deepEqual(h.trace, keysTrace);
			assert.deepEqual(report, {
				releases: statusNamespaces.map((namespace) => ({
					namespace,
					output: "synthetic Helm status for " + namespace,
				})),
				objects: [...statusNamespaces].reverse().map((namespace) => ({
					namespace,
					output: "synthetic wide status for " + namespace,
				})),
				secrets: [
					{ ...appTarget, ...first },
					{
						...deployerTarget,
						state: "present",
						keys: ["helm-deploy-key", "known-hosts"],
					},
				],
			});
			assert.ok(!JSON.stringify(report).includes(privateMarker));
			assert.deepEqual(h.attempted, []);
		});
	}
});

test("runner status stops after an invalid cluster UID or failed Helm or workload query", async (t) => {
	for (const [mode, until, error] of [
		["uid", 1, "RUNNER_CLUSTER_UID_INVALID"],
		["helm", 2, "RUNNER_STATUS_HELM_FAILED"],
		["pods", 4, "RUNNER_STATUS_OBJECTS_FAILED"],
		["controller-pods", 5, "RUNNER_STATUS_OBJECTS_FAILED"],
	]) {
		await t.test(mode, async (t) => {
			const h = fixture(t, mode);
			await assert.rejects(readRunnerStatus({ kubeSystemUid: uid }, h.io), {
				message: error,
			});
			assert.deepEqual(h.trace, keysTrace.slice(0, until));
			assert.deepEqual(h.attempted, []);
		});
	}
});
