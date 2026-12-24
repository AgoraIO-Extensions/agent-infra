import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { parseAcceptanceInputJson } from "./acceptance-source.ts";
import { parsePreviewConfigurationPackage, previewConfigurationPackageBinding } from "./preview-configuration-package.ts";
import { matchesP3MaterialBinding, matchesP3MaterialReadback } from "./preview-deploy-materials.ts";
import { control, namespaceFor, parsePreviewInputDescriptor } from "./preview-input-guards.ts";
import { p3Application } from "./preview-p3-sequence.ts";
import { previewReleasePullContext } from "./preview-release-pull.ts";
import { parseSessionAdmissionPlan, sessionAdmissionResources } from "./preview-session-admission.ts";

const namespace = namespaceFor("p3");
const max = 1024 * 1024;
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const uid = (value: unknown) => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
const secretName = (value: unknown) => typeof value === "string" && /^[a-z0-9][a-z0-9.-]*$/u.test(value);
const decoder = new TextDecoder("utf-8", { fatal: true });
type Data = Record<string, any>;
class Refusal extends Error {}

function requireEvidence(ok: unknown, code: string): asserts ok {
	if (!ok) throw new Refusal(code);
}

function onlyFields(value: Data, fields: string[], part: string) {
	requireEvidence(Object.keys(value).every(key => fields.includes(key)), part + "_INVALID");
}

function record(bytes: Buffer, code: string): Data {
	try {
		const value = parseAcceptanceInputJson(decoder.decode(bytes));
		if (value && typeof value === "object" && !Array.isArray(value)) return value;
	} catch { /* Neither parser diagnostics nor the input are public. */ }
	throw new Refusal(code + "_INVALID");
}

function checked<T>(part: string, operation: () => T) {
	try { return operation(); }
	catch { throw new Refusal(part + "_INVALID"); }
}

function checkInventory(values: Data, files: Data, approval: Data, part: "READBACK" | "DELIVERY") {
	requireEvidence(values && typeof values === "object" && !Array.isArray(values), part + "_MISSING");
	for (const [role, selection] of [["NODE", approval.node], ["APPLICATION", approval.application]] as const) {
		if (Object.hasOwn(files, selection.path))
			requireEvidence(Object.hasOwn(values, selection.path), part + "_" + role + "_MISSING");
	}
	requireEvidence(Object.keys(values).length === 21 && Object.keys(files).every(path =>
		Object.hasOwn(values, path) && (part === "DELIVERY" || digest(values[path]))), part + "_INCOMPLETE");
}

// Only original files on the installer's host. Do not honor HOME, a workflow
// checkout, symlinks, hard links, or a caller-supplied alternate private root.
function protectedInputs() {
	const { homedir, uid: owner } = userInfo();
	requireEvidence(owner === process.getuid?.() && owner === process.geteuid?.() &&
		!["CI", "GITHUB_ACTIONS", "GITHUB_WORKFLOW_REF", "KUBERNETES_SERVICE_HOST"].some(k => process.env[k]), "INSTALLER_REQUIRED");
	const inbox = join(homedir, ".local/state/agent-infra/private/inbox");
	const directory = (path: string) => {
		const stat = lstatSync(path);
		requireEvidence(stat.isDirectory() && stat.uid === owner && (stat.mode & 0o777) === 0o700, "PRIVATE_DIRECTORY_REQUIRED");
	};
	const snapshots = new Map<string, BigIntStats>();
	const same = (a: BigIntStats, b: BigIntStats) =>
		a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
	const file = (path: string) => {
		const stat = lstatSync(path, { bigint: true });
		requireEvidence(realpathSync(path) === path && stat.isFile() && stat.nlink === 1n &&
			stat.uid === BigInt(owner) && (stat.mode & 0o777n) === 0o600n, "PRIVATE_FILE_REQUIRED");
		directory(dirname(path));
		if (dirname(path) === inbox) directory(dirname(inbox));
		return stat;
	};
	const read = (path: string, part: string, inInbox = false, limit = max) => {
		requireEvidence(typeof path === "string" && path.length, part + "_MISSING");
		requireEvidence(isAbsolute(path) && path.startsWith(homedir + sep) && (!inInbox || dirname(path) === inbox) &&
			!snapshots.has(path), part + "_PATH_INVALID");
		try {
			const before = file(path);
			requireEvidence(before.size > 0n && before.size <= BigInt(limit), part + "_INVALID");
			const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				const data = Buffer.alloc(Number(before.size) + 1);
				requireEvidence(same(before, fstatSync(fd, { bigint: true })) &&
					readSync(fd, data) === Number(before.size) && same(before, file(path)), "INPUT_CHANGED");
				snapshots.set(path, before);
				return data.subarray(0, -1);
			} finally { closeSync(fd); }
		} catch (error) {
			if (error instanceof Refusal) throw error;
			throw new Refusal(part + ((error as NodeJS.ErrnoException).code === "ENOENT" ? "_MISSING" : "_UNREADABLE"));
		}
	};
	const verify = () => {
		try {
			for (const [path, stat] of snapshots) requireEvidence(same(stat, file(path)), "INPUT_CHANGED");
		} catch { throw new Refusal("INPUT_CHANGED"); }
	};
	return { read, verify };
}

type Reader = ReturnType<typeof protectedInputs>["read"];
function approvedRecord(read: Reader, ref: Data, part: string) {
	requireEvidence(ref?.path && digest(ref.sha256), part + "_APPROVAL_MISSING");
	onlyFields(ref, ["path", "sha256", ...(part === "SUPPLY" ? ["uid", "resourceVersion"] : ["namespaceUid", "attempt"])], part);
	const bytes = read(ref.path, part);
	requireEvidence(sha(bytes) === ref.sha256, part + "_CHANGED");
	return record(bytes, part);
}

function admission(read: Reader, family: "SESSION" | "AGENT", ref: Data, installation: Data, seen: Set<string>) {
	requireEvidence(typeof ref?.directory === "string" && ref.directory && digest(ref.planSha256) &&
		Array.isArray(ref.uids) && ref.uids.length === 2 && ref.uids.every(uid), family + "_APPROVAL_MISSING");
	onlyFields(ref, ["directory", "planSha256", "uids"], family);
	const bytes = read(join(ref.directory, "session-eci-plan.json"), family + "_PLAN");
	requireEvidence(sha(bytes) === ref.planSha256, family + "_PLAN_CHANGED");
	record(bytes, family + "_PLAN");
	const plan = checked(family + "_PLAN", () => parseSessionAdmissionPlan(decoder.decode(bytes)));
	const request = plan.request;
	requireEvidence(request.slot === "p3" && request.admission === (family === "AGENT" ? "agent" : undefined) &&
		request.branch === "main" && request.prepareAttempt === installation.attempt && request.sourceSha === p3Application &&
		request.namespaceUid === installation.namespaceUid && request.installationId === installation.binding.installationId &&
		request.privateSha === installation.binding.sourceSha && request.configurationVersion === installation.binding.version &&
		plan.privateSource === installation.privateSource && plan.clusterUid === installation.clusterUid &&
		plan.descriptorDigest === installation.descriptorDigest && plan.predecessor === null &&
		plan.resources.every(value => value === null), family + "_PLAN_MISMATCH");
	for (const [index, resource] of sessionAdmissionResources(request).entries()) {
		const part = family + (index ? "_BINDING" : "_POLICY");
		const receipt = record(read(join(ref.directory, resource + ".uid"), part), part);
		requireEvidence(isDeepStrictEqual(receipt, { planId: ref.planSha256, uid: receipt.uid }) &&
			uid(receipt.uid) && !seen.has(receipt.uid) && receipt.uid === ref.uids[index], part + "_MISMATCH");
		seen.add(receipt.uid);
	}
	return plan;
}

type Findings = {
	nodeUnique: boolean | null;
	deliveryMatches: boolean | null;
	applicationIndependent: boolean | null;
	deploymentBound: false;
};

async function audit(args: string[], findings: Findings) {
	const [action, index, approved] = args;
	requireEvidence(args.length === 3 && action === "check-p3" && index && digest(approved), "APPROVAL_REQUIRED");
	const { read, verify } = protectedInputs();
	const approvalBytes = read(index, "APPROVAL", true);
	requireEvidence(sha(approvalBytes) === approved, "APPROVAL_CHANGED");
	const approval = record(approvalBytes, "APPROVAL");
	onlyFields(approval, ["schemaVersion", "slot", "purpose", "pullPrefix", "node", "application", "descriptor",
		"installerSha256", "installerGroupsSha256", "controlUid", "configuration", "configurationUid", "packageSha256",
		"clusterUid", "installationId", "delivery", "materialVersion", "supply", "prepare", "session", "agent"], "APPROVAL");
	requireEvidence(approval.schemaVersion === 1 && approval.slot === "p3" && approval.purpose === "node-pull" &&
		approval.application?.purpose === "application" && approval.node?.key === ".dockerconfigjson", "PURPOSE_MISMATCH");
	const descriptor = read(approval.descriptor, "DESCRIPTOR", true);
	const installer = parsePreviewInputDescriptor(record(descriptor, "DESCRIPTOR"), "p3")?.descriptor;
	requireEvidence(installer && installer.installerSha256 === approval.installerSha256 &&
		installer.installerGroupsSha256 === approval.installerGroupsSha256 && installer.controlUid === approval.controlUid,
		"INSTALLER_MISMATCH");

	const input = read(approval.configuration, "CONFIGURATION", true, 12 * max);
	const configuration = record(input[0] === 0x1f && input[1] === 0x8b
		? checked("CONFIGURATION", () => gunzipSync(input, { maxOutputLength: 12 * max })) : input, "CONFIGURATION");
	const fromPackage = (path: string, part: string) => {
		requireEvidence(configuration.files && Object.hasOwn(configuration.files, path), part + "_MISSING");
		requireEvidence(typeof configuration.files[path] === "string", part + "_INVALID");
		return record(Buffer.from(configuration.files[path], "base64"), part);
	};
	const lane = fromPackage("environments/p3/lane.json", "LANE");
	const spec = fromPackage("environments/p3/deploy-materials.json", "REGISTRATION");
	const manifest = fromPackage(".secrets/p3/secrets.json", "MANIFEST");
	const id = fromPackage(".secrets/p3/material/installation.json", "INSTALLATION");
	const pkg = checked("CONFIGURATION", () => parsePreviewConfigurationPackage(configuration));
	const binding = previewConfigurationPackageBinding(pkg);
	requireEvidence(Object.keys(pkg.files).length === 19 && uid(approval.configurationUid) &&
		binding.packageSha256 === approval.packageSha256, "CONFIGURATION_MISMATCH");
	const clusterUid = lane.cluster?.kubeSystemUid;
	requireEvidence(uid(clusterUid) && clusterUid === approval.clusterUid && pkg.installationId === approval.installationId,
		"INSTALLATION_MISMATCH");
	requireEvidence([pkg, id, spec].every(value => !Object.hasOwn(value, "namespaceUid")), "V1_BINDING_CHANGED");
	requireEvidence(Object.keys(spec.files).length === 21 && Object.values<Data>(manifest.items).every(item =>
		Object.values<string>(item.keys).every(path => Object.hasOwn(spec.files, path))), "REGISTRATION_INCOMPLETE");

	const supply = approvedRecord(read, approval.supply, "SUPPLY");
	onlyFields(supply, ["state", "namespace", "name", "uid", "resourceVersion", "sourceSha", "binding", "readback"], "SUPPLY");
	requireEvidence(supply.state === "PREVIEW_DEPLOY_MATERIAL_PROVISIONED" && supply.namespace === control &&
		supply.name === "p3-deploy-material-source" && uid(supply.uid) && supply.uid === approval.supply.uid &&
		typeof supply.resourceVersion === "string" && /^\S+$/u.test(supply.resourceVersion) && supply.resourceVersion === approval.supply.resourceVersion &&
		supply.sourceSha === pkg.sourceSha, "SUPPLY_MISMATCH");
	requireEvidence(supply.binding?.version === spec.version && spec.version === approval.materialVersion, "VERSION_MISMATCH");
	requireEvidence(await matchesP3MaterialBinding(pkg, supply.binding).catch(() => false), "MATERIAL_BINDING_MISMATCH");
	const registered = supply.readback;
	checkInventory(registered, spec.files, approval, "READBACK");

	const prepared = approvedRecord(read, approval.prepare, "PREPARE");
	onlyFields(prepared, ["slot", "command", "passed", "executor", "state", "namespace", "namespaceUid", "sourceSha"], "PREPARE");
	requireEvidence(prepared.passed === true && prepared.command === "prepare-namespace" && prepared.state === "namespace-prepared" &&
		prepared.slot === "p3" && prepared.namespace === namespace && prepared.sourceSha === p3Application &&
		uid(prepared.namespaceUid) && prepared.namespaceUid === approval.prepare.namespaceUid, "PREPARE_MISMATCH");
	const seen = new Set([clusterUid, installer.controlUid, installer.legacyUid, approval.configurationUid, supply.uid, prepared.namespaceUid, pkg.installationId]);
	requireEvidence(seen.size === 7, "IDENTITY_COLLISION");
	const installation = {
		binding, namespaceUid: prepared.namespaceUid, clusterUid, attempt: approval.prepare.attempt,
		descriptorDigest: sha(descriptor), privateSource: sha(JSON.stringify([approval.configurationUid, binding])),
	};
	const session = admission(read, "SESSION", approval.session, installation, seen);
	const agent = admission(read, "AGENT", approval.agent, installation, seen);
	requireEvidence(session.nonce !== agent.nonce && session.kubeconfigDigest === agent.kubeconfigDigest, "ADMISSION_MISMATCH");

	// The original binding commits to mapping triples, not the lane selection or the supplied bytes.
	const { registry } = checked("PROJECT", () => previewReleasePullContext(lane, "p3", "p3"));
	const prefix = lane.images.pullPrefix;
	const host = prefix.split("/")[0];
	requireEvidence(prefix === approval.pullPrefix && registry?.imageReferencePrefix === host &&
		["", "/", "/v2", "/v2/"].some(suffix => registry.endpoint === "https://" + host + suffix) &&
		!prefix.split("/").some((p: string) => p === "." || p === ".."), "PROJECT_MISMATCH");
	const items = Object.entries<Data>(manifest.items);
	const nodeName = lane.images.pullSecret;
	const key = ".dockerconfigjson";
	const node = manifest.items[nodeName];
	const path = node?.keys?.[key];
	const uniqueReference = (file: string) => Object.hasOwn(spec.files, file) && ["json", "text"].includes(spec.files[file]) &&
		items.flatMap(([, item]) => Object.values(item.keys)).filter(value => value === file).length === 1;
	const candidates = items.filter(([, item]) => item.type === "kubernetes.io/dockerconfigjson" || Object.hasOwn(item.keys, key));
	findings.nodeUnique = secretName(nodeName) && candidates.length === 1 && candidates[0]![0] === nodeName && node.type === "kubernetes.io/dockerconfigjson" &&
		typeof path === "string" && Object.keys(node.keys).length === 1 && uniqueReference(path);
	requireEvidence(approval.node.name === nodeName, "NODE_SELECTION_MISMATCH");
	requireEvidence(findings.nodeUnique, "NODE_NOT_UNIQUE");
	requireEvidence(isDeepStrictEqual(approval.node, { name: nodeName, key, path }), "NODE_SELECTION_MISMATCH");

	const ref = registry?.credentialsSecretRef;
	const app = ref && manifest.items[ref.name];
	const appPath = app?.keys?.[ref?.key];
	const independent = !!ref && secretName(ref.name) && ref.name !== nodeName &&
		typeof ref.key === "string" && /^[A-Za-z0-9_.-]+$/u.test(ref.key) && (app?.type === undefined || app?.type === "Opaque") &&
		typeof appPath === "string" && appPath !== path && uniqueReference(appPath) &&
		Object.values<string>(app.keys).every(file => registered[file] !== registered[path]) &&
		isDeepStrictEqual(approval.application, { purpose: "application", name: ref.name, key: ref.key, path: appPath });
	if (!independent) findings.applicationIndependent = false;
	requireEvidence(independent, "APPLICATION_CONFLICT");
	requireEvidence(Object.keys(registered).every(file => file === path || registered[file] !== registered[path]), "NODE_CONTENT_SHARED");

	// Last input, after authority, history and purpose. The only consumer compares the complete original delivery in memory.
	verify();
	const delivery = record(read(approval.delivery, "DELIVERY", true, 768 * 1024), "DELIVERY");
	checkInventory(delivery, spec.files, approval, "DELIVERY");
	const matches = checked("DELIVERY", () => matchesP3MaterialReadback(spec.files, delivery, registered));
	verify();
	findings.deliveryMatches = matches;
	requireEvidence(matches, "CONTENT_MISMATCH");
	findings.applicationIndependent = true;
}

if (import.meta.main) {
	const findings: Findings = { nodeUnique: null, deliveryMatches: null, applicationIndependent: null, deploymentBound: false };
	try {
		await audit(process.argv.slice(2), findings);
		console.log(JSON.stringify({ ...findings, reason: "V1_WITHOUT_NAMESPACE_UID" }));
	} catch (error) {
		console.log(JSON.stringify({ ...findings, reason: error instanceof Refusal ? error.message : "INPUT_INVALID" }));
		process.exitCode = 1;
	}
}
