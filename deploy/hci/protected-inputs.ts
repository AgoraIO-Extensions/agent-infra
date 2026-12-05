import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { MaterialSpec } from "./materials.ts";
import { digest, object, target } from "./portal.ts";
import { type Candidate, checkCandidate, type Dispatch } from "./publisher.ts";

export const supplierRepository = "AgoraIO-Extensions/agent-infra";
export const supplierWorkflow = `${supplierRepository}/.github/workflows/deploy-agents-anywhere-hci.yml@refs/heads/main`;
export const supplierEnvironment = "agents-anywhere-hci-production";
export const supplierInputs = "/run/agent-infra/hci-supplier";
export const supplierJournal = "/var/lib/agent-infra/hci-supplier/journal";

export type Operation = "status" | "prepare" | "plan" | "apply" | "verify";
const sha = /^[0-9a-f]{40}$/u;
const sha256 = /^[0-9a-f]{64}$/u;
const numericId = /^[1-9][0-9]{0,19}$/u;
const git = promisify(execFile);

function requireInput(
	value: unknown,
	code = "SUPPLIER_PROTECTED_INPUT_INVALID",
): asserts value {
	if (!value) throw new Error(code);
}

function ref(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^[a-zA-Z0-9][a-zA-Z0-9._:/#@-]{0,253}$/u.test(value)
	);
}

function httpsOrigin(value: unknown) {
	requireInput(typeof value === "string");
	const url = new URL(value);
	requireInput(url.protocol === "https:" && url.origin === value);
	return url.origin;
}

function validUntil(value: unknown, now = Date.now()): value is string {
	return typeof value === "string" && Date.parse(value) > now;
}

export async function readProtectedSupplierFile(
	name: string,
	maxBytes = 1024 * 1024,
) {
	requireInput(/^[a-z0-9][a-z0-9._-]{0,100}$/u.test(name));
	let handle;
	try {
		handle = await open(
			join(supplierInputs, name),
			constants.O_RDONLY | constants.O_NOFOLLOW,
		);
		const info = await handle.stat();
		requireInput(
			info.isFile() &&
				info.uid === 0 &&
				(info.mode & 0o027) === 0 &&
				info.size > 0 &&
				info.size <= maxBytes,
		);
		const buffer = await handle.readFile();
		requireInput(buffer.length === info.size);
		return buffer;
	} catch {
		throw new Error("SUPPLIER_EXECUTION_UNAVAILABLE");
	} finally {
		await handle?.close();
	}
}

export async function checkSupplierMounts() {
	try {
		requireInput(process.getuid?.() !== 0 && process.platform === "linux");
		for (const path of [
			"/run/agent-infra",
			supplierInputs,
			"/var/lib/agent-infra",
			"/var/lib/agent-infra/hci-supplier",
		]) {
			const info = await lstat(path);
			requireInput(
				info.isDirectory() &&
					info.uid === 0 &&
					(info.mode & 0o022) === 0 &&
					(await realpath(path)) === path,
			);
		}
		const inputMount = await lstat(supplierInputs);
		requireInput((inputMount.mode & 0o007) === 0);
		const journal = await lstat(supplierJournal);
		requireInput(
			journal.isDirectory() &&
				journal.uid === process.getuid?.() &&
				(journal.mode & 0o077) === 0,
		);
	} catch {
		throw new Error("SUPPLIER_EXECUTION_UNAVAILABLE");
	}
}

export function parseSupplierAuthorization(
	value: unknown,
	input: Dispatch,
	command: Operation,
	env: NodeJS.ProcessEnv,
	now = Date.now(),
) {
	const data = object(value);
	const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt } = env;
	requireInput(
		data.repository === supplierRepository &&
			data.workflow === supplierWorkflow &&
			data.environment === supplierEnvironment &&
			data.executor === input.executor &&
			env.RUNNER_ENVIRONMENT === "self-hosted" &&
			run &&
			numericId.test(run) &&
			data.run === run &&
			attempt &&
			numericId.test(attempt) &&
			data.attempt === attempt &&
			data.command === command &&
			data.privateCommit === input.privateCommit &&
			data.candidateDigest === input.candidateDigest &&
			validUntil(data.expiresAt, now) &&
			digest(data.target) === digest(target),
		"SUPPLIER_AUTHORIZATION_MISMATCH",
	);
	const site = object(data.site);
	const storage = object(site.storage);
	requireInput(
		ref(data.supplierOwner) &&
			ref(site.namespaceUid) &&
			typeof site.nativeConfig === "string" &&
			sha256.test(site.nativeConfig) &&
			typeof site.versionRef === "string" &&
			sha256.test(site.versionRef) &&
			typeof site.storage === "object" &&
			typeof storage.size === "string" &&
			typeof storage.storageClassName === "string" &&
			(storage.accessMode === "ReadWriteOnce" ||
				storage.accessMode === "ReadWriteMany") &&
			storage.volumeMode === "Filesystem",
	);
	const material: MaterialSpec = {
		namespaceUid: site.namespaceUid,
		versionRef: site.versionRef,
		storage: {
			size: storage.size,
			storageClassName: storage.storageClassName,
			accessMode: storage.accessMode,
			volumeMode: storage.volumeMode,
		},
	};
	const deployment = object(data.deployment);
	requireInput(
		typeof deployment.manifestDigest === "string" &&
			sha256.test(deployment.manifestDigest) &&
			ref(deployment.instanceId) &&
			ref(deployment.subjectId),
	);
	return {
		context: {
			repository: supplierRepository,
			workflow: supplierWorkflow,
			environment: supplierEnvironment,
			operation: command,
			executor: input.executor,
			privateCommit: input.privateCommit,
			candidateDigest: input.candidateDigest,
			target,
			expiresAt: data.expiresAt,
		},
		owner: data.supplierOwner,
		writer: { run, attempt },
		material,
		nativeConfig: site.nativeConfig,
		kubernetesOrigin: httpsOrigin(site.kubernetesOrigin),
		adapterOrigin: httpsOrigin(deployment.origin),
		deployedManifest: deployment.manifestDigest,
		instanceId: deployment.instanceId,
		subjectId: deployment.subjectId,
	};
}

export function verifySupplierAuthorizationUnchanged(
	approved: ReturnType<typeof parseSupplierAuthorization>,
	current: ReturnType<typeof parseSupplierAuthorization>,
) {
	requireInput(
		digest(approved) === digest(current),
		"SUPPLIER_AUTHORIZATION_MISMATCH",
	);
}

export async function loadApprovedSupplierCandidate(input: Dispatch) {
	try {
		requireInput(sha.test(input.privateCommit));
		// The owner exposes the current private main mirror read-only via the same protected mount.
		const repository = join(supplierInputs, "private-config.git");
		const config = await lstat(repository);
		requireInput(
			config.isDirectory() && config.uid === 0 && (config.mode & 0o022) === 0,
		);
		const exec = async (...args: string[]) =>
			(
				await git(
					"/usr/bin/git",
					[
						"-c",
						`safe.directory=${repository}`,
						"--git-dir",
						repository,
						...args,
					],
					{
						env: {
							GIT_CONFIG_NOSYSTEM: "1",
							GIT_CONFIG_GLOBAL: "/dev/null",
							GIT_NO_REPLACE_OBJECTS: "1",
							GIT_TERMINAL_PROMPT: "0",
						},
						timeout: 7000,
						maxBuffer: 256 * 1024,
					},
				)
			).stdout.trim();
		const main = await exec(
			"rev-parse",
			"--verify",
			"refs/heads/main^{commit}",
		);
		requireInput(sha.test(main));
		await exec("merge-base", "--is-ancestor", input.privateCommit, main);
		const record = object(
			JSON.parse(
				await exec(
					"cat-file",
					"blob",
					`${input.privateCommit}:agents-anywhere/publisher-candidate.json`,
				),
			),
		);
		requireInput(!Object.hasOwn(record, "privateCommit"));
		const candidate = {
			...record,
			privateCommit: input.privateCommit,
		} as Candidate;
		checkCandidate(candidate, input);

		// These are the source records from the existing private PR, Publish, PR Gate and Daily
		// checks, and the supplier's verified Portal/Demeter inventory. The provider authenticates
		// their native origins before exposing them; the executor binds every record to this run.
		const evidence = object(
			JSON.parse(
				(await readProtectedSupplierFile("release-evidence.json")).toString(
					"utf8",
				),
			),
		);
		const privateReview = object(evidence.privateReview);
		const published = object(evidence.published);
		const checks = object(evidence.prChecks);
		const daily = object(evidence.daily);
		const supplier = object(evidence.supplier);
		requireInput(
			privateReview.repository === "AI/helm" &&
				privateReview.base === "main" &&
				privateReview.mergeCommit === input.privateCommit &&
				privateReview.observedMain === main &&
				ref(privateReview.pullRequest) &&
				published.source === candidate.source &&
				published.image === candidate.image &&
				ref(published.run) &&
				ref(published.artifact) &&
				digest(published) === candidate.published &&
				checks.source === candidate.source &&
				checks.head === candidate.prHead &&
				ref(checks.pullRequest) &&
				checks.conclusion === "success" &&
				digest(checks) === candidate.prChecks &&
				daily.sourceSha === candidate.source &&
				daily.result === "success" &&
				ref(daily.run) &&
				ref(daily.attempt) &&
				typeof daily.validatorSha === "string" &&
				sha.test(daily.validatorSha) &&
				digest(daily) === candidate.daily &&
				supplier.privateCommit === input.privateCommit &&
				supplier.chartCommit === candidate.chartCommit &&
				supplier.chartPackage === candidate.chartPackage &&
				supplier.candidateDigest === input.candidateDigest &&
				ref(supplier.actualChartLoadReceipt) &&
				ref(supplier.nativeMaterialRouteReceipt) &&
				ref(supplier.upstreamSecretExclusionReceipt) &&
				ref(supplier.demeterAuthorizationReceipt),
			"SUPPLIER_RELEASE_EVIDENCE_MISSING",
		);
		return candidate;
	} catch {
		throw new Error("SUPPLIER_RELEASE_EVIDENCE_MISSING");
	}
}

export async function readSupplierWindow(
	input: Dispatch,
	owner: string,
	namespaceUid: string,
) {
	const value = object(
		JSON.parse(
			(await readProtectedSupplierFile("supplier-window.json")).toString(
				"utf8",
			),
		),
	);
	const observed = object(value.channels);
	requireInput(
		value.owner === owner &&
			value.namespaceUid === namespaceUid &&
			value.candidateDigest === input.candidateDigest &&
			digest(value.target) === digest(target) &&
			ref(value.reservation) &&
			validUntil(value.expiresAt) &&
			ref(observed.portal) &&
			ref(observed.pipeline) &&
			ref(observed.operator),
		"SUPPLIER_WRITE_WINDOW_UNCONFIRMED",
	);
	return value.reservation;
}
