import { defineConfig } from "tsdown";

export default defineConfig({
	entry: {
		index: "./src/index.ts",
		deployment: "./src/deployment-entry.ts",
		"connection-historical-revocation-bundle":
			"./src/connection-historical-revocation-bundle-entry.ts",
		"connection-historical-revocation-file":
			"./src/connection-historical-revocation-file.ts",
	},
	format: "esm",
	outDir: "./dist",
	clean: true,
});
