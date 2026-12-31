// An isolated original owner. Its private key never leaves this process.
// The operator and the offline process receive only the completed wire bytes.
import assert from "node:assert/strict";
import { createHash, sign, X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { certificate } from "./pilot-initial-network.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const subject = process.argv[2];
assert(
	["authority", "installer", "custodian", "audit", "other"].includes(subject),
);
const home = mkdtempSync(join(tmpdir(), "pilot-source-"));
const pair = certificate(home, subject + ".invalid");
rmSync(home, { recursive: true });
const cert = new X509Certificate(pair.cert);
const pin = {
	subject: cert.subject,
	certificateSha256: digest(cert.raw),
	publicKeySha256: digest(
		cert.publicKey.export({ type: "spki", format: "der" }),
	),
};
const signed = (claim) => {
	const body = JSON.stringify(claim);
	return {
		body,
		certificate: cert.raw.toString("base64"),
		signature: sign("sha256", Buffer.from(body), pair.key).toString("base64"),
	};
};
process.send(pin);
let original;
let fixed;
let launch;
if (subject === "authority") {
	// This separate process, never a business responder, serves the frozen
	// registration directly on the system-query transport. Requests cannot set it.
	const socket = new Socket({ fd: 4, readable: true, writable: true });
	process.on("disconnect", () => socket.destroy());
	let buffered = Buffer.alloc(0);
	socket.on("data", (bytes) => {
		buffered = Buffer.concat([buffered, bytes]);
		if (buffered.length < 4 || buffered.length < 4 + buffered.readUInt32BE())
			return;
		assert.equal(buffered.length, 4 + buffered.readUInt32BE());
		const query = JSON.parse(buffered.subarray(4).toString());
		buffered = Buffer.alloc(0);
		assert.equal(query.call, "managed");
		launch.queries.push(query);
		let answer = fixed;
		if (query.process === launch.unmanaged) answer = "[null,null]\n";
		else if (launch.revokeAt && launch.queries.length >= launch.revokeAt) {
			const [anchor, grant] = JSON.parse(fixed);
			const value = JSON.parse(anchor);
			value.revoked.push(original.issuers.audit.certificateSha256);
			answer = JSON.stringify([JSON.stringify(value), grant]) + "\n";
		}
		const size = Buffer.alloc(4);
		size.writeUInt32BE(Buffer.byteLength(answer));
		socket.write(Buffer.concat([size, Buffer.from(answer)]));
	});
}
process.on("message", (message) => {
	if (message.type === "start") {
		assert(
			subject === "authority" &&
				fixed &&
				!launch &&
				message.fingerprint === digest(fixed),
		);
		launch = {
			unmanaged: message.unmanaged,
			revokeAt: message.revokeAt,
			queries: [],
		};
		process.send({ fingerprint: digest(fixed) });
		return;
	}
	if (message.type === "finish") {
		assert(subject === "authority" && launch);
		process.send(launch.queries);
		launch = undefined;
		return;
	}
	if (message.type === "bind") {
		assert(!launch);
		original = message.raw;
		if (subject === "authority") {
			const grant = signed(original);
			const anchor = {
				purpose: "pilot-initial/1",
				owner: pin,
				sequence: original.sequence,
				authorizationSha256: digest(grant.body),
				revoked: [],
			};
			fixed =
				JSON.stringify([JSON.stringify(anchor), JSON.stringify(grant)]) + "\n";
			process.send(fixed);
		} else process.send({ fixed: true });
		return;
	}
	assert.notEqual(subject, "authority");
	assert.equal(message.type, "challenge");
	const { request } = message;
	const issuedAt = Date.now();
	const issuer = subject === "other" ? "audit" : subject;
	const coverage = {
		from: request.started,
		through: issuedAt,
		sequence: request.sequence,
		changes: [],
	};
	if (message.changeAndRestore) coverage.changes.push("changed", "restored");
	process.send(
		signed({
			request,
			issuer,
			issuedAt,
			expires: issuedAt + 30000,
			raw: original,
			...(issuer === "audit" && { coverage }),
		}),
	);
});
