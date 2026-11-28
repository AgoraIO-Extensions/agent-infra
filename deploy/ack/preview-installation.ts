import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	adoptionKeys,
	exportSnapshot,
	pack,
	parseStatus,
	profileKey,
	restore,
	unpack,
} from "./preflight-results.ts";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	readdirSync,
	realpathSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

const namespace = "agent-infra-preview-p1";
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
type Slot = { laneRoot: string; kubeconfig: string };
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
): string {
	const result = spawnSync(command, args, {
		env,
		input,
		cwd,
		timeout,
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	});
	check(result.status === 0, "PREVIEW_INSTALLATION_COMMAND_FAILED");
	return result.stdout.trim();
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
function lane(slot: Slot) {
	const settings = json(
		readFileSync(
			join(slot.laneRoot, "environments", "p1", "lane.json"),
			"utf8",
		),
	);
	check(
		settings?.namespace === namespace &&
			settings.release === "agent-infra" &&
			settings.cluster?.kubeSystemUid,
		"PREVIEW_INSTALLATION_LANE_INVALID",
	);
	return settings;
}
function identity(slot: Slot): Identity | undefined {
	const system = json(
		kube(slot, ["get", "namespace", "kube-system", "-o", "json"]),
	);
	check(
		system?.metadata?.uid === lane(slot).cluster.kubeSystemUid,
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
	if (!live) return undefined;
	const meta = live.metadata;
	const installationId = meta?.labels?.[installationKey];
	check(
		meta?.name === namespace &&
			uuid.test(meta.uid) &&
			uuid.test(installationId) &&
			!meta.deletionTimestamp &&
			meta.labels["agent-infra.agora.io/environment"] === "p1" &&
			Number.isFinite(Date.parse(meta.creationTimestamp)),
		"PREVIEW_INSTALLATION_NAMESPACE_MISMATCH",
	);
	return { uid: meta.uid, installationId, createdAt: meta.creationTimestamp };
}
function materialDir(slot: Slot) {
	const dir = join(realpathSync(slot.laneRoot), ".secrets", "p1", "material");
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
function revisions(slot: Slot) {
	const release = lane(slot).release;
	const rows = json(
		capture("helm", [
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
function bindInstallation(dir: string, id: Identity) {
	const file = materialFile(dir, marker);
	const value = existsSync(file)
		? json(readFileSync(file, "utf8"))
		: {
				schemaVersion: 1,
				environment: "p1",
				namespace,
				installationId: id.installationId,
				createdAt: id.createdAt,
			};
	check(
		value?.installationId === id.installationId &&
			(value.namespaceUid === undefined || value.namespaceUid === id.uid) &&
			value.namespace === namespace &&
			value.environment === "p1" &&
			value.schemaVersion === 1,
		"PREVIEW_INSTALLATION_ID_MISMATCH",
	);
	writeFileSync(
		file,
		JSON.stringify({ ...value, namespaceUid: id.uid }, null, 2) + "\n",
		{ mode: 0o600 },
	);
}

// Call after projecting the private input and before bootstrap can generate previously missing files.
export function restorePreviewMaterial(slot: Slot): Prepared {
	const dir = materialDir(slot);
	const projected = new Set(readdirSync(dir));
	const id = identity(slot);
	if (!id) return { projected };
	const stored = readStore(slot, id);
	if (!stored)
		check(revisions(slot).length === 0, "PREVIEW_INSTALLATION_STORE_MISSING");
	bindInstallation(dir, id);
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
export function persistPreviewMaterial(slot: Slot, prepared: Prepared): void {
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
			file.environment === "p1" &&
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
		try {
			kube(
				slot,
				["-n", namespace, "create", "-f", "-", "-o", "name"],
				JSON.stringify(body),
			);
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
function activeArchive(slot: Slot) {
	const [row] = revisions(slot);
	if (!row) return undefined;
	const revision = String(row.revision);
	check(
		row.status === "deployed" && /^[1-9]\d*$/u.test(revision),
		"PREVIEW_INSTALLATION_RELEASE_UNSETTLED",
	);
	const values = json(
		capture("helm", [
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
	const capacity = values.configuration?.worker?.["session-capacity.json"];
	check(
		snapshots.length === 1 &&
			snapshot &&
			typeof capacity === "string" &&
			values.previewSlot?.sourceSha === snapshot.source &&
			createHash("sha256")
				.update(Buffer.from(capacity, "base64"))
				.digest("hex") === snapshot.capacity &&
			[profileKey, ...adoptionKeys].every((key) => {
				const [role, name] = key.split("/");
				return values.configuration?.[role!]?.[name!] === snapshot.files[key];
			}),
		"PREVIEW_PREFLIGHT_ARCHIVE_MISMATCH",
	);
	return { revision, snapshot, encoded: values.deploymentPreflightResults };
}

export function preparePreviewPreflight({
	laneRoot,
	sourceSha,
	work,
	env,
}: Preflight): string {
	let log: number | undefined;
	let readingEvidence = false;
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
		const id = identity(slot);
		check(id && readStore(slot, id), "PREVIEW_INSTALLATION_STORE_MISSING");
		const root = join(laneRoot, ".secrets", "p1");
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
		);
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
		readingEvidence = true;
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
		if (readingEvidence && log !== undefined)
			writeSync(log, "PREVIEW_PREFLIGHT_PREPARATION_FAILED\n");
		throw new Error("PREVIEW_PREFLIGHT_PREPARATION_FAILED");
	} finally {
		if (log !== undefined) closeSync(log);
	}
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
				bound?.namespace === namespace &&
				bound?.environment === "p1" &&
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
