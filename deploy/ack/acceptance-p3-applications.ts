import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { webApplicationIds } from "../../packages/platform-core/src/web-application-ids.ts";
import { parseAcceptanceInputJson } from "./acceptance-source.ts";
import { privateBytesSync } from "./private-input.ts";

export const p3Templates = ["codex", "claude", "opencode", "pi"] as const;
type Template = typeof p3Templates[number];
type Scope = {
	ownerId: string;
	origin: string;
	clusterUid: string;
	namespaceUid: string;
	installationId: string;
	browser: boolean;
	features: readonly string[];
	relayKey: string;
};
export type PlannedApplication = {
	templateId: Template;
	name: string;
	idempotencyKey: string;
	applicationId: string;
	agentId: string;
};
const scopeError = "ACCEPTANCE_P3_PLAN_MISMATCH";
const storageError = "ACCEPTANCE_P3_PLAN_STORAGE_FAILED";
class PlanFailure extends Error {}
export function acceptanceP3FailureMessage(error: unknown) {
	return error instanceof PlanFailure ? error.message : undefined;
}
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const missing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
const exists = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "EEXIST";
const scopeOf = ({ relayKey, features, ...scope }: Scope) => ({
	...scope, features: [...features].sort(), relayKeyDigest: digest(relayKey),
});
const namePattern = (template: Template) => new RegExp(`^acceptance-p3-${template}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$`, "u");
function application(ownerId: string, templateId: Template, name: string): PlannedApplication {
	return { templateId, name, idempotencyKey: name, ...webApplicationIds(ownerId, name) };
}
function object(value: unknown) {
	return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}
function syncDirectory(path: string) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try { fsyncSync(fd); } finally { closeSync(fd); }
}

function store(stateDirectory: string, prepare: boolean) {
	try {
		if (!isAbsolute(stateDirectory) || /[\r\n]/u.test(stateDirectory)) throw new Error();
		if (prepare) mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
		const directory = join(stateDirectory, "p3-applications");
		const directoryState = (path: string, mask: number) => {
			const state = lstatSync(path, { bigint: true });
			if (!state.isDirectory() || state.uid !== BigInt(process.getuid?.() ?? -1) ||
				(state.mode & BigInt(mask)) !== 0n || realpathSync(path) !== path) throw new Error();
			return state;
		};
		const root = directoryState(stateDirectory, 0o7022);
		if (prepare) {
			try { mkdirSync(directory, { mode: 0o700 }); }
			catch (error) { if (!exists(error)) throw error; }
			syncDirectory(stateDirectory);
		}
		const opened = directoryState(directory, 0o7077);
		function verify() {
			const a = directoryState(stateDirectory, 0o7022);
			const b = directoryState(directory, 0o7077);
			if (root.dev !== a.dev || root.ino !== a.ino || opened.dev !== b.dev || opened.ino !== b.ino) throw new Error();
		}
		function read(name: string) {
			verify();
			const path = join(directory, name);
			try {
				const state = lstatSync(path, { bigint: true });
				if ((state.mode & 0o7777n) !== 0o600n || state.nlink !== 1n) throw new Error();
				const value = privateBytesSync(path);
				const after = lstatSync(path, { bigint: true });
				if (state.dev !== after.dev || state.ino !== after.ino || state.ctimeNs !== after.ctimeNs) throw new Error();
				verify();
				return { value, node: `${state.dev}:${state.ino}:${state.ctimeNs}` };
			} catch (error) { if (!missing(error)) throw error; }
		}
		function publish(name: string, value: string) {
			verify();
			const temporary = join(directory, `.${randomUUID()}.tmp`);
			const fd = openSync(temporary, "wx", 0o600);
			try {
				try { writeFileSync(fd, value); fsyncSync(fd); }
				finally { closeSync(fd); }
				verify();
				try { linkSync(temporary, join(directory, name)); }
				catch (error) { if (exists(error)) return false; throw error; }
			} finally { unlinkSync(temporary); }
			verify();
			syncDirectory(directory);
			return true;
		}
		return { read, publish, journalExists() { verify(); return readdirSync(directory).some(name => !name.startsWith(".") && name !== "plan.json"); } };
	} catch { throw new PlanFailure(storageError); }
}

const defaultDirectory = () => join(homedir(), ".local", "state", "agent-infra");
export function openP3Applications({
	scope, stateDirectory = defaultDirectory(), expectedSha,
}: { scope: Scope; stateDirectory?: string; expectedSha?: string }) {
	const prepare = expectedSha === undefined;
	const files = store(stateDirectory, prepare);
	const binding = scopeOf(scope);
	const build = (applications: PlannedApplication[]) => ({
		schemaVersion: 1, kind: "p3-web-applications", ...binding, applications,
	});
	let planFile: ReturnType<typeof files.read>;
	try {
		planFile = files.read("plan.json");
		if (!planFile && prepare) {
			if (files.journalExists()) throw new Error();
			const applications = p3Templates.map(template =>
				application(scope.ownerId, template, `acceptance-p3-${template}-${randomUUID()}`));
			files.publish("plan.json", JSON.stringify(build(applications)) + "\n");
			planFile = files.read("plan.json");
		}
	} catch { throw new PlanFailure(storageError); }
	let applications: PlannedApplication[];
	if (!planFile) throw new PlanFailure(scopeError);
	const expectedPlan = planFile;
	const planSha256 = digest(expectedPlan.value);
	try {
		if (!prepare && planSha256 !== expectedSha) throw new Error();
		const value = object(parseAcceptanceInputJson(expectedPlan.value.toString("utf8")));
		const rows = value?.applications;
		if (!Array.isArray(rows) || rows.length !== p3Templates.length) throw new Error();
		applications = p3Templates.map((template, index) => {
			const row = object(rows[index]);
			if (typeof row?.name !== "string" || !namePattern(template).test(row.name)) throw new Error();
			return application(scope.ownerId, template, row.name);
		});
		if (!isDeepStrictEqual(value, build(applications))) throw new Error();
	} catch { throw new PlanFailure(scopeError); }
	function read(name: string) {
		try {
			const current = files.read("plan.json");
			if (current?.node !== expectedPlan.node || !current.value.equals(expectedPlan.value)) throw new Error();
			const marker = files.read(name);
			if (marker && marker.value.toString() !== planSha256) throw new Error();
			return marker !== undefined;
		} catch { throw new PlanFailure(storageError); }
	}
	function publish(name: string) {
		try {
			if (read(name)) return false;
			return files.publish(name, planSha256);
		} catch { throw new PlanFailure(storageError); }
	}
	function start(name: string, reason: string) {
		if (!publish(name)) throw new PlanFailure(reason);
	}
	return {
		planSha256,
		applications,
		attempted(template: Template) { return read(`${template}.submitted`); },
		beforeSubmit(template: Template) {
			start(`${template}.submitted`, "ACCEPTANCE_APPLICATION_ALREADY_ATTEMPTED");
		},
		recordExisting(template: Template) { publish(`${template}.submitted`); },
		business(step: Template | "browser" | "files" | "skills") {
			const started = `${step}.business-started`;
			const completed = `${step}.business-completed`;
			return {
				completed() {
					const done = read(completed);
					if (done && !read(started)) throw new PlanFailure(storageError);
					return done;
				},
				start() { start(started, "ACCEPTANCE_P3_BUSINESS_UNKNOWN"); },
				complete() { if (!read(started) || !publish(completed)) throw new PlanFailure(storageError); },
			};
		},
	};
}
export type P3Applications = ReturnType<typeof openP3Applications>;
