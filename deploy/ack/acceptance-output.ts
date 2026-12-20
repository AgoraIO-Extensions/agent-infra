import {
	type BigIntStats,
	closeSync,
	fchmodSync,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	realpathSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

type FinalReceipt = {
	schemaVersion: 1;
	kind: "agent-infra-acceptance";
	env: string;
	origin: string;
	startedAt: string;
	finishedAt?: string;
	passed?: boolean;
	error?: string;
};

type AcceptanceOutputContext = {
	evidence: string;
	stamp: string;
	now(): number;
};

type AcceptanceOutputOptions = {
	env: string;
	origin: string;
	stateDirectory?: string;
	signal?: AbortSignal;
	now?: () => number;
	execute(context: AcceptanceOutputContext): Promise<FinalReceipt>;
	writeStdout?(text: string): unknown;
};

type OutputFailure =
	| "ACCEPTANCE_OUTPUT_TARGET_INVALID"
	| "ACCEPTANCE_OUTPUT_DIRECTORY_FAILED"
	| "ACCEPTANCE_OUTPUT_RUN_FAILED"
	| "ACCEPTANCE_OUTPUT_RECEIPT_INVALID"
	| "ACCEPTANCE_OUTPUT_WRITE_FAILED"
	| "ACCEPTANCE_OUTPUT_STDOUT_FAILED";

function fail(code: OutputFailure): never {
	throw new Error(code);
}

function sameNode(left: BigIntStats, right: BigIntStats) {
	return left.dev === right.dev && left.ino === right.ino;
}

function directory(path: string, privateDirectory: boolean) {
	const state = lstatSync(path, { bigint: true });
	const mode = state.mode & 0o7777n;
	if (
		!state.isDirectory() ||
		state.uid !== BigInt(process.getuid?.() ?? -1) ||
		(privateDirectory ? mode !== 0o700n : Boolean(mode & 0o022n))
	) {
		throw new Error();
	}
	return state;
}

function prepareEvidence(stateDirectory: string, run: string) {
	try {
		const requested = resolve(stateDirectory);
		mkdirSync(requested, { recursive: true, mode: 0o700 });
		const requestedState = directory(requested, false);
		const stateRoot = realpathSync(requested);
		if (!sameNode(requestedState, directory(stateRoot, false))) throw new Error();
		const acceptance = join(stateRoot, "acceptance");
		mkdirSync(acceptance, { recursive: true, mode: 0o700 });
		const acceptanceState = directory(acceptance, true);
		const evidence = join(acceptance, run);
		mkdirSync(evidence, { mode: 0o700 });
		const evidenceState = directory(evidence, true);
		return {
			evidence,
			assertLocation() {
				if (
					!sameNode(requestedState, directory(requested, false)) ||
					!sameNode(acceptanceState, directory(acceptance, true)) ||
					!sameNode(evidenceState, directory(evidence, true))
				) {
					throw new Error();
				}
			},
		};
	} catch {
		return fail("ACCEPTANCE_OUTPUT_DIRECTORY_FAILED");
	}
}

function publishReceipt(
	location: ReturnType<typeof prepareEvidence>,
	reportedPath: string,
	bytes: string,
) {
	const { evidence, assertLocation } = location;
	const temporary = join(evidence, ".receipt.json.tmp");
	let staged: BigIntStats | undefined;
	try {
		assertLocation();
		if (realpathSync(dirname(reportedPath)) !== evidence) throw new Error();
		const fd = openSync(temporary, "wx", 0o600);
		try {
			staged = fstatSync(fd, { bigint: true });
			fchmodSync(fd, 0o600);
			writeFileSync(fd, bytes, "utf8");
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		assertLocation();
		if (!sameNode(staged, lstatSync(temporary, { bigint: true }))) throw new Error();
		linkSync(temporary, join(evidence, "receipt.json"));
	} catch {
		fail("ACCEPTANCE_OUTPUT_WRITE_FAILED");
	} finally {
		if (staged) {
			try {
				assertLocation();
				if (sameNode(staged, lstatSync(temporary, { bigint: true }))) unlinkSync(temporary);
			} catch {
				// Only remove this run's staging inode, including on failure.
			}
		}
	}
}

function validateFinalReceipt(
	receipt: FinalReceipt,
	env: string,
	origin: string,
	startedAt: string,
	signal: AbortSignal | undefined,
) {
	const finished = Date.parse(receipt.finishedAt ?? "");
	if (
		receipt.schemaVersion !== 1 ||
		receipt.kind !== "agent-infra-acceptance" ||
		receipt.env !== env ||
		receipt.origin !== origin ||
		receipt.startedAt !== startedAt ||
		!Number.isFinite(finished) ||
		finished < Date.parse(startedAt) ||
		new Date(finished).toISOString() !== receipt.finishedAt ||
		typeof receipt.passed !== "boolean" ||
		(receipt.passed && (receipt.error !== undefined || signal?.aborted))
	) {
		throw new Error();
	}
	return receipt.passed;
}

function stdout(text: string) {
	const bytes = Buffer.from(text, "utf8");
	let offset = 0;
	while (offset < bytes.length) {
		const written = writeSync(process.stdout.fd, bytes, offset, bytes.length - offset);
		if (written === 0) throw new Error();
		offset += written;
	}
}

/** Execute the selected acceptance once, then publish its final public receipt. */
export async function runAcceptanceOutput({
	env,
	origin,
	stateDirectory = process.env.AGENT_INFRA_STATE_DIR ?? join(homedir(), ".local", "state", "agent-infra"),
	signal,
	now = Date.now,
	execute,
	writeStdout = stdout,
}: AcceptanceOutputOptions): Promise<0 | 1> {
	const url = URL.parse(origin);
	if (
		!/^[a-z][a-z0-9-]{0,30}$/u.test(env) ||
		url?.protocol !== "https:" ||
		url.origin !== origin ||
		/[\r\n]/u.test(stateDirectory)
	) {
		return fail("ACCEPTANCE_OUTPUT_TARGET_INVALID");
	}
	let start: number;
	let startedAt: string;
	try {
		start = now();
		startedAt = new Date(start).toISOString();
	} catch {
		return fail("ACCEPTANCE_OUTPUT_TARGET_INVALID");
	}
	const stamp = startedAt.replace(/[-:]/gu, "").replace(/\.\d+Z$/u, "Z");
	const name = `${env}-${stamp}`;
	const location = prepareEvidence(stateDirectory, name);
	const reportedPath = join(stateDirectory, "acceptance", name, "receipt.json");
	let first = true;
	let receipt: FinalReceipt;
	try {
		receipt = await execute({
			evidence: location.evidence,
			stamp,
			now() {
				if (!first) return now();
				first = false;
				return start;
			},
		});
	} catch {
		return fail("ACCEPTANCE_OUTPUT_RUN_FAILED");
	}

	let bytes: string;
	let passed: boolean;
	try {
		bytes = `${JSON.stringify(receipt, null, 2)}\n`;
		passed = validateFinalReceipt(JSON.parse(bytes), env, origin, startedAt, signal);
	} catch {
		return fail("ACCEPTANCE_OUTPUT_RECEIPT_INVALID");
	}
	publishReceipt(location, reportedPath, bytes);
	try {
		await writeStdout(`${bytes}receipt: ${reportedPath}\n`);
	} catch {
		return fail("ACCEPTANCE_OUTPUT_STDOUT_FAILED");
	}
	return passed ? 0 : 1;
}
