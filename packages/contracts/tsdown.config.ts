import { defineConfig } from "tsdown";

export default defineConfig({
	entry: [
		"./src/index.ts",
		"./src/enterprise-directory.ts",
		"./src/files.ts",
		"./src/connection-consumer-profile.ts",
		"./src/platform-auth.ts",
		"./src/connection-consumer-profile.ts",
		"./src/pilot/index.ts",
		"./src/runtime/index.ts",
		"./src/runtime/oauth-installation-node.ts",
		"./src/runtime/connection-install-node.ts",
		"./src/runtime/p3-preflight-v1.ts",
		"./src/workload/index.ts",
	],
	format: "esm",
	outDir: "./dist",
	clean: true,
	dts: true,
});
