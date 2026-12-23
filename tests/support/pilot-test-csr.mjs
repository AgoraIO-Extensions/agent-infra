import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

// Isolated fixtures only. LibreSSL and OpenSSL both accept a named section,
// unlike -addext and an empty configuration.
export function testRequest(dir, name, options = {}) {
	const config = join(dir, "synthetic-request.cnf");
	const key = options.key ?? join(dir, "synthetic.key");
	if (!options.key) {
		const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
		writeFileSync(
			key,
			pair.privateKey.export({ format: "pem", type: "pkcs8" }),
			{ mode: 0o600 },
		);
	}
	writeFileSync(
		config,
		[
			"[req]",
			"string_mask=utf8only",
			"distinguished_name=dn",
			"x509_extensions=leaf",
			"[dn]",
			"[leaf]",
			"basicConstraints=critical,CA:FALSE",
			"",
		].join("\n"),
		{ mode: 0o600 },
	);
	return execFileSync(
		options.openssl ?? "openssl",
		[
			"req",
			"-new",
			"-sha256",
			"-config",
			config,
			"-key",
			key,
			"-subj",
			"/CN=" + name,
			...(options.attributes ? ["-reqexts", "leaf"] : []),
			...(options.certificate ? ["-x509", "-days", "1"] : []),
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
}
