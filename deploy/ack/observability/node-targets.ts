import { execFileSync, spawn } from "node:child_process";
import { isIP, isIPv4 } from "node:net";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

type Endpoint = {
	nodeName?: string;
	addresses: string[];
	conditions?: { ready?: boolean; terminating?: boolean };
	targetRef?: { kind: string; namespace?: string; name: string };
};

type Slice = {
	addressType: string;
	endpoints: Endpoint[];
};

type NodeTarget = {
	name: string;
	address: string;
	exporterServerName: string;
	exporterTrust: string;
};

const loopback = "127.0.0.1";
const exporterPort = 9100;
const certificatePem = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/gu;

function readCommand(
	command: string,
	args: string[],
	failure: string,
	input?: string,
): string {
	try {
		return execFileSync(command, args, {
			encoding: "utf8",
			input,
			stdio: ["pipe", "pipe", "pipe"],
			maxBuffer: 64 * 1024 * 1024,
			timeout: command === "kubectl" ? 60_000 : 10_000,
			killSignal: "SIGKILL",
		});
	} catch {
		throw new Error(failure);
	}
}

function isReady(endpoint: Endpoint): boolean {
	return endpoint.conditions?.ready === true && endpoint.conditions.terminating !== true;
}

async function managedCertificate(kubeArgs: string[], pod: string) {
	const forward = spawn(
		"kubectl",
		[...kubeArgs, "port-forward", `--address=${loopback}`, `pod/${pod}`, `:${exporterPort}`],
		{ stdio: ["ignore", "pipe", "ignore"] },
	);
	const closed = new Promise<void>((resolve) => forward.once("close", resolve));
	const lines = createInterface({ input: forward.stdout });
	const port = new Promise<number>((resolve, reject) => {
		const fail = () => reject(new Error("node-exporter port-forward failed"));
		const deadline = setTimeout(fail, 10_000);
		forward.once("error", fail);
		forward.once("close", fail);
		forward.once("close", () => clearTimeout(deadline));
		lines.on("line", (line) => {
			const match = /^Forwarding from 127\.0\.0\.1:([1-9]\d{0,4}) -> 9100$/u.exec(line);
			if (match && Number(match[1]) <= 65535) {
				clearTimeout(deadline);
				resolve(Number(match[1]));
			}
		});
	});

	try {
		const chain = readCommand(
			"openssl",
			["s_client", "-connect", `${loopback}:${await port}`, "-showcerts"],
			"could not read node-exporter certificate chain",
			"",
		);
		const certs = chain.match(certificatePem);
		if (!certs?.length) throw new Error("node-exporter returned no certificate");
		const names = readCommand(
			"openssl",
			["x509", "-noout", "-ext", "subjectAltName"],
			"could not read node-exporter certificate SAN",
			certs[0],
		);
		const dns = /DNS:([a-zA-Z0-9.-]+)(?:,|\s|$)/u.exec(names);
		if (!dns) throw new Error("node-exporter certificate needs a DNS SAN");
		return { exporterServerName: dns[1], exporterTrust: `${certs.at(-1)}\n` };
	} finally {
		lines.close();
		forward.stdout.resume();
		forward.kill();
		const kill = setTimeout(() => forward.kill("SIGKILL"), 2_000);
		await closed;
		clearTimeout(kill);
	}
}

function readSlices(kubeArgs: string[], service: string): Slice[] {
	const result = readCommand(
		"kubectl",
		[...kubeArgs, "get", "endpointslices", "-l", `kubernetes.io/service-name=${service}`, "-o", "json"],
		"could not read node-exporter EndpointSlices",
	);
	return (JSON.parse(result) as { items: Slice[] }).items;
}

async function managedTargets(kubeArgs: string[], namespace: string): Promise<NodeTarget[]> {
	const nodes: NodeTarget[] = [];
	for (const slice of readSlices(kubeArgs, "node-exporter")) {
		if (slice.addressType !== "IPv4") continue;
		for (const endpoint of slice.endpoints.filter(isReady)) {
			const pod = endpoint.targetRef;
			if (pod?.kind !== "Pod" || (pod.namespace ?? namespace) !== namespace) {
				throw new Error("expected a node-exporter Pod in the managed namespace");
			}
			const address = endpoint.addresses[0];
			if (!address || !isIPv4(address)) throw new Error("node-exporter Pod needs an IPv4 address");
			const name = endpoint.nodeName;
			if (typeof name !== "string" || !name) throw new Error("node-exporter Pod needs a node name");
			const certificate = await managedCertificate(kubeArgs, pod.name);
			nodes.push({ name, address, ...certificate });
		}
	}
	if (nodes.length === 0) throw new Error("no Ready IPv4 node-exporter targets");
	return nodes;
}

type ClusterNode = {
	metadata: { name: string; labels?: Record<string, string> };
	status: { addresses: { type: string; address: string }[] };
};

function servingCa(kubeArgs: string[]): string {
	const encoded = readCommand(
		"kubectl",
		[...kubeArgs, "get", "secret", "ops-nodes-serving", "-o", String.raw`jsonpath={.data.ca\.crt}`],
		"could not read the self-hosted node-exporter CA",
	);
	const base64 = /^(?:[a-zA-Z0-9+/]{4})*(?:[a-zA-Z0-9+/]{2}==|[a-zA-Z0-9+/]{3}=)?$/u;
	const ca = Buffer.from(encoded, "base64");
	if (!encoded || !base64.test(encoded) || ca.some((byte) => byte > 127)) {
		throw new Error("invalid self-hosted node-exporter CA encoding");
	}
	return ca.toString("ascii");
}

function selfHostedTargets(kubeArgs: string[], namespace: string): NodeTarget[] {
	const readyNodes = new Set(
		readSlices(kubeArgs, "ops-nodes").flatMap((slice) =>
			slice.endpoints.filter(isReady).map((endpoint) => endpoint.nodeName),
		),
	);
	const exporterTrust = servingCa(kubeArgs);
	const json = readCommand("kubectl", [...kubeArgs, "get", "nodes", "-o", "json"], "could not read cluster nodes");
	const nodes: NodeTarget[] = [];
	for (const node of (JSON.parse(json) as { items: ClusterNode[] }).items) {
		const { name, labels } = node.metadata;
		if (labels?.["kubernetes.io/os"] !== "linux" || labels.type === "virtual-kubelet") continue;
		if (!readyNodes.has(name)) throw new Error(`self-hosted exporter is not Ready on ${name}`);
		const internal = node.status.addresses.filter((address) => address.type === "InternalIP");
		if (internal.some(({ address }) => !isIP(address))) throw new Error(`invalid InternalIP on ${name}`);
		const target = internal.find(({ address }) => isIPv4(address));
		if (!target) throw new Error(`no InternalIPv4 on ${name}`);
		nodes.push({
			name,
			address: target.address,
			exporterServerName: `ops-nodes.${namespace}.svc`,
			exporterTrust,
		});
	}
	if (nodes.length === 0) throw new Error("no eligible Linux nodes");
	return nodes;
}

async function main() {
	const { values } = parseArgs({
		options: {
			kubeconfig: { type: "string" },
			"managed-namespace": { type: "string" },
			"self-hosted-namespace": { type: "string" },
		},
	});
	const managed = values["managed-namespace"];
	const selfHosted = values["self-hosted-namespace"];
	const namespace = managed ?? selfHosted;
	if (!values.kubeconfig || !namespace || (managed !== undefined && selfHosted !== undefined)) {
		throw new Error("provide --kubeconfig and exactly one of --managed-namespace or --self-hosted-namespace");
	}
	const kubeArgs = ["--kubeconfig", values.kubeconfig, "-n", namespace];
	const nodes = managed ? await managedTargets(kubeArgs, namespace) : selfHostedTargets(kubeArgs, namespace);
	nodes.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	console.log(JSON.stringify({ nodes }, null, 2));
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : "node-exporter discovery failed");
	process.exitCode = 1;
});
