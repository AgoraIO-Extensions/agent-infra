import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const manifestPath = fileURLToPath(new URL("../package.json", import.meta.url));
const packageRoot = fileURLToPath(new URL("..", import.meta.url));

describe("image-registry package surface", () => {
	it("keeps the root adapter neutral and packages the deployment subpath", async () => {
		const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
		expect(manifest.exports).toEqual({
			"./deployment": {
				types: "./dist/deployment.d.mts",
				import: "./dist/deployment.mjs",
			},
			".": {
				types: "./dist/index.d.mts",
				import: "./dist/index.mjs",
			},
		});
		expect(manifest.files).toEqual(["dist"]);

		const surface = await import(
			new URL("../dist/index.mjs", import.meta.url).href
		);
		expect(Object.keys(surface).toSorted()).toEqual([
			"createOciImageRegistryAdapterV1",
		]);

		const { stdout } = await run(
			"npm",
			["pack", "--dry-run", "--json", "--ignore-scripts"],
			{ cwd: packageRoot, encoding: "utf8", timeout: 25_000 },
		);
		const [pack] = JSON.parse(stdout);
		const packedFiles = pack.files.map((file: { path: string }) => file.path);
		expect(packedFiles).toEqual(
			expect.arrayContaining([
				"dist/index.d.mts",
				"dist/index.mjs",
				"dist/deployment.d.mts",
				"dist/deployment.mjs",
			]),
		);
		expect(packedFiles.some((path: string) => path.includes("test"))).toBe(
			false,
		);
	}, 30_000);
});
