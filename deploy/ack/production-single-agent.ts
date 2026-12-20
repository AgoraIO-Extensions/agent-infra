import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parseProductionEnvironmentValues } from "./production-evaluation-input.ts";
import { field, readProtected, readRegular } from "./single-agent-input.ts";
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

function readFixedLane(root: string, target: Target) {
	const lane: unknown = JSON.parse(readProtected(root, environment, "lane.json").text);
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
		const layers = ["values-prod.yaml", "values-generic-chart-prod.yaml"].map(file => readRegular(join(root, file)));
		for (const layer of layers) {
			const values = parseProductionEnvironmentValues(layer.text);
			if (values && Object.hasOwn(values, "postgres")) {
				const postgres = field(values, "postgres");
				if (!postgres || typeof postgres !== "object" || Array.isArray(postgres) || Object.hasOwn(postgres, "adminUser"))
					admin = field(postgres, "adminUser");
			}
		}
		const url = readProtected(root, secrets, "material/platform-database-url");
		// The material is a native URL with an optional single record terminator.
		const text = url.text.replace(/\r?\n$/u, "");
		assert(!text.includes("#"), databaseUnsupported);
		const target = singleAgentDatabaseTarget(namespace, chartPostgresService, text, admin);
		const confirm = () => {
			layers.forEach(layer => layer.confirm());
			url.confirm();
		};
		confirm();
		return { target, confirm };
	} catch {
		throw new Error(databaseUnsupported);
	}
}

/** Call after verifying the protected checkout and installation. The transport captures output privately. */
export function runProductionSingleAgent(target: Target, action: Action, run: Transport): Result {
	let database: ReturnType<typeof readDatabase> | undefined;
	let databaseInputsChanged = false;
	const confirmDatabase = () => {
		try { database?.confirm(); }
		catch {
			databaseInputsChanged = true;
			throw new Error(databaseUnsupported);
		}
	};
	try {
		assert(isAbsolute(target.root), invalid);
		const root = realpathSync(target.root);
		const lane = readFixedLane(root, target);
		if ("work" in action) assert(isAbsolute(action.work) && lstatSync(action.work).isDirectory(), invalid);
		const command = (tool: Command, args: string[], input?: string) => {
			if (tool === "kubectl") confirmDatabase();
			let result: ReturnType<Transport>;
			try { result = run(tool, ["--kubeconfig", target.kubeconfig, ...args], input); }
			finally { if (tool === "kubectl") confirmDatabase(); }
			if (result.status !== 0 || typeof result.stdout !== "string") throw new Error();
			return result.stdout;
		};
		reconcileSingleAgentRelease({
			namespace: target.namespace,
			release: target.release,
			helmHistoryNamespace: target.helmHistoryNamespace,
			database: () => (database = readDatabase(root, target.namespace)).target,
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
		confirmDatabase();
		return { status: 0, stdout: "" };
	} catch (error) {
		// Preserve local input failures across the core's transport error handling.
		const code = databaseInputsChanged ? databaseUnsupported : error instanceof Error ? error.message : "";
		return { status: 1, stdout: "", errorCode: /^SINGLE_AGENT_RELEASE_[A-Z_]+$/u.test(code) ? code : invalid };
	}
}
