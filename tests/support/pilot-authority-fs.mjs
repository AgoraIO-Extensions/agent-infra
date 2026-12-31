// Model the authority's read-only mount, not the result of an approval check.
// No host authority path or certificate is opened.
import cp from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { basename, dirname, join } from "node:path";

const mapped = new Set();
export const logical = "/etc/agent-infra/pilot-control";
export const physical = "/private/etc/agent-infra/pilot-control";
export const openedRoot = () =>
	os.platform() === "darwin" ? physical : logical;
const roots = [
	logical,
	physical,
	"/synthetic-authority",
	"/etc/agent-infra/pilot-reader",
];
const primary = fs.realpathSync;
const open = fs.openSync;
const close = fs.closeSync;
const stat = fs.fstatSync;
const entry = fs.lstatSync;
const readlink = fs.readlinkSync;
const spawn = cp.spawnSync;
export const nativeAcl = (args, opts) =>
	spawn("/bin/ls", args.map(isolatedPath), opts);
const independent = () => join(process.env.HOME, "independent");
function owner(s) {
	if (s) s.uid = typeof s.uid === "bigint" ? 0n : 0;
	return s;
}

// Only the two private lower directories and their files are redirected.
// On Darwin the system hop, /private and /private/etc use the native calls.
export function isolatedPath(path) {
	if (path === dirname(physical)) return process.env.HOME;
	if (path === physical) return independent();
	if ([logical, physical].includes(dirname(path)))
		return join(independent(), basename(path));
	return path;
}
cp.spawnSync = (bin, args, opts) => {
	if (bin !== "/bin/ls" || args[0] !== "-ldne" || !args.includes(physical))
		return spawn(bin, args, opts);
	// The high-volume fixtures model ACL output. Native ACL tests use
	// the same path translation with the real /bin/ls.
	return {
		status: 0,
		stderr: "",
		stdout: args
			.slice(1)
			.map(() => "dr-xr-x---  1 0 0 fixture\n")
			.join(""),
	};
};
fs.realpathSync = Object.assign(
	(path, ...args) => {
		if (
			path === logical &&
			process.platform === "darwin" &&
			os.platform() === "darwin"
		)
			return join(primary("/etc"), "agent-infra/pilot-control");
		return roots.includes(path) ? path : primary(path, ...args);
	},
	{ native: primary.native },
);
// Linux CI can exercise the Darwin branch without touching any system links.
const syntheticHop = () =>
	process.platform !== "darwin" && os.platform() === "darwin";
fs.readlinkSync = (path, ...args) =>
	path === "/etc" && syntheticHop() ? "private/etc" : readlink(path, ...args);
fs.lstatSync = (path, ...args) => {
	if (typeof path !== "string") return entry(path, ...args);
	const local = isolatedPath(path);
	if (local !== path) return owner(entry(local, ...args));
	if (syntheticHop()) {
		if (path === "/etc")
			return {
				isSymbolicLink: () => true,
				uid: 0n,
				nlink: 1n,
				mode: 0o755n,
				dev: 1n,
				ino: 2n,
				ctimeNs: 3n,
			};
		if (path === "/private" || path === "/private/etc")
			return entry("/", ...args);
	}
	if (
		os.platform() === "darwin" &&
		["/etc", "/private", "/private/etc"].includes(path)
	)
		return entry(path, ...args);
	return roots.some((root) => root === path || root.startsWith(`${path}/`))
		? { uid: 0, isDirectory: () => true, mode: 0o550 }
		: entry(path, ...args);
};
fs.openSync = (path, ...args) => {
	if (typeof path !== "string" || !roots.includes(dirname(path)))
		return open(path, ...args);
	const fd = open(
		join(process.env.HOME, "independent", basename(path)),
		...args,
	);
	mapped.add(fd);
	return fd;
};
fs.fstatSync = (fd, ...args) => {
	const current = stat(fd, ...args);
	return mapped.has(fd) ? owner(current) : current;
};
fs.closeSync = (fd) => {
	mapped.delete(fd);
	return close(fd);
};
syncBuiltinESMExports();
