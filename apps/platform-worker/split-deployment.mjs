import { mkdirSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";

const [deployment, dependencies] = process.argv.slice(2);
const store = join(deployment, "node_modules/.pnpm");
const dependencyStore = join(dependencies, "node_modules/.pnpm");
mkdirSync(dependencyStore, { recursive: true });

for (const entry of readdirSync(store, { withFileTypes: true })) {
	// pnpm deploy names package directories name@version or @scope+name@version.
	// Injected workspace packages use file+ in place of the version.
	const version = entry.name.indexOf("@", 1) + 1;
	if (
		entry.isDirectory() &&
		version > 0 &&
		!entry.name.startsWith("file+", version)
	) {
		renameSync(join(store, entry.name), join(dependencyStore, entry.name));
	}
}
