import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { privateBytes } from "./private-input.ts";
import {
	admission,
	control,
	deployRoute,
	deployValidations,
	installationObjects,
	marker,
	namespaceFor,
	publisher,
	rbac,
	writer,
	type GuardProfile,
	type InputSlot,
	type KubeObject,
} from "./preview-input-guards.ts";
import { isPreviewSlot } from "./preview-slot.ts";

const codes = {
	target: "PREVIEW_INPUT_INSTALLATION_TARGET_INVALID",
	source: "PREVIEW_INPUT_INSTALLATION_SOURCE_INVALID",
	drift: "PREVIEW_INPUT_INSTALLATION_OWNERSHIP_CHANGED",
	denied: "PREVIEW_INPUT_INSTALLATION_ACCESS_DENIED",
	unknown: "PREVIEW_INPUT_INSTALLATION_READBACK_UNKNOWN",
	incomplete: "PREVIEW_INPUT_INSTALLATION_INCOMPLETE",
};
const prefix = "agent-infra.agora.io/";
const routeAnnotation = prefix + "preview-deploy-scope-slots";
const legacyName = "agent-infra-preview-p1-deploy-scope";
const publicRemote = "https://github.com/AgoraIO-Extensions/agent-infra.git";
const privateRemote = "ssh://git@git.agoralab.co/ai/helm.git";
const commit = /^[0-9a-f]{40}$/u;
const uid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const name = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u;
const pathPrefix = /^[a-z0-9.-]+(?::[0-9]{1,5})?\/[a-z0-9]+(?:[a-z0-9._/-]*[a-z0-9])?$/u;
type Operation = "plan" | "apply" | "readback";
type Kube = (args: string[], input?: string) => string;
type Target = {
	profile: GuardProfile;
	publicSource: string;
	privateSource: string;
	controlUid: string;
	legacyUid: string;
	installerSha256: string;
	installerGroupsSha256: string;
	sourceData: Record<string, string>;
};
type ObjectReference = {
	kind: string;
	namespace?: string;
	name: string;
	uid: string | null;
};
type Plan = {
	slot: InputSlot;
	namespace: string;
	namespaceUid: string | null;
	controlUid: string;
	clusterUid: string;
	legacyUid: string;
	legacyBindingUid: string;
	publicSource: string;
	privateSource: string;
	state: "planned" | "installed";
	objects: ObjectReference[];
};
type Adapter = {
	kube: Kube;
	legacy: [KubeObject, KubeObject];
	profile: (slot: InputSlot) => GuardProfile;
};

class InstallationError extends Error {}
function requireValue(value: unknown, message: string): asserts value {
	if (!value) throw new InstallationError(message);
}
function inputSlot(value: unknown): InputSlot {
	requireValue(isPreviewSlot(value) && value !== "p1", codes.target);
	return value;
}

function reference(object: KubeObject, existing?: KubeObject): ObjectReference {
	const { name, namespace } = object.metadata;
	return {
		kind: object.kind,
		...(namespace ? { namespace } : {}),
		name,
		uid: existing?.metadata.uid ?? null,
	};
}
function locator(object: KubeObject) {
	const group = object.apiVersion.split("/").length === 2 ? "." + object.apiVersion.split("/")[0] : "";
	return [
		object.kind.toLowerCase() + group,
		object.metadata.name,
		...(object.metadata.namespace ? ["-n", object.metadata.namespace] : []),
	];
}
function json<T>(raw: string): T {
	try {
		return JSON.parse(raw) as T;
	} catch {
		throw new InstallationError(codes.unknown);
	}
}
function readObject(raw: string, expected: KubeObject): KubeObject {
	const object = json<KubeObject>(raw);
	requireValue(
		object.apiVersion === expected.apiVersion &&
			object.kind === expected.kind &&
			object.metadata?.name === expected.metadata.name &&
			object.metadata?.namespace === expected.metadata.namespace &&
			object.metadata.uid &&
			uid.test(object.metadata.uid) &&
			object.metadata.resourceVersion &&
			!object.metadata.deletionTimestamp &&
			!object.metadata.ownerReferences?.length,
		codes.drift,
	);
	return object;
}
function read(kube: Kube, expected: KubeObject): KubeObject | undefined {
	const raw = kube(["get", ...locator(expected), "--ignore-not-found", "-o", "json"]);
	return raw ? readObject(raw, expected) : undefined;
}
const namespaceRef = (name: string) => ({
	apiVersion: "v1",
	kind: "Namespace",
	metadata: { name },
});

function contents(object: KubeObject) {
	const { metadata, status, ...payload } = structuredClone(object);
	const match = payload.spec?.matchConstraints;
	if (match?.matchPolicy === "Equivalent") delete match.matchPolicy;
	for (const rule of match?.resourceRules ?? []) if (rule.scope === "*") delete rule.scope;
	if (payload.spec) {
		for (const field of ["namespaceSelector", "objectSelector"] as const) {
			const constraints = match as Record<string, unknown> | undefined;
			if (constraints?.[field] && isDeepStrictEqual(constraints[field], {})) delete constraints[field];
		}
	}
	return payload;
}
function verifyOwned(object: KubeObject, expected: KubeObject) {
	for (const [key, value] of Object.entries(expected.metadata.annotations ?? {}))
		requireValue(object.metadata.annotations?.[key] === value, codes.drift);
	if (expected.kind === "Namespace") return;
	const actual = contents(object);
	// Publisher and certificate writer own the evolving payloads of their pre-created slots.
	if (expected.kind === "Secret" && !expected.data) {
		requireValue(object.immutable !== true, codes.drift);
		delete actual.data;
		delete actual.immutable;
	}
	requireValue(isDeepStrictEqual(actual, contents(expected)), codes.drift);
}

function routeLegacy(base: KubeObject, slots: InputSlot[], profile: Adapter["profile"]) {
	const object = structuredClone(base);
	const validations = object.spec?.validations;
	requireValue(
		validations?.length === 3 &&
			validations.map((v) => v.message).join(",") === "P1_NAMESPACE_SCOPE,P1_ROLE_BINDING_SCOPE,P1_IMAGE_CACHE_SCOPE",
		codes.source,
	);
	for (const slot of slots) {
		const allowed = deployValidations(profile(slot));
		for (const [index, entry] of validations.entries()) {
			entry.expression = `(${entry.expression}) || ((${deployRoute(slot)}) && (${allowed[index]!.expression}))`;
		}
	}
	return object;
}
function legacyState(target: Target, io: Adapter) {
	const [base, binding] = io.legacy;
	const current = read(io.kube, base);
	const liveBinding = read(io.kube, binding);
	requireValue(
		current?.metadata.uid === target.legacyUid &&
			liveBinding &&
			isDeepStrictEqual(contents(liveBinding), contents(binding)),
		codes.drift,
	);
	const active = current.metadata.annotations?.[routeAnnotation];
	const slots = active === undefined ? [] : active.split(",").map(inputSlot);
	requireValue(slots.join(",") === [...new Set(slots)].sort().join(","), codes.drift);
	const profile = (slot: InputSlot) => (slot === target.profile.slot ? target.profile : io.profile(slot));
	requireValue(isDeepStrictEqual(contents(current), contents(routeLegacy(base, slots, profile))), codes.drift);
	const selected = [...new Set([...slots, target.profile.slot])].sort();
	return {
		current,
		bindingUid: liveBinding.metadata.uid!,
		active: slots.includes(target.profile.slot),
		desired: routeLegacy(base, selected, profile),
		selected,
	};
}

function review(
	kube: Kube,
	user: string | undefined,
	attributes: {
		group: string;
		resource: string;
		verb: string;
		name?: string;
		namespace?: string;
	},
	allow: boolean,
) {
	const apiVersion = "authorization.k8s.io/v1";
	const kind = user ? "SubjectAccessReview" : "SelfSubjectAccessReview";
	const answer = json<{
		apiVersion: string;
		kind: string;
		status?: { allowed: boolean; denied?: boolean; evaluationError?: string };
	}>(
		kube(
			["create", "--raw", "/apis/" + apiVersion + "/" + kind.toLowerCase() + "s", "-f", "-"],
			JSON.stringify({
				apiVersion,
				kind,
				spec: {
					resourceAttributes: attributes,
					...(user ? { user, groups: ["system:authenticated"] } : {}),
				},
			}),
		),
	);
	requireValue(
		answer.apiVersion === apiVersion &&
			answer.kind === kind &&
			answer.status &&
			typeof answer.status.allowed === "boolean" &&
			!answer.status.evaluationError &&
			!(answer.status.allowed && answer.status.denied),
		codes.unknown,
	);
	requireValue(answer.status.allowed === allow, codes.denied);
}

function verifyGrant(kube: Kube, slot: InputSlot) {
	const checkSecret = (user: string, verb: string, namespace: string, allow: boolean, name?: string) =>
		review(
			kube,
			user,
			{
				group: "",
				resource: "secrets",
				verb,
				namespace,
				...(name ? { name } : {}),
			},
			allow,
		);
	checkSecret(publisher, "get", control, true, slot + "-input-source");
	checkSecret(publisher, "get", control, true, slot + "-deploy-input");
	checkSecret(publisher, "patch", control, true, slot + "-deploy-input");
	checkSecret(publisher, "patch", control, false, slot + "-input-source");
	checkSecret(publisher, "get", control, false, slot + "-deploy-material-source");
	checkSecret(writer, "get", control, true, slot + "-deploy-input");
	checkSecret(writer, "patch", control, false, slot + "-deploy-input");
	checkSecret(writer, "get", control, false, slot + "-input-source");
	checkSecret(writer, "get", control, true, slot + "-certificate-backup");
	checkSecret(writer, "update", control, true, slot + "-certificate-backup");
	checkSecret(writer, "create", namespaceFor(slot) + "-logs", true);
	checkSecret(publisher, "create", namespaceFor(slot) + "-logs", false);
	for (const principal of [publisher, writer]) {
		for (const verb of ["list", "watch"]) checkSecret(principal, verb, control, false);
		checkSecret(principal, "get", "agent-infra-deployer", false, "production-deployer");
		checkSecret(principal, "create", "agent-infra", false);
	}
	review(kube, writer, { group: "", resource: "namespaces", verb: "create" }, true);
	review(
		kube,
		writer,
		{
			group: "",
			resource: "namespaces",
			verb: "patch",
			name: namespaceFor(slot),
		},
		true,
	);
	review(kube, writer, { group: "", resource: "namespaces", verb: "patch", name: "agent-infra" }, false);
}
function resourceAccess(kube: Kube, object: KubeObject, verb: "create" | "patch") {
	const group = object.apiVersion.split("/").length === 2 ? object.apiVersion.split("/")[0]! : "";
	const { namespace, name } = object.metadata;
	review(
		kube,
		undefined,
		{
			group,
			resource: object.kind.toLowerCase() + "s",
			verb,
			...(namespace ? { namespace } : {}),
			...(verb === "patch" ? { name } : {}),
		},
		true,
	);
}

export function installPreviewInputs(operation: Operation, target: Target, io: Adapter, approved?: Plan): Plan {
	const { profile, controlUid, legacyUid, installerSha256, installerGroupsSha256, publicSource, privateSource } =
		target;
	const slot = inputSlot(profile.slot);
	const namespace = namespaceFor(slot);
	const kube = io.kube;
	const identity = json<{
		kind?: string;
		status?: { userInfo?: { username?: string; groups?: string[] } };
	}>(kube(["auth", "whoami", "-o", "json"]));
	const { username, groups } = identity.status?.userInfo ?? {};
	const hash = (value: string) => createHash("sha256").update(value).digest("hex");
	requireValue(
		identity.kind === "SelfSubjectReview" &&
			username &&
			!username.startsWith("github:") &&
			!username.startsWith("system:serviceaccount:") &&
			hash(username) === installerSha256 &&
			Array.isArray(groups) &&
			groups.every((group) => typeof group === "string") &&
			hash(JSON.stringify([...groups].sort())) === installerGroupsSha256,
		codes.denied,
	);

	function fence() {
		const cluster = read(kube, namespaceRef("kube-system"));
		const controls = read(kube, namespaceRef(control));
		const live = read(kube, namespaceRef(namespace));
		requireValue(
			cluster?.metadata.uid === profile.clusterUid &&
				controls?.metadata.uid === controlUid &&
				(!profile.namespaceUid || profile.namespaceUid === live?.metadata.uid) &&
				(!live ||
					(live.metadata.labels?.[prefix + "environment"] === slot &&
						live.metadata.labels?.[prefix + "bootstrap-id"] === profile.installationId)),
			codes.drift,
		);
		return live?.metadata.uid ?? null;
	}
	const namespaceUid = fence();
	const desired = installationObjects(profile, target.sourceData);
	const readOwned = (object: KubeObject) => {
		const found = read(kube, object);
		if (found) verifyOwned(found, object);
		return found;
	};
	const receipts = desired.map((object) => reference(object, readOwned(object)));
	const share = legacyState(target, io);
	const header = {
		slot,
		namespace,
		namespaceUid,
		controlUid,
		clusterUid: profile.clusterUid,
		legacyUid,
		legacyBindingUid: share.bindingUid,
		publicSource,
		privateSource,
	};
	const plan: Plan = { ...header, state: "planned", objects: receipts };
	if (operation === "plan") return plan;
	requireValue(
		approved &&
			(approved.state === "planned" || approved.state === "installed") &&
			isDeepStrictEqual(
				{ ...approved, objects: undefined, state: undefined },
				{ ...header, objects: undefined, state: undefined },
			) &&
			Array.isArray(approved.objects) &&
			approved.objects.length === receipts.length &&
			receipts.every((entry, index) => {
				const before = approved.objects[index]!;
				return (
					before &&
					isDeepStrictEqual({ ...before, uid: null }, { ...entry, uid: null }) &&
					(before.uid === null || before.uid === entry.uid)
				);
			}),
		codes.drift,
	);

	if (operation === "apply") {
		for (const [index, object] of desired.entries()) if (!receipts[index]!.uid) resourceAccess(kube, object, "create");
		if (!share.active) resourceAccess(kube, share.current, "patch");
		for (const [index, object] of desired.entries()) {
			requireValue(fence() === namespaceUid, codes.drift);
			const before = readOwned(object);
			const entry = receipts[index]!;
			requireValue(!entry.uid || before?.metadata.uid === entry.uid, codes.drift);
			if (before) {
				entry.uid = before.metadata.uid!;
				continue;
			}
			let failure: unknown;
			let written: KubeObject | undefined;
			try {
				written = readObject(kube(["create", "-f", "-", "-o", "json"], JSON.stringify(object)), object);
			} catch (error) {
				failure = error;
			}
			// A rejected or uncertain POST is resolved against the same object, never retried here.
			const saved = readOwned(object);
			if (failure instanceof InstallationError && failure.message === codes.denied) throw failure;
			if (!saved && failure) throw failure;
			requireValue(saved, codes.unknown);
			requireValue(!written || saved.metadata.uid === written.metadata.uid, codes.drift);
			entry.uid = saved.metadata.uid!;
		}
		requireValue(fence() === namespaceUid, codes.drift);
		const current = legacyState(target, io);
		if (!current.active) {
			requireValue(
				current.current.metadata.resourceVersion === share.current.metadata.resourceVersion &&
					current.bindingUid === share.bindingUid,
				codes.drift,
			);
			let failure: unknown;
			try {
				const next = {
					...current.current,
					spec: current.desired.spec,
					metadata: {
						...current.current.metadata,
						annotations: {
							...current.current.metadata.annotations,
							[routeAnnotation]: current.selected.join(","),
						},
					},
				};
				delete next.status;
				kube(["replace", "-f", "-", "-o", "name"], JSON.stringify(next));
			} catch (error) {
				failure = error;
			}
			const after = legacyState(target, io);
			if ((failure instanceof InstallationError && failure.message === codes.denied) || (!after.active && failure))
				throw failure;
		}
	}

	const applied = legacyState(target, io);
	requireValue(applied.bindingUid === share.bindingUid, codes.drift);
	requireValue(applied.active && receipts.every((entry) => entry.uid), codes.incomplete);
	verifyGrant(kube, slot);
	requireValue(fence() === namespaceUid, codes.drift);
	for (const [index, object] of desired.entries())
		requireValue(readOwned(object)?.metadata.uid === receipts[index]!.uid, codes.drift);
	return { ...header, state: "installed", objects: receipts };
}

function run(tool: string, args: string[], input?: string, options?: { cwd?: string; env?: NodeJS.ProcessEnv }) {
	const result = spawnSync(tool, args, {
		...options,
		input,
		encoding: "utf8",
		timeout: 30_000,
		maxBuffer: 4 * 1024 * 1024,
		stdio: ["pipe", "pipe", "pipe"],
	});
	if (result.status !== 0) {
		const denied = /^Error from server \(Forbidden\):|^error: You must be logged in/mu.test(result.stderr ?? "");
		throw new InstallationError(
			denied && tool === "kubectl" ? codes.denied : tool === "kubectl" ? codes.unknown : codes.source,
		);
	}
	return result.stdout.trim();
}
function git(args: string[]) {
	return run("git", ["--no-replace-objects", ...args]);
}
function upstream(remote: string, sha: string, ssh?: string) {
	const env = {
		PATH: process.env.PATH,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		...(ssh ? { GIT_SSH_COMMAND: ssh } : {}),
	};
	requireValue(
		run("git", ["ls-remote", "--exit-code", remote, "refs/heads/main"], undefined, { cwd: tmpdir(), env }) ===
			sha + "\trefs/heads/main",
		codes.source,
	);
}
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
function publicCheckout(sha: string) {
	const root = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/u, "");
	requireValue(
		commit.test(sha) &&
			git(["-C", root, "rev-parse", "HEAD"]) === sha &&
			!git(["-C", root, "status", "--porcelain", "--untracked-files=all"]),
		codes.source,
	);
	upstream(publicRemote, sha);
}
function privateCheckout(laneRoot: string, sha: string) {
	requireValue(commit.test(sha) && isAbsolute(laneRoot), codes.source);
	const root = git(["-C", laneRoot, "rev-parse", "--show-toplevel"]);
	requireValue(
		realpathSync(laneRoot) === join(root, "agent-infra") &&
			[privateRemote, "git@git.agoralab.co:ai/helm.git"].includes(git(["-C", root, "remote", "get-url", "origin"])) &&
			git(["-C", root, "rev-parse", "HEAD"]) === sha,
		codes.source,
	);
	return (path: string) => {
		const object = sha + ":agent-infra/" + path;
		requireValue(git(["-C", root, "cat-file", "-t", object]) === "blob", codes.source);
		return git(["-C", root, "cat-file", "blob", object]);
	};
}
function selectedProfile(slot: InputSlot, read: (path: string) => string, storageClass: string): GuardProfile {
	const namespace = namespaceFor(slot);
	const lane = JSON.parse(read("environments/" + slot + "/lane.json"));
	const certificate = JSON.parse(read("environments/" + slot + "/certificate.json"));
	const installation = JSON.parse(read(".secrets/" + slot + "/material/installation.json"));
	const ingress = certificate.ingress;
	const cert = certificate.certificates?.find(
		(entry: { secretName?: string }) => entry.secretName === ingress?.tlsSecret,
	);
	const image = lane.images;
	requireValue(
		lane.environment === slot &&
			lane.namespace === namespace &&
			lane.release === "agent-infra" &&
			uid.test(lane.cluster?.kubeSystemUid) &&
			lane.previewCertificateBackup?.namespace === control &&
			lane.previewCertificateBackup?.name === slot + "-certificate-backup" &&
			installation.schemaVersion === 1 &&
			installation.environment === slot &&
			installation.namespace === namespace &&
			uid.test(installation.installationId) &&
			(installation.namespaceUid === undefined || uid.test(installation.namespaceUid)) &&
			ingress?.enabled === true &&
			typeof ingress.host === "string" &&
			name.test(ingress.host) &&
			ingress.host.startsWith(slot + ".") &&
			certificate.publicOrigin === "https://" + ingress.host &&
			Array.isArray(lane.productionHosts) &&
			!lane.productionHosts.includes(ingress.host) &&
			typeof ingress.className === "string" &&
			name.test(ingress.className) &&
			cert &&
			isDeepStrictEqual(cert.dnsNames, [ingress.host]) &&
			typeof cert.clusterIssuer === "string" &&
			name.test(cert.clusterIssuer) &&
			typeof image?.pullSecret === "string" &&
			name.test(image.pullSecret) &&
			image.pullSecret.startsWith(slot + "-") &&
			typeof image.pullPrefix === "string" &&
			pathPrefix.test(image.pullPrefix) &&
			!image.pullPrefix.split("/").includes("..") &&
			image.releasePullPrefix === image.pullPrefix + "/preview/" + slot,
		codes.source,
	);
	return {
		slot,
		installationId: installation.installationId,
		namespaceUid: installation.namespaceUid,
		clusterUid: lane.cluster.kubeSystemUid,
		host: ingress.host,
		ingressClass: ingress.className,
		issuer: cert.clusterIssuer,
		pullSecret: image.pullSecret,
		imagePrefix: image.pullPrefix,
		releasePrefix: image.releasePullPrefix,
		storageClass,
	};
}
async function protectedFile(path: string) {
	const inbox = realpathSync(join(homedir(), ".local/state/agent-infra/private/inbox"));
	const file = lstatSync(path);
	requireValue(
		realpathSync(path) === path &&
			path.startsWith(inbox + "/") &&
			file.isFile() &&
			file.nlink === 1 &&
			(file.mode & 0o777) === 0o600,
		codes.source,
	);
	for (let parent = dirname(path); parent.startsWith(inbox); parent = dirname(parent)) {
		const directory = lstatSync(parent);
		requireValue(
			directory.isDirectory() && directory.uid === process.getuid?.() && (directory.mode & 0o077) === 0,
			codes.source,
		);
		if (parent === inbox) break;
	}
	return await privateBytes(path);
}

async function main(args: string[]) {
	const [operation, requested, laneRoot, publicSource, descriptorFile, planFile] = args;
	const slot = inputSlot(requested);
	const config = process.env.AGENT_INFRA_KUBECONFIG;
	requireValue(
		(operation === "plan" || operation === "apply" || operation === "readback") &&
			args.length === (operation === "plan" ? 5 : 6) &&
			laneRoot &&
			publicSource &&
			descriptorFile &&
			config &&
			isAbsolute(config) &&
			!process.env.GITHUB_ACTIONS,
		codes.target,
	);
	publicCheckout(publicSource);
	const descriptor = JSON.parse((await protectedFile(descriptorFile)).toString("utf8"));
	const keys = [
		"slot",
		"privateSource",
		"installerSha256",
		"installerGroupsSha256",
		"controlUid",
		"legacyUid",
		"keyFile",
		"knownHostsFile",
		"keyFingerprint",
		"storageClass",
	];
	requireValue(
		Object.keys(descriptor).length === keys.length &&
			keys.every((key) => typeof descriptor[key] === "string") &&
			descriptor.slot === slot &&
			commit.test(descriptor.privateSource) &&
			uid.test(descriptor.controlUid) &&
			uid.test(descriptor.legacyUid) &&
			/^[a-f0-9]{64}$/u.test(descriptor.installerSha256) &&
			/^[a-f0-9]{64}$/u.test(descriptor.installerGroupsSha256) &&
			/^SHA256:[A-Za-z0-9+/]{43}$/u.test(descriptor.keyFingerprint) &&
			name.test(descriptor.storageClass),
		codes.source,
	);
	const privateSource: string = descriptor.privateSource;
	const keyFile: string = descriptor.keyFile;
	const knownHostsFile: string = descriptor.knownHostsFile;
	const key = await protectedFile(keyFile);
	const knownHosts = await protectedFile(knownHostsFile);
	const publicKey = run("ssh-keygen", ["-y", "-P", "", "-f", keyFile]).split(/\s+/u);
	const fingerprint =
		"SHA256:" +
		createHash("sha256")
			.update(Buffer.from(publicKey[1] ?? "", "base64"))
			.digest("base64")
			.replace(/=+$/u, "");
	requireValue(
		isAbsolute(keyFile) &&
			isAbsolute(knownHostsFile) &&
			key.length > 0 &&
			knownHosts.length > 0 &&
			fingerprint === descriptor.keyFingerprint,
		codes.source,
	);
	const ssh =
		"ssh -F /dev/null -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes" +
		" -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null -o UserKnownHostsFile=" +
		quote(knownHostsFile) +
		" -i " +
		quote(keyFile);
	upstream(privateRemote, privateSource, ssh);
	requireValue(
		key.equals(await protectedFile(keyFile)) && knownHosts.equals(await protectedFile(knownHostsFile)),
		codes.source,
	);
	const readPrivate = privateCheckout(laneRoot, privateSource);
	const kube: Kube = (commands, input) =>
		run("kubectl", ["--kubeconfig", config, "--request-timeout=20s", ...commands], input);
	const legacyDocuments = readPrivate("runners/preview-deploy-admission.yaml")
		.split(/^---[ \t]*$/mu)
		.filter(Boolean)
		.slice(0, 2)
		.map((text) =>
			json<KubeObject>(kube(["create", "--dry-run=client", "--validate=false", "-f", "-", "-o", "json"], text)),
		);
	requireValue(
		legacyDocuments.length === 2 &&
			legacyDocuments[0]?.metadata.name === legacyName &&
			legacyDocuments[0]?.kind === "ValidatingAdmissionPolicy" &&
			legacyDocuments[1]?.metadata.name === legacyName &&
			legacyDocuments[1]?.kind === "ValidatingAdmissionPolicyBinding",
		codes.source,
	);
	const profile = (slot: InputSlot) => selectedProfile(slot, readPrivate, descriptor.storageClass);
	const sourceData = {
		"helm-repository": Buffer.from(privateRemote).toString("base64"),
		"helm-deploy-key": key.toString("base64"),
		"known-hosts": knownHosts.toString("base64"),
	};
	const approved = planFile ? (JSON.parse(readFileSync(planFile, "utf8")) as Plan) : undefined;
	const receipt = installPreviewInputs(
		operation,
		{
			profile: profile(slot),
			sourceData,
			publicSource,
			privateSource,
			controlUid: descriptor.controlUid,
			legacyUid: descriptor.legacyUid,
			installerSha256: descriptor.installerSha256,
			installerGroupsSha256: descriptor.installerGroupsSha256,
		},
		{ kube, legacy: legacyDocuments as Adapter["legacy"], profile },
		approved,
	);
	console.log(JSON.stringify(receipt, null, 2));
}

if (import.meta.main) {
	try {
		await main(process.argv.slice(2));
	} catch (error) {
		console.error(error instanceof InstallationError ? error.message : codes.source);
		process.exitCode = 1;
	}
}
