import { randomUUID } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

type MaterialCode =
	| "ACCEPTANCE_CANCELLED"
	| "ACCEPTANCE_FILE_MATERIAL_TARGET_INVALID"
	| "ACCEPTANCE_FILE_DEPLOYMENT_INVALID"
	| "ACCEPTANCE_FILE_DEPLOYMENT_CHANGED"
	| "ACCEPTANCE_FILE_DEPLOYMENT_LIMIT_EXCEEDED"
	| "ACCEPTANCE_FILE_DEPLOYMENT_UPDATE_INVALID"
	| "ACCEPTANCE_FILE_DEPLOYMENT_WRITE_FAILED"
	| "ACCEPTANCE_FILE_LIMITS_INVALID";

class MaterialFailure extends Error {
	constructor(code: MaterialCode) {
		super(code);
	}
}

type Snapshot = { state: BigIntStats; directory: BigIntStats; bytes: Buffer };
type Deployment = { services: { agentIds: string[] }[] };

const environments = new Set(["prod", "p1", "p2", "p3", "p4", "p5"]);
const opaqueId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/;
// Match the production decoder in apps/platform-api/src/file-deployment.ts.
const maxAgentsPerService = 1024;
const maxConfigurationBytes = 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDeployment(value: unknown): value is Deployment {
	return (
		isRecord(value) &&
		Array.isArray(value.services) &&
		value.services.length > 0 &&
		value.services.every(
			(service) =>
				isRecord(service) &&
				Array.isArray(service.agentIds) &&
				service.agentIds.every((id) => typeof id === "string" && opaqueId.test(id)),
		)
	);
}

function sameNode(left: BigIntStats, right: BigIntStats) {
	return left.dev === right.dev && left.ino === right.ino;
}

function sameFile(left: BigIntStats, right: BigIntStats) {
	return (
		sameNode(left, right) &&
		left.ctimeNs === right.ctimeNs &&
		left.mtimeNs === right.mtimeNs &&
		left.mode === right.mode &&
		left.uid === right.uid &&
		left.nlink === right.nlink &&
		left.size === right.size
	);
}

function localOperation<T>(code: MaterialCode, operation: () => T): T {
	try {
		return operation();
	} catch (error) {
		throw error instanceof MaterialFailure ? error : new MaterialFailure(code);
	}
}

function directoryState(path: string) {
	const state = lstatSync(path, { bigint: true });
	if (!state.isDirectory() || state.uid !== BigInt(process.getuid?.() ?? -1) || (state.mode & 0o022n)) {
		throw new Error();
	}
	return state;
}

function parseObject(bytes: Buffer): Record<string, unknown> {
	const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	if (!isRecord(value)) throw new Error();
	return value;
}

function unlinkOwned(path: string | undefined, state: BigIntStats | undefined) {
	if (!path || !state) return;
	try {
		if (sameNode(state, lstatSync(path, { bigint: true }))) unlinkSync(path);
	} catch {
		// A cleanup failure must not mask the result of the write or delete a replacement.
	}
}

export function createAcceptanceFeatureFiles(options: {
	deploymentRoot: string;
	environment: string;
	agentId: string;
	signal?: AbortSignal;
}) {
	const { deploymentRoot, environment, agentId, signal } = options;
	const checkCancellation = () => {
		if (signal?.aborted) throw new MaterialFailure("ACCEPTANCE_CANCELLED");
	};
	checkCancellation();
	const { root, rootState } = localOperation("ACCEPTANCE_FILE_MATERIAL_TARGET_INVALID", () => {
		if (
			!environments.has(environment) ||
			typeof agentId !== "string" ||
			!opaqueId.test(agentId) ||
			!isAbsolute(deploymentRoot)
		) {
			throw new Error();
		}
		const selectedRoot = resolve(deploymentRoot);
		const rootState = directoryState(selectedRoot);
		const root = realpathSync(selectedRoot);
		if (!sameNode(rootState, directoryState(root))) throw new Error();
		return { root, rootState };
	});
	const deploymentPath = join(root, ".secrets", environment, "config", "api", "file-deployment.json");
	const limitsPath = join(root, "environments", environment, "file-limits.json");
	let selected: { snapshot: Snapshot; document: Deployment } | undefined;

	function checkDirectory(path: string) {
		let current = root;
		let state = directoryState(current);
		if (!sameNode(rootState, state)) throw new Error();
		for (const part of relative(root, dirname(path)).split(sep)) {
			current = join(current, part);
			state = directoryState(current);
		}
		return state;
	}

	function snapshot(path: string, privateFile: boolean): Snapshot {
		const directory = checkDirectory(path);
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const state = fstatSync(fd, { bigint: true });
			const mode = state.mode & 0o7777n;
			if (
				!state.isFile() ||
				state.uid !== rootState.uid ||
				state.nlink !== 1n ||
				(privateFile ? mode !== 0o600n : Boolean(mode & 0o022n))
			) {
				throw new Error();
			}
			const bytes = readFileSync(fd);
			if (!sameFile(state, lstatSync(path, { bigint: true })) || !sameNode(directory, checkDirectory(path))) {
				throw new Error();
			}
			return { state, directory, bytes };
		} finally {
			closeSync(fd);
		}
	}

	function hasAgent(document: Deployment) {
		return document.services.some((service) => service.agentIds.includes(agentId));
	}

	function checkUnchanged(original: Snapshot) {
		const current = localOperation("ACCEPTANCE_FILE_DEPLOYMENT_CHANGED", () => snapshot(deploymentPath, true));
		if (
			!sameNode(original.directory, current.directory) ||
			!sameFile(original.state, current.state) ||
			!original.bytes.equals(current.bytes)
		) {
			throw new MaterialFailure("ACCEPTANCE_FILE_DEPLOYMENT_CHANGED");
		}
	}

	return {
		readDeployment() {
			checkCancellation();
			selected = undefined;
			return localOperation("ACCEPTANCE_FILE_DEPLOYMENT_INVALID", () => {
				const current = snapshot(deploymentPath, true);
				const document = parseObject(current.bytes);
				if (!isDeployment(document)) throw new Error();
				selected = { snapshot: current, document };
				return structuredClone(document);
			});
		},
		readLimits() {
			checkCancellation();
			if (!selected || !hasAgent(selected.document)) {
				throw new MaterialFailure("ACCEPTANCE_FILE_DEPLOYMENT_UPDATE_INVALID");
			}
			checkUnchanged(selected.snapshot);
			return localOperation("ACCEPTANCE_FILE_LIMITS_INVALID", () => parseObject(snapshot(limitsPath, false).bytes));
		},
		writeDeployment(input: object, mode: 0o600) {
			checkCancellation();
			if (!selected || hasAgent(selected.document) || mode !== 0o600) {
				throw new MaterialFailure("ACCEPTANCE_FILE_DEPLOYMENT_UPDATE_INVALID");
			}
			if (selected.document.services[0].agentIds.length >= maxAgentsPerService) {
				throw new MaterialFailure("ACCEPTANCE_FILE_DEPLOYMENT_LIMIT_EXCEEDED");
			}
			const original = selected.snapshot;
			const updated = structuredClone(selected.document);
			updated.services[0].agentIds.push(agentId);
			localOperation("ACCEPTANCE_FILE_DEPLOYMENT_UPDATE_INVALID", () => {
				if (!isDeepStrictEqual(input, updated)) throw new Error();
			});
			const bytes = Buffer.from(`${JSON.stringify(updated, null, 2)}\n`, "utf8");
			if (bytes.byteLength > maxConfigurationBytes) {
				throw new MaterialFailure("ACCEPTANCE_FILE_DEPLOYMENT_LIMIT_EXCEEDED");
			}
			checkUnchanged(original);
			localOperation("ACCEPTANCE_FILE_DEPLOYMENT_WRITE_FAILED", () => {
				const directory = dirname(deploymentPath);
				const lockPath = join(directory, ".file-deployment.accept.lock");
				const stagingPath = join(directory, `.file-deployment.accept-${randomUUID()}`);
				let lock: BigIntStats | undefined;
				let staged: BigIntStats | undefined;
				try {
					const lockFd = openSync(lockPath, "wx", 0o600);
					try {
						lock = fstatSync(lockFd, { bigint: true });
					} finally {
						closeSync(lockFd);
					}
					checkUnchanged(original);
					const stagingFd = openSync(stagingPath, "wx", 0o600);
					try {
						staged = fstatSync(stagingFd, { bigint: true });
						fchmodSync(stagingFd, 0o600);
						writeFileSync(stagingFd, bytes);
					} finally {
						closeSync(stagingFd);
					}
					checkUnchanged(original);
					checkCancellation();
					renameSync(stagingPath, deploymentPath);
					selected = undefined;
				} finally {
					unlinkOwned(stagingPath, staged);
					unlinkOwned(lockPath, lock);
				}
			});
		},
	};
}
