import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { pathToFileURL } from "node:url";
import { parseAllDocuments } from "yaml";
import { validateHistoricalReceiptBundle } from "../../apps/platform-api/src/connection-historical-revocation-bundle.ts";
import { initializationFromResources } from "./database-initialization.ts";
import { postgresHbaName, postgresHbaVolume } from "./postgres-hba.ts";
import { privateBytes, privateJson } from "./private-input.ts";

type Kind = "Secret" | "ConfigMap";
type Requirement = {
	kind: Kind;
	name: string;
	namespace?: string;
	keys: Set<string>;
	externalStorageCredentials?: true;
};
type ObjectRecord = Record<string, any>;
type Kubectl = (args: string[], input?: string) => string;
const ownerLabel = "agent-infra.agora.io/bootstrap-id";
const hash = (value: string) =>
	createHash("sha256").update(value).digest("hex");
const namePattern = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u;
const uidPattern =
	/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;

type HistoricalReceiptReference = {
	name: string;
	namespace?: string;
	digest: string;
};

function historicalReceiptSource(deployment: ObjectRecord) {
	if (
		deployment?.kind !== "Deployment" ||
		deployment.metadata?.name !== "agent-infra-api"
	)
		return undefined;
	const pod = deployment.spec?.template?.spec;
	const init = pod?.initContainers?.find(
		(container: ObjectRecord) => container.name === "connection-historical-receipt-bundle",
	);
	const volume = pod?.volumes?.find(
		(candidate: ObjectRecord) => candidate.name === "connection-historical-receipt-source",
	);
	if (!init && !volume) return undefined;
	assert(init && volume?.configMap);
	const { name, items, optional } = volume.configMap;
	const namespace = deployment.metadata.namespace;
	const digest = init.env?.find(
		(entry: ObjectRecord) => entry.name === "HISTORICAL_RECEIPT_BUNDLE_DIGEST",
	)?.value;
	assert(
		typeof name === "string" &&
			name.length <= 253 &&
			/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$/u.test(name) &&
			items === undefined &&
			optional !== true &&
			(namespace === undefined ||
				(typeof namespace === "string" &&
					/^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/u.test(namespace))) &&
			typeof digest === "string" &&
			/^[a-f0-9]{64}$/u.test(digest),
	);
	return {
		volume,
		reference: { name, namespace, digest },
	};
}

const fileStorageKeys = ["file-api-credentials.json", "checkpoint-api-credentials.json"];

function fileStorageVolume(deployment: ObjectRecord) {
	if (
		deployment?.kind !== "Deployment" ||
		deployment.metadata?.name !== "agent-infra-api"
	)
		return undefined;
	const pod = deployment.spec?.template?.spec;
	const volumes = pod?.volumes?.filter((volume: ObjectRecord) =>
		volume.name === "file-storage-credentials");
	if (!volumes?.length) return undefined;
	const [volume] = volumes;
	const name = volume.secret?.secretName;
	const consumers = [
		...(pod.containers ?? []),
		...(pod.initContainers ?? []),
		...(pod.ephemeralContainers ?? []),
	].flatMap((container) => (container.volumeMounts ?? [])
		.filter((mount: ObjectRecord) => mount.name === volume.name)
		.map((mount: ObjectRecord) => ({ container, mount })));
	assert(
		volumes.length === 1 &&
		typeof name === "string" && namePattern.test(name) &&
		volume.secret.optional !== true &&
		consumers.length === 1 &&
		pod.containers.includes(consumers[0].container) &&
		consumers[0].container.name === "platform-api" &&
		consumers[0].container.env?.some((entry: ObjectRecord) =>
			entry.name === "PLATFORM_API_FILE_STORAGE_CREDENTIALS_PROJECTED" && entry.value === "true") &&
		Object.keys(consumers[0].mount).length === 3 &&
		consumers[0].mount.readOnly === true &&
		consumers[0].mount.mountPath === "/var/run/agent-infra/file-storage",
		"FILE_STORAGE_CREDENTIALS_INVALID",
	);
	assert.deepEqual(volume.secret.items, fileStorageKeys.map((key) => ({ key, path: key })));
	return { volume, name };
}

function resourceKey(kind: Kind, name: string, namespace?: string) {
	return `${namespace ?? ""}/${kind}/${name}`;
}

function inputRequirements(
	rendered: string | readonly string[],
	defaultNamespace?: string,
) {
	const historySources = new Map<string, HistoricalReceiptReference>();
	const managedHba = new Set<string>();
	const managedVolumes = new Set<ObjectRecord>();
	const fileStorage = new Map<string, Requirement>();
	const declaredSecrets = new Set<string>();
	let resourceNamespace: string | undefined;
	let externallyManagedVolume: ObjectRecord | undefined;
	const requirements = new Map<string, Requirement>();
	const add = (kind: Kind, name: string, keys: string[] = []) => {
		assert(typeof name === "string" && namePattern.test(name));
		const key = resourceKey(kind, name, resourceNamespace);
		if (!requirements.has(key))
			requirements.set(key, {
				kind,
				name,
				namespace: resourceNamespace,
				keys: new Set(),
			});
		for (const field of keys) {
			assert(typeof field === "string" && /^[A-Za-z0-9._-]+$/u.test(field));
			requirements.get(key)!.keys.add(field);
		}
	};
	const walk = (value: any, resourceKind?: string): void => {
		if (!value || typeof value !== "object" || value === externallyManagedVolume || managedVolumes.has(value)) return;
		if (value.secretKeyRef)
			add("Secret", value.secretKeyRef.name, [value.secretKeyRef.key]);
		if (value.configMapKeyRef)
			add("ConfigMap", value.configMapKeyRef.name, [value.configMapKeyRef.key]);
		if (value.secretRef) add("Secret", value.secretRef.name);
		if (value.configMapRef) add("ConfigMap", value.configMapRef.name);
		if (value.secret?.secretName)
			add(
				"Secret",
				value.secret.secretName,
				(value.secret.items ?? []).map((item: any) => item.key),
			);
		for (const projection of value.projected?.sources ?? []) {
			if (projection.secret?.name)
				add(
					"Secret",
					projection.secret.name,
					(projection.secret.items ?? []).map((item: any) => item.key),
				);
		}
		if (value.configMap?.name)
			add(
				"ConfigMap",
				value.configMap.name,
				(value.configMap.items ?? []).map((item: any) => item.key),
			);
		for (const entry of value.imagePullSecrets ?? []) {
			// Pod specs use Secret references. ACK ImageCache resources use
			// namespace:name strings and are handled by registry bootstrap.
			if (typeof entry === "string") {
				assert.equal(resourceKind, "ImageCache");
				continue;
			}
			assert(entry && typeof entry === "object" && !Array.isArray(entry));
			add("Secret", entry.name, [".dockerconfigjson"]);
		}
		for (const entry of value.tls ?? [])
			if (entry.secretName)
				add("Secret", entry.secretName, ["tls.crt", "tls.key"]);
		if (Array.isArray(value.volumes)) {
			for (const container of [
				...(value.containers ?? []),
				...(value.initContainers ?? []),
			]) {
				for (const mount of container.volumeMounts ?? []) {
					const volume = value.volumes.find(
						(item: any) => item.name === mount.name,
					);
					const source = volume?.secret ?? volume?.configMap;
					if (!source || volume === externallyManagedVolume || managedVolumes.has(volume)) continue;
					const requirePath = (path: string) => {
						const key = source.items
							? source.items.find((item: any) => item.path === path)?.key
							: path;
						assert(key);
						add(
							volume.secret ? "Secret" : "ConfigMap",
							source.secretName ?? source.name,
							[key],
						);
					};
					if (mount.subPath && !source.items) requirePath(mount.subPath);
					for (const entry of container.env ?? []) {
						if (typeof entry.value !== "string") continue;
						const path = entry.value.startsWith("file:///")
							? decodeURIComponent(new URL(entry.value).pathname)
							: entry.value;
						if (!path.startsWith("/")) continue;
						const normalized = posix.normalize(path);
						if (normalized.startsWith(`${mount.mountPath}/`)) {
							const relative = normalized.slice(mount.mountPath.length + 1);
							requirePath(
								mount.subPath ? `${mount.subPath}/${relative}` : relative,
							);
						}
					}
				}
			}
		}
		for (const child of Object.values(value)) walk(child, resourceKind);
	};
	for (const manifest of typeof rendered === "string" ? [rendered] : rendered) {
		let historyFound = false;
		const documents = parseAllDocuments(manifest).map((doc) => {
			assert.equal(doc.errors.length, 0);
			return doc.toJSON();
		});
		const hbaNamespaces = new Set<string | undefined>();
		for (const configMap of documents.filter((value) =>
			value?.kind === "ConfigMap" && value.metadata?.name === postgresHbaName)) {
			const namespace = configMap.metadata.namespace || defaultNamespace;
			assert(!hbaNamespaces.has(namespace), "POSTGRES_HBA_INVALID");
			hbaNamespaces.add(namespace);
			const postgres = documents.filter((value) =>
				value?.kind === "StatefulSet" &&
				value.metadata?.name === "agent-infra-postgres" &&
				(value.metadata.namespace || defaultNamespace) === namespace);
			assert(postgres.length === 1, "POSTGRES_HBA_INVALID");
			const volume = postgresHbaVolume(configMap, postgres[0]);
			assert(volume, "POSTGRES_HBA_INVALID");
			managedVolumes.add(volume);
			managedHba.add(resourceKey("ConfigMap", postgresHbaName, namespace));
		}
		for (const value of documents) {
			resourceNamespace = value?.metadata?.namespace || defaultNamespace;
			if (value?.kind === "Secret" && value.metadata?.name)
				declaredSecrets.add(resourceKey("Secret", value.metadata.name, resourceNamespace));
			const storage = fileStorageVolume(value);
			if (storage) {
				managedVolumes.add(storage.volume);
				fileStorage.set(resourceKey("Secret", storage.name, resourceNamespace), {
					kind: "Secret",
					name: storage.name,
					namespace: resourceNamespace,
					keys: new Set(fileStorageKeys),
					externalStorageCredentials: true,
				});
			}
			const source = historicalReceiptSource(value);
			if (source) {
				assert(!historyFound);
				historyFound = true;
				const history = { ...source.reference, namespace: resourceNamespace };
				historySources.set(
					resourceKey("ConfigMap", history.name, history.namespace),
					history,
				);
			}
			externallyManagedVolume = source?.volume;
			walk(value, value?.kind);
		}
	}
	// Reject an ordinary reference to the externally managed ConfigMap before
	// any consumer of the dependency list can fetch or persist its contents.
	for (const key of historySources.keys())
		assert(!requirements.has(key), "HISTORICAL_RECEIPT_BUNDLE_ALIAS");
		for (const key of managedHba)
		assert(!requirements.has(key), "POSTGRES_HBA_ALIAS");
	for (const key of fileStorage.keys())
		assert(!requirements.has(key) && !declaredSecrets.has(key), "FILE_STORAGE_CREDENTIALS_ALIAS");
	return { dependencies: [...requirements.values(), ...fileStorage.values()], historySources, managedHba, fileStorage };
}

export function requiredInputs(
	rendered: string | readonly string[],
	namespace?: string,
) {
	return inputRequirements(rendered, namespace).dependencies;
}

export async function prepareBootstrapInputs(config: any, rendered: string, mountedConfigurations?: ReadonlySet<string>) {
	assert(
		config &&
			Object.keys(config).every((key) =>
				[
					"schemaVersion",
					"installationId",
					"initializeDatabase",
					"clusterUid",
					"namespace",
					"objects",
				].includes(key),
			),
	);
	assert(
		config?.schemaVersion === 1 &&
			uidPattern.test(config.installationId) &&
			uidPattern.test(config.clusterUid),
	);
	assert(
		typeof config.namespace === "string" &&
			/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(config.namespace),
	);
	assert(
		!["default", "kube-system", "kube-public", "kube-node-lease"].includes(
			config.namespace,
		),
	);
	assert(
		Array.isArray(config.objects) &&
			config.objects.length > 0 &&
			config.objects.length <= 64,
	);
	if (mountedConfigurations)
		assert(!config.initializeDatabase && config.objects.length === mountedConfigurations.size &&
			config.objects.every((entry: any) => entry.kind === "Secret" && mountedConfigurations.has(entry.name)));
	const { dependencies, historySources, managedHba, fileStorage } = inputRequirements(
		rendered,
		config.namespace,
	);
	const seen = new Set<string>();
	const objects: ObjectRecord[] = [];
	let bytes = 0;
	for (const entry of config.objects) {
		assert(
			entry &&
				Object.keys(entry).every((key) =>
					["kind", "name", "secretType", "files"].includes(key),
				),
		);
		assert(["Secret", "ConfigMap"].includes(entry.kind));
		assert(typeof entry.name === "string" && namePattern.test(entry.name));
		const id = resourceKey(entry.kind, entry.name, config.namespace);
		assert(!historySources.has(id), "HISTORICAL_RECEIPT_BUNDLE_ALIAS");
		assert(!managedHba.has(id), "POSTGRES_HBA_ALIAS");
		assert(!fileStorage.has(id), "FILE_STORAGE_CREDENTIALS_ALIAS");
		assert(!seen.has(id));
		seen.add(id);
		assert(
			entry.files &&
				typeof entry.files === "object" &&
				!Array.isArray(entry.files),
		);
		assert(
			Object.keys(entry.files).length > 0 &&
				Object.keys(entry.files).length <= 64,
		);
		const data: Record<string, string> = {};
		for (const [key, file] of Object.entries(entry.files)) {
			assert(/^[A-Za-z0-9._-]+$/u.test(key) && typeof file === "string");
			const buffer = await privateBytes(file);
			bytes += buffer.length;
			assert(bytes <= 16 * 1024 * 1024);
			data[key] =
				entry.kind === "Secret"
					? buffer.toString("base64")
					: new TextDecoder("utf-8", { fatal: true }).decode(buffer);
		}
		const type = entry.secretType ?? "Opaque";
		assert(
			[
				"Opaque",
				"kubernetes.io/tls",
				"kubernetes.io/dockerconfigjson",
			].includes(type),
		);
		if (entry.kind === "Secret" && type === "kubernetes.io/tls")
			assert(data["tls.crt"] && data["tls.key"]);
		if (entry.kind === "Secret" && type === "kubernetes.io/dockerconfigjson") {
			assert(data[".dockerconfigjson"]);
			assert(
				JSON.parse(Buffer.from(data[".dockerconfigjson"], "base64").toString())
					.auths,
			);
		}
		objects.push({
			apiVersion: "v1",
			kind: entry.kind,
			metadata: {
				name: entry.name,
				namespace: config.namespace,
				labels: { [ownerLabel]: config.installationId },
			},
			...(entry.kind === "Secret" ? { type } : {}),
			data,
		});
	}
	if (config.initializeDatabase !== undefined)
		assert(typeof config.initializeDatabase === "boolean");
	if (config.initializeDatabase) {
		const documents = parseAllDocuments(rendered)
			.map((doc) => {
				assert.equal(doc.errors.length, 0);
				return doc.toJSON();
			})
			.filter(Boolean);
		const initialization = initializationFromResources(
			documents,
			objects,
			config.namespace,
			config.installationId,
		);
		assert(
			namePattern.test(initialization.secretName) &&
				!seen.has(resourceKey("Secret", initialization.secretName, config.namespace)),
		);
		objects.push({
			apiVersion: "v1",
			kind: "Secret",
			type: "Opaque",
			metadata: {
				name: initialization.secretName,
				namespace: config.namespace,
				labels: { [ownerLabel]: config.installationId },
			},
			data: {
				"01-roles.sql": Buffer.from(initialization.sql).toString("base64"),
			},
		});
	}
	for (const required of dependencies) {
		if (required.externalStorageCredentials) continue;
		if (mountedConfigurations && (required.kind !== "Secret" || !mountedConfigurations.has(required.name))) continue;
		const supplied = objects.find(
			(object) =>
				object.kind === required.kind && object.metadata.name === required.name,
		);
		assert(
			supplied &&
				[...required.keys].every((key) => Object.hasOwn(supplied.data, key)),
		);
	}
	return objects;
}

function sameData(current: ObjectRecord, desired: ObjectRecord) {
	assert(
		current.kind === desired.kind &&
			current.metadata?.name === desired.metadata.name &&
			current.metadata?.namespace === desired.metadata.namespace,
	);
	assert.deepEqual(current.data ?? {}, desired.data);
	assert.deepEqual(current.binaryData ?? {}, {});
	if (desired.kind === "Secret") assert.equal(current.type, desired.type);
}

export function deploymentInputRequirements(rendered: string, namespace: string) {
	const { dependencies, historySources } = inputRequirements(rendered, namespace);
	const [history] = historySources.values();
	return { dependencies, history };
}

export function verifyHistoricalReceiptConfigMap(
	observed: ObjectRecord,
	history: HistoricalReceiptReference & { namespace: string },
) {
	assert(
		observed?.kind === "ConfigMap" &&
			observed.metadata?.name === history.name &&
			observed.metadata?.namespace === history.namespace &&
			observed.immutable === true &&
			observed.binaryData === undefined &&
			observed.data !== null &&
			typeof observed.data === "object" &&
			!Array.isArray(observed.data),
	);
	assert(
		validateHistoricalReceiptBundle(Object.entries(observed.data)).digest ===
			history.digest,
	);
}

function readExistingInput(required: Requirement, namespace: string, kubectl: Kubectl) {
	const dependencyNamespace = required.namespace ?? namespace;
	const raw = kubectl([
		"-n",
		dependencyNamespace,
		"get",
		required.kind,
		required.name,
		"-o",
		"json",
	]);
	const observed = JSON.parse(raw);
	assert(
		observed.kind === required.kind &&
			observed.metadata?.namespace === dependencyNamespace &&
			observed.metadata?.name === required.name,
	);
	assert(
		[...required.keys].every((key) =>
			Object.hasOwn(observed.data ?? {}, key) &&
				(!required.externalStorageCredentials ||
					(typeof observed.data[key] === "string" && observed.data[key].length > 0)),
		),
	);
}

export function checkExistingInputs(
	rendered: string,
	kubectl: Kubectl,
	namespace: string,
) {
	const { dependencies, history } = deploymentInputRequirements(rendered, namespace);
	if (history) {
		const workloadNamespace = history.namespace ?? namespace;
		const observed = JSON.parse(
			kubectl(["-n", workloadNamespace, "get", "ConfigMap", history.name, "-o", "json"]),
		);
		verifyHistoricalReceiptConfigMap(observed, { ...history, namespace: workloadNamespace });
	}
	for (const required of dependencies) readExistingInput(required, namespace, kubectl);
	return {
		schemaVersion: 1,
		kind: "ack-dependency-readback",
		objectCount: dependencies.length + Number(Boolean(history)),
	};
}

export async function bootstrapInputs(
	config: unknown,
	rendered: string,
	kubectl: Kubectl,
	apply = false,
) {
	const input = config as ObjectRecord;
	const objects = await prepareBootstrapInputs(input, rendered);
	const read = (kind: string, name: string, namespace?: string) => {
		const raw = kubectl([
			...(namespace ? ["-n", namespace] : []),
			"get",
			kind,
			name,
			"--ignore-not-found",
			"-o",
			"json",
		]);
		return raw.trim() ? JSON.parse(raw) : undefined;
	};
	const cluster = read("namespace", "kube-system");
	assert(cluster?.metadata?.uid === input.clusterUid);
	const namespace = read("namespace", input.namespace);
	const assertOwner = (object: ObjectRecord) =>
		assert(object.metadata?.labels?.[ownerLabel] === input.installationId);
	if (namespace) assertOwner(namespace);
	for (const required of requiredInputs(rendered, input.namespace)) {
		if (required.externalStorageCredentials)
			readExistingInput(required, input.namespace, kubectl);
	}
	// Read every existing object before the first write; never adopt or overwrite another deployment.
	const existing = objects.map((object) =>
		read(object.kind, object.metadata.name, input.namespace),
	);
	existing.forEach((object, index) => {
		if (object) {
			assertOwner(object);
			sameData(object, objects[index]);
		}
	});
	const missingSecrets = new Set(objects.filter((object, index) => object.kind === "Secret" && !existing[index]).map((object) => object.metadata.name));
	if (namespace && missingSecrets.size > 0) {
		for (const document of parseAllDocuments(rendered)) {
			const desired = document.toJSON();
			if (desired?.kind !== "Deployment" || !desired.metadata?.name) continue;
			const live = read("deployment", desired.metadata.name, input.namespace);
			if (!live) continue;
			// Bootstrap cannot repair a deleted live credential by silently creating a new identity.
			assert(!requiredInputs(JSON.stringify(live)).some((dependency) =>
				dependency.kind === "Secret" && missingSecrets.has(dependency.name)), "BOOTSTRAP_ACTIVE_SECRET_MISSING");
		}
	}
	if (apply) {
		if (!namespace) {
			kubectl(
				["create", "-f", "-"],
				JSON.stringify({
					apiVersion: "v1",
					kind: "Namespace",
					metadata: {
						name: input.namespace,
						labels: { [ownerLabel]: input.installationId },
					},
				}),
			);
		}
		const selectedNamespace = read("namespace", input.namespace);
		assert(selectedNamespace?.metadata?.uid);
		if (namespace)
			assert.equal(selectedNamespace.metadata.uid, namespace.metadata.uid);
		assertOwner(selectedNamespace);
		for (const [index, object] of objects.entries()) {
			// Namespace recreation invalidates the plan even when it has the same name.
			const currentNamespace = read("namespace", input.namespace);
			assert.equal(
				currentNamespace?.metadata?.uid,
				selectedNamespace.metadata.uid,
			);
			assertOwner(currentNamespace);
			if (!existing[index])
				kubectl(
					["-n", input.namespace, "create", "-f", "-"],
					JSON.stringify(object),
				);
			const observed = read(object.kind, object.metadata.name, input.namespace);
			assert(observed);
			assertOwner(observed);
			sameData(observed, object);
		}
	}
	return {
		schemaVersion: 1,
		kind: "ack-private-inputs",
		mode: apply ? "applied-and-read-back" : "read-only-plan",
		clusterHash: hash(input.clusterUid),
		namespaceHash: hash(input.namespace),
		objectCount: objects.length,
		createCount: existing.filter((object) => !object).length,
		deploymentVerified: false,
	};
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	try {
		const [mode, configFile, renderedFile] = process.argv.slice(2);
		assert(["plan", "apply", "existing"].includes(mode));
		const namespace = process.env.ACK_NAMESPACE;
		assert(namespace);
		const kubeconfig = process.env.ACK_KUBECONFIG;
		assert(kubeconfig);
		const run: Kubectl = (args, input) =>
			execFileSync(
				"kubectl",
				["--kubeconfig", kubeconfig, "--request-timeout=20s", ...args],
				{
					input,
					encoding: "utf8",
					timeout: 30_000,
					maxBuffer: 16 * 1024 * 1024,
					stdio: ["pipe", "pipe", "pipe"],
				},
			);
		let receipt;
		if (mode === "existing") {
			receipt = checkExistingInputs(
				await readFile(configFile, "utf8"),
				run,
				namespace,
			);
		} else {
			const config = await privateJson(configFile);
			assert(config.namespace === namespace);
			receipt = await bootstrapInputs(
				config,
				await readFile(renderedFile, "utf8"),
				run,
				mode === "apply",
			);
		}
		process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
	} catch {
		process.stderr.write("ACK_BOOTSTRAP_INPUTS_FAILED\n");
		process.exitCode = 1;
	}
}
