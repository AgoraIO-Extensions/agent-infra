import { request } from "node:https";
import type { LookupFunction } from "node:net";

const proxyHost = "agent-infra-template-publication.agent-infra.svc";
const path = "/internal/ops/session-compute-recovery";
const contentType = "application/vnd.agent-infra.ordinary-readback.v1+json";
const maximumResponseBytes = 16_384;
const unavailableCode = "DEPLOY_ORDINARY_READBACK_UNAVAILABLE";

export class HttpFailure extends Error {
	readonly status?: number;
	constructor(status: number | undefined) {
		super(unavailableCode);
		this.status = status;
	}
}

export class WrongReplica extends HttpFailure {}
export class InvalidResponse extends Error {}

export function readOrdinaryProductionTls(ca: string, body: string, token: string, signal: AbortSignal, testTransport?: { port: number; lookup: LookupFunction }) {
	return new Promise<string>((resolve, reject) => {
		const outgoing = request({
			hostname: proxyHost, port: 4443, servername: proxyHost, ca, method: "POST",
			...testTransport,
			path, agent: false, signal, rejectUnauthorized: true,
			headers: {
				Host: `${proxyHost}:4443`, Authorization: `Bearer ${token}`,
				"Content-Type": contentType, "Content-Length": Buffer.byteLength(body),
			},
		}, incoming => {
			if (incoming.statusCode !== 200) {
				incoming.destroy();
				reject(incoming.statusCode === 421 ? new WrongReplica(incoming.statusCode) : new HttpFailure(incoming.statusCode));
				return;
			}
			let response = "";
			let bytes = 0;
			incoming.setEncoding("utf8");
			incoming.on("data", (chunk: string) => {
				response += chunk;
				bytes += Buffer.byteLength(chunk);
				if (bytes > maximumResponseBytes) incoming.destroy(new InvalidResponse(unavailableCode));
			});
			incoming.once("error", reject);
			incoming.once("end", () => resolve(response));
		});
		outgoing.once("error", reject);
		outgoing.end(body);
	});
}
