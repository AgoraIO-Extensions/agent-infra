import { completedAttempt } from "./preview-slot-writer.ts";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	exportSnapshot,
	pack,
	parseStatus,
	preflightCapacityInputSha256,
	profileKey,
	type ResultSnapshot,
	restore,
	snapshotAdoptionKeys,
	unpack,
} from "./preflight-results.ts";
import {
	appendFileSync,
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { prefixPattern } from "../release/image-mirror.ts";
import type { PreparedP3Access } from "./preview-bootstrap.ts";
import type { PreviewRecoveryAdmission } from "./preview-recovery.ts";
import { installedManifestImages } from "./preview-release.ts";
import { matchesInstalledPreviewSlot, previewNamespace, previewSlot, type PreviewSlot } from "./preview-slot.ts";

const storeName = "preview-installation-material";
const uidKey = "agent-infra.agora.io/namespace-uid";
const installationKey = "agent-infra.agora.io/bootstrap-id";
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const marker = "installation.json";
// Exact outputs of the private generate-material step. Source-provided values stay in the protected input.
const generatedFiles = new Set([
	"platform-database-url",
	"directory-database-url",
	"directory-migration-database-url",
	"postgres-admin-password",
	"postgres-initialization.sql",
	"api-proxy-token",
	"service-token",
	"directory-read-token",
	"worker-keyring.pem",
	"encryption-public.pem",
	"encryption-public.json",
	"runtime-grant.pem",
	"runtime-grant-public.pem",
	"object-storage-access-key-id",
	"object-storage-secret-access-key",
	"object-storage-credentials.json",
	"file-signing.pem",
	"file-signing-public.pem",
	"skill-signer.pem",
	"skill-signer-public.pem",
	"directory-ca.key",
	"directory-ca.crt",
	"directory-tls.key",
	"directory-tls.crt",
]);
export type PreviewInstallationSlot = { laneRoot: string; kubeconfig: string; id?: PreviewSlot };
type Slot = PreviewInstallationSlot;
const selection = (slot: Slot) => previewSlot(slot.id);
type Identity = { uid: string; installationId: string; createdAt: string };
type Materials = Record<string, string>;
type Prepared = {
	identity?: Identity;
	projected: Set<string>;
	stored?: Materials;
};

function check(ok: unknown, message: string): asserts ok {
	if (!ok) throw new Error(message);
}
function capture(
	command: string,
	args: string[],
	env = process.env,
	input?: string,
	cwd?: string,
	timeout = 60_000,
	privateLog?: number,
): string {
	const result = spawnSync(command, args, {
		env,
		input,
		cwd,
		timeout,
		maxBuffer: 16 * 1024 * 1024,
	});
	if (privateLog !== undefined) {
		if (result.stdout?.length) appendFileSync(privateLog, result.stdout);
		if (result.stderr?.length) appendFileSync(privateLog, result.stderr);
	}
	check(result.status === 0, "PREVIEW_INSTALLATION_COMMAND_FAILED");
	return result.stdout.toString("utf8").trim();
}
function json(raw: string) {
	try {
		return raw ? JSON.parse(raw) : undefined;
	} catch {
		throw new Error("PREVIEW_INSTALLATION_RESPONSE_INVALID");
	}
}
function kube(slot: Slot, args: string[], input?: string) {
	return capture(
		"kubectl",
		["--kubeconfig", slot.kubeconfig, "--request-timeout=30s", ...args],
		process.env,
		input,
	);
}
export function loadPreviewLane(slot: Slot) {
	const selected = selection(slot);
	const settings = json(
		readFileSync(
			join(slot.laneRoot, "environments", selected, "lane.json"),
			"utf8",
		),
	);
	check(
		settings?.namespace === previewNamespace(selected) &&
			(settings.environment === selected || (selected === "p1" && settings.environment === undefined)) &&
			settings.release === "agent-infra" &&
			settings.cluster?.kubeSystemUid,
		"PREVIEW_INSTALLATION_LANE_INVALID",
	);
	return settings;
}
function liveNamespace(slot: Slot) {
	const { namespace, cluster } = loadPreviewLane(slot);
	const system = json(
		kube(slot, ["get", "namespace", "kube-system", "-o", "json"]),
	);
	check(
		system?.metadata?.uid === cluster.kubeSystemUid,
		"PREVIEW_INSTALLATION_CLUSTER_MISMATCH",
	);
	const live = json(
		kube(slot, [
			"get",
			"namespace",
			namespace,
			"--ignore-not-found",
			"-o",
			"json",
		]),
	);
	if (live === undefined) return undefined;
	check(
		live?.metadata && typeof live.metadata === "object",
		"PREVIEW_INSTALLATION_NAMESPACE_MISMATCH",
	);
	return live.metadata;
}
function namespaceIdentity(
	slot: Slot,
	meta: ReturnType<typeof liveNamespace>,
): Identity | undefined {
	if (!meta) return undefined;
	const installationId = meta?.labels?.[installationKey];
	check(
		meta?.name === loadPreviewLane(slot).namespace &&
			uuid.test(meta.uid) &&
			uuid.test(installationId) &&
			meta.labels["agent-infra.agora.io/environment"] === selection(slot) &&
			Number.isFinite(Date.parse(meta.creationTimestamp)),
		"PREVIEW_INSTALLATION_NAMESPACE_MISMATCH",
	);
	return { uid: meta.uid, installationId, createdAt: meta.creationTimestamp };
}
function identity(slot: Slot): Identity | undefined {
	const meta = liveNamespace(slot);
	check(!meta?.deletionTimestamp, "PREVIEW_INSTALLATION_NAMESPACE_MISMATCH");
	return namespaceIdentity(slot, meta);
}
function materialDir(slot: Slot) {
	const dir = join(realpathSync(slot.laneRoot), ".secrets", selection(slot), "material");
	check(realpathSync(dir) === dir, "PREVIEW_INSTALLATION_PATH_INVALID");
	return dir;
}
function materialFile(dir: string, name: string) {
	check(
		/^[a-z0-9][a-z0-9.-]{0,127}$/u.test(name),
		"PREVIEW_INSTALLATION_PATH_INVALID",
	);
	const file = join(dir, name);
	const stat = lstatSync(file, { throwIfNoEntry: false });
	check(
		!stat || (stat.isFile() && stat.nlink === 1),
		"PREVIEW_INSTALLATION_PATH_INVALID",
	);
	return file;
}
function readStore(slot: Slot, id: Identity): Materials | undefined {
	const { namespace } = loadPreviewLane(slot);
	const object = json(
		kube(slot, [
			"-n",
			namespace,
			"get",
			"secret",
			storeName,
			"--ignore-not-found",
			"-o",
			"json",
		]),
	);
	if (!object) return undefined;
	const meta = object.metadata;
	check(
		meta?.namespace === namespace &&
			meta.name === storeName &&
			!meta.deletionTimestamp &&
			object.type === "Opaque" &&
			object.immutable === true &&
			meta.annotations?.[uidKey] === id.uid &&
			meta.annotations?.[installationKey] === id.installationId &&
			meta.ownerReferences?.some(
				(ref: {
					kind: string;
					apiVersion: string;
					name: string;
					uid: string;
				}) =>
					ref.kind === "Namespace" &&
					ref.apiVersion === "v1" &&
					ref.name === namespace &&
					ref.uid === id.uid,
			),
		"PREVIEW_INSTALLATION_STORE_MISMATCH",
	);
	return validateMaterials(object.data ?? {});
}
function validateMaterials(data: Materials): Materials {
	check(
		typeof data === "object" &&
			!Array.isArray(data) &&
			Object.entries(data).every(
				([name, value]) =>
					generatedFiles.has(name) &&
					typeof value === "string" &&
					value.length > 0 &&
					Buffer.from(value, "base64").toString("base64") === value,
			),
		"PREVIEW_INSTALLATION_STORE_INVALID",
	);
	return data;
}
function revisions(slot: Slot, run = capture) {
	const { release, namespace } = loadPreviewLane(slot);
	const rows = json(
		run("helm", [
			"--kubeconfig",
			slot.kubeconfig,
			"list",
			"--namespace",
			namespace,
			"--all",
			"--filter",
			"^" + release + "$",
			"-o",
			"json",
		]),
	);
	check(
		Array.isArray(rows) &&
			rows.length <= 1 &&
			rows.every(
				(row) => row?.namespace === namespace && row?.name === release,
			),
		"PREVIEW_INSTALLATION_RELEASE_INVALID",
	);
	return rows;
}
export function deployedPreviewRevision(slot: Slot, run = capture): number {
	const [row] = revisions(slot, run);
	const revision = Number(row?.revision);
	check(row?.status === "deployed" && Number.isSafeInteger(revision) && revision > 0,
		"PREVIEW_ACCEPT_REVISION_UNAVAILABLE");
	return revision;
}

function installationMarker(slot: Slot, file: string, id: Identity) {
	const { namespace } = loadPreviewLane(slot);
	const value = existsSync(file)
		? json(readFileSync(file, "utf8"))
		: {
				schemaVersion: 1,
				environment: selection(slot),
				namespace,
				installationId: id.installationId,
				createdAt: id.createdAt,
			};
	check(
		value?.installationId === id.installationId &&
			(value.namespaceUid === undefined || value.namespaceUid === id.uid) &&
			value.namespace === namespace &&
			value.environment === selection(slot) &&
			value.schemaVersion === 1,
		"PREVIEW_INSTALLATION_ID_MISMATCH",
	);
	return value;
}
function bindInstallation(slot: Slot, dir: string, id: Identity) {
	const file = materialFile(dir, marker);
	const value = installationMarker(slot, file, id);
	writeFileSync(
		file,
		JSON.stringify({ ...value, namespaceUid: id.uid }, null, 2) + "\n",
		{ mode: 0o600 },
	);
}

// Call after projecting the private input and before bootstrap can generate previously missing files.
export function restorePreviewMaterial(slot: Slot, expectedUid?: string | null): Prepared {
	const dir = materialDir(slot);
	const projected = new Set(readdirSync(dir));
	const id = identity(slot);
	check(expectedUid === undefined || (id?.uid ?? null) === expectedUid, "PREVIEW_INSTALLATION_NAMESPACE_CHANGED");
	if (!id) {
		if (projected.has(marker)) {
			const installed = json(readFileSync(materialFile(dir, marker), "utf8"));
			check(
				installed?.namespaceUid === undefined,
				"PREVIEW_INSTALLATION_ID_MISMATCH",
			);
		}
		return { projected };
	}
	const stored = readStore(slot, id);
	if (!stored)
		check(revisions(slot).length === 0, "PREVIEW_INSTALLATION_STORE_MISSING");
	bindInstallation(slot, dir, id);
	for (const [name, value] of Object.entries(stored ?? {})) {
		const file = materialFile(dir, name);
		const bytes = Buffer.from(value, "base64");
		if (existsSync(file))
			check(
				readFileSync(file).equals(bytes),
				"PREVIEW_INSTALLATION_PROJECTED_CONFLICT",
			);
		else writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
	}
	check(
		isDeepStrictEqual(id, identity(slot)),
		"PREVIEW_INSTALLATION_NAMESPACE_CHANGED",
	);
	return { identity: id, projected, stored };
}

// Keep the bytes generated between projection and bootstrap. Source credentials always come from the protected input.
export function persistPreviewMaterial(slot: Slot, prepared: Prepared, beforeCreate?: () => void): void {
	const { namespace } = loadPreviewLane(slot);
	const dir = materialDir(slot);
	const id = identity(slot);
	check(
		id && (!prepared.identity || isDeepStrictEqual(prepared.identity, id)),
		"PREVIEW_INSTALLATION_NAMESPACE_CHANGED",
	);
	const file = json(readFileSync(materialFile(dir, marker), "utf8"));
	check(
		file?.namespaceUid === id.uid &&
			file.installationId === id.installationId &&
			file.namespace === namespace &&
			file.environment === selection(slot) &&
			file.schemaVersion === 1,
		"PREVIEW_INSTALLATION_ID_MISMATCH",
	);
	const data: Materials = {};
	for (const name of readdirSync(dir)) {
		if (
			name === marker ||
			(prepared.projected.has(name) &&
				!Object.hasOwn(prepared.stored ?? {}, name))
		)
			continue;
		data[name] = readFileSync(materialFile(dir, name)).toString("base64");
	}
	validateMaterials(data);
	if (prepared.stored)
		check(
			isDeepStrictEqual(prepared.stored, data),
			"PREVIEW_INSTALLATION_MATERIAL_CHANGED",
		);
	else {
		const body = {
			apiVersion: "v1",
			kind: "Secret",
			type: "Opaque",
			immutable: true,
			metadata: {
				name: storeName,
				namespace,
				annotations: { [uidKey]: id.uid, [installationKey]: id.installationId },
				ownerReferences: [
					{ apiVersion: "v1", kind: "Namespace", name: namespace, uid: id.uid },
				],
			},
			data,
		};
		const input = JSON.stringify(body);
		// A local refusal must not enter the lost-response path. Once sent, the
		// exact Secret and installation still have to be read back.
		beforeCreate?.();
		try {
			kube(slot, ["-n", namespace, "create", "-f", "-", "-o", "name"], input);
		} catch {
			/* The API may have committed before the acknowledgement arrived. Read back the same named object. */
		}
	}
	check(
		isDeepStrictEqual(data, readStore(slot, id)) &&
			isDeepStrictEqual(id, identity(slot)),
		"PREVIEW_INSTALLATION_PERSIST_FAILED",
	);
}

type Preflight = {
	laneRoot: string;
	sourceSha: string;
	work: string;
	env: NodeJS.ProcessEnv;
};

export function checkArchiveProjection(snapshot: ResultSnapshot, configuration: Record<string, Record<string, string>>,
	compute?: Parameters<typeof preflightCapacityInputSha256>[1]) {
	const capacity = configuration?.worker?.["session-capacity.json"];
	check(typeof capacity === "string" && preflightCapacityInputSha256(Buffer.from(capacity, "base64"), compute) === snapshot.capacity &&
		[profileKey, ...snapshotAdoptionKeys(snapshot)].every(key => {
			const [role, name] = key.split("/");
			return configuration[role!]?.[name!] === snapshot.files[key];
		}), "PREVIEW_PREFLIGHT_ARCHIVE_MISMATCH");
}

export function activeArchive(slot: Slot, beforeRead?: () => void) {
	// A valid list start cannot authorize a later get values.
	const run: typeof capture = (...args) => {
		beforeRead?.();
		return capture(...args);
	};
	beforeRead?.();
	const { namespace } = loadPreviewLane(slot);
	beforeRead?.();
	const [row] = revisions(slot, run);
	if (!row) return undefined;
	const revision = String(row.revision);
	check(
		row.status === "deployed" && /^[1-9]\d*$/u.test(revision),
		"PREVIEW_INSTALLATION_RELEASE_UNSETTLED",
	);
	const values = json(
		run("helm", [
			"--kubeconfig",
			slot.kubeconfig,
			"get",
			"values",
			row.name,
			"--namespace",
			namespace,
			"--revision",
			revision,
			"-o",
			"json",
		]),
	);
	if (values?.deploymentPreflightResults === undefined) return undefined;
	const snapshots = unpack(values.deploymentPreflightResults);
	const snapshot = snapshots[0];
	const agent = values.agentWorkloadScheduling?.enabled === true && values.agentWorkloadScheduling.compute === "acs" ? "acs" : "eci";
	const session = values.sessionRuntimeScheduling?.enabled === true && values.sessionRuntimeScheduling.compute === "acs" ? "acs" : "eci";
	check(
		snapshots.length === 1 &&
			snapshot &&
			typeof values.deploymentPreflightResults === "string" &&
			matchesInstalledPreviewSlot(values.previewSlot?.slot, selection(slot)) &&
			values.previewSlot?.sourceSha === snapshot.source &&
			Boolean(snapshot.codexOnly) === (agent === "acs" || session === "acs"),
		"PREVIEW_PREFLIGHT_ARCHIVE_MISMATCH",
	);
	checkArchiveProjection(snapshot, values.configuration, { agent, session });
	return {
		revision, snapshot, encoded: values.deploymentPreflightResults,
		origin: values.previewSlot, installationId: values.postgres?.bootstrapInstallationId,
	};
}

export function preparePreviewPreflight({
	laneRoot,
	sourceSha,
	work,
	env,
}: Preflight): string {
	let log: number | undefined;
	let step: string | undefined;
	try {
		if (env.AGENT_INFRA_PREVIEW_LOG_FILE) {
			const file = env.AGENT_INFRA_PREVIEW_LOG_FILE;
			check(
				isAbsolute(file) && realpathSync(file) === file,
				"PREVIEW_PREFLIGHT_LOG_INVALID",
			);
			log = openSync(
				file,
				constants.O_WRONLY |
					constants.O_APPEND |
					constants.O_NOFOLLOW |
					constants.O_NONBLOCK,
			);
			const stat = fstatSync(log);
			check(
				stat.isFile() &&
					stat.nlink === 1 &&
					stat.uid === process.getuid?.() &&
					(stat.mode & 0o077) === 0,
				"PREVIEW_PREFLIGHT_LOG_INVALID",
			);
		}
		// Setting a step permits diagnostic writes only after checking the opened descriptor.
		step = "release-source";
		const kubeconfig = env.AGENT_INFRA_KUBECONFIG;
		check(
			kubeconfig &&
				env.AGENT_INFRA_RELEASE_FILE &&
				/^[a-f0-9]{40}$/u.test(sourceSha) &&
				json(readFileSync(env.AGENT_INFRA_RELEASE_FILE, "utf8"))?.source
					?.sha === sourceSha,
			"PREVIEW_PREFLIGHT_SOURCE_MISMATCH",
		);
		const slot = { laneRoot, kubeconfig };
		step = "installation-identity";
		const id = identity(slot);
		check(id, "PREVIEW_INSTALLATION_STORE_MISSING");
		step = "installation-store";
		check(readStore(slot, id), "PREVIEW_INSTALLATION_STORE_MISSING");
		const root = join(laneRoot, ".secrets", "p1");
		step = "tools";
		const tools = capture(
			process.execPath,
			[join(laneRoot, "scripts", "deployment-tools.mjs")],
			env,
		);
		check(
			env.GITHUB_WORKSPACE && tools === realpathSync(env.GITHUB_WORKSPACE),
			"PREVIEW_PREFLIGHT_TOOLS_MISMATCH",
		);
		// Only install or execute tools from the private helper's protected-main checkout.
		step = "pnpm-install";
		capture(
			"pnpm",
			[
				"install",
				"--frozen-lockfile",
				"--ignore-scripts",
				"--filter",
				".",
				"--filter",
				"@agent-infra/platform-worker...",
				"--filter",
				"@agent-infra/image-registry...",
			],
			env,
			undefined,
			tools,
			15 * 60_000,
			log,
		);
		step = "pnpm-build";
		capture(
			"pnpm",
			[
				"--filter",
				"@agent-infra/agent-runtime...",
				"--filter",
				"@agent-infra/model-catalog...",
				"--filter",
				"@agent-infra/image-registry...",
				"run",
				"build",
			],
			env,
			undefined,
			tools,
			15 * 60_000,
			log,
		);
		const status = () =>
			parseStatus(
				capture(
					process.execPath,
					[
						join(laneRoot, "scripts", "template-preflight.mjs"),
						"--env",
						"p1",
						"--cache-status",
					],
					env,
				),
			);
		step = "evidence";
		let checked = status();
		const archived = activeArchive(slot);
		const reuse =
			archived &&
			archived.snapshot.source === sourceSha &&
			archived.snapshot.capacity === checked.capacityInputSha256;
		if (reuse) {
			restore(root, sourceSha, checked.releaseScoped, archived.snapshot);
			checked = status();
		}
		const measure = (phase: string) => {
			const result = spawnSync(
				"bash",
				[join(laneRoot, "deploy.sh"), "p1", phase],
				{
					env: {
						...env,
						...(!reuse || !checked.sameInstallation
							? { AGENT_INFRA_PREFLIGHT_FORCE_RETAINED: "1" }
							: {}),
					},
					cwd: laneRoot,
					timeout: 120 * 60_000,
					stdio: ["ignore", log ?? "ignore", log ?? "ignore"],
				},
			);
			check(result.status === 0, "PREVIEW_PREFLIGHT_MEASUREMENT_FAILED");
		};
		if (!reuse || !checked.sameInstallation || !checked.current)
			measure("preflight");
		if (!reuse || !checked.sameInstallation || !status().retained)
			measure("preflight-retained");
		checked = status();
		const snapshot = exportSnapshot(root, sourceSha, checked);
		if (reuse) {
			const [current] = revisions(slot);
			check(
				current?.status === "deployed" &&
					String(current.revision) === archived.revision,
				"PREVIEW_PREFLIGHT_REVISION_MISMATCH",
			);
		}
		check(
			isDeepStrictEqual(id, identity(slot)),
			"PREVIEW_INSTALLATION_NAMESPACE_CHANGED",
		);
		const file = materialFile(realpathSync(work), "preview-preflight-results");
		writeFileSync(file, pack(snapshot, []), { mode: 0o600 });
		return file;
	} catch {
		if (step && log !== undefined) {
			try {
				writeSync(log, `PREVIEW_PREFLIGHT_PREPARATION_FAILED ${step}\n`);
			} catch {
				// The public failure code also covers a private log write failure.
			}
		}
		throw new Error("PREVIEW_PREFLIGHT_PREPARATION_FAILED");
	} finally {
		if (log !== undefined) closeSync(log);
	}
}

// Helm's Secret driver silently skips unreadable release records. Compare metadata before trusting its decoded history.
function helmRecords(slot: Slot) {
	const { namespace, release } = loadPreviewLane(slot);
	const columns = [
		"{{.metadata.name}}",
		"{{.metadata.uid}}",
		"{{.metadata.resourceVersion}}",
		'{{index .metadata.labels "version"}}',
		'{{index .metadata.labels "status"}}',
	];
	const output = kube(slot, [
		"get",
		"secrets",
		"-n",
		namespace,
		"--field-selector",
		"type=helm.sh/release.v1",
		"-o",
		"go-template={{range .items}}" + columns.join("|") + '{{"\\n"}}{{end}}',
	]);
	const prefix = "sh.helm.release.v1." + release + ".v";
	return output
		.split("\n")
		.filter((line) => {
			const name = line.split("|", 1)[0] ?? "";
			return name.slice(0, name.lastIndexOf(".v") + 2) === prefix;
		})
		.map((line) => {
			const [name, uid, version, revision, status, ...extra] = line.split("|");
			check(
				!extra.length &&
					name === prefix + revision &&
					/^[1-9]\d*$/u.test(revision ?? "") &&
					uid &&
					uuid.test(uid) &&
					version &&
					status,
				"PREVIEW_SLOT_HISTORY_INVALID",
			);
			return { revision: Number(revision), status, uid, version };
		})
		.sort((a, b) => a.revision - b.revision);
}

function helm(slot: Slot, args: string[]) {
	return json(capture("helm", ["--kubeconfig", slot.kubeconfig, ...args, "-n", loadPreviewLane(slot).namespace, "-o", "json"]));
}

function validWriter(runId: unknown, attempt: unknown): boolean {
	return (
		typeof runId === "string" &&
		/^[1-9]\d{0,15}$/u.test(runId) &&
		typeof attempt === "string" &&
		/^[1-9]\d{0,8}$/u.test(attempt)
	);
}

function readStatusMarker(slot: Slot, checkMarker?: (raw: string) => void) {
	const raw = kube(slot, ["get", "secret", "preview-slot-status", "-n", loadPreviewLane(slot).namespace, "--ignore-not-found", "-o", "json"]);
	checkMarker?.(raw);
	return json(raw);
}

/** The namespace's data belongs to a branch until the namespace is destroyed. */
export function assertPreviewBranch(slot: Slot, expected?: string, initial = liveNamespace(slot), checkMarker?: (raw: string) => void): string | undefined {
	const { namespace } = loadPreviewLane(slot);
	if (!initial) return;
	const id = namespaceIdentity(slot, initial);
	check(
		id && !initial.deletionTimestamp,
		"PREVIEW_INSTALLATION_NAMESPACE_MISMATCH",
	);
	const records = helmRecords(slot);
	const [row] = revisions(slot);
	let emptyMarker;
	let branch: string | undefined;
	if (row) {
		const history = helm(slot, [
			"history",
			row.name,
			"--max",
			String(records.length),
		]);
		check(
			Array.isArray(history) &&
				history.length > 0 &&
				history.length === records.length,
			"PREVIEW_SLOT_HISTORY_INVALID",
		);
		for (const [i, entry] of history.entries()) {
			check(
				Number.isSafeInteger(entry?.revision) &&
					entry.revision > 0 &&
					(!i || entry.revision > history[i - 1].revision) &&
					entry.revision === records[i]?.revision &&
					entry.status === records[i]?.status &&
					[
						"deployed",
						"superseded",
						"failed",
						"pending-install",
						"pending-upgrade",
						"pending-rollback",
						"uninstalling",
						"uninstalled",
					].includes(entry.status),
				"PREVIEW_SLOT_HISTORY_INVALID",
			);
			const values = helm(slot, [
				"get",
				"values",
				row.name,
				"--revision",
				String(entry.revision),
			]);
			const owner = values?.previewSlot;
			check(
				owner && matchesInstalledPreviewSlot(owner.slot, selection(slot)) &&
					typeof owner.branch === "string" && owner.branch.length > 0 &&
					(expected === undefined || owner.branch === expected) &&
					(branch === undefined || owner.branch === branch) &&
					typeof owner.sourceSha === "string" &&
					/^[0-9a-f]{40}$/u.test(owner.sourceSha) &&
					validWriter(owner.runId, owner.attempt),
				"PREVIEW_SLOT_OCCUPIED",
			);
			branch = owner.branch;
		}
		const latest = history.at(-1);
		check(
			String(latest.revision) === String(row.revision) &&
				latest.status === row.status,
			"PREVIEW_SLOT_HISTORY_INVALID",
		);
	} else {
		check(!records.length, "PREVIEW_SLOT_HISTORY_INVALID");
		const status = readStatusMarker(slot, checkMarker);
		emptyMarker = status;
		const field = (name: string) =>
			Buffer.from(status?.data?.[name] ?? "", "base64").toString("utf8");
		check(
			status
				? status.metadata?.name === "preview-slot-status" &&
						status.metadata?.namespace === namespace &&
						!status.metadata.deletionTimestamp &&
						(field("state") === "initializing" ||
							(field("state") === "changing" &&
								validWriter(field("runId"), field("attempt")))) &&
						field("freshDestroy") === "true" &&
						!field("revision") &&
						field("intent") !== "destroy"
				: initial.labels?.["agent-infra.agora.io/preview-status"] ===
						"initializing",
			"PREVIEW_SLOT_HISTORY_INVALID",
		);
	}
	const [last] = revisions(slot);
	check(
		isDeepStrictEqual(id, identity(slot)) &&
			last?.revision === row?.revision &&
			last?.status === row?.status &&
			isDeepStrictEqual(records, helmRecords(slot)) &&
			(row || isDeepStrictEqual(emptyMarker, readStatusMarker(slot, checkMarker))),
		"PREVIEW_SLOT_HISTORY_CHANGED",
	);
	return branch;
}

const replaceRun = "agent-infra.agora.io/preview-replace-run";

function initialBranchHash(
	selected: PreviewSlot,
	meta: ReturnType<typeof liveNamespace>,
	writer: { runId: string; attempt: string },
	requestedHash: string,
	lookup: (runId: string, attempt: string) => string,
): string {
	const creator = /^([1-9]\d{0,15})\/([1-9]\d{0,8})$/u.exec(meta.annotations?.[`agent-infra.agora.io/${selected}-created-attempt`] ?? "");
	check(creator && (creator[1] !== writer.runId || Number(creator[2]) <= Number(writer.attempt)), "PREVIEW_SLOT_HISTORY_INVALID");
	const recorded = meta.annotations?.[`agent-infra.agora.io/${selected}-created-branch-sha256`];
	if (recorded === undefined) return creator[1] === writer.runId ? requestedHash : lookup(creator[1]!, creator[2]!);
	check(typeof recorded === "string" && /^[0-9a-f]{64}$/u.test(recorded), "PREVIEW_SLOT_HISTORY_INVALID");
	check(creator[1] !== writer.runId || recorded === requestedHash, "PREVIEW_SLOT_HISTORY_CHANGED");
	return recorded;
}

function deploymentOwnerHash(slot: Slot, meta: NonNullable<ReturnType<typeof liveNamespace>>, requestedHash: string,
	status: { branchSha256?: string }, writer: { runId: string; attempt: string },
	creatorBranchHash: (runId: string, attempt: string) => string, expected?: string, creatorHash?: string,
	checkMarker?: (raw: string) => void) {
	const owner = assertPreviewBranch(slot, expected, meta, checkMarker);
	if (owner) check(spawnSync("git", ["check-ref-format", "refs/heads/" + owner], { stdio: "ignore" }).status === 0, "PREVIEW_SLOT_HISTORY_INVALID");
	const ownerHash = owner ? createHash("sha256").update(owner).digest("hex") :
		(creatorHash ?? initialBranchHash(selection(slot), meta, writer, requestedHash, creatorBranchHash));
	check((!creatorHash || ownerHash === creatorHash) && (!status.branchSha256 || ownerHash === status.branchSha256), "PREVIEW_SLOT_HISTORY_CHANGED");
	return { owner, ownerHash };
}

/** A ready namespace can already have Helm history while its first deployment is incomplete. */
export function previewReadyReplacement(slot: Slot, meta: NonNullable<ReturnType<typeof liveNamespace>>, branch: string,
	status: { branchSha256?: string }, writer: { runId: string; attempt: string }, creatorBranchHash: (runId: string, attempt: string) => string) {
	const id = namespaceIdentity(slot, meta);
	check(id && validWriter(writer.runId, writer.attempt), "PREVIEW_REPLACE_TARGET_INVALID");
	if (meta.annotations?.[replaceRun] === writer.runId + "/" + id.uid) return true;
	const requestedHash = createHash("sha256").update(branch).digest("hex");
	return deploymentOwnerHash(slot, meta, requestedHash, status, writer, creatorBranchHash).ownerHash !== requestedHash;
}

/** Select the occupied installation before entering the private UID-confirmed destroy. */
export function preparePreviewDeployment(
	slot: Slot,
	branch: string,
	status: { state?: string; branchSha256?: string },
	replace: boolean,
	writer: { runId: string; attempt: string },
	destroy: (uid: string) => void,
	creatorBranchHash: (runId: string, attempt: string) => string,
	requiredUid?: string,
	recovery?: PreviewRecoveryAdmission,
	requireReadyInstallation = false,
	prepared?: PreparedP3Access,
): string | null {
	const { namespace } = loadPreviewLane(slot);
	const selected = selection(slot);
	const meta = liveNamespace(slot);
	if (prepared) check(selected === "p3" && !replace && !recovery && status.state === "incomplete" &&
		isDeepStrictEqual(meta, prepared.initial), "PREVIEW_SLOT_HISTORY_CHANGED");
	check(!requireReadyInstallation || (status.state === "deployed" &&
		meta?.labels["agent-infra.agora.io/preview-status"] === "ready" && meta.uid === requiredUid),
		"PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID");
	check(!requiredUid || meta?.uid === requiredUid, "PREVIEW_INSTALLATION_ID_MISMATCH");
	check(!recovery || meta, "PREVIEW_RECOVERY_TARGET_INVALID");
	if (!meta) {
		check(status.state === "empty", "PREVIEW_SLOT_HISTORY_CHANGED");
		return null;
	}
	const id = namespaceIdentity(slot, meta);
	check(id && validWriter(writer.runId, writer.attempt), "PREVIEW_REPLACE_TARGET_INVALID");
	if (recovery) {
		// The ordinary empty-history gate treats freshDestroy as destructive authority. Only this deploy may use read-only admission.
		const mark = readStatusMarker(slot);
		const branchSha256 = createHash("sha256").update(branch).digest("hex");
		check(!replace && status.state === "incomplete" && !meta.deletionTimestamp && recovery.slot === selected &&
			recovery.namespace === namespace && recovery.namespaceUid === id.uid && recovery.installationId === id.installationId &&
			recovery.namespaceResourceVersion === meta.resourceVersion && recovery.branchSha256 === branchSha256 &&
			recovery.runId === writer.runId && recovery.attempt === writer.attempt && mark?.metadata?.uid === recovery.markerUid &&
			mark.metadata.resourceVersion === recovery.resourceVersion, "PREVIEW_RECOVERY_TARGET_INVALID");
		return id.uid;
	}
	const reserved = meta.annotations?.[replaceRun] === writer.runId + "/" + id.uid;
	check(!requiredUid || !reserved, "PREVIEW_INSTALLATION_ID_MISMATCH");
	const file = materialFile(materialDir(slot), marker);
	const input = existsSync(file) ? readFileSync(file) : undefined;
	if (!reserved || !replace) {
		check(!meta.deletionTimestamp && status.state !== "terminating", "PREVIEW_SLOT_OCCUPIED");
		const requestedHash = createHash("sha256").update(branch).digest("hex");
		const initializing = meta.labels["agent-infra.agora.io/preview-status"] === "initializing";
		let creatorHash: string | undefined;
		if (initializing) {
			creatorHash = initialBranchHash(selected, meta, writer, requestedHash, creatorBranchHash);
			check(!status.branchSha256 || status.branchSha256 === creatorHash, "PREVIEW_SLOT_HISTORY_CHANGED");
			const installed = installationMarker(slot, file, id);
			if (creatorHash !== requestedHash) {
				check(!requiredUid, "PREVIEW_INSTALLATION_ID_MISMATCH");
				check(replace, "PREVIEW_SLOT_OCCUPIED");
				check(writer.attempt === "1", "PREVIEW_REPLACE_TARGET_CHANGED");
				check(installed.namespaceUid === undefined, "PREVIEW_INSTALLATION_ID_MISMATCH");
				if (meta.annotations?.[`agent-infra.agora.io/${selected}-prepared-source`]) {
					const [run, attempt] = (meta.annotations[`agent-infra.agora.io/${selected}-created-attempt`] ?? "").split("/");
					check(validWriter(run, attempt) && BigInt(run!) < BigInt(writer.runId) &&
						completedAttempt(run!, attempt!, undefined, selected, false, true), "PREVIEW_REPLACE_TARGET_CHANGED");
				}
			}
			// Namespace creation precedes the RoleBinding needed to read Helm history.
			check(meta.finalizers?.includes(`agent-infra.agora.io/${selected}-bootstrap`) &&
				!meta.annotations?.[`agent-infra.agora.io/${selected}-destroy-uid`] &&
				isDeepStrictEqual(meta, liveNamespace(slot)), "PREVIEW_SLOT_HISTORY_CHANGED");
			if (!prepared) kube(slot, ["apply", "--server-side", "--field-manager=agent-infra-preview-deploy", "-f",
				join(slot.laneRoot, "environments", selected, "deploy-access.yaml")]);
		}
		const { owner, ownerHash } = deploymentOwnerHash(slot, meta, requestedHash, status, writer, creatorBranchHash,
			replace ? undefined : branch, creatorHash, prepared?.checkMarker);
		if (prepared) check(!owner, "PREVIEW_SLOT_HISTORY_INVALID");
		if (ownerHash === requestedHash) return id.uid;
		check(!requiredUid, "PREVIEW_INSTALLATION_ID_MISMATCH");
		check(replace, "PREVIEW_SLOT_OCCUPIED");
		check(writer.attempt === "1", "PREVIEW_REPLACE_TARGET_CHANGED");
		if (initializing && !owner && !readStatusMarker(slot)) {
			// Private destroy requires bootstrap's fresh-slot marker even when the first install stopped before creating it.
			check(isDeepStrictEqual(meta, liveNamespace(slot)), "PREVIEW_SLOT_HISTORY_CHANGED");
			kube(slot, ["create", "-f", "-", "-o", "name"], JSON.stringify({
				apiVersion: "v1", kind: "Secret", metadata: {
					name: "preview-slot-status", namespace,
					ownerReferences: [{ apiVersion: "v1", kind: "Namespace", name: namespace, uid: id.uid }],
				},
				stringData: { state: "initializing", freshDestroy: "true", inventoryComplete: "true",
					...(selected === "p1" ? {} : { slot: selected, namespaceUid: id.uid }) },
			}));
		}
	}
	if (input) check(json(input.toString("utf8"))?.namespaceUid === undefined, "PREVIEW_INSTALLATION_ID_MISMATCH");
	if (!reserved) {
		// The run may resume only on this namespace. A new occupant cannot inherit its UID.
		check(typeof meta.resourceVersion === "string" && meta.resourceVersion, "PREVIEW_REPLACE_TARGET_INVALID");
		const value = writer.runId + "/" + id.uid;
		const patch = [
			{ op: "test", path: "/metadata/uid", value: id.uid },
			{ op: "test", path: "/metadata/resourceVersion", value: meta.resourceVersion },
			meta.annotations
				? { op: "add", path: "/metadata/annotations/" + replaceRun.replace("/", "~1"), value }
				: { op: "add", path: "/metadata/annotations", value: { [replaceRun]: value } },
		];
		const updated = json(kube(slot, ["patch", "namespace", namespace, "--type=json", "-p", JSON.stringify(patch), "-o", "json"]));
		check(updated?.metadata?.uid === id.uid && updated.metadata.annotations?.[replaceRun] === value, "PREVIEW_REPLACE_TARGET_CHANGED");
	}
	try {
		check(preparePreviewDestroy(slot) === id.uid, "PREVIEW_REPLACE_TARGET_CHANGED");
		destroy(id.uid);
		check(!liveNamespace(slot), "PREVIEW_DESTROY_INCOMPLETE");
	} finally {
		// Destroy pins the old UID locally. Bootstrap must see the original protected input.
		if (input) writeFileSync(file, input, { mode: 0o600 });
		else rmSync(file, { force: true });
	}
	return null;
}

function recordedDestroyUid(slot: Slot): string | undefined {
	const selected = selection(slot);
	const fields = [
		"{{.kind}}",
		"{{.type}}",
		"{{.metadata.name}}",
		"{{.metadata.namespace}}",
		"{{.metadata.uid}}",
		"{{.metadata.resourceVersion}}",
		"{{if .metadata.deletionTimestamp}}deleting{{end}}",
		'{{index .metadata.annotations "agent-infra.agora.io/certificate-backup"}}',
		`{{with index .metadata.annotations "agent-infra.agora.io/${selected}-destroy-uid"}}{{.}}{{end}}`,
		`{{with index .metadata.annotations "agent-infra.agora.io/${selected}-destroy-certificate"}}{{.}}{{end}}`,
		"{{if .data}}populated{{end}}",
	];
	const control = "agent-infra-preview-control",
		name = selected + "-certificate-backup";
	const parts = kube(slot, [
		"get",
		"secret",
		name,
		"-n",
		control,
		"-o",
		"go-template=" + fields.join("|"),
	]).split("|");
	check(
		parts.length === fields.length &&
			parts[0] === "Secret" &&
			parts[1] === "Opaque" &&
			parts[2] === name &&
			parts[3] === control &&
			uuid.test(parts[4]!) &&
			parts[5] &&
			!parts[6] &&
			parts[7] === selected,
		"PREVIEW_DESTROY_RECEIPT_INVALID",
	);
	const [, , , , , , , , recorded, state, data] = parts;
	if (!recorded && !state && !data) return undefined;
	check(
		recorded &&
			uuid.test(recorded) &&
			(state === "never-issued" || (state === "saved" && data === "populated")),
		"PREVIEW_DESTROY_RECEIPT_INVALID",
	);
	return recorded;
}

type InstalledImage = { name: string; digest: string; prefixSha256: string };

// An unreadable Helm revision provides no deletion authority. Positive, inconsistent evidence still fails.
function optionalHistoryRead<T>(read: () => T): T | undefined {
	try { return read(); }
	catch (error) {
		if (error instanceof Error && ["PREVIEW_INSTALLATION_COMMAND_FAILED", "PREVIEW_INSTALLATION_RESPONSE_INVALID"].includes(error.message)) return;
		throw error;
	}
}

function revisionImages(values: any, installationId: string, selected: PreviewSlot): InstalledImage[] {
	const release = values?.deploymentRelease;
	const source = release?.source;
	if (values?.bootstrap?.databaseOnly === true || source?.previewSlot === undefined) return [];
	const invalid = "PREVIEW_DESTROY_IMAGE_PROVENANCE_INVALID";
	check(source.previewSlot === selected && source.repository === "AgoraIO-Extensions/agent-infra", invalid);
	const owner = values.previewSlot;
	const refs = values.images;
	if (values.postgres?.bootstrapInstallationId) check(values.postgres.bootstrapInstallationId === installationId, invalid);
	if (!owner?.branch || !owner.sourceSha || !owner.runId || !owner.attempt || !source.sha || !source.branch || !source.branchSha256 ||
		!values.postgres?.bootstrapInstallationId || !values.imageCaches?.images || !release.manifests ||
		!refs?.api || !refs.worker || !refs.web || !refs.directory || !refs.runtimeHost?.repository || !refs.runtimeHost.digest) return [];
	check(matchesInstalledPreviewSlot(owner.slot, selected) && typeof owner.branch === "string" &&
		owner.branch.length > 0 && owner.branch === source.branch && validWriter(owner.runId, owner.attempt) &&
		/^[a-f0-9]{40}$/u.test(source.sha) && owner.sourceSha === source.sha &&
		createHash("sha256").update(owner.branch).digest("hex") === source.branchSha256, invalid);

	const host = refs.runtimeHost.repository;
	const suffix = "/agent-runtime-host";
	check(typeof host === "string" && host.endsWith(suffix), invalid);
	const prefix = host.slice(0, -suffix.length);
	check(prefixPattern.test(prefix) && prefix.endsWith("/preview/" + selected) && Array.isArray(values.imageCaches.images), invalid);
	const prefixSha256 = createHash("sha256").update(prefix).digest("hex");
	const physical: Record<string, string> = {web: refs.web, "platform-api": refs.api, "platform-worker": refs.worker,
		"enterprise-directory-sync": refs.directory, "agent-runtime-host": host + "@" + refs.runtimeHost.digest};
	return installedManifestImages(release.manifests, source.sha, true).map(({name, digest}) => {
		const ref = prefix + "/" + name + "@" + digest;
		if (Object.hasOwn(physical, name)) check(physical[name] === ref, invalid);
		else if (name !== "custom-agent-base") check(values.imageCaches.images.includes(ref), invalid);
		// custom-agent-base is mirrored alongside the workloads and is named only in deploymentRelease.
		return {name, digest, prefixSha256};
	});
}

/** Snapshot installed image references before removing this namespace and its retained Helm history. */
export function installedPreviewImages(slot: Slot, expectedUidHash: string): InstalledImage[] {
	const id = namespaceIdentity(slot, liveNamespace(slot));
	check(id && createHash("sha256").update(id.uid).digest("hex") === expectedUidHash, "PREVIEW_DESTROY_TARGET_CHANGED");
	const records = optionalHistoryRead(() => helmRecords(slot));
	if (!records?.length) return [];
	const release = loadPreviewLane(slot).release;
	const history = optionalHistoryRead(() => helm(slot, ["history", release, "--max", String(records.length)]));
	if (!history) return [];
	check(Array.isArray(history), "PREVIEW_SLOT_HISTORY_INVALID");
	const candidates = new Map<string, InstalledImage>();
	for (const entry of history) {
		const record = records.find(row => row.revision === entry?.revision);
		check(record && record.status === entry.status, "PREVIEW_SLOT_HISTORY_INVALID");
		if (!["deployed", "superseded"].includes(record.status)) continue;
		const values = optionalHistoryRead(() => helm(slot, ["get", "values", release, "--revision", String(record.revision)]));
		for (const image of revisionImages(values, id.installationId, selection(slot))) candidates.set(image.prefixSha256 + "/" + image.name + "@" + image.digest, image);
	}
	const finalRecords = optionalHistoryRead(() => helmRecords(slot));
	if (!finalRecords) return [];
	check(isDeepStrictEqual(records, finalRecords) && isDeepStrictEqual(id, namespaceIdentity(slot, liveNamespace(slot))), "PREVIEW_DESTROY_TARGET_CHANGED");
	return [...candidates.values()];
}

/** Capture only opaque fingerprints for the public destroy target. Private state stays in the slot. */
export function observeDestroyTarget(slot: Slot, runId: string) {
	const { namespace } = loadPreviewLane(slot);
	const before = liveNamespace(slot);
	const id = namespaceIdentity(slot, before);
	const hash = (value: string) => createHash("sha256").update(value).digest("hex");
	if (!id) return { namespaceHash: null, versionHash: null, resuming: false };
	// Until the reader RoleBinding exists the namespace's own version identifies bootstrap progress.
	let version = before.resourceVersion;
	let resuming = false;
	const stage = before.labels?.["agent-infra.agora.io/preview-status"];
	const closing = before.annotations?.[`agent-infra.agora.io/${selection(slot)}-destroy-uid`] === id.uid;
	if (!before.deletionTimestamp && (stage === "ready" || (stage === "initializing" && closing))) {
		const status = readStatusMarker(slot);
		if (status) {
			check(status.metadata?.name === "preview-slot-status" && status.metadata.namespace === namespace &&
				uuid.test(status.metadata.uid) && status.metadata.resourceVersion && !status.metadata.deletionTimestamp,
				"PREVIEW_DESTROY_TARGET_INVALID");
			const field = (key: string) => Buffer.from(status.data?.[key] ?? "", "base64").toString("utf8");
			version = status.metadata.uid + "/" + status.metadata.resourceVersion;
			resuming = field("state") === "changing" && field("intent") === "destroy" && field("runId") === runId;
		}
	} else if (before.deletionTimestamp) {
		// The private writer records the UID and certificate before deleting this namespace.
		resuming = recordedDestroyUid(slot) === id.uid;
	}
	check(typeof version === "string" && version && isDeepStrictEqual(before, liveNamespace(slot)), "PREVIEW_DESTROY_TARGET_CHANGED");
	return { namespaceHash: hash(id.uid), versionHash: hash(version), resuming };
}

/** An empty slot has no destruction receipt. A resumed private destroy revalidates the recorded UID and certificate. */
export function preparePreviewDestroy(slot: Slot): string | undefined {
	const { namespace } = loadPreviewLane(slot);
	const live = liveNamespace(slot);
	const id = namespaceIdentity(slot, live);
	const dir = materialDir(slot);
	if (id && !live.deletionTimestamp) {
		check(
			isDeepStrictEqual(id, identity(slot)),
			"PREVIEW_INSTALLATION_NAMESPACE_CHANGED",
		);
		bindInstallation(slot, dir, id);
		return id.uid;
	}
	const uid = recordedDestroyUid(slot);
	const file = materialFile(dir, marker);
	const installed = existsSync(file) ? json(readFileSync(file, "utf8")) : {};
	check(
		installed &&
			typeof installed === "object" &&
			!Array.isArray(installed) &&
			(installed.namespace === undefined ||
				installed.namespace === namespace) &&
			(installed.environment === undefined || installed.environment === selection(slot)) &&
			(installed.namespaceUid === undefined ||
				installed.namespaceUid === uid) &&
			(!id || id.uid === uid),
		"PREVIEW_DESTROY_UID_MISMATCH",
	);

	const last = liveNamespace(slot);
	check(
		last?.uid === live?.uid &&
			last?.deletionTimestamp === live?.deletionTimestamp,
		"PREVIEW_INSTALLATION_NAMESPACE_CHANGED",
	);
	if (uid) {
		if (id) bindInstallation(slot, dir, id);
		else
			writeFileSync(
				file,
				JSON.stringify({ ...installed, namespaceUid: uid }) + "\n",
				{ mode: 0o600 },
			);
	}
	return uid;
}

// Bind the archived bytes to the revision just deployed, including its mounted API and Worker files.
export function verifyPreviewPreflight(
	slot: Slot,
	revision: number,
	archiveFile: string,
): void {
	try {
		const id = identity(slot);
		const bound = json(
			readFileSync(materialFile(materialDir(slot), marker), "utf8"),
		);
		check(
			id &&
				bound?.namespace === loadPreviewLane(slot).namespace &&
				bound?.environment === selection(slot) &&
				bound?.namespaceUid === id.uid &&
				bound.installationId === id.installationId &&
				readStore(slot, id),
			"PREVIEW_INSTALLATION_ID_MISMATCH",
		);
		const archived = activeArchive(slot);
		const [current] = revisions(slot);
		check(
			isDeepStrictEqual(id, identity(slot)) &&
				current?.status === "deployed" &&
				String(current.revision) === String(revision) &&
				Number.isSafeInteger(revision) &&
				revision > 0 &&
				archived?.revision === String(revision) &&
				archived.encoded === readFileSync(archiveFile, "utf8"),
			"PREVIEW_PREFLIGHT_REVISION_MISMATCH",
		);
	} catch {
		throw new Error("PREVIEW_PREFLIGHT_REVISION_MISMATCH");
	}
}
