import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { pilotReaderSubject, type PilotGrant } from "../pilot-access.ts";

// Only the PKCS#10 profile emitted by the isolated process is accepted.
// Keep the original signed bytes. Reject alternate encodings, additional
// subject attributes, extension requests and trailing fields.
export function verifyReaderRequest(pem: Buffer, grant: PilotGrant) {
	assert(pem.length > 0 && pem.length < 1024);
	const text = pem.toString("utf8");
	const der = Buffer.from(text.split("\n").slice(1, -2).join(""), "base64");
	const lines = der.toString("base64").match(/.{1,64}/gu);
	assert(lines && pem.equals(Buffer.from(["-----BEGIN CERTIFICATE REQUEST-----", ...lines,
		"-----END CERTIFICATE REQUEST-----", ""].join("\n"))));
	const field = (tag: number, data: Buffer) => {
		assert(data.length < 256);
		return Buffer.concat([Buffer.from(data.length < 128 ? [tag, data.length] : [tag, 0x81, data.length]), data]);
	};
	const sequence = (...items: Buffer[]) => field(0x30, Buffer.concat(items));
	const cn = sequence(Buffer.from("0603550403", "hex"), field(0x0c, Buffer.from(pilotReaderSubject(grant))));
	const prefix = Buffer.concat([Buffer.from("020100", "hex"), sequence(field(0x31, cn))]);
	// The only variable parts are the uncompressed P-256 SPKI and signature.
	const keyStart = 6 + prefix.length; // two SEQUENCE headers, both 0x81 lengths
	const spki = der.subarray(keyStart, keyStart + 91);
	const key = createPublicKey({ key: spki, type: "spki", format: "der" });
	assert(key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1" &&
		key.export({ type: "spki", format: "der" }).equals(spki));
	const info = sequence(prefix, spki, field(0xa0, Buffer.alloc(0)));
	const algorithm = Buffer.from("300a06082a8648ce3d040302", "hex"); // ecdsa-with-SHA256
	const signature = der.subarray(3 + info.length + algorithm.length + 3);
	assert(der.equals(sequence(info, algorithm, field(0x03, Buffer.concat([Buffer.of(0), signature])))) &&
		verify("sha256", info, key, signature));
}
