import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire("/app/package.json");

export function protectPaseoStdioProcess() {
	const status = readFileSync("/proc/self/status", "utf8");
	const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\n");
	if (
		process.platform !== "linux" ||
		!["arm64", "x64"].includes(process.arch) ||
		!/^Uid:\s+1000\s+1000\s+1000\s+1000$/m.test(status) ||
		!/^Gid:\s+1000\s+1000\s+1000\s+1000$/m.test(status) ||
		!/^NoNewPrivs:\s+1$/m.test(status) ||
		!/^Seccomp:\s+2$/m.test(status) ||
		["CapInh", "CapPrm", "CapEff", "CapAmb"].some(
			(name) => !new RegExp(`^${name}:\\s+0+$`, "m").test(status),
		) ||
		!mounts.some((line) => {
			const fields = line.split(" ");
			return fields[4] === "/" && fields[5]?.split(",").includes("ro");
		}) ||
		readFileSync("/proc/self/uid_map", "utf8").trim().replace(/\s+/g, " ") !==
			"0 0 4294967295" ||
		!/^[02]$/.test(readFileSync("/proc/sys/fs/suid_dumpable", "utf8").trim())
	) {
		throw new Error("RUNTIME_PASEO_STDIO_PROCESS_UNPROTECTED");
	}
	const koffi: typeof import("koffi") = require("koffi");
	const libc = koffi.load("libc.so.6");
	try {
		const prctl = libc.func(
			"int prctl(int option, unsigned long value, unsigned long, unsigned long, unsigned long)",
		);
		if (
			prctl(4, 0, 0, 0, 0) !== 0 ||
			prctl(3, 0, 0, 0, 0) !== 0 ||
			statSync("/proc/self/fd").uid !== 0
		) {
			throw new Error("RUNTIME_PASEO_STDIO_PROCESS_UNPROTECTED");
		}
	} finally {
		libc.unload();
	}
}
