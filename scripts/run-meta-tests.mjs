import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

export const metaTestGroups = [
	{
		name: "javascript",
		files: [
			...readdirSync(join(root, ".github/scripts"))
				.filter((file) => file.endsWith(".test.mjs"))
				.sort()
				.map((file) => join(".github/scripts", file)),
			...readdirSync(join(root, "tests"))
				.filter((file) => file.endsWith(".test.mjs"))
				.sort()
				.map((file) => join("tests", file)),
		],
	},
	{
		name: "typescript",
		files: [
			...readdirSync(join(root, "tests"))
				.filter((file) => file.startsWith("ack-") && file.endsWith(".test.ts"))
				.sort()
				.map((file) => join("tests", file)),
			"tests/local-real-e2e/browser-acceptance-test-site.test.ts",
		],
	},
];

function shardSpec(args) {
	const index = args.indexOf("--test-shard");
	const value =
		index >= 0
			? args[index + 1]
			: args.find((arg) => arg.startsWith("--test-shard="))?.slice(13);
	if (!value) return null;
	const match = /^(\d+)\/(\d+)$/u.exec(value);
	if (!match || Number(match[1]) < 1 || Number(match[1]) > Number(match[2]))
		throw new Error(`Invalid --test-shard value: ${value}`);
	return { index: Number(match[1]), total: Number(match[2]), value };
}

export function filesForShard(files, shard) {
	if (!shard) return files;
	return files.filter(
		(_, position) => position % shard.total === shard.index - 1,
	);
}

export function normalizeMetaArgs(args) {
	return args[0] === "--" ? args.slice(1) : args;
}

export function metaCommands(args = []) {
	const normalizedArgs = normalizeMetaArgs(args);
	return metaTestGroups.map((group) => ({
		name: group.name,
		command: process.execPath,
		args: [
			...(group.name === "typescript" ? ["--experimental-strip-types"] : []),
			"--test",
			...normalizedArgs,
			...group.files,
		],
	}));
}

export function listMetaFiles(args) {
	const normalizedArgs = normalizeMetaArgs(args);
	const shard = shardSpec(normalizedArgs);
	return Object.fromEntries(
		metaTestGroups.map((group) => [
			group.name,
			filesForShard(group.files, shard),
		]),
	);
}

function run(command) {
	return new Promise((resolve, reject) => {
		const child = spawn(command.command, command.args, {
			cwd: root,
			stdio: "inherit",
		});
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			if (code === 0) resolve();
			else
				reject(
					new Error(`${command.name} meta tests exited with ${code ?? signal}`),
				);
		});
	});
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	const normalizedArgs = normalizeMetaArgs(args);
	if (normalizedArgs.includes("--list-meta-files")) {
		console.log(JSON.stringify(listMetaFiles(args), null, 2));
	} else {
		for (const command of metaCommands(args)) await run(command);
	}
}
