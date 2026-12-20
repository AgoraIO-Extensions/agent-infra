import assert from "node:assert/strict";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { parseProductionEnvironmentValues } from "./production-evaluation-input.ts";
import { reconcileSingleAgentRelease, singleAgentDatabaseTarget } from "./single-agent-release-deploy.ts";

type Target = {
	root: string;
	namespace: string;
	release: string;
	helmHistoryNamespace: string;
	kubeconfig: string;
};
type Action = {
	phase: "check" | "prepare" | "publish";
	work: string;
	// The ordinary executor's existing validation rechecks the sealed receipt, App and deployment checkout.
	readSelectedRelease: () => unknown;
} | {
	phase: "rollback-check" | "rollback";
	revision: string;
};
type Command = "helm" | "kubectl";
type Transport = (command: Command, args: string[], input?: string) => { status: number | null; stdout: string };
type Result = { status: 0; stdout: "" } | { status: 1; stdout: ""; errorCode: string };

const invalid = "SINGLE_AGENT_RELEASE_INPUT_INVALID";
const databaseUnsupported = "SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED";
const sha40 = /^[a-f0-9]{40}$/u;
const resourceName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const environment = "environments/prod";
const secrets = ".secrets/prod";
const chartPostgresService = "agent-infra-postgres";
const limit = 1024 * 1024;

function field(value: unknown, name: string): unknown {
	return value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, name)
		? (value as Record<string, unknown>)[name] : undefined;
}

function contains(root: string, entry: string) {
	const name = relative(root, entry);
	return name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name);
}

function readProtected(root: string, area: string, name: string) {
	const scope = join(root, area);
	const path = join(scope, name);
	const parent = dirname(path);
	assert(realpathSync(scope) === scope, invalid);
	assert(contains(scope, realpathSync(parent)), invalid);
	const resolved = realpathSync(path);
	assert(contains(scope, resolved), invalid);
	const fd = openSync(resolved, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	try {
		const stat = fstatSync(fd);
		assert(stat.isFile() && stat.size <= limit, invalid);
		const data = Buffer.alloc(stat.size + 1);
		const length = readSync(fd, data, 0, data.length, 0);
		assert(length === stat.size, invalid);
		return new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, length));
	} finally {
		closeSync(fd);
	}
}

function readFixedLane(root: string, target: Target) {
	const lane: unknown = JSON.parse(readProtected(root, environment, "lane.json"));
	const { namespace, release, helmHistoryNamespace } = target;
	assert([namespace, release, helmHistoryNamespace].every(name => typeof name === "string" && resourceName.test(name)) &&
		isAbsolute(target.kubeconfig) && field(lane, "namespace") === namespace && field(lane, "release") === release, invalid);
	const history = field(lane, "helmHistoryNamespace");
	assert((history === undefined ? namespace : history) === helmHistoryNamespace, invalid);
	return lane;
}

function sourceSha(selected: unknown, lane: unknown): string | undefined {
	if (selected !== undefined) {
		const source = field(selected, "source");
		const sha = field(source, "sha");
		const manifests = field(selected, "manifests");
		assert(field(source, "repository") === "AgoraIO-Extensions/agent-infra" &&
			field(source, "previewSlot") === undefined && field(source, "branchSha256") === undefined &&
			typeof sha === "string" && sha40.test(sha) && manifests && typeof manifests === "object" &&
			!Array.isArray(manifests), invalid);
		return sha;
	}
	const source = field(lane, "source");
	if (source === undefined) return undefined;
	const sha = field(source, "sha");
	assert(typeof sha === "string" && sha40.test(sha), invalid);
	return sha;
}

function readDatabase(root: string, namespace: string) {
	try {
		let admin: unknown;
		// These are the two protected environment overlays in Helm's order. The candidate is never read here.
		for (const file of ["values-prod.yaml", "values-generic-chart-prod.yaml"]) {
			const values = parseProductionEnvironmentValues(readProtected(root, "", file));
			if (values && Object.hasOwn(values, "postgres")) {
				const postgres = field(values, "postgres");
				if (!postgres || typeof postgres !== "object" || Array.isArray(postgres) || Object.hasOwn(postgres, "adminUser"))
					admin = field(postgres, "adminUser");
			}
		}
		const url = readProtected(root, secrets, "material/platform-database-url");
		// The material is a native URL with an optional single record terminator.
		const text = url.replace(/\r?\n$/u, "");
		assert(!text.includes("#"), databaseUnsupported);
		return singleAgentDatabaseTarget(namespace, chartPostgresService, text, admin);
	} catch {
		throw new Error(databaseUnsupported);
	}
}

/** Call after verifying the protected checkout and installation. The transport captures output privately. */
export function runProductionSingleAgent(target: Target, action: Action, run: Transport): Result {
	try {
		assert(isAbsolute(target.root), invalid);
		const root = realpathSync(target.root);
		const lane = readFixedLane(root, target);
		if ("work" in action) assert(isAbsolute(action.work) && lstatSync(action.work).isDirectory(), invalid);
		const command = (tool: Command, args: string[], input?: string) => {
			const result = run(tool, ["--kubeconfig", target.kubeconfig, ...args], input);
			if (result.status !== 0 || typeof result.stdout !== "string") throw new Error();
			return result.stdout;
		};
		reconcileSingleAgentRelease({
			namespace: target.namespace,
			release: target.release,
			helmHistoryNamespace: target.helmHistoryNamespace,
			database: () => readDatabase(root, target.namespace),
		}, action.phase, "revision" in action ? action.revision : action.work, {
			readReleaseInput: () => {
				try {
					assert("readSelectedRelease" in action, invalid);
					// Production retired this declaration with its renderer. Do not open it, including on invalid or dangling remnants.
					return { sourceSha: sourceSha(action.readSelectedRelease(), lane), approval: undefined };
				} catch {
					throw new Error(invalid);
				}
			},
			helm: args => command("helm", args),
			kubectl: (args, input) => command("kubectl", args, input),
		});
		return { status: 0, stdout: "" };
	} catch (error) {
		const code = error instanceof Error ? error.message : "";
		return { status: 1, stdout: "", errorCode: /^SINGLE_AGENT_RELEASE_[A-Z_]+$/u.test(code) ? code : invalid };
	}
}
