import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseAllDocuments } from "yaml";
import { startupGate } from "./deployment-startup-gate.ts";
import { isPreviewSlot, previewNamespace } from "./preview-slot.ts";
import { privateBytesSync } from "./private-input.ts";

const app = fileURLToPath(new URL("../../", import.meta.url));
const chartPath = "deploy/ack/chart";
const location = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function check(ok: unknown, code: string): asserts ok {
	if (!ok) throw new Error(code);
}

function verifyChart(head: string) {
	const code = "STARTUP_GATE_CHART_INVALID";
	const root = resolve(app);
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
	const git = (...args: string[]) => {
		const result = spawnSync("git", ["--no-optional-locks", "--no-replace-objects", ...args],
			{ cwd: root, env, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 4_000_000 });
		check(result.status === 0, code);
		return result.stdout.toString("utf8");
	};
	check(git("rev-parse", "--show-toplevel").trim() === root && git("rev-parse", "HEAD").trim() === head &&
		!git("status", "--porcelain", "--untracked-files=all") && !git("ls-files", "--others", "--", chartPath), code);
	const files = git("ls-tree", "-rz", head, "--", chartPath).split("\0").filter(Boolean);
	const verified = new Set<string>();
	for (const entry of files) {
		const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/su.exec(entry);
		check(match, code);
		const [, digest, relative] = match;
		check(digest && relative, code);
		const file = join(root, relative);
		check(realpathSync(file) === file, code);
		const bytes = readFileSync(file);
		const actual = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
		check(actual === digest, code);
		verified.add(relative);
	}
	check(verified.has(chartPath + "/Chart.yaml"), code);
	return join(root, chartPath);
}

function lane(root: string, environment: string) {
	const code = "STARTUP_GATE_LANE_INVALID";
	const bytes = readFileSync(join(root, "environments", environment, "lane.json"));
	const raw = JSON.parse(bytes.toString("utf8"));
	check(raw && typeof raw === "object" && !Array.isArray(raw) && documents(bytes).length === 1, code);
	const { namespace, release, helmHistoryNamespace } = raw;
	const history = helmHistoryNamespace ?? namespace;
	check(typeof namespace === "string" && location.test(namespace) && typeof release === "string" && location.test(release) &&
		typeof history === "string" && location.test(history) &&
		(raw.environment === environment || (raw.environment === undefined && (environment === "prod" || environment === "p1"))) &&
		(!isPreviewSlot(environment) || (namespace === previewNamespace(environment) && history === namespace)), code);
	return { namespace, release, history };
}

function documents(bytes: Buffer) {
	return parseAllDocuments(bytes.toString("utf8"), { uniqueKeys: true }).flatMap(doc => {
		check(doc.errors.length === 0, "STARTUP_GATE_YAML_INVALID");
		const data: unknown = doc.toJS({ maxAliasCount: 100 });
		return data === null ? [] : [data];
	});
}

function jsonOption(path: string | undefined) {
	if (path === undefined) return undefined;
	const bytes = privateBytesSync(resolve(path));
	const value: unknown = JSON.parse(bytes.toString("utf8"));
	const parsed = documents(bytes);
	check(parsed.length === 1, "STARTUP_GATE_JSON_INVALID");
	return value;
}

function main() {
	const { values, tokens } = parseArgs({
		tokens: true,
		options: {
			"deployment-root": { type: "string" }, env: { type: "string" }, head: { type: "string" },
			"kube-version": { type: "string" }, component: { type: "string" }, image: { type: "string" },
			values: { type: "string", multiple: true }, objects: { type: "string" }, fixtures: { type: "string" },
			"omit-base": { type: "boolean" }, out: { type: "string" },
		},
	});
	const observed = new Set<string>();
	for (const token of tokens) {
		check(token.kind === "option" && (token.name === "values" || !observed.has(token.name)), "STARTUP_GATE_ARGUMENT_INVALID");
		observed.add(token.name);
	}
	const { env, head, component, out } = values;
	const kubeVersion = values["kube-version"];
	check(values["deployment-root"] && (env === "prod" || isPreviewSlot(env)) && head && /^[a-f0-9]{40}$/u.test(head) &&
		(component === "api" || component === "worker") && values.values?.length && out && isAbsolute(out) &&
		kubeVersion && /^v?\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/u.test(kubeVersion), "STARTUP_GATE_ARGUMENT_INVALID");
	const root = realpathSync(values["deployment-root"]);
	const receiptPath = join(realpathSync(dirname(out)), out.slice(out.lastIndexOf("/") + 1));
	check(!existsSync(receiptPath) && !receiptPath.startsWith(resolve(app) + sep) && !receiptPath.startsWith(root + sep), "STARTUP_GATE_RECEIPT_INVALID");
	const target = lane(root, env);
	const chart = verifyChart(head);
	const extras = jsonOption(values.objects) ?? [];
	check(Array.isArray(extras), "STARTUP_GATE_OBJECTS_INVALID");
	const fixtureFiles = jsonOption(values.fixtures);
	const inputs = values.values.map(path => resolve(path));
	check(new Set(inputs).size === inputs.length, "STARTUP_GATE_VALUES_INVALID");
	const copied = inputs.map(path => {
		const bytes = privateBytesSync(path);
		check(documents(bytes).length === 1, "STARTUP_GATE_VALUES_INVALID");
		return bytes;
	});
	const dir = mkdtempSync(join(homedir(), "startup-render-"));
	try {
		chmodSync(dir, 0o700);
		const layers = copied.flatMap((bytes, index) => {
			const filename = join(dir, `values-${index}.yaml`);
			writeFileSync(filename, bytes, { mode: 0o600, flag: "wx" });
			return ["-f", filename];
		});
		const args = ["template", target.release, chart, "-n", target.history, "--kube-version", kubeVersion, ...layers];
		if (target.history !== target.namespace) args.push("--set-string", `workloadNamespace=${target.namespace}`);
		const render = spawnSync("helm", args, { timeout: 30_000, maxBuffer: 16_000_000, stdio: ["ignore", "pipe", "pipe"] });
		check(render.status === 0, "STARTUP_GATE_RENDER_FAILED");
		verifyChart(head);
		const outcome = startupGate(documents(render.stdout), {
			component, namespace: target.namespace, image: values.image, omitBase: values["omit-base"], fixtureFiles, externalObjects: extras,
		});
		const receipt = { ...outcome, head, valuesSha256: copied.map(sha256), renderSha256: sha256(render.stdout) };
		writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600, flag: "wx" });
		console.log(JSON.stringify({ passed: receipt.passed, events: receipt.events }));
		process.exitCode = receipt.passed ? 0 : 1;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	try { main(); }
	catch (error) {
		const code = error instanceof Error && /^STARTUP_GATE_[A-Z_]+$/u.test(error.message) ? error.message : "STARTUP_GATE_FAILED";
		process.stderr.write(code + "\n");
		process.exitCode = 2;
	}
}
