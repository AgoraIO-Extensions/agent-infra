import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { type ResultSnapshot, profileKey, unpack } from "./preflight-results.ts";
import { readRetainedCapacityResults } from "./retained-capacity.ts";
import {
	type RetainedSdkCapacityAuthority,
	assertRetainedSdkCapacityMount,
	retainedSdkCandidateEvidencePath,
	retainedSdkValidationEvidencePath,
} from "./retained-sdk-capacity.ts";

type Plan = Parameters<typeof assertRetainedSdkCapacityMount>[0];
type Target = Plan["retained"][number];
type CompletionResults = Pick<ReturnType<typeof readRetainedCapacityResults>, "profiles" | "measurements">;
type ReadEvidence = Parameters<typeof assertRetainedSdkCapacityMount>[2];

type Protection =
	| { kind: "unprotected" }
	| {
			kind: "protected-apply";
			sourceSha: string;
			ledger: {
				includes(target: Target): boolean;
				completed(target: Target, results: CompletionResults): boolean;
			};
	  };

type SelectedMount = {
	kind: "sdk";
	sourceSha: string;
	plan: Plan;
	manifest: string;
	protection: Protection;
	mode: { kind: "live" } | { kind: "archive"; archiveFile: string; capacityInputSha256: string };
	results: {
		readProfiles(): Uint8Array;
		readCapacity: ReadEvidence;
		authority: { kind: "same-source" } | { kind: "originals"; read(): RetainedSdkCapacityAuthority };
	};
};

const inputInvalid = "PREFLIGHT_CAPACITY_MOUNT_INPUT_INVALID";
const missing = "RETAINED_SDK_CAPACITY_MISSING";
const drift = "RETAINED_SDK_CAPACITY_INPUT_DRIFT";
const allowed = /^RETAINED_SDK_CAPACITY_(?:INPUT_DRIFT|MISSING|MOUNT_DRIFT|AMBIGUOUS)$/u;
const sourcePattern = /^[a-f0-9]{40}$/u;
const sha256 = /^[a-f0-9]{64}$/u;

function verifyCompletion(
	{ protection, sourceSha, plan }: SelectedMount,
	profiles: Buffer,
) {
	if (protection.kind === "unprotected") return;
	if (protection.kind !== "protected-apply") throw new Error(inputInvalid);
	if (protection.sourceSha !== sourceSha) throw new Error(inputInvalid);
	const { ledger } = protection;
	if (typeof ledger?.includes !== "function" || typeof ledger.completed !== "function") throw new Error(missing);
	const { profiles: selected, measurements } = readRetainedCapacityResults({
		source: sourceSha,
		capacity: "",
		files: { [profileKey]: profiles.toString("base64") },
	});
	for (const target of plan.retained) {
		const included = ledger.includes(target);
		if (typeof included !== "boolean") throw new Error(inputInvalid);
		if (included && ledger.completed(target, { profiles: selected, measurements }) !== true) {
			throw new Error(missing);
		}
	}
}

function readArchive(
	mode: SelectedMount["mode"],
	sourceSha: string,
	profiles: Buffer,
): ResultSnapshot | undefined {
	if (mode.kind === "live") return;
	if (mode.kind !== "archive" || !isAbsolute(mode.archiveFile) || !sha256.test(mode.capacityInputSha256)) {
		throw new Error(inputInvalid);
	}
	const [snapshot, ...other] = unpack(readFileSync(mode.archiveFile, "utf8"));
	if (!snapshot || other.length || snapshot.source !== sourceSha ||
		snapshot.capacity !== mode.capacityInputSha256 ||
		snapshot.files[profileKey] !== profiles.toString("base64")) {
		throw new Error(inputInvalid);
	}
	return snapshot;
}

function archiveReader(
	archive: ResultSnapshot,
	read: ReadEvidence,
	key: (hash: string) => string,
): ReadEvidence {
	return hash => {
		if (!sha256.test(hash)) throw new Error(inputInvalid);
		const local = read(hash);
		if (!local || archive.files[key(hash)] !== Buffer.from(local).toString("base64")) {
			throw new Error(inputInvalid);
		}
		return local;
	};
}

/** Check the selected SDK mount, or use this as verifyTemplatePreflightLive's verifyMount callback. */
export function verifyTemplatePreflightMount(input: SelectedMount | { kind: "no-sdk" }) {
	if (input.kind === "no-sdk") return;
	try {
		const { kind, plan, manifest, sourceSha, mode, results } = input;
		if (kind !== "sdk" || !sourcePattern.test(sourceSha) ||
			[plan.current, ...plan.retained].some(target => target.sourceSha !== sourceSha) ||
			!input.protection ||
			(results.authority.kind !== "same-source" && results.authority.kind !== "originals")) {
			throw new Error(inputInvalid);
		}
		const profiles = Buffer.from(results.readProfiles());
		verifyCompletion(input, profiles);
		const archive = readArchive(mode, sourceSha, profiles);
		const readCapacity = (hash: string) => results.readCapacity(hash);
		const readEvidence = archive
			? archiveReader(archive, readCapacity, hash => `evidence/capacity/${hash}.json`)
			: readCapacity;
		let authority: RetainedSdkCapacityAuthority | undefined;
		if (results.authority.kind === "originals") {
			authority = results.authority.read();
			if (!authority || !Array.isArray(authority.originals) || !authority.originals.length) throw new Error(drift);
			if (archive) {
				const selected = authority;
				authority = {
					...selected,
					readValidation: archiveReader(archive, hash => selected.readValidation(hash), retainedSdkValidationEvidencePath),
					measurement: {
						...selected.measurement,
						readCandidate: archiveReader(archive, hash => selected.measurement.readCandidate(hash), retainedSdkCandidateEvidencePath),
					},
				};
			}
		}
		assertRetainedSdkCapacityMount(plan, manifest, readEvidence, profiles, authority);
	} catch (error) {
		const code = error instanceof Error ? error.message : "";
		throw new Error(allowed.test(code) ? code : inputInvalid);
	}
}
