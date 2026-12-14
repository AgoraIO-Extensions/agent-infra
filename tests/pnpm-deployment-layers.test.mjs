import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmod,
	cp,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const splitDeployment = fileURLToPath(
	new URL("../scripts/split-pnpm-deployment.mjs", import.meta.url),
);
const store = "node_modules/.pnpm";

async function fixture(
	root,
	{ app = "one", workspace = "one", lock = "one", version = "1.0.0" } = {},
) {
	const tool = `helper@${version}/node_modules/helper/bin.js`;
	const codec = `@vendor+codec@2.0.0_helper@${version}/node_modules`;
	const local = "@agent-infra+fixture@file++++app+packages+fixture";
	const files = {
		"dist/index.mjs": `import '@agent-infra/fixture'; // app ${app}\n`,
		"package.json": '{"type":"module"}',
		"node_modules/.bin/helper":
			'#!/bin/sh\nexec node "$(dirname "$0")/../helper/bin.js" "$@"',
		[`${store}/lock.yaml`]: `lock: ${lock}\n`,
		[`${store}/${tool}`]: `// helper ${version}\n`,
		[`${store}/${codec}/@vendor/codec/index.js`]: "require('helper');",
		[`${store}/${local}/node_modules/@agent-infra/fixture/dist/index.mjs`]: `// workspace ${workspace}\n`,
	};
	for (const [name, contents] of Object.entries(files)) {
		const path = join(root, name);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, contents);
	}
	await chmod(join(root, store, tool), 0o755);
	await chmod(join(root, store, codec, "@vendor/codec"), 0o750);
	await chmod(join(root, "node_modules/.bin/helper"), 0o755);
	const links = {
		[`${store}/${codec}/helper`]: `../../helper@${version}/node_modules/helper`,
		[`${store}/node_modules/helper`]: `../helper@${version}/node_modules/helper`,
		"node_modules/helper": `.pnpm/helper@${version}/node_modules/helper`,
		"node_modules/@agent-infra/fixture": `../.pnpm/${local}/node_modules/@agent-infra/fixture`,
	};
	for (const [name, target] of Object.entries(links)) {
		const path = join(root, name);
		await mkdir(dirname(path), { recursive: true });
		await symlink(target, path);
	}
}

async function tree(root, directory = "") {
	const entries = {};
	for (const name of (await readdir(join(root, directory))).sort()) {
		const path = join(directory, name);
		const absolute = join(root, path);
		const info = await lstat(absolute);
		const mode = info.mode & 0o777;
		if (info.isDirectory()) {
			entries[path] = { mode, type: "directory" };
			Object.assign(entries, await tree(root, path));
		} else if (info.isSymbolicLink()) {
			entries[path] = { mode, target: await readlink(absolute) };
		} else {
			entries[path] = { mode, contents: await readFile(absolute, "utf8") };
		}
	}
	return entries;
}

test("pnpm dependency layer is insensitive to workspace and deployment metadata changes", async (t) => {
	const temp = await mkdtemp(join(tmpdir(), "pnpm-deployment-layers-"));
	t.after(() => rm(temp, { recursive: true, force: true }));

	async function split(name, options) {
		const app = join(temp, name, "app");
		const dependencies = join(temp, name, "dependencies");
		const combined = join(temp, name, "combined");
		await fixture(app, options);
		const original = await tree(app);
		execFileSync(process.execPath, [splitDeployment, app, dependencies]);

		const dependencyTree = await tree(dependencies);
		const appTree = await tree(app);
		for (const [path, entry] of Object.entries(dependencyTree)) {
			if (entry.type !== "directory") {
				assert.equal(appTree[path], undefined, `duplicate layer entry ${path}`);
			}
		}
		const copyOptions = { recursive: true, verbatimSymlinks: true };
		await cp(dependencies, combined, copyOptions);
		await cp(app, combined, copyOptions);
		assert.deepEqual(await tree(combined), original, name);
		return dependencyTree;
	}

	const baseline = await split("baseline");
	assert.deepEqual(
		Object.keys(baseline).filter((path) => dirname(path) === store),
		[`${store}/@vendor+codec@2.0.0_helper@1.0.0`, `${store}/helper@1.0.0`],
	);
	assert.deepEqual(
		baseline[`${store}/helper@1.0.0/node_modules/helper/bin.js`],
		{
			mode: 0o755,
			contents: "// helper 1.0.0\n",
		},
	);
	assert.equal(
		baseline[
			`${store}/@vendor+codec@2.0.0_helper@1.0.0/node_modules/@vendor/codec`
		].mode,
		0o750,
	);
	assert.equal(
		baseline[`${store}/@vendor+codec@2.0.0_helper@1.0.0/node_modules/helper`]
			.target,
		"../../helper@1.0.0/node_modules/helper",
	);
	assert.deepEqual(
		await split("application artifact", { app: "two" }),
		baseline,
	);
	assert.deepEqual(await split("workspace", { workspace: "two" }), baseline);
	assert.deepEqual(await split("metadata", { lock: "two" }), baseline);
	const updated = await split("dependency", { version: "1.1.0" });
	assert.equal(
		updated[`${store}/helper@1.1.0/node_modules/helper/bin.js`].contents,
		"// helper 1.1.0\n",
	);
	assert.equal(updated[`${store}/helper@1.0.0`], undefined);
});
