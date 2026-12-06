import { defineConfig } from "tsdown";

export default defineConfig({
	entry: [
		"./src/index.ts",
		"./src/pi-policy.ts",
		"./src/pi-paseo-browser-policy.ts",
		"./src/pi-skill-read.ts",
		"./src/opencode-workspace-read-plugin.ts",
		"./src/native-shell.ts",
		"./src/workspace-checkpoint.ts",
	],
	format: "esm",
	outDir: "./dist",
	clean: true,
	dts: {
		compilerOptions: { stripInternal: true },
	},
});
