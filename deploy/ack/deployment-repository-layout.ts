import { type Dirent, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

const appDirectory = "agent-infra";
const slot = "(?:prod|p[1-5])";
const environment = new RegExp(`^${slot}$`, "u");
const directorySource = new RegExp(`^agent-infra/environments/${slot}/directory-source/`, "u");
const appConfigurationModule = new RegExp(
	`^agent-infra/\\.secrets/${slot}/config/(?:api|worker)/[^/]+\\.[cm]?[jt]s$`,
	"u",
);
const scriptExtension = /\.(?:sh|bash|zsh|ksh|fish|[cm]?[jt]s|py|rb|pl|lua|ps1)$/iu;
const environments = new Set(["agent-infra/environments", "agent-infra/.secrets"]);

/** Classifies file paths beneath agent-infra from either checkout or Git metadata. */
export function deploymentScriptOutsideAdapters(path: string, executable: () => boolean): boolean {
	return !directorySource.test(path) && !appConfigurationModule.test(path) &&
		(executable() || scriptExtension.test(path));
}

/** Returns receipt paths without reading file contents or following symbolic links. */
export function deploymentRepositoryLayout(root: string): string[] {
	const outside: string[] = [];
	const entries = (path: string): Dirent[] => {
		try {
			return readdirSync(join(root, path), { withFileTypes: true });
		} catch {
			outside.push(`${path} (unreadable)`);
			return [];
		}
	};

	const visit = (parent: string) => {
		for (const entry of entries(parent)) {
			const path = `${parent}/${entry.name}`;
			const directory = entry.isDirectory();
			const misplaced =
				entry.isSymbolicLink() ||
				(environments.has(path) && !directory) ||
				(environments.has(parent) && !(directory && environment.test(entry.name)));
			if (misplaced) outside.push(path);
			if (directory) {
				if (!misplaced && entry.name === "templates") outside.push(`${path}/`);
				visit(path);
			} else if (!misplaced && entry.isFile()) {
				try {
					if (deploymentScriptOutsideAdapters(path, () => (lstatSync(join(root, path)).mode & 0o111) !== 0))
						outside.push(path);
				} catch {
					outside.push(`${path} (unreadable)`);
				}
			}
		}
	};

	try {
		if (!lstatSync(root).isDirectory()) return [". (unreadable)"];
	} catch {
		return [". (unreadable)"];
	}
	for (const entry of entries(".")) {
		if (entry.name === appDirectory && entry.isDirectory()) visit(appDirectory);
		else if (entry.name.startsWith(appDirectory)) {
			outside.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
		}
	}
	return outside.sort();
}
