import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { MaintenanceError } from "./isolated-maintenance-target.ts";

const discovery = /^\/(?:version|openapi\/v2|openapi\/v3(?:\/(?:api|apis\/[a-z\d.-]+)\/v[\da-z]+)?|api(?:\/v[\da-z]+)?|apis(?:\/[a-z\d.-]+\/v[\da-z]+)?)$/u;

async function exactNamedSecret(response: IncomingMessage, code: 200 | 404, name: string, namespace: string) {
	const invalid = new Error("Unexpected Kubernetes response for the named configuration Secret");
	if (response.headers["content-type"]?.split(";")[0] !== "application/json") throw invalid;
	const limit = code === 200 ? 4 * 1024 * 1024 : 64 * 1024;
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of response) {
		size += chunk.length;
		if (size > limit) throw invalid;
		chunks.push(chunk);
	}
	const body = Buffer.concat(chunks);
	const object = JSON.parse(body.toString("utf8"));
	if (object?.apiVersion !== "v1") throw invalid;
	if (code === 200) {
		const metadata = object.metadata;
		if (object.kind !== "Secret" || metadata?.name !== name || metadata.namespace !== namespace ||
			typeof metadata.uid !== "string" || !metadata.uid ||
			typeof metadata.resourceVersion !== "string" || !metadata.resourceVersion) throw invalid;
	} else if (object.kind !== "Status" || object.status !== "Failure" ||
		object.reason !== "NotFound" || object.code !== 404 || object.details?.kind !== "secrets" ||
		object.details.name !== name || (object.details.group !== undefined && object.details.group !== "")) throw invalid;
	return body;
}

/** Run Helm's Secret driver against the checked r30 snapshot and live, bounded API reads. */
export async function planOriginalRecoveryUpgrade({
	directory, helm, chart, release, namespace, values, history, configurationSecrets, target,
}: {
	directory: string;
	helm: string;
	chart: string;
	release: string;
	namespace: string;
	values: string;
	history: object;
	configurationSecrets: { api: string; worker: string };
	target: { server: URL; ca?: Buffer; token?: string };
}) {
	const failed = new MaintenanceError("ACK_4405_ADOPTION_HELM_PLAN_FAILED");
	const collection = `/api/v1/namespaces/${namespace}/secrets`;
	const configurationPaths = new Map(Object.values(configurationSecrets).map(name => [`${collection}/${name}`, name]));
	const checkedConfigurations = new Set<string>();
	const selector = new URLSearchParams({ labelSelector: `name=${release},owner=helm` }).toString();
	const historyResponse = JSON.stringify({ apiVersion: "v1", kind: "SecretList", metadata: {}, items: [history] });
	// Client-go omits kubeconfig credentials on HTTP. A private URL prefix
	// scopes access to the Helm process using the temporary kubeconfig.
	const pathPrefix = `/${randomUUID()}`;
	let historyRead = false;
	let rejected = false;
	const server = createServer((incoming, outgoing) => {
		const deny = (code: number) => {
			if (outgoing.destroyed || outgoing.headersSent) {
				outgoing.destroy();
				return;
			}
			outgoing.writeHead(code, { "content-type": "application/json" });
			outgoing.end(JSON.stringify({ apiVersion: "v1", kind: "Status", status: "Failure", reason: "Forbidden", code }));
		};
		if (!incoming.url?.startsWith(pathPrefix + "/")) {
			deny(403);
			return;
		}
		const requested = incoming.url.slice(pathPrefix.length);
		const separator = requested.indexOf("?");
		const path = separator < 0 ? requested : requested.slice(0, separator);
		const query = separator < 0 ? "" : requested.slice(separator + 1);
		if (incoming.method !== "GET") {
			rejected = true;
			deny(403);
			return;
		}
		if (path === collection && query === selector) {
			historyRead = true;
			outgoing.writeHead(200, { "content-type": "application/json" });
			outgoing.end(historyResponse);
			return;
		}
		const configuration = configurationPaths.get(path);
		const allowedDiscoveryQuery = !query || /^timeout=\d+s$/u.test(query) ||
			(path.startsWith("/openapi/v3/") && /^hash=[0-9A-Fa-f]+(?:&timeout=\d+s)?$/u.test(query));
		const discoveryRequest = discovery.test(path) && allowedDiscoveryQuery;
		if (!discoveryRequest && !(configuration && query === "")) {
			rejected = true;
			deny(403);
			return;
		}
		const send = target.server.protocol === "https:" ? httpsRequest : httpRequest;
		const upstream = send(new URL(requested, target.server), {
			ca: target.ca,
			headers: {
				accept: incoming.headers.accept ?? "application/json",
				...(target.token && { authorization: `Bearer ${target.token}` }),
			},
			signal: AbortSignal.timeout(30_000),
		}, response => {
			const status = response.statusCode ?? 502;
			if (configuration && (status === 200 || status === 404)) {
				// Client-go also decodes failure Status bodies on HTTP 200 and infers NotFound from HTTP 404.
				void exactNamedSecret(response, status, configuration, namespace).then(body => {
					if (outgoing.destroyed || outgoing.headersSent) {
						rejected = true;
						return;
					}
					checkedConfigurations.add(path);
					outgoing.writeHead(status, { "content-type": "application/json" });
					outgoing.end(body);
				}, () => {
					rejected = true;
					deny(502);
				});
				return;
			}
			if (status !== 200) rejected = true;
			response.on("error", () => {
				rejected = true;
				outgoing.destroy();
			});
			outgoing.writeHead(status, { "content-type": response.headers["content-type"] ?? "application/json" });
			response.pipe(outgoing);
		});
		upstream.on("error", () => {
			rejected = true;
			if (outgoing.headersSent) outgoing.destroy();
			else deny(502);
		});
		outgoing.on("close", () => upstream.destroy());
		upstream.end();
	});
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw failed;
		const kubeconfig = join(directory, "recovery-helm-plan.json");
		writeFileSync(kubeconfig, JSON.stringify({
			apiVersion: "v1", kind: "Config", "current-context": "plan",
			clusters: [{ name: "plan", cluster: { server: `http://127.0.0.1:${address.port}${pathPrefix}` } }],
			contexts: [{ name: "plan", context: { cluster: "plan", user: "helm" } }],
			users: [{ name: "helm", user: {} }],
		}), { mode: 0o600, flag: "wx" });
		const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("HELM_KUBE")));
		const stdout = await new Promise<string>((resolve, reject) => {
			const child = execFile(helm, [
				"upgrade", release, chart, "--namespace", namespace, "--kubeconfig", kubeconfig,
				"--reset-values", "--no-hooks", "--history-max", "0", "-f", "-", "-o", "json", "--dry-run=server",
			], { env: { ...env, HELM_DRIVER: "secret", KUBECACHEDIR: join(directory, "helm-discovery") },
				timeout: 90_000, maxBuffer: 32 * 1024 * 1024 }, (error, result) => {
				if (error) reject(failed);
				else resolve(result);
			});
			child.stdin?.on("error", () => {});
			child.stdin?.end(values);
		});
		if (rejected || !historyRead || checkedConfigurations.size !== configurationPaths.size) throw failed;
		return JSON.parse(stdout);
	} catch {
		throw failed;
	} finally {
		server.close();
		server.closeAllConnections();
	}
}
