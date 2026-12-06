import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const mountedConfig = "file:///app/deployment/configuration.mjs";
const storePackage =
	"/app/node_modules/@agent-infra/platform-store/package.json";
const fixtureFs = "test-fixture:publication-reader-fs";
const fixturePromises = "test-fixture:publication-reader-promises";
const mount = process.env.RECOVERY_POD_ROOT;
const fixtureStore = join(mount, "platform-store", "package.json");
const fixtureCatalog = join(mount, "model-catalog.mjs");
const modelCatalog = new URL(
	"../../packages/model-catalog/dist/index.mjs",
	import.meta.url,
).href;

registerHooks({
	resolve(specifier, context, next) {
		if (specifier === mountedConfig)
			return next(
				pathToFileURL(join(mount, "configuration.mjs")).href,
				context,
			);
		if (specifier === "@agent-infra/model-catalog")
			return next(
				existsSync(fixtureCatalog)
					? pathToFileURL(fixtureCatalog).href
					: modelCatalog,
				context,
			);
		if (specifier === "file:///app/dist/deployment.mjs")
			return next(pathToFileURL(join(mount, "deployment.mjs")).href, context);
		if (
			process.env.FORWARD_READER_FIXTURE === "1" &&
			specifier === "node:fs/promises" &&
			context.parentURL?.endsWith("/forward-pod/template-publication.mjs")
		)
			return { url: fixturePromises, shortCircuit: true };
		if (specifier === "node:fs" && context.parentURL?.endsWith("/[eval1]"))
			return { url: fixtureFs, shortCircuit: true };
		return next(specifier, context);
	},
	load(url, context, next) {
		if (url === fixturePromises)
			return {
				format: "module",
				shortCircuit: true,
				source: `import {readFile as read} from "node:fs/promises";
				export function readFile(path, ...options) {
					if(path === "/var/run/agent-infra/template-publication/publications.json") path = ${JSON.stringify(join(mount, "publications.json"))};
					return read(path,...options);
				}`,
			};
		if (url !== fixtureFs) return next(url, context);
		return {
			format: "module",
			shortCircuit: true,
			source: `import { readFileSync as read, realpathSync as realpath } from "node:fs";
				export function readFileSync(path, ...options) {
					if (path === "/app/deployment/configuration.mjs") path = ${JSON.stringify(join(mount, "configuration.mjs"))};
					if (path === "/var/run/agent-infra/template-publication/publications.json") path = ${JSON.stringify(join(mount, "publications.json"))};
					return read(path, ...options);
				}
				export function realpathSync(path) {
					return realpath(path === ${JSON.stringify(storePackage)} ? ${JSON.stringify(fixtureStore)} : path);
				}`,
		};
	},
});
