import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

const appDeclaration = "agent-infra.agora.io/production-values-renderer";
const consumerDeclaration = "# agent-infra-production-values-contract:";

function field(value: unknown, key: string): unknown {
	return value && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/** The selected chart declares the protocol in its top-level Chart.yaml annotations. */
export function selectProductionValuesProtocol(chart: string, parseChart: (chart: string) => unknown,
	readConsumer: () => string): "1" | undefined {
	// Historical charts can select their original route before the executor has loaded YAML.
	const literal = chart.includes(appDeclaration);
	// A double-quoted key can encode any character through YAML escapes.
	if (!literal && !chart.includes("\\")) return;
	const invalid = () => new Error("DEPLOY_PRODUCTION_RENDER_CONTRACT_INVALID");
	let annotation: unknown;
	try { annotation = field(field(parseChart(chart), "annotations"), appDeclaration); } catch { throw invalid(); }
	if (annotation === undefined && !literal) return;
	if (annotation !== "1") throw invalid();

	const unsupported = () => new Error("DEPLOY_PRODUCTION_RENDER_CONTRACT_UNSUPPORTED");
	let consumer: string;
	try { consumer = readConsumer(); } catch { throw unsupported(); }
	const header = consumer.match(/^(?:[\t ]*#[^\r\n]*\r?\n|[\t ]*\r?\n)*/u)?.[0] ?? "";
	const declarations = consumer.split(consumerDeclaration).length - 1;
	if (declarations !== 1 || !header.split(/\r?\n/u).includes(consumerDeclaration + " 1 verified-copy")) throw unsupported();
	return "1";
}

export function productionValuesMode(args: readonly string[]): "pending" | "selective" | undefined {
	switch (args[0]) {
		case "preflight-manifest":
		case "preflight":
		case "preflight-retained":
			return "pending";
		case "gate":
			return args.includes("--preflight-pending") ? "pending" : "selective";
		case "diff":
		case "deploy":
			return "selective";
	}
}
const changed = "DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED";

function plainDirectory(path: string) {
	if (!isAbsolute(path) || !lstatSync(path).isDirectory()) throw new Error(changed);
	return realpathSync(path);
}

function readProductionInput(path: string, mode?: number) {
	const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const entry = fstatSync(file);
		if (!entry.isFile() || (mode !== undefined && (entry.mode & 0o777) !== mode)) throw new Error(changed);
		return readFileSync(file);
	} finally {
		closeSync(file);
	}
}

function productionRenderSnapshot(env: NodeJS.ProcessEnv) {
	if (env.AGENT_INFRA_PRODUCTION_VALUES_CONTRACT !== "1" || !/^(plan|apply)$/u.test(env.AGENT_INFRA_PRODUCTION_PHASE ?? ""))
		throw new Error(changed);
	const release = env.AGENT_INFRA_RELEASE_FILE ?? "";
	const generated = env.AGENT_INFRA_PRODUCTION_VALUES_FILE ?? "";
	const missing = env.AGENT_INFRA_PRODUCTION_MISSING_VALIDATIONS_FILE ?? "";
	const worker = env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE ?? "";
	const executor = plainDirectory(dirname(release));
	const staging = plainDirectory(dirname(generated));
	const helm = join(executor, "helm/agent-infra");
	if (plainDirectory(helm) !== helm || release !== join(executor, "release.json") ||
		dirname(staging) !== executor || !/^production-render-[a-zA-Z0-9]{6}$/u.test(basename(staging)) ||
		generated !== join(staging, "values.json") || missing !== join(staging, "missing-validations") ||
		worker !== join(executor, basename(worker))) throw new Error(changed);
	// This order is the order Helm consumes, followed by the other approved inputs.
	const files = [
		{ name: "values-environment.yaml", path: join(helm, "values-prod.yaml") },
		{ name: "values-generic.yaml", path: join(helm, "values-generic-chart-prod.yaml") },
		{ name: "values.json", path: generated, mode: 0o600 },
		{ name: "values-worker.json", path: worker },
		{ name: "missing-validations", path: missing, mode: 0o600 },
		{ name: "release.json", path: release },
	].map(input => ({ ...input, bytes: readProductionInput(input.path, input.mode) }));
	if (files[2]!.bytes.length === 0 || files[5]!.bytes.length === 0) throw new Error(changed);
	const hash = createHash("sha256");
	hash.update(JSON.stringify(["agent-infra-production-render-inputs-v1", env.AGENT_INFRA_PRODUCTION_PHASE]));
	for (const { name, path, bytes } of files) {
		hash.update(JSON.stringify([name, path, bytes.length]));
		hash.update(bytes);
	}
	return { digest: hash.digest("hex"), files };
}

/** Called by the protected executor before launching the pinned consumer. */
export function productionRenderInputSha256(env: NodeJS.ProcessEnv): string {
	try { return productionRenderSnapshot(env).digest; } catch { throw new Error(changed); }
}

/** Copies exactly the buffers checked against the protected executor's digest. */
function consumeProductionRenderInputs([generated, missing, ...extra]: string[], env: NodeJS.ProcessEnv) {
	const expected = env.AGENT_INFRA_PRODUCTION_RENDER_INPUT_SHA256 ?? "";
	if (!generated || !missing || extra.length || !/^[a-f0-9]{64}$/u.test(expected)) throw new Error(changed);
	const output = plainDirectory(dirname(generated));
	if (!/^agent-infra-deploy\.[a-zA-Z0-9]{6}$/u.test(basename(output)) || (lstatSync(output).mode & 0o777) !== 0o700 ||
		basename(generated) !== "values.json" || dirname(missing) !== dirname(generated) || basename(missing) !== "missing-validations")
		throw new Error(changed);
	const snapshot = productionRenderSnapshot(env);
	if (snapshot.digest !== expected) throw new Error(changed);
	const written: string[] = [];
	try {
		for (const { name, bytes } of snapshot.files) {
			const target = join(output, name);
			const fd = openSync(target, "wx", 0o600);
			written.push(target);
			try { writeFileSync(fd, bytes); } finally { closeSync(fd); }
		}
	} catch (error) {
		for (const target of written) rmSync(target, { force: true });
		throw error;
	}
}

if (import.meta.main) {
	try { consumeProductionRenderInputs(process.argv.slice(2), process.env); }
	catch {
		console.error(changed);
		process.exitCode = 1;
	}
}
