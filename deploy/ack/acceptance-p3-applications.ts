import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

const businessSteps = [...p3Templates, "browser", "files", "skills"] as const;
const transitions = [
	...p3Templates.map(template => `${template}.submitted`),
	...businessSteps.flatMap(step => [`${step}.business-started`, `${step}.business-completed`]),
];
const planName = "plan.json";
const identity = ({ dev, ino, birthtimeNs }: { dev: bigint; ino: bigint; birthtimeNs: bigint }) =>
	`${dev}:${ino}:${birthtimeNs}`;
const pending = (name: string) => `${name}.pending`;

function privateDirectory(path: string, mask: number) {
	const state = lstatSync(path, { bigint: true });
	if (!state.isDirectory() || state.uid !== BigInt(process.getuid?.() ?? -1) ||
		(state.mode & BigInt(mask)) !== 0n || realpathSync(path) !== path) throw new Error();
	return identity(state);
}

function readPrivate(directory: string, name: string) {
	const path = join(directory, name);
	try {
		const state = lstatSync(path, { bigint: true });
		if (!state.isFile() || (state.mode & 0o7777n) !== 0o600n || state.nlink !== 1n) throw new Error();
		const value = privateBytesSync(path);
		const after = lstatSync(path, { bigint: true });
		if (identity(state) !== identity(after) || state.ctimeNs !== after.ctimeNs) throw new Error();
		return { value, id: identity(state) };
	} catch (error) {
		if (!missing(error)) throw error;
	}
}

function writePrivate(directory: string, name: string, write: (id: string) => string) {
	const fd = openSync(join(directory, name), "wx", 0o600);
	try {
		const id = identity(fstatSync(fd, { bigint: true }));
		writeFileSync(fd, write(id));
		fsyncSync(fd);
		return id;
	} finally { closeSync(fd); }
}

const markerContents = (planId: string, transition: string) => JSON.stringify({ planId, transition }) + "\n";

function initialize(stateDirectory: string, directory: string, build: (plan: Identity, applications: PlannedApplication[]) => object, ownerId: string) {
	const draft = mkdtempSync(join(stateDirectory, ".p3-applications-"));
	try {
		const planId = randomUUID();
		const directoryId = privateDirectory(draft, 0o7077);
		const applications = p3Templates.map(template =>
			application(ownerId, template, `acceptance-p3-${template}-${randomUUID()}`));
		const records = Object.fromEntries(transitions.map(name =>
			[name, writePrivate(draft, pending(name), () => markerContents(planId, name))]));
		writePrivate(draft, planName, fileId => JSON.stringify(build(
			{ planId, directory, directoryId, fileId, records }, applications,
		)) + "\n");
		syncDirectory(draft);
		try { renameSync(draft, directory); }
		catch (error) {
			// Another prepare may have published a complete directory.
			if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
		}
		syncDirectory(stateDirectory);
	} finally { rmSync(draft, { recursive: true, force: true }); }
}

type Identity = { planId: string; directory: string; directoryId: string; fileId: string; records: Record<string, string> };
const defaultDirectory = () => join(homedir(), ".local", "state", "agent-infra");

export function openP3Applications({
	scope, stateDirectory = defaultDirectory(), expectedSha,
}: { scope: Scope; stateDirectory?: string; expectedSha?: string }) {
	const prepare = expectedSha === undefined;
	const binding = scopeOf(scope);
	const directory = join(stateDirectory, "p3-applications");
	const build = (identity: Identity, applications: PlannedApplication[]) => ({
		schemaVersion: 2, kind: "p3-web-applications", ...binding, journal: identity, applications,
	});
	let rootId: string, directoryId: string, expectedPlan: NonNullable<ReturnType<typeof readPrivate>>;
	try {
		if (!isAbsolute(stateDirectory) || /[\r\n]/u.test(stateDirectory)) throw new Error();
		if (prepare) mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
		rootId = privateDirectory(stateDirectory, 0o7022);
		if (prepare) {
			try { lstatSync(directory); }
			catch (error) {
				if (!missing(error)) throw error;
				initialize(stateDirectory, directory, build, scope.ownerId);
			}
		}
		directoryId = privateDirectory(directory, 0o7077);
		const file = readPrivate(directory, planName);
		if (!file) throw new Error();
		expectedPlan = file;
	} catch { throw new PlanFailure(storageError); }
	const planSha256 = digest(expectedPlan.value);
	let applications: PlannedApplication[];
	let journal: Identity;
	try {
		if (!prepare && planSha256 !== expectedSha) throw new Error();
		const value = object(parseAcceptanceInputJson(expectedPlan.value.toString("utf8")));
		const rows = value?.applications;
		const stored = object(value?.journal);
		const storedRecords = object(stored?.records);
		if (!Array.isArray(rows) || rows.length !== p3Templates.length || typeof stored?.planId !== "string" ||
			!storedRecords || Object.keys(storedRecords).length !== transitions.length) throw new Error();
		const records = Object.fromEntries(transitions.map(name => {
			const id = storedRecords[name];
			if (typeof id !== "string") throw new Error();
			return [name, id];
		}));
		journal = { planId: stored.planId, directory, directoryId, fileId: expectedPlan.id, records };
		applications = p3Templates.map((template, index) => {
			const row = object(rows[index]);
			if (typeof row?.name !== "string" || !namePattern(template).test(row.name)) throw new Error();
			return application(scope.ownerId, template, row.name);
		});
		if (!isDeepStrictEqual(value, build(journal, applications))) throw new Error();
	} catch { throw new PlanFailure(scopeError); }

	function verifyPlan() {
		if (privateDirectory(stateDirectory, 0o7022) !== rootId || privateDirectory(directory, 0o7077) !== directoryId) throw new Error();
		const current = readPrivate(directory, planName);
		if (current?.id !== expectedPlan.id || !current.value.equals(expectedPlan.value)) throw new Error();
	}

	function reached(name: string) {
		// Each record exists from preparation. It can move to the reached name once.
		// Read source first so a concurrent move cannot be mistaken for a lost record.
		const unused = readPrivate(directory, pending(name));
		const active = readPrivate(directory, name);
		const expected = markerContents(journal.planId, name);
		const matches = (file: NonNullable<typeof unused>) => file.id === journal.records[name] && file.value.toString() === expected;
		if (unused && !matches(unused) || active && !matches(active) || (!unused && !active)) throw new Error();
		return active !== undefined;
	}

	function status(name: string) {
		try {
			verifyPlan();
			return reached(name);
		} catch { throw new PlanFailure(storageError); }
	}

	function advance(name: string) {
		try {
			verifyPlan();
			if (reached(name)) return false;
			try { renameSync(join(directory, pending(name)), join(directory, name)); }
			catch (error) {
				if (missing(error) && reached(name)) return false;
				throw error;
			}
			syncDirectory(directory);
			if (!reached(name)) throw new Error();
			return true;
		} catch { throw new PlanFailure(storageError); }
	}

	function start(name: string, reason: string) {
		if (!advance(name)) throw new PlanFailure(reason);
	}
	try {
		verifyPlan();
		for (const name of transitions) reached(name);
		for (const step of businessSteps) {
			if (reached(`${step}.business-completed`) && !reached(`${step}.business-started`)) throw new Error();
		}
	} catch { throw new PlanFailure(storageError); }
	return {
		planSha256,
		applications,
		attempted(template: Template) { return status(`${template}.submitted`); },
		beforeSubmit(template: Template) {
			start(`${template}.submitted`, "ACCEPTANCE_APPLICATION_ALREADY_ATTEMPTED");
		},
		recordExisting(template: Template) { advance(`${template}.submitted`); },
		business(step: typeof businessSteps[number]) {
			const started = `${step}.business-started`;
			const completed = `${step}.business-completed`;
			return {
				completed() {
					const done = status(completed);
					if (done && !status(started)) throw new PlanFailure(storageError);
					return done;
				},
				start() { start(started, "ACCEPTANCE_P3_BUSINESS_UNKNOWN"); },
				complete() { if (!status(started) || !advance(completed)) throw new PlanFailure(storageError); },
			};
		},
	};
}
export type P3Applications = ReturnType<typeof openP3Applications>;
