import assert from "node:assert/strict";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { control, previewInputRepositoryHost } from "../preview-input-guards.ts";

const sourceName = "p1-input-source";
const bundleName = "p1-deploy-input";
const observerName = "p1-pi-checkpoint-readonly";
const marker = "agent-infra.agora.io/preview-input";
const fields = ["helm-repository", "helm-deploy-key", "known-hosts"];
const acceptance = ["oidc-acceptance.json", "task-acceptance.json"];
const observerKey = "pi-checkpoint-readonly.json";
const failure = "PREVIEW_INPUT_PROVISION_FAILED";

type Target = {
	slot: "p1";
	kubeSystemUid: string;
	/** The approved repository from the installer's trusted deployment input. */
	repository?: string;
};
type Action = { kind: "repository" } | { kind: "observer-update"; file: string } | { kind: "observer-clear" };
type Installer = {
	/** The original installer identity and API endpoint must already be bound. Capture output privately. */
	kubectl(args: string[], input?: string): Promise<{ status: number; stdout: string }>;
};
type Secret = {
	apiVersion: "v1";
	kind: "Secret";
	type: "Opaque";
	metadata: {
		name: string;
		namespace: string;
		uid?: string;
		resourceVersion?: string;
		deletionTimestamp?: string;
		labels?: Record<string, string>;
		annotations?: Record<string, string>;
	};
	immutable?: boolean;
	data?: Record<string, string>;
};
type InstalledSecret = Secret & { metadata: Secret["metadata"] & { uid: string; resourceVersion: string } };
type Secrets = {
	read(name: string): Promise<InstalledSecret | undefined>;
	write(object: Secret, original?: InstalledSecret): Promise<InstalledSecret>;
};

function ownedSecret(raw: string, name: string): InstalledSecret {
	const secret = JSON.parse(raw) as Secret;
	const metadata = secret?.metadata;
	const owner = name === observerName ? metadata?.labels?.[marker] : metadata?.annotations?.[marker];
	assert(secret?.apiVersion === "v1" && secret.kind === "Secret" && secret.type === "Opaque" &&
		metadata?.namespace === control && metadata.name === name && owner === name &&
		typeof metadata.uid === "string" && metadata.uid && typeof metadata.resourceVersion === "string" &&
		metadata.resourceVersion && !metadata.deletionTimestamp && !secret.immutable);
	assert(secret.data === undefined || (secret.data !== null && typeof secret.data === "object" &&
		!Array.isArray(secret.data) && Object.values(secret.data).every(value => typeof value === "string")));
	if (name === observerName) {
		assert(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(metadata.uid) &&
			/^\d+$/u.test(metadata.resourceVersion) && Object.keys(secret.data ?? {}).every(key => key === observerKey));
	}
	return secret as InstalledSecret;
}

function newSecret(name: string, data?: Secret["data"]): Secret {
	return {
		apiVersion: "v1", kind: "Secret", type: "Opaque",
		metadata: {
			namespace: control, name,
			[name === observerName ? "labels" : "annotations"]: { [marker]: name },
		},
		...(data === undefined ? {} : { data }),
	};
}

function readObserver(file: string) {
	const limit = 64 * 1024;
	assert(isAbsolute(file));
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		assert(stat.isFile() && (stat.mode & 0o7777) === 0o600 && stat.size <= limit);
		const bytes = Buffer.alloc(limit + 1);
		let length = 0;
		while (length < bytes.length) {
			const count = readSync(fd, bytes, length, bytes.length - length, null);
			if (count === 0) break;
			length += count;
		}
		assert(length <= limit);
		const contents = bytes.subarray(0, length);
		const input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(contents));
		assert(input && typeof input === "object" && !Array.isArray(input) && Object.keys(input).length === 7 &&
			input.schemaVersion === 1 && input.host === "agent-infra-postgres.agent-infra-preview-p1.svc" &&
			input.port === 5432 &&
			["database", "user", "password", "caCertificate"].every(key =>
				typeof input[key] === "string" && input[key].trim()));
		return contents.toString("base64");
	} finally {
		closeSync(fd);
	}
}

async function provisionObserver(secrets: Secrets, data: Record<string, string>) {
	const current = await secrets.read(observerName);
	if (!current && Object.keys(data).length === 0) return;
	const expected = current && isDeepStrictEqual(current.data ?? {}, data) ? current :
		await secrets.write(current ? { ...current, data } : newSecret(observerName, data), current);
	const live = await secrets.read(observerName);
	assert(live && live.metadata.uid === expected.metadata.uid && live.metadata.resourceVersion === expected.metadata.resourceVersion &&
		isDeepStrictEqual(live.data ?? {}, data));
}

async function provisionRepository(secrets: Secrets, rows: string[], repository: string) {
	assert(rows.length === fields.length && rows.every(value => value && Buffer.from(value, "base64").toString("base64") === value) &&
		Buffer.from(rows[0], "base64").toString().trim() === repository);
	const data = Object.fromEntries(fields.map((field, i) => [field, rows[i]]));
	const source = await secrets.read(sourceName);
	const bundle = await secrets.read(bundleName);
	assert(Object.keys(source?.data ?? {}).every(key => fields.includes(key) || acceptance.includes(key)));
	for (const key of acceptance) {
		if (source?.data && Object.hasOwn(source.data, key)) data[key] = source.data[key];
	}
	const expectedSource = source && isDeepStrictEqual(source.data, data) ? source :
		await secrets.write(source ? { ...source, data } : newSecret(sourceName, data), source);
	const expectedBundle = bundle ?? await secrets.write(newSecret(bundleName));
	const installed = await secrets.read(sourceName);
	const output = await secrets.read(bundleName);
	assert(installed?.metadata.uid === expectedSource.metadata.uid && isDeepStrictEqual(installed.data, data) &&
		output?.metadata.uid === expectedBundle.metadata.uid);
}

/** Run the existing p1 input installation through an already-bound installer. */
export async function installPreviewInputs(target: Target, action: Action, io: Installer): Promise<void> {
	try {
		const { slot, kubeSystemUid, repository } = target;
		assert(slot === "p1" && typeof kubeSystemUid === "string" && kubeSystemUid.trim() === kubeSystemUid && kubeSystemUid);
		const { kind } = action;
		assert(kind === "observer-update" ? Object.keys(action).length === 2 && typeof action.file === "string" :
			(kind === "repository" || kind === "observer-clear") && Object.keys(action).length === 1);
		if (kind === "repository") assert(previewInputRepositoryHost(repository));

		const kubectl = async (args: string[], input?: string, timeout = "20s") => {
			const result = await io.kubectl(["--request-timeout=" + timeout, ...args], input);
			assert(result.status === 0);
			return result.stdout;
		};
		const clusterUid = await kubectl(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"], undefined, "30s");
		assert(clusterUid.trim() === kubeSystemUid);

		const secrets: Secrets = {
			async read(name) {
				const raw = await kubectl(["-n", control, "get", "secret", name, "--ignore-not-found", "-o", "json"]);
				return raw.trim() ? ownedSecret(raw, name) : undefined;
			},
			async write(object, original) {
				const written = ownedSecret(await kubectl([original ? "replace" : "create", "-f", "-", "-o", "json"],
					JSON.stringify(object)), object.metadata.name);
				assert((!original || original.metadata.uid === written.metadata.uid) &&
					isDeepStrictEqual(written.data ?? {}, object.data ?? {}));
				return written;
			},
		};
		if (kind !== "repository") {
			await provisionObserver(secrets, kind === "observer-update" ? { [observerKey]: readObserver(action.file) } : {});
			return;
		}

		const draft = JSON.parse(await kubectl(["create", "namespace", control, "--dry-run=client", "-o", "json"], undefined, "30s"));
		const { metadata, spec = {}, status = {}, ...identity } = draft;
		const { creationTimestamp = null, ...name } = metadata;
		const namespace = { apiVersion: "v1", kind: "Namespace", metadata: { name: control } };
		assert(isDeepStrictEqual(identity, { apiVersion: namespace.apiVersion, kind: namespace.kind }) &&
			isDeepStrictEqual(name, namespace.metadata) && creationTimestamp === null &&
			isDeepStrictEqual(spec, {}) && isDeepStrictEqual(status, {}));
		await kubectl(["apply", "--server-side", "-f", "-"], JSON.stringify(namespace), "30s");
		const projection = fields.map(name => '{{index .data "' + name + '"}}').join('{{"\\n"}}');
		const projected = await kubectl(["-n", "agent-infra-deployer", "get", "secret", "production-deployer", "-o", "go-template=" + projection]);
		await provisionRepository(secrets, projected.trim().split("\n"), repository!);
		const access = readFileSync(new URL("./preview-inputs/preview-input-access.yaml", import.meta.url), "utf8");
		await kubectl(["apply", "--server-side", "--field-manager=preview-inputs-installer", "-f", "-"], access, "30s");
	} catch {
		// Kubernetes responses and failed comparisons may contain input material.
		throw new Error(failure);
	}
}
