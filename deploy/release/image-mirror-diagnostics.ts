export type CopyDiagnostic = {
	side: "source" | "target" | "unknown";
	phase: "read" | "upload" | "commit" | "readback" | "unknown";
	status: "succeeded" | "failed" | "unknown";
	object: string;
};

const observationLimit = 64 * 1024;
const unknown: CopyDiagnostic = { side: "unknown", phase: "unknown", status: "unknown", object: "unknown" };
const craneTimestamp = /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} /u;
const digest = /^sha256:[a-f0-9]{64}$/u;
const httpError = /^(GET|POST|PATCH|PUT) (https?:\/\/[^\s]+): /u;
const transportError = /^(Get|Post|Put) "(https?:\/\/[^"\s]+)": /u;
const retryWarning = /^retrying (?:without mount: (?=POST )|Head "(https?:\/\/[^"\s]+)": (?=PATCH )|)/u;

/**
 * Observe ordinary stderr from the pinned crane 0.22.1 client. Its verbose transport
 * logger can buffer HTTP bodies and includes registry details. Keep the original
 * invocation and inspect only a bounded prefix of its already private stderr.
 */
export function diagnoseCopy(stderr: Buffer, source: string, tag: string, approvedBlobs: string[], succeeded: boolean): CopyDiagnostic {
	if (stderr.length > observationLimit) return unknown;
	const [sourceRepo, image] = source.split("@");
	const [targetRepo] = tag.split(/:(?=sha256-)/u);
	const targetTag = tag.slice(targetRepo.length + 1);
	const sourcePath = new URL(`https://${sourceRepo}`);
	const targetPath = new URL(`https://${targetRepo}`);
	const manifestPath = `/v2${targetPath.pathname}/manifests/${targetTag}`;
	const sourceManifestPath = `/v2${sourcePath.pathname}/manifests/${image}`;
	const uploadsPath = `/v2${targetPath.pathname}/blobs/uploads/`;
	const registryURL = (value: string) => {
		const url = URL.parse(value);
		return url && !url.username && !url.password && !url.hash &&
			(url.host === sourcePath.host || url.host === targetPath.host) ? url : null;
	};
	const approved = (value: string | null | undefined) =>
		value && digest.test(value) && approvedBlobs.includes(value) ? value : "unknown";
	const lines = stderr.toString("utf8").trimEnd().split("\n");
	if (lines.shift()?.replace(craneTimestamp, "") !== `Copying from ${source} to ${tag}`) return unknown;
	let manifestCommitted = false;
	let warningWithResponse = false;
	for (const [index, line] of lines.entries()) {
		if (line.startsWith("Error: ")) {
			if (succeeded) return unknown;
			// A retry warning can contain unescaped response lines. Crane's own
			// terminal error follows the warnings, so require it to be the last
			// line when a warning could have supplied an apparent error prefix.
			if (warningWithResponse && index !== lines.length - 1) return unknown;
			const terminal = line.slice("Error: ".length);
			const fetching = `fetching "${source}": `;
			const error = terminal.startsWith(fetching) ? terminal.slice(fetching.length) : terminal;
			const response = httpError.exec(error);
			// A PATCH transport error may wrap a source body failure. Only its HTTP
			// response is direct upload evidence. GET, upload initiation and commit
			// transport errors can name their request before response headers arrive.
			const transport = transportError.exec(error);
			const rawURL = response?.[2] ?? transport?.[2];
			const url = rawURL && registryURL(rawURL);
			if (!url) return unknown;
			const method = (response?.[1] ?? transport?.[1])?.toUpperCase();
			if (method === "GET" && url.host === sourcePath.host) {
				if (url.pathname === sourceManifestPath)
					return { side: "source", phase: "read", status: "failed", object: image };
				const blobsPath = `/v2${sourcePath.pathname}/blobs/`;
				const object = approved(url.pathname.startsWith(blobsPath) ? url.pathname.slice(blobsPath.length) : undefined);
				if (object !== "unknown" || url.pathname.startsWith(blobsPath))
					return { side: "source", phase: "read", status: "failed", object };
			}
			if (url.host !== targetPath.host) return unknown;
			if (method === "PUT" && url.pathname === manifestPath)
				return { side: "target", phase: "commit", status: "failed", object: image };
			if (method === "PUT" && url.pathname.startsWith(uploadsPath))
				return { side: "target", phase: "commit", status: "failed", object: approved(url.searchParams.get("digest")) };
			if ((method === "PATCH" && url.pathname.startsWith(uploadsPath)) || (method === "POST" && url.pathname === uploadsPath))
				return { side: "target", phase: "upload", status: "failed", object: "unknown" };
			return unknown;
		}
		if (!craneTimestamp.test(line)) return unknown;
		const progress = line.replace(craneTimestamp, "");
		if (/^(existing|mounted|pushed) blob: sha256:[a-f0-9]{64}$/u.test(progress)) continue;
		if (progress === "retrying EOF" || progress === "retrying unexpected EOF") continue;
		const retry = retryWarning.exec(progress);
		if (retry) {
			// Crane's writer may wrap an upload failure while its HEAD drains the
			// blob stream. This prefix is context only. Attribute the terminal line.
			if (retry[1] && registryURL(retry[1])?.host !== targetPath.host) return unknown;
			const cause = progress.slice(retry[0].length);
			const response = httpError.exec(cause);
			if (response) {
				if (!registryURL(response[2]) ||
					!/^unexpected status code [45][0-9]{2}(?: |$)/u.test(cause.slice(response[0].length))) return unknown;
				warningWithResponse = true;
				continue;
			}
			const transport = transportError.exec(cause);
			if (transport && registryURL(transport[2]) && /^(?:unexpected )?EOF$/u.test(cause.slice(transport[0].length))) continue;
		}
		const commit = `${tag}: digest: ${image} size: `;
		if (progress.startsWith(commit) && /^\d+$/u.test(progress.slice(commit.length))) {
			manifestCommitted = true;
			continue;
		}
		// Unknown warnings may contain registry-supplied newlines. Do not scan
		// past them looking for a later line that resembles a crane terminal error.
		return unknown;
	}
	return succeeded && manifestCommitted && !warningWithResponse ? { side: "target", phase: "commit", status: "succeeded", object: image } : unknown;
}
