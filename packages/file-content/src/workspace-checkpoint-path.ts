import { posix } from "node:path";

export const workspaceCheckpointRoots = [
	"runtime",
	"pi-paseo-state",
	"pi-paseo-workspaces",
];
const excluded = new Set([
	"tmp",
	"node_modules",
	".cache",
	".npm",
	".pnpm-store",
	"__pycache__",
	".next",
	".turbo",
	".vite",
	".pytest_cache",
	".mypy_cache",
	".venv",
	".env",
	".git-credentials",
	".netrc",
	".ssh",
	".gnupg",
	".aws",
	".npmrc",
]);
const nativeProtected = new Set([
	".ssh",
	".gnupg",
	".config",
	"credentials.json",
	"auth.json",
	"oauth.json",
	"mcp-auth.json",
	"keyring",
	"browser-profile",
	".npmrc",
]);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function workspaceCheckpointPathScope(path: string) {
	const parts = path.split("/");
	const [root, branch, leaf] = parts;
	if (
		Buffer.byteLength(path) > 4096 ||
		/\p{Cc}/u.test(path) ||
		path.includes("\\") ||
		parts.some(
			(name) =>
				!name ||
				name === "." ||
				name === ".." ||
				excluded.has(name) ||
				name.startsWith(".env."),
		) ||
		!root ||
		!workspaceCheckpointRoots.includes(root)
	)
		return undefined;
	if (!branch) return { root, directory: true };
	if (root === "runtime") {
		if (branch === "host.json" && parts.length === 2)
			return { root: path, directory: false };
		if (branch !== "pi-driver" && branch !== "paseo") return undefined;
		if (parts.slice(2).some((name) => nativeProtected.has(name)))
			return undefined;
		if (
			branch === "paseo" &&
			leaf &&
			!["home", "state", "config"].includes(leaf)
		)
			return undefined;
		return { root: `${root}/${branch}`, directory: !leaf };
	}
	if (!uuid.test(branch)) return undefined;
	if (!leaf) return { root: `${root}/${branch}`, directory: true };
	if (root === "pi-paseo-workspaces" && leaf !== "workspace") return undefined;
	if (
		root === "pi-paseo-state" &&
		(!["home", "state", "paseo", "config"].includes(leaf) ||
			parts.slice(3).some((name) => nativeProtected.has(name)))
	)
		return undefined;
	return { root: `${root}/${branch}/${leaf}`, directory: parts.length === 3 };
}

// Resolve only archived symbolic links. A missing component or a component
// replaced by a regular file can make a relative link temporarily dangling.
export function workspaceCheckpointLinksStayInScope(
	links: ReadonlyMap<string, string>,
) {
	for (const [path, value] of links) {
		const scope = workspaceCheckpointPathScope(path)?.root;
		let directory = posix.dirname(path);
		let followed = 0;
		const pending = [value];
		while (pending.length) {
			const part = pending.shift();
			if (part === undefined || part === "" || part === ".") continue;
			if (part.startsWith("/") || part.includes("\\") || /\p{Cc}/u.test(part))
				return false;
			if (part.includes("/")) {
				pending.unshift(...part.split("/"));
				continue;
			}
			directory =
				part === ".." ? posix.dirname(directory) : `${directory}/${part}`;
			if (
				!scope ||
				(directory !== scope && !directory.startsWith(`${scope}/`)) ||
				!workspaceCheckpointPathScope(directory)
			)
				return false;
			const target = links.get(directory);
			if (target !== undefined) {
				if (++followed > 40) return false;
				pending.unshift(target);
				directory = posix.dirname(directory);
			}
		}
	}
	return true;
}
