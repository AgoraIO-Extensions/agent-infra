import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { protectedSource } from "../../deploy/ack/runners/history-install-client.ts";

const uid = "synthetic-kube-system";
const ip = "192.0.2.11";
const logNamespace = "agent-infra-deploy-logs";
const record = "deploy-log-17-1-plan";
const repository = "ssh://git@deployment.fixture.invalid/ai/helm.git";
const privateText = "SYNTHETIC_PRIVATE_MATERIAL";
const manifest =
	JSON.stringify({
		apiVersion: "networking.k8s.io/v1",
		kind: "NetworkPolicy",
		metadata: { name: "runner-egress", namespace: "agent-infra-runners" },
		spec: { egress: [{ to: [{ ipBlock: { cidr: ip + "/32" } }] }] },
	}) + "\n";
const lane = {
	environment: "prod",
	release: "agent-infra",
	namespace: "agent-infra",
	cluster: { kubeSystemUid: uid },
};
const acceptance =
	JSON.stringify({
		owner: { username: "synthetic-owner", password: privateText },
		other: { username: "synthetic-other", password: privateText },
		relayKey: privateText,
	}) + "\n";

function file(path, data, mode = 0o600) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, data, { mode });
	return path;
}

function settings(t, deploymentDirectory = "deployment") {
	const dir = realpathSync(
		mkdtempSync(join(tmpdir(), "runner-secret-install-")),
	);
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	const deploymentRoot = join(dir, deploymentDirectory);
	const lanePath = file(
		join(deploymentRoot, "environments/prod/lane.json"),
		JSON.stringify(lane),
	);
	const clusterPath = file(
		join(deploymentRoot, "runners/cluster.yaml"),
		manifest,
	);
	const input = {
		deploymentRoot,
		repository,
		githubAppJson: file(
			join(dir, "app.json"),
			JSON.stringify({ id: 23, installation_id: 41 }),
		),
		githubAppKey: file(join(dir, "app.key"), privateText + "-app\n"),
		deployerKey: file(join(dir, "deploy.key"), privateText + "-deployer\n"),
		knownHosts: file(
			join(dir, "known_hosts"),
			"deployment.fixture.invalid " + privateText + "\n",
			0o644,
		),
		acceptanceJson: file(join(dir, "acceptance.json"), acceptance),
	};
	return { dir, input, lanePath, clusterPath };
}

const ok = (value = "") => ({
	status: 0,
	stdout: typeof value === "string" ? value : JSON.stringify(value),
	stderr: "",
});
const failed = (stderr = privateText) => ({ status: 1, stdout: "", stderr });
const validTable = {
	apiVersion: "meta.k8s.io/v1",
	kind: "Table",
	metadata: {},
	columnDefinitions: ["Name", "Type", "Data", "Age"].map((name) => ({ name })),
	rows: [{ cells: [record, "Opaque", 1, "1m"] }],
};
const baseline = [
	"uid",
	"uid",
	"endpoints",
	"cluster",
	"log-namespace",
	"log-create",
	"log-admission",
	"log-denial",
	"log-inventory",
	"log-validate",
	"log-access",
	"log-ready",
	"app-secret",
	"deployer-secret",
];

function bound(t, options = {}, selected = settings(t)) {
	const { input, lanePath, clusterPath, dir } = selected;
	const controller = new AbortController();
	const trace = [];
	const chosen = [];
	const writes = new Map();
	const emit = (step, result) => {
		trace.push(step);
		options.onStep?.({ step, input, lanePath, clusterPath, controller });
		if (options.unknown === step) throw Error(privateText);
		if (options.fail === step) return failed();
		return result;
	};
	const io = {
		signal: controller.signal,
		protectedSource(path, error) {
			chosen.push(path);
			return protectedSource(path, error);
		},
		requireUnchanged: options.requireUnchanged ?? (() => {}),
		async delay(ms) {
			emit("log-delay", ok());
			assert.equal(ms, 1000);
		},
		async kubectl(raw, body) {
			assert.equal(raw[0], "--request-timeout=30s");
			assert.equal(
				raw.filter((arg) => arg.startsWith("--request-timeout")).length,
				1,
			);
			assert(
				!raw.some(
					(arg) =>
						arg.includes(privateText) ||
						/^--(?:kubeconfig|server)(?:=|$)/u.test(arg),
				),
			);
			const args = raw.slice(1);
			if (args[0] === "get" && args[2] === "kube-system") {
				assert.deepEqual(args, [
					"get",
					"namespace",
					"kube-system",
					"-o",
					"jsonpath={.metadata.uid}",
				]);
				return emit("uid", ok(options.wrongUid ? "wrong\n" : uid + "\n"));
			}
			if (args[0] === "get" && args[1] === "endpointslices") {
				assert.deepEqual(args, [
					"get",
					"endpointslices",
					"-n",
					"default",
					"-l",
					"kubernetes.io/service-name=kubernetes",
					"-o",
					"json",
				]);
				return emit(
					"endpoints",
					ok({
						apiVersion: "discovery.k8s.io/v1",
						kind: "EndpointSliceList",
						metadata: {},
						items: [
							{
								apiVersion: "discovery.k8s.io/v1",
								kind: "EndpointSlice",
								addressType: "IPv4",
								metadata: {
									name: "kubernetes",
									namespace: "default",
									labels: { "kubernetes.io/service-name": "kubernetes" },
								},
								endpoints: [
									{ addresses: [options.wrongAddress ? "192.0.2.22" : ip] },
								],
							},
						],
					}),
				);
			}
			if (args[0] === "get" && args[2] === logNamespace) {
				assert.match(args.at(-1), /^go-template=/u);
				return emit(
					"log-namespace",
					ok(options.existing ? logNamespace + "/production-deployer" : ""),
				);
			}
			if (args.includes("--dry-run=server")) {
				assert.deepEqual(args, [
					"-n",
					logNamespace,
					"create",
					"secret",
					"generic",
					"deploy-log-admission-probe",
					"--dry-run=server",
					"--from-literal=probe=synthetic",
					"-o",
					"name",
				]);
				return emit(
					"log-denial",
					failed(
						"agent-infra-deploy-log-secrets: This namespace accepts only deploy executor run logs.",
					),
				);
			}
			if (args[0] === "label") {
				assert.equal(args[2], logNamespace);
				return emit(
					args[3].endsWith("-") ? "log-withdraw-readiness" : "log-ready",
					ok(),
				);
			}
			if (args.includes("delete")) {
				assert.deepEqual(args, [
					"-n",
					logNamespace,
					"delete",
					"rolebinding",
					"production-deployer-logs",
					"--ignore-not-found",
				]);
				return emit("log-withdraw-binding", ok());
			}
			const value = JSON.parse(body);
			if (args[0] === "create") {
				assert.equal(value.metadata.name, logNamespace);
				return emit("log-create", ok("namespace/" + logNamespace));
			}
			assert.equal(args[0], "apply");
			assert(args.includes("--field-manager=agent-infra-runners"));
			if (value.kind === "NetworkPolicy") {
				assert.equal(body, manifest);
				return emit("cluster", ok());
			}
			if (value.kind === "List") {
				assert(value.items.length);
				return emit(
					value.items[0].kind.includes("Admission")
						? "log-admission"
						: "log-access",
					ok(),
				);
			}
			assert.deepEqual(args, [
				"apply",
				"--server-side",
				"--force-conflicts",
				"--field-manager=agent-infra-runners",
				"-f",
				"-",
				"-o",
				"name",
			]);
			assert.equal(value.kind, "Secret");
			assert.equal(value.type, "Opaque");
			const app = value.metadata.name === "arc-github-app";
			assert.deepEqual(
				value.metadata,
				app
					? { name: "arc-github-app", namespace: "agent-infra-runners" }
					: { name: "production-deployer", namespace: "agent-infra-deployer" },
			);
			const step = app ? "app-secret" : "deployer-secret";
			writes.set(
				step,
				Object.fromEntries(
					Object.entries(value.data).map(([key, encoded]) => [
						key,
						Buffer.from(encoded, "base64").toString(),
					]),
				),
			);
			return emit(
				step,
				ok(
					options.wrongReceipt === step
						? "secret/wrong\n"
						: "secret/" + value.metadata.name + "\n",
				),
			);
		},
		async request(input) {
			const metadata =
				"application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1";
			const endpoint = "/api/v1/namespaces/" + logNamespace + "/secrets";
			if (input.method === "GET") {
				assert.deepEqual(input, {
					method: "GET",
					path: endpoint + "?includeObject=None",
					headers: { Accept: "application/json;as=Table;g=meta.k8s.io;v=v1" },
				});
				return emit("log-inventory", {
					status: 200,
					body: options.invalidInventory ? { kind: "SecretList" } : validTable,
				});
			}
			assert.equal(input.method, "PATCH");
			assert.equal(
				input.path,
				endpoint +
					"/" +
					record +
					"?dryRun=All&fieldManager=deploy-log-install-probe",
			);
			assert.deepEqual(input.headers, {
				Accept: metadata,
				"Content-Type": "application/apply-patch+yaml",
			});
			assert.deepEqual(JSON.parse(input.body), {
				apiVersion: "v1",
				kind: "Secret",
				metadata: {
					name: record,
					namespace: logNamespace,
					annotations: {
						"agent-infra.agora.io/deploy-log-install-probe": "validated",
					},
				},
			});
			return emit("log-validate", {
				status: 200,
				body: {
					apiVersion: "meta.k8s.io/v1",
					kind: "PartialObjectMetadata",
					metadata: { name: record, namespace: logNamespace },
				},
			});
		},
	};
	return { io, input, lanePath, clusterPath, dir, trace, chosen, writes };
}

export {
	acceptance,
	baseline,
	bound,
	file,
	lane,
	logNamespace,
	manifest,
	privateText,
	record,
	repository,
	settings,
};
