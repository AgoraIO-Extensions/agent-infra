import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { useDeliveryOwner, witnessDelivery } from "./pilot-delivery-owner.mjs";

const dir = process.env.HOME;
const file = join(dir, "service.json");
const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
useDeliveryOwner(read);
const open = fs.openSync;
fs.openSync = (path, ...args) => {
	if (path === "/synthetic-authority/witness.json") {
		const state = read();
		const tip = witnessDelivery(state, join(dir, "records"));
		fs.writeFileSync(
			join(dir, "independent", "witness.json"),
			JSON.stringify(tip),
		);
		fs.writeFileSync(file, JSON.stringify(state));
	}
	return open(path, ...args);
};
syncBuiltinESMExports();

// The signed CLI case runs outside a Pod. Its separate certificate boundary
// is exercised with the production CSR implementation in ack-pilot-executor.
const projection = new URL(
	"../../deploy/ack/pilot-projection.ts",
	import.meta.url,
).href;
registerHooks({
	resolve(specifier, context, next) {
		const result = next(specifier, context);
		return result.url === projection
			? { url: import.meta.url, shortCircuit: true }
			: result;
	},
});
const { pilotReaderSubject } = await import("../../deploy/ack/pilot-access.ts");
const { verifyPilotExecution } = await import(
	"../../deploy/ack/pilot-execution.ts"
);
const { authorityText, readPilotAuthority } = await import(
	"../../deploy/ack/pilot-authority.ts"
);
export function projectPilotCredential() {
	const directory = "/etc/agent-infra/pilot-reader";
	const grant = readPilotAuthority("approval.json", directory);
	verifyPilotExecution(grant, "launch");
	try {
		const certificate = new X509Certificate(
			authorityText("tls.crt", directory),
		);
		assert(
			!certificate.ca &&
				certificate.subject === "CN=" + pilotReaderSubject(grant) &&
				certificate.validFromDate.getTime() >= grant.notBefore &&
				certificate.validToDate.getTime() <= grant.expires,
		);
	} catch {
		throw Error("PILOT_READER_CREDENTIAL_INVALID");
	}
	return {
		grant,
		fileKey: join(directory, "tls.key"),
		fileCert: join(directory, "tls.crt"),
		received() {
			assert.ok(read().claimed);
		},
		close() {
			assert.ok(read().claimed);
		},
	};
}
