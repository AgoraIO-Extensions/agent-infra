import { X509Certificate } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import {
	ConnectionRegistrationKeyV1Schema,
	ConnectionRegistrationReceiptV1Schema,
} from "@agent-infra/contracts/runtime";
import { connectionRegistrationKeyHashV1 } from "@agent-infra/contracts/runtime/connection-install-node";
import type {
	ConnectionHistoricalRevocationReceiptV1,
	ConnectionHistoricalRevocationSourceV1,
} from "@agent-infra/platform-core";
import { Client } from "undici";
import { z } from "zod";
import { readProtectedCredentialFile } from "./protected-credential-file.js";

export const historicalRevocationEp1060ContractV1 =
	"ep1060-v1-85721836e2b3a56fe3a48e322f804b27e39e8288";

const knownReceipt = z.strictObject({
	registrationVersion: z.literal(1),
	outcome: z.literal("KNOWN"),
	registration: ConnectionRegistrationReceiptV1Schema,
});
const agentId = /^[a-z0-9][a-z0-9-]{2,79}$/;
const consumerId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const serviceCredential = /^conn_consumer_[A-Za-z0-9_-]+$/;

type SourceInput = Parameters<ConnectionHistoricalRevocationSourceV1>[0];

export function createConnectionHistoricalRevocationSourceV1(options: {
	readonly publicOrigin: string;
	readonly approvedContract: string;
	readonly ca?: string;
	readonly credentials: readonly {
		readonly connectionAgentId: string;
		readonly consumerId: string;
		readonly file: string;
	}[];
}): ConnectionHistoricalRevocationSourceV1 | undefined {
	let origin: string;
	let ca: string | undefined;
	const files = new Map<string, string>();
	const filePaths = new Set<string>();
	try {
		origin = new URL(options.publicOrigin).origin;
		ca = options.ca;
		if (
			!origin.startsWith("https://") ||
			origin !== options.publicOrigin ||
			options.approvedContract !== historicalRevocationEp1060ContractV1 ||
			(ca !== undefined && !new X509Certificate(ca).ca) ||
			options.credentials.length === 0
		)
			return undefined;
		for (const entry of options.credentials) {
			const identity = JSON.stringify([
				entry.connectionAgentId,
				entry.consumerId,
			]);
			if (
				typeof entry.connectionAgentId !== "string" ||
				!agentId.test(entry.connectionAgentId) ||
				typeof entry.consumerId !== "string" ||
				!consumerId.test(entry.consumerId) ||
				!isAbsolute(entry.file) ||
				resolve(entry.file) !== entry.file ||
				files.has(identity) ||
				filePaths.has(entry.file)
			)
				return undefined;
			files.set(identity, entry.file);
			filePaths.add(entry.file);
		}
	} catch {
		return undefined;
	}

	return async ({
		sourceReference,
		target,
		signal,
	}: SourceInput): Promise<ConnectionHistoricalRevocationReceiptV1 | null> => {
		const deadline = AbortSignal.timeout(10_000);
		const requestSignal = signal
			? AbortSignal.any([signal, deadline])
			: deadline;
		let client: Client | undefined;
		try {
			const {
				connectionAgentId,
				registrationKey,
				registrationKeyHash,
				registration,
			} = target;
			if (requestSignal.aborted || target.consumerId === null) return null;
			const collection = `/connection/v1/agents/${encodeURIComponent(connectionAgentId)}/oauth-clients`;
			const credentialFile = files.get(
				JSON.stringify([connectionAgentId, target.consumerId]),
			);
			if (
				!credentialFile ||
				sourceReference !== `ep1060:${registrationKeyHash}` ||
				!ConnectionRegistrationKeyV1Schema.safeParse(registrationKey).success ||
				connectionRegistrationKeyHashV1(registrationKey) !==
					registrationKeyHash ||
				registration.registrationKeyHash !== registrationKeyHash ||
				registration.endpoint !== origin + collection
			)
				return null;

			const credential = await readProtectedCredentialFile(credentialFile);
			if (!serviceCredential.test(credential) || requestSignal.aborted)
				return null;

			client = new Client(origin, {
				connect: { ca, rejectUnauthorized: true, minVersion: "TLSv1.2" },
				allowH2: false,
				pipelining: 0,
				maxResponseSize: 32_768,
			});
			const response = await client.request({
				path: `${collection}/${encodeURIComponent(registrationKey)}`,
				method: "GET",
				idempotent: false,
				headers: {
					accept: "application/json",
					authorization: `Bearer ${credential}`,
				},
				signal: requestSignal,
			});
			if (
				response.statusCode !== 200 ||
				typeof response.headers["content-type"] !== "string" ||
				response.headers["content-type"].split(";")[0]?.trim().toLowerCase() !==
					"application/json"
			)
				return null;

			const body = await response.body.bytes();
			const parsed = knownReceipt.safeParse(
				JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)),
			);
			if (!parsed.success || requestSignal.aborted) return null;

			const record = parsed.data.registration;
			if (
				record.registrationKey !== registrationKey ||
				record.consumerId !== target.consumerId ||
				(target.clientId !== null && record.clientId !== target.clientId) ||
				(target.instanceId !== null &&
					record.instanceId !== target.instanceId) ||
				record.status !== "REVOKED" ||
				record.clientStatus !== "REVOKED" ||
				record.instanceStatus !== "REVOKED" ||
				record.clientName !== registration.clientName ||
				record.redirectUri !== registration.redirectUri ||
				record.resource !== registration.resource ||
				record.scope !== registration.scope ||
				record.configFingerprint !== registration.configFingerprint ||
				record.source.ref !== registration.source.ref ||
				record.source.revision !== registration.source.revision ||
				!Number.isFinite(Date.parse(record.createdAt))
			)
				return null;

			return {
				sourceReference,
				sourceContract: historicalRevocationEp1060ContractV1,
				observedAt: new Date().toISOString(),
				connectionAgentId,
				registrationKeyHash,
				consumerId: record.consumerId,
				clientId: record.clientId,
				instanceId: record.instanceId,
				registrationState: "revoked",
				clientState: "revoked",
				instanceState: "revoked",
				uniqueRegistrationBinding: true,
			};
		} catch {
			return null;
		} finally {
			await client?.destroy().catch(() => undefined);
		}
	};
}
