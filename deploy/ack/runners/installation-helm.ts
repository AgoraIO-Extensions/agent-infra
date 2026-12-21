import assert from "node:assert/strict";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { imageByDigest, scaleSetOciDigest, scaleSetOptions } from "./scale-set-contract.ts";

const invalid = "RUNNER_INSTALL_HELM_COMMAND_INVALID";
const changed = "RUNNER_INSTALL_HELM_SOURCE_CHANGED";
const interrupted = "RUNNER_INSTALL_HELM_INTERRUPTED";
const failed = "RUNNER_INSTALL_HELM_COMMAND_FAILED";
const production = "agent-infra";
const history = "agent-infra-helm-history";
const runners = "agent-infra-runners";
const version = /^v?\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9._+-]+)?$/u;
const repository = /^oci:\/\/[a-z0-9.-]+(?::[1-9][0-9]*)?(?:\/[a-z0-9._-]+)+$/u;
const controllerDigest = "sha256:c2497a6dedaaa723322abfe9ea2f5a81b9b8fbb90b38e45d7835b6c7629a3aae";
const upgrades = ["--atomic", "--wait", "--timeout", "5m", "--history-max", "5"];

type CacheSelection = { action: "production-caches"; historyNamespace: typeof production | typeof history };
type SecretSelection = {
	action: "production-secrets";
	deploymentRoot: string;
	/** Returns the staged chart from this action's protected rendering source. */
	selectedChart(): string;
};
type CiSelection = { action: "ci-runners"; chartRepository: string; ciValues: string };
type ArcSelection = Omit<CiSelection, "action"> & {
	action: "apply";
	deployRunnerImage: string;
	controllerValues: string;
	runnerValues: string;
};
export type ProductionSelection = CacheSelection | SecretSelection;
export type ArcInstallationSelection = CiSelection | ArcSelection;
type Selection = ProductionSelection | ArcInstallationSelection;
type Result = { status: number; stdout: string; stderr: string };
type BoundHelm = {
	/** The private process operation already fixes kubeconfig, context, endpoint, secret driver and cancellation. */
	runHelm(args: string[], stdin?: string, requireUnchanged?: () => void): Promise<Result>;
	requireUnchanged(): void;
	signal: AbortSignal;
};
export type ProductionHelm = (args: string[], options: { HELM_DRIVER: "secret" }, stdin?: string) => Promise<Result>;
export type ArcHelm = (args: string[], stdin?: string) => Promise<Result>;
type Command = { verify?(): void; complete?(): void };

const same = (actual: readonly string[], expected: readonly string[]) => isDeepStrictEqual(actual, expected);
const revision = (value?: string) => typeof value === "string" && /^[1-9][0-9]*$/u.test(value) && Number.isSafeInteger(Number(value));

function productionCommand(selected: ProductionSelection, args: string[], stdin?: string) {
	if (selected.action === "production-caches") {
		const { historyNamespace } = selected;
		assert(historyNamespace === production || historyNamespace === history);
		assert(stdin === undefined && (
			same(args, ["-n", historyNamespace, "history", production, "--max", "256", "-o", "json"]) ||
			(revision(args[6]) && same(args, ["-n", historyNamespace, "get", "manifest", production, "--revision", args[6]!]))
		));
		return {};
	}
	if (args[0] === "template") {
		const chart = selected.selectedChart();
		const root = selected.deploymentRoot;
		assert(isAbsolute(chart) && realpathSync(chart) === chart && lstatSync(chart).isDirectory());
		assert(isAbsolute(root) && realpathSync(root) === root && version.test(args[6] ?? ""));
		assert(same(args, ["template", production, chart, "-n", history, "--kube-version", args[6]!,
			"-f", join(root, "values-prod.yaml"), "-f", join(root, "values-generic-chart-prod.yaml"),
			"-f", "-", "--set-string", "workloadNamespace=" + production]));
		assert(typeof stdin === "string");
		const values: unknown = JSON.parse(stdin);
		assert(values && typeof values === "object" && !Array.isArray(values));
		const identify = (path: string) => {
			const { dev, ino, mode } = lstatSync(path);
			return [dev, ino, mode];
		};
		const identity = identify(chart);
		return { verify() {
			assert(selected.selectedChart() === chart && realpathSync(chart) === chart &&
				isDeepStrictEqual(identify(chart), identity));
		} };
	}
	assert(stdin === undefined && (
		same(args, ["list", "--all", "-n", history, "--filter", "^agent-infra$", "-o", "json"]) ||
		(revision(args[5]) && same(args, ["history", production, "-n", history, "--max", args[5]!, "-o", "json"])) ||
		(revision(args[6]) && (same(args, ["get", "manifest", production, "-n", history, "--revision", args[6]!]) ||
			same(args, ["get", "values", production, "-n", history, "--revision", args[6]!, "-o", "json"])))
	));
	return {};
}

function privateDirectory(path: string) {
	const info = lstatSync(path);
	assert(info.isDirectory() && !(info.mode & 0o077) && info.uid === process.getuid?.());
	return [info.dev, info.ino, info.mode];
}

function archivedFile(path: string) {
	const stat = lstatSync(path, { bigint: true });
	assert(realpathSync(path) === path && stat.isFile());
	return [stat.dev, stat.ino, stat.mode, stat.size, stat.ctimeNs, stat.mtimeNs];
}

function arcProtocol(selected: CiSelection | ArcSelection) {
	const temp = resolve(tmpdir());
	const realTemp = realpathSync(temp);
	const steps = selected.action === "apply"
		? ["scale-set", "controller", "arc", "agent-infra-deploy", "agent-infra-mirror", "ci-template", "ack-eci"]
		: ["scale-set", "ci-template", "ack-eci"];
	let next = 0;
	let work: string | undefined;
	let workIdentity: ReturnType<typeof privateDirectory>;
	type Archive = { requested: string; canonical: string; identity: ReturnType<typeof archivedFile> };
	const archives = new Map<"scale-set" | "controller", Archive>();
	const requireUnchanged = () => {
		assert(resolve(tmpdir()) === temp && realpathSync(temp) === realTemp);
		if (work) assert(isDeepStrictEqual(privateDirectory(work), workIdentity));
		for (const archive of archives.values())
			assert(isDeepStrictEqual(archivedFile(archive.canonical), archive.identity));
	};
	const finish = (step: string, save?: () => void, verify?: () => void): Command => {
		assert(steps[next] === step);
		return { verify, complete() {
			save?.();
			next += 1;
		} };
	};

	function validate(args: string[], stdin?: string): Command {
		if (args[0] === "pull") {
			assert(repository.test(selected.chartRepository) && stdin === undefined);
			const scale = selected.chartRepository + "/gha-runner-scale-set@" + scaleSetOciDigest;
			const controller = selected.chartRepository + "/gha-runner-scale-set-controller@" + controllerDigest;
			assert(args[1] === scale || (selected.action === "apply" && args[1] === controller && archives.has("scale-set")));
			const name = args[1] === scale ? "scale-set" : "controller";
			const directory = args[3] ?? "";
			assert(!archives.has(name) && isAbsolute(directory) && resolve(directory) === directory &&
				same(args, ["pull", args[1], "-d", directory]) && basename(directory) === name);
			const parent = dirname(directory);
			assert(dirname(parent) === temp && /^agent-infra-runners-[A-Za-z0-9]+$/u.test(basename(parent)) &&
				(work === undefined || work === parent));
			const canonical = join(realTemp, basename(parent), name);
			assert(realpathSync(directory) === canonical && readdirSync(directory).length === 0);
			const identity = privateDirectory(directory);
			work = parent;
			workIdentity = privateDirectory(parent);
			const verify = () =>
				assert(realpathSync(directory) === canonical && isDeepStrictEqual(privateDirectory(directory), identity));
			return finish(name, () => {
				const found = readdirSync(directory).filter(path => path.endsWith(".tgz"));
				assert(found.length === 1);
				const requested = join(directory, found[0]!);
				const physical = join(canonical, found[0]!);
				archives.set(name, { requested, canonical: physical, identity: archivedFile(physical) });
			}, verify);
		}
		const scale = archives.get("scale-set")?.requested;
		assert(scale !== undefined && typeof stdin === "string");
		if (same(args, ["template", "ack-eci", scale, "-n", runners, "-f", "-", ...scaleSetOptions("ci", "ack-eci", undefined, true)])) {
			assert(stdin === selected.ciValues);
			return finish("ci-template");
		}
		const upgrade = (name: string, archive: string, namespace: string, flags: string[], values: string, create = false) =>
			stdin === values && same(args, ["upgrade", "--install", name, archive, "-n", namespace,
				...(create ? ["--create-namespace"] : []), "-f", "-", ...flags, ...upgrades]);
		if (upgrade("ack-eci", scale, runners, [], selected.ciValues)) return finish("ack-eci");
		assert(selected.action === "apply");
		const controller = archives.get("controller")?.requested;
		if (controller && upgrade("arc", controller, "arc-systems", [], selected.controllerValues, true)) return finish("arc");
		if (imageByDigest.test(selected.deployRunnerImage) && upgrade("agent-infra-deploy", scale, runners,
			scaleSetOptions("deploy", "agent-infra-deploy", selected.deployRunnerImage), selected.runnerValues))
			return finish("agent-infra-deploy");
		assert(upgrade("agent-infra-mirror", scale, runners,
			scaleSetOptions("mirror", "agent-infra-mirror"), selected.runnerValues));
		return finish("agent-infra-mirror");
	}

	return { validate, requireUnchanged };
}

/** Scope the already bound Helm process to a single approved installation action. */
export function installationHelm(selection: ProductionSelection, io: BoundHelm): ProductionHelm;
export function installationHelm(selection: CiSelection | ArcSelection, io: BoundHelm): ArcHelm;
export function installationHelm(selection: Selection, io: BoundHelm): ProductionHelm | ArcHelm {
	const selected = { ...selection };
	const arc = selected.action === "apply" || selected.action === "ci-runners" ? arcProtocol(selected) : undefined;
	let stop: string | undefined;
	let inFlight = false;
	const requireCurrent = (verifyCommand?: () => void) => {
		if (io.signal.aborted) throw new Error(interrupted);
		if (stop) throw new Error(stop);
		try {
			io.requireUnchanged();
			arc?.requireUnchanged();
			verifyCommand?.();
		} catch {
			stop = changed;
			throw new Error(changed);
		}
		if (io.signal.aborted) throw new Error(interrupted);
	};
	async function execute(argv: string[], validate: (args: string[]) => Command, stdin?: string) {
		assert(!inFlight, invalid);
		const args = [...argv];
		inFlight = true;
		try {
			await setImmediate();
			requireCurrent();
			let command: Command;
			try { command = validate(args); } catch { throw new Error(invalid); }
			const verifyCommand = () => requireCurrent(command.verify);
			let result: Result | undefined;
			try { result = await io.runHelm(args, stdin, verifyCommand); } catch { /* Private process diagnostics stay in memory. */ }
			await setImmediate();
			verifyCommand();
			if (!result || !Number.isInteger(result.status) || typeof result.stdout !== "string") {
				stop = failed;
				throw new Error(failed);
			}
			if (result.status !== 0) {
				stop = failed;
				return { status: result.status, stdout: "", stderr: "" };
			}
			try { command.complete?.(); } catch {
				stop = changed;
				throw new Error(changed);
			}
			return { status: 0, stdout: result.stdout, stderr: "" };
		} finally {
			inFlight = false;
		}
	}
	if (selected.action === "production-caches" || selected.action === "production-secrets") {
		return (args, options, stdin) => {
			const driver = { ...options };
			return execute(args, command => {
				assert(isDeepStrictEqual(driver, { HELM_DRIVER: "secret" }));
				return productionCommand(selected, command, stdin);
			}, stdin);
		};
	}
	assert(arc, invalid);
	return (args: string[], stdin?: string) => execute(args, command => arc.validate(command, stdin), stdin);
}
