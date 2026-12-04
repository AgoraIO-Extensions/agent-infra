// Run inside one of the original API Pods, using its configured Directory CA.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { pathToFileURL } from "node:url";

const service = "agent-infra-directory";

export function verifyDirectoryTls(ca, fingerprint, { hostname = service, port = 3004 } = {}) {
	return new Promise((resolve, reject) => {
		const req = request({
			hostname, port, path: "/readyz", servername: service, ca, agent: false, rejectUnauthorized: true, timeout: 10_000,
		}, (response) => {
			const leaf = response.socket.getPeerCertificate().raw;
			const leafMatches = !!leaf && fingerprint === "sha256:" + createHash("sha256").update(leaf).digest("hex");
			response.resume();
			resolve({ tlsVerified: true, leafMatches, status: response.statusCode });
		});
		req.on("timeout", () => req.destroy(new Error("TLS_READBACK_TIMEOUT")));
		req.on("error", reject);
		req.end();
	});
}

if (process.argv[1] === "-" || (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
	try {
		const fingerprint = process.argv[2] ?? "";
		if (!/^sha256:[a-f0-9]{64}$/u.test(fingerprint)) throw new Error();
		const result = await verifyDirectoryTls(readFileSync(process.env.NODE_EXTRA_CA_CERTS), fingerprint);
		console.log(JSON.stringify(result));
		if (!result.leafMatches || result.status !== 200) process.exitCode = 1;
	} catch {
		console.log(JSON.stringify({ tlsVerified: false, leafMatches: false, status: null }));
		process.exitCode = 1;
	}
}
