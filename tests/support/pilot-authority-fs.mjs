// Model the authority's read-only mount, not the result of an approval check.
// No host authority path or certificate is opened.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";

const mapped = new Set();
const roots = [
	"/etc/agent-infra/pilot-control",
	"/synthetic-authority",
	"/etc/agent-infra/pilot-reader",
];
const primary = fs.realpathSync;
const open = fs.openSync;
const close = fs.closeSync;
const stat = fs.fstatSync;
const entry = fs.lstatSync;
fs.realpathSync = Object.assign(
	(path, ...args) => (roots.includes(path) ? path : primary(path, ...args)),
	{ native: primary.native },
);
fs.lstatSync = (path, ...args) =>
	roots.some((root) => root === path || root.startsWith(`${path}/`))
		? { uid: 0, isDirectory: () => true, mode: 0o550 }
		: entry(path, ...args);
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
	if (mapped.has(fd)) current.uid = 0;
	return current;
};
fs.closeSync = (fd) => {
	mapped.delete(fd);
	return close(fd);
};
syncBuiltinESMExports();
