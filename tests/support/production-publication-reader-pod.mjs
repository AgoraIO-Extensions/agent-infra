import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const mountedConfig = "file:///app/deployment/configuration.mjs";
const storePackage =
	"/app/node_modules/@agent-infra/platform-store/package.json";
const fixtureFs = "test-fixture:publication-reader-fs";
const fixtureStore = join(
	process.env.RECOVERY_POD_ROOT,
	"platform-store",
	"package.json",
);
const modelCatalog = new URL(
	"../../packages/model-catalog/dist/index.mjs",
	import.meta.url,
).href;

registerHooks({
	resolve(specifier, context, next) {
		if (specifier === mountedConfig)
			return next(
				pathToFileURL(join(process.env.RECOVERY_POD_ROOT, "configuration.mjs"))
					.href,
				context,
			);
		if (specifier === "@agent-infra/model-catalog")
			return next(modelCatalog, context);
		if (specifier === "node:fs" && context.parentURL?.endsWith("/[eval1]"))
			return { url: fixtureFs, shortCircuit: true };
		return next(specifier, context);
	},
	load(url, context, next) {
		if (url !== fixtureFs) return next(url, context);
		return {
			format: "module",
			shortCircuit: true,
			source: `import { realpathSync as realpath } from "node:fs";
				export { readFileSync } from "node:fs";
				export function realpathSync(path) {
					return realpath(path === ${JSON.stringify(storePackage)} ? ${JSON.stringify(fixtureStore)} : path);
				}`,
		};
	},
});
