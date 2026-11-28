import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, normalize, relative } from "node:path";

import { adoptionKeys, profileKey } from "./preflight-results.ts";

type Files = Record<string, string>;
type ChangedFile = { path: string; sha256: string };
export type BaselineReceipt = { updated: ChangedFile[]; removed: ChangedFile[]; readbackVerified: boolean };

const name = "production-secret-baseline";
const relativeFile = (path: string) => !path.includes("\0") && path.split("/").every(part => part !== "" && part !== "." && part !== "..");
const measured = new Set([profileKey, ...adoptionKeys]);
const measurementDirectory = /^(?:config|release-config\/[a-f0-9]{40})\//u;
const evidence = /^(?:release-config\/[a-f0-9]{40}\/)?evidence(?:\/|$)/u;
const managed = (path: string) => relativeFile(path) && !evidence.test(path) &&
	!(measurementDirectory.test(path) && measured.has(path.replace(measurementDirectory, "")));

function baselineFiles(root: string): Files {
	if (!lstatSync(join(root, "..")).isDirectory() || !lstatSync(root).isDirectory())
		throw new Error("secret baseline must be a directory");
	const files: Files = Object.create(null);
	const physicalRoot = realpathSync(root);
	function visit(directory: string) {
		for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (!relativeFile(path)) throw new Error("unsupported secret baseline path");
			if (!managed(path)) continue;
			if (entry.isDirectory()) {
				visit(path);
				continue;
			}
			const file = realpathSync(join(root, path));
			const target = relative(physicalRoot, file);
			if (!managed(target) || !statSync(file).isFile())
				throw new Error("secret baseline links must resolve to files inside the baseline");
			files[path] = readFileSync(file).toString("base64");
		}
	}
	visit("");
	// The Helm renderer reads every material reference in this manifest. Each path must
	// resolve to a file that we will replace with its verified cluster bytes.
	try {
		const manifest = JSON.parse(Buffer.from(files["secrets.json"]!, "base64").toString("utf8"));
		for (const item of Object.values(manifest.items) as { keys: Record<string, unknown> }[]) {
			for (const path of Object.values(item.keys)) {
				if (typeof path !== "string" || isAbsolute(path) || !Object.hasOwn(files, normalize(path)))
					throw new Error();
			}
		}
	} catch {
		throw new Error("secret baseline manifest or material reference is invalid");
	}
	return files;
}

// kubectl receives manifests on stdin. Both its output and parser diagnostics can contain data.
type Kubectl = (args: string[], manifest?: string) => string;
function readCluster(kubectl: Kubectl): { files: Files; resourceVersion?: string } | undefined {
	const raw = kubectl(["get", "secret", name, "--ignore-not-found", "-o", "json"]).trim();
	if (!raw) return undefined;
	try {
		const secret = JSON.parse(raw);
		const resourceVersion = secret.metadata?.resourceVersion;
		if (secret.type !== "Opaque" || typeof resourceVersion !== "string" || !resourceVersion) throw new Error();
		// The restricted runner installation creates only metadata, leaving ownership of data to this field manager.
		if (!Object.keys(secret.data ?? {}).length) return { files: {}, resourceVersion };
		const files = JSON.parse(Buffer.from(secret.data["files.json"], "base64").toString("utf8"));
		if (!files || typeof files !== "object" || Array.isArray(files) || Object.keys(secret.data).length !== 1 ||
			Object.entries(files).some(([path, bytes]) => !managed(path) || typeof bytes !== "string" || Buffer.from(bytes, "base64").toString("base64") !== bytes))
			throw new Error();
		return { files, resourceVersion };
	} catch {
		throw new Error("cluster secret baseline is invalid");
	}
}

export function syncSecretBaseline(
	root: string, namespace: string, kubectl: Kubectl,
	admitDeployment: () => void, record: (receipt: BaselineReceipt) => void,
): () => void {
	const wanted = baselineFiles(root);
	const stored = readCluster(kubectl);
	const oldFiles = stored?.files ?? {};
	const digest = (path: string, bytes: string): ChangedFile => ({ path, sha256: createHash("sha256").update(Buffer.from(bytes, "base64")).digest("hex") });
	const updated = Object.keys(wanted).sort().filter(path => wanted[path] !== oldFiles[path]).map(path => digest(path, wanted[path]!));
	const removed = Object.keys(oldFiles).sort().filter(path => !Object.hasOwn(wanted, path)).map(path => digest(path, oldFiles[path]!));
	const changed = updated.length > 0 || removed.length > 0;
	const packed = changed ? Buffer.from(JSON.stringify(wanted)) : undefined;
	if (packed && packed.length > 1024 * 1024) throw new Error("secret baseline exceeds Kubernetes Secret size limit");
	if (packed) {
		admitDeployment();
		kubectl(["apply", "--server-side", "--field-manager=secret-baseline", "-f", "-"], JSON.stringify({
			apiVersion: "v1", kind: "Secret", type: "Opaque",
			metadata: { name, namespace, ...(stored ? { resourceVersion: stored.resourceVersion } : {}) },
			data: { "files.json": packed.toString("base64") },
		}));
		// The API acknowledged the write. Keep its digests even if the following GET fails.
		record({ updated, removed, readbackVerified: false });
	}
	const readVerified = () => {
		const live = readCluster(kubectl)?.files;
		if (!live || Object.keys(live).length !== Object.keys(wanted).length || Object.keys(wanted).some(path => wanted[path] !== live[path]))
			throw new Error("cluster secret baseline differs from the deployment repository");
		return live;
	};
	const live = readVerified();
	record({ updated, removed, readbackVerified: true });
	// Replace the checkout's files with verified cluster bytes. The renderer consumes these paths;
	// unlink first so an existing alias is materialized without changing its target.
	for (const [path, bytes] of Object.entries(live)) {
		const file = join(root, path);
		unlinkSync(file);
		writeFileSync(file, Buffer.from(bytes, "base64"), { mode: 0o600, flag: "wx" });
	}
	return () => {
		try {
			readVerified();
		} catch (error) {
			record({ updated, removed, readbackVerified: false });
			throw error;
		}
	};
}
