import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const firstFile = "chr-00000000-0000-4000-8000-000000000001.jws";
const secondFile = "chr-00000000-0000-4000-8000-000000000002.jws";
const firstReceipt = "e30.e30.YQ";
const secondReceipt = "e30.e30.Yg";
const digest =
	"94fd9dec72d607664ef15a3950932ba09168ea4c314967c95c53c03c892efeec";
const generationName = "..2026_12_04_17_00_00.123456";
const entrypoint = fileURLToPath(
	new URL(
		"./connection-historical-revocation-bundle-entry.ts",
		import.meta.url,
	),
);

let directory: string;
let projection: string;
let generation: string;
let output: string;

beforeEach(() => {
	directory = mkdtempSync(join(realpathSync(tmpdir()), "history-bundle-"));
	projection = join(directory, "projection");
	generation = join(projection, generationName);
	output = join(directory, "output");
	mkdirSync(generation, { recursive: true });
	mkdirSync(output);
	symlinkSync(generationName, join(projection, "..data"));
	addFile(secondFile, secondReceipt);
	addFile(firstFile, firstReceipt);
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

function addFile(name: string, value: string | Buffer) {
	writeFileSync(join(generation, name), value);
	symlinkSync(`..data/${name}`, join(projection, name));
}

function run(...args: string[]) {
	return spawnSync(process.execPath, [entrypoint, ...args], {
		encoding: "utf8",
		timeout: 3000,
	});
}

it("materializes the complete projected bundle as ordinary files", () => {
	expect(run("digest", generation).stdout.trim()).toBe(digest);
	const result = run("materialize", projection, output, digest);
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toBe("");
	for (const [name, receipt] of [
		[firstFile, firstReceipt],
		[secondFile, secondReceipt],
	] as const) {
		const file = join(output, "history", name);
		expect(lstatSync(file).isFile()).toBe(true);
		expect(readFileSync(file)).toEqual(Buffer.from(receipt));
	}
});

function expectRejected(expectedDigest = digest) {
	const result = run("materialize", projection, output, expectedDigest);
	expect(result.status).toBe(1);
	expect(result.stderr).toBe("Historical receipt bundle operation failed\n");
	expect(result.stdout).toBe("");
	expect(existsSync(join(output, "history"))).toBe(false);
}

it.each([
	"invalid-name.jws",
	"chr-00000000-0000-1000-8000-000000000003.jws",
	"chr-00000000-0000-4000-0000-000000000003.jws",
])("rejects the invalid projected name %s", (name) => {
	addFile(name, firstReceipt);
	expectRejected();
});

it.each([
	" e30.e30.YQ",
	"e30.e30.YQ\n",
	"e30.e30.YQ\r",
	"e30.e30.YQ=",
	"e30.e30.YR",
	"e30..YQ",
	"e30.e30.é",
	Buffer.from([0xef, 0xbb, 0xbf]),
	`${"A".repeat(8192)}.e30.YQ`,
])("rejects malformed or oversized input (%#)", (content) => {
	writeFileSync(join(generation, firstFile), content);
	expectRejected();
});

it("rejects aggregate overflow even when every receipt fits its per-file limit", () => {
	for (let index = 3; index <= 131; index++) {
		addFile(
			`chr-00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}.jws`,
			`${"A".repeat(8184)}.e30.YQ`,
		);
	}
	expectRejected();
});

it("rejects relative and absolute snapshot escapes and a symlinked snapshot", () => {
	rmSync(join(projection, "..data"));
	for (const destination of [`../${generationName}`, generation]) {
		symlinkSync(destination, join(projection, "..data"));
		expectRejected();
		rmSync(join(projection, "..data"));
	}
	const hiddenLink = "..2026_12_04_17_00_01.54321";
	symlinkSync(generation, join(projection, hiddenLink));
	symlinkSync(hiddenLink, join(projection, "..data"));
	expectRejected();
});

it("rejects a link escaping the snapshot and nonregular receipt entries", () => {
	const file = join(generation, firstFile);
	rmSync(file);
	const sibling = join(directory, firstFile);
	writeFileSync(sibling, firstReceipt);
	symlinkSync(sibling, file);
	expectRejected();
	rmSync(file);
	mkdirSync(file);
	expectRejected();
});

it("rejects missing, additional, and modified valid receipts", () => {
	rmSync(join(generation, firstFile));
	expectRejected();
	writeFileSync(join(generation, firstFile), secondReceipt);
	expectRejected();
	writeFileSync(join(generation, firstFile), firstReceipt);
	addFile("chr-00000000-0000-4000-8000-000000000003.jws", secondReceipt);
	expectRejected();
});

function runWithFilesystemFault(fault: string) {
	const preload = `
		import fs from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		${fault}
		syncBuiltinESMExports();
	`;
	return spawnSync(
		process.execPath,
		[
			"--import",
			`data:text/javascript,${encodeURIComponent(preload)}`,
			entrypoint,
			"materialize",
			projection,
			output,
			digest,
		],
		{ encoding: "utf8", timeout: 3000 },
	);
}

it("does not publish or expose an interrupted read and can retry", () => {
	const result = runWithFilesystemFault(`
		const open = fs.openSync;
		const read = fs.readSync;
		let receipt;
		fs.openSync = (path, ...args) => {
			const fd = open(path, ...args);
			if (typeof path === "string" && path.endsWith(".jws")) receipt = fd;
			return fd;
		};
		fs.readSync = (fd, ...args) => {
			if (fd === receipt) throw new Error("sensitive synthetic receipt");
			return read(fd, ...args);
		};
	`);
	expect(result.status).toBe(1);
	expect(result.stdout).toBe("");
	expect(result.stderr).toBe("Historical receipt bundle operation failed\n");
	expect(readdirSync(output)).toEqual([]);
	expect(run("materialize", projection, output, digest).status).toBe(0);
});

it("recovers an interrupted write and refuses to replace different published content", () => {
	const result = runWithFilesystemFault(`
		const write = fs.writeFileSync;
		fs.writeFileSync = (...args) => {
			write(...args);
			process.kill(process.pid, "SIGKILL");
		};
	`);
	expect(result.signal).toBe("SIGKILL");
	expect(existsSync(join(output, "history"))).toBe(false);
	expect(run("materialize", projection, output, digest).status).toBe(0);
	expect(run("materialize", projection, output, digest).status).toBe(0);
	expect(readdirSync(output)).toEqual(["history"]);

	writeFileSync(join(generation, firstFile), secondReceipt);
	const different = run("digest", generation).stdout.trim();
	expect(different).toMatch(/^[a-f0-9]{64}$/u);
	expect(run("materialize", projection, output, different).status).toBe(1);
	expect(readFileSync(join(output, "history", firstFile), "utf8")).toBe(
		firstReceipt,
	);
});
