import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix } from "node:path";

export type StartupComponent = "worker" | "api";
type ObjectData = Record<string, unknown>;
type GateOptions = {
	component: StartupComponent;
	namespace: string;
	image?: string;
	externalObjects?: readonly unknown[];
	fixtureFiles?: unknown;
	omitBase?: boolean;
};
type ProbeEvent =
	| { stage: "configuration-completed"; approvalCount: number }
	| { stage: "database-failed"; code: "ECONNREFUSED"; configurationCompleted: boolean }
	| { stage: "configuration-failed"; code: string };
const base = "executor-base-configuration.mjs";
const entry = "/app/dist/index.mjs";
const marker = "STARTUP_GATE ";
const failureCodes = new Set(["ERR_MODULE_NOT_FOUND", "WORKER_EXECUTOR_V2_APPROVALS_REQUIRED", "CONFIGURATION_ERROR"]);
const digestImage = /^[a-z0-9][a-z0-9.:_-]*(?:\/[a-z0-9][a-z0-9._-]*)+@sha256:[a-f0-9]{64}$/u;
const namespaceName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const keyName = /^[a-zA-Z0-9._-]+$/u;

function check(ok: unknown, code = "STARTUP_GATE_INPUT_INVALID"): asserts ok {
	if (!ok) throw new Error(code);
}

function record(value: unknown): ObjectData {
	check(value && typeof value === "object" && !Array.isArray(value));
	return value as ObjectData;
}

function fields(value: unknown, expected: string[]) {
	const object = record(value);
	check(Object.keys(object).every(key => expected.includes(key)));
	return object;
}

function list(value: unknown): ObjectData[] {
	check(Array.isArray(value));
	return value.map(record);
}

function one(items: ObjectData[]) {
	check(items.length === 1, "STARTUP_GATE_TARGET_AMBIGUOUS_OR_MISSING");
	return items[0] as ObjectData;
}

function relative(path: unknown): path is string {
	return typeof path === "string" && path.split("/").every(part => keyName.test(part) && part !== "." && !part.includes(".."));
}

function destination(path: unknown): path is string {
	return typeof path === "string" && path.startsWith("/") && relative(path.slice(1)) && posix.normalize(path) === path;
}

function projectedData(object: ObjectData, kind: "Secret" | "ConfigMap") {
	const data = new Map<string, string | Buffer>();
	const add = (source: unknown, binary: boolean, override = false) => {
		for (const [name, value] of Object.entries(record(source ?? {}))) {
			check(keyName.test(name) && typeof value === "string" && (override || !data.has(name)));
			const bytes = binary ? Buffer.from(value, "base64") : value;
			if (Buffer.isBuffer(bytes)) check(bytes.toString("base64") === value);
			data.set(name, bytes);
		}
	};
	add(object.data, kind === "Secret");
	if (kind === "Secret") add(object.stringData, false, true);
	else add(object.binaryData, true);
	return data;
}

function workload(docs: ObjectData[], { component, namespace, image }: GateOptions) {
	check((component === "worker" || component === "api") && typeof namespace === "string" && namespaceName.test(namespace));
	const deployment = one(docs.filter(d => d.kind === "Deployment" && record(d.metadata).name === `agent-infra-${component}` &&
		(record(d.metadata).namespace ?? namespace) === namespace));
	const pod = record(record(record(deployment.spec).template).spec);
	const container = one(list(pod.containers).filter(c => c.name === `platform-${component}`));
	check(typeof container.image === "string" && digestImage.test(container.image) && (image === undefined || image === container.image));
	check(container.command === undefined && container.args === undefined && container.envFrom === undefined);
	return { pod, container, image: container.image };
}

function projectionMounts(pod: ObjectData, container: ObjectData, dir: string, omitBase: boolean, lookup: (kind: "Secret" | "ConfigMap", name: string) => ObjectData) {
	const mounts = list(container.volumeMounts ?? []);
	const volumes = list(pod.volumes ?? []);
	const used = new Set<string>();
	const omitted = mounts.filter(m => m.subPath === base);
	check(!omitBase || (omitted.length === 1 && omitted[0]?.mountPath === `/app/dist/${base}`));
	const args: string[] = [];
	for (const mount of mounts) {
		fields(mount, ["name", "mountPath", "subPath", "readOnly"]);
		const { name, mountPath, subPath, readOnly } = mount;
		check(typeof name === "string" && namespaceName.test(name) && name !== "probe" && name !== "container.env" && destination(mountPath) &&
			!mountPath.startsWith("/tmp/") &&
			!["/probe", "/startup-gate"].some(path => mountPath === path || mountPath.startsWith(path + "/")) &&
			!["/app/dist/index.mjs", "/app/dist/deployment.mjs"].some(path => path === mountPath || path.startsWith(mountPath + "/")) &&
			(subPath === undefined || relative(subPath)) && (readOnly === undefined || typeof readOnly === "boolean") &&
			!used.has(mountPath));
		used.add(mountPath);
		const volume = fields(one(volumes.filter(v => v.name === name)), ["name", "secret", "configMap", "emptyDir"]);
		const authorities = ["secret", "configMap", "emptyDir"].filter(key => volume[key] !== undefined);
		check(authorities.length === 1, "STARTUP_GATE_MOUNT_INVALID");
		if (mountPath === "/tmp") {
			// The normal API chart's writable emptyDir is supplied by Docker's existing tmpfs.
			check(authorities[0] === "emptyDir" && subPath === undefined && readOnly !== true, "STARTUP_GATE_MOUNT_INVALID");
			fields(volume.emptyDir, []);
			continue;
		}
		const source = join(dir, name);
		if (!exists(source)) {
			mkdirSync(source, { mode: 0o700 });
			if (authorities[0] === "emptyDir") {
				fields(volume.emptyDir, ["medium", "sizeLimit"]);
			} else {
				const secret = authorities[0] === "secret";
				const authority = fields(volume[secret ? "secret" : "configMap"], [secret ? "secretName" : "name", "items", "defaultMode", "optional"]);
				const target = authority[secret ? "secretName" : "name"];
				check(typeof target === "string" && keyName.test(target));
				const data = projectedData(lookup(secret ? "Secret" : "ConfigMap", target), secret ? "Secret" : "ConfigMap");
				const items = authority.items === undefined ? [...data.keys()].map(key => ({ key, path: key })) : list(authority.items);
				for (const item of items) {
					const { key, path } = fields(item, ["key", "path", "mode"]);
					check(typeof key === "string" && relative(path));
					const bytes = data.get(key);
					check(bytes !== undefined, "STARTUP_GATE_MOUNT_KEY_MISSING");
					const file = join(source, path);
					mkdirSync(dirname(file), { mode: 0o700, recursive: true });
					privateWrite(file, bytes);
				}
			}
		}
		if (omitBase && subPath === base) continue;
		const file = subPath === undefined ? source : join(source, subPath);
		check(subPath === undefined || statSync(file).isFile());
		args.push("--mount", `type=bind,src=${file},dst=${mountPath}${readOnly || !volume.emptyDir ? ",readonly" : ""}`);
	}
	return args;
}

function exists(path: string) {
	return statSync(path, { throwIfNoEntry: false }) !== undefined;
}

function privateWrite(file: string, bytes: string | Buffer) {
	writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
}

function containerEnvironment(container: ObjectData, namespace: string, podName: string, lookup: (kind: "Secret" | "ConfigMap", name: string) => ObjectData) {
	const env = new Map<string, string>();
	const metadata = new Map([["metadata.namespace", namespace], ["metadata.name", podName], ["metadata.uid", "00000000-0000-4000-8000-000000000001"]]);
	const database = "PLATFORM_DATABASE_URL";
	const localDatabase = "postgresql://synthetic:synthetic@127.0.0.1:1/platform";
	for (const item of list(container.env ?? [])) {
		const { name, value, valueFrom } = fields(item, ["name", "value", "valueFrom"]);
		check(typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) && !env.has(name) &&
			!(value !== undefined && valueFrom !== undefined) && name !== "NODE_OPTIONS");
		let resolved: string | undefined;
		if (name === database) resolved = localDatabase;
		else if (typeof value === "string") resolved = value;
		else {
			const source = fields(valueFrom, ["fieldRef", "secretKeyRef", "configMapKeyRef"]);
			check(Object.keys(source).length === 1);
			if (source.fieldRef !== undefined) {
				const { fieldPath } = fields(source.fieldRef, ["fieldPath", "apiVersion"]);
				check(typeof fieldPath === "string");
				resolved = metadata.get(fieldPath);
			} else {
				const secret = source.secretKeyRef !== undefined;
				const { name, key } = fields(secret ? source.secretKeyRef : source.configMapKeyRef, ["name", "key", "optional"]);
				check(typeof name === "string" && typeof key === "string");
				const kind = secret ? "Secret" : "ConfigMap";
				const object = lookup(kind, name);
				resolved = secret ? projectedData(object, kind).get(key)?.toString() : record(object.data ?? {})[key] as string | undefined;
			}
		}
		check(typeof resolved === "string" && !/[\r\n\0]/u.test(resolved), "STARTUP_GATE_ENV_INVALID");
		env.set(name, resolved);
	}
	env.set(database, localDatabase);
	return env;
}

function observeProbe(module: string, component: StartupComponent) {
	return `
import { channel } from "node:diagnostics_channel";
let completed = false;
const emit = event => console.log("STARTUP_GATE " + JSON.stringify(event));
channel("net.client.socket").subscribe(({ socket }) => socket.once("error", e => {
	if (e.address !== "127.0.0.1" || e.port !== 1 || e.code !== "ECONNREFUSED") return;
	emit({ stage: "database-failed", code: "ECONNREFUSED", configurationCompleted: completed });
	queueMicrotask(() => process.exit(completed ? 67 : 32));
}));
try {
	const factory = await import(${JSON.stringify(module)});
	let approvalCount = 0;
	if (${JSON.stringify(component)} === "worker") {
		const worker = await factory.createPlatformWorkloadWorkerOptionsV1(AbortSignal.timeout(10000));
		approvalCount = (worker.policy.executorInstanceStartupApprovals ?? []).length;
	} else {
		await factory.createPlatformApiAssemblyInput();
	}
	completed = true;
	emit({ stage: "configuration-completed", approvalCount });
} catch (error) {
	const code = error?.code ?? error?.message;
	emit({ stage: "configuration-failed", code: ["ERR_MODULE_NOT_FOUND", "WORKER_EXECUTOR_V2_APPROVALS_REQUIRED"].includes(code) ? code : "CONFIGURATION_ERROR" });
	process.exit(31);
}
`;
}

function probeEvents(stdout: string): ProbeEvent[] {
	return stdout.split("\n").filter(line => line.startsWith(marker)).map(line => {
		const e = record(JSON.parse(line.slice(marker.length)));
		if (e.stage === "configuration-completed" && typeof e.approvalCount === "number" && Number.isSafeInteger(e.approvalCount) && e.approvalCount >= 0)
			return { stage: e.stage, approvalCount: e.approvalCount };
		if (e.stage === "database-failed" && e.code === "ECONNREFUSED" && typeof e.configurationCompleted === "boolean")
			return { stage: e.stage, code: e.code, configurationCompleted: e.configurationCompleted };
		if (e.stage === "configuration-failed")
			return { stage: e.stage, code: typeof e.code === "string" && failureCodes.has(e.code) ? e.code : "CONFIGURATION_ERROR" };
		throw new Error("STARTUP_GATE_PROBE_INVALID");
	});
}

export function startupGate(documents: unknown[], options: GateOptions) {
	const docs = list(documents);
	const extras = list(options.externalObjects ?? []);
	check(extras.every(({ kind }) => kind === "Secret" || kind === "ConfigMap"), "STARTUP_GATE_OBJECTS_INVALID");
	const { pod, container, image } = workload(docs, options);
	const { component, namespace, omitBase = false } = options;
	const dir = mkdtempSync(join(homedir(), "startup-gate-"));
	const name = `startup-gate-${randomUUID()}`;
	let ran = false;
	const projectedObjects = [...docs, ...extras];
	const lookup = (kind: "Secret" | "ConfigMap", target: string) => one(projectedObjects.filter(item => {
		if (item.kind !== kind) return false;
		const metadata = record(item.metadata);
		return metadata.name === target && (metadata.namespace ?? namespace) === namespace;
	}));
	try {
		chmodSync(dir, 0o700);
		check(!/[,"\r\n]/u.test(dir));
		const mounts = projectionMounts(pod, container, dir, omitBase, lookup);
		const env = containerEnvironment(container, namespace, name, lookup);
		const module = env.get(component === "worker" ? "PLATFORM_WORKER_DEPLOYMENT_MODULE" : "PLATFORM_API_DEPLOYMENT_MODULE");
		check(typeof module === "string" && /^file:\/\/\/app\/(?:dist|deployment)\/[A-Za-z0-9._-]+\.mjs$/u.test(module));
		const probe = join(dir, "probe");
		mkdirSync(probe, { mode: 0o700 });
		const fixtureFiles = Object.entries(record(options.fixtureFiles ?? {}));
		for (const [key, value] of fixtureFiles) {
			check(keyName.test(key) && !key.includes("..") && key !== "." && key !== "stage.mjs" && typeof value === "string");
			privateWrite(join(probe, key), value);
		}
		privateWrite(join(probe, "stage.mjs"), observeProbe(module, component));
		const envFile = join(dir, "container.env");
		privateWrite(envFile, [...env].map(([key, value]) => `${key}=${value}\n`).join(""));
		const args = [
			"run", "--name", name, "--platform", "linux/amd64", "--pull", "never", "--network", "none", "--read-only", "--tmpfs", "/tmp",
			...mounts, "--env-file", envFile, "--mount", `type=bind,src=${probe},dst=/startup-gate,readonly`,
			...(fixtureFiles.length ? ["--mount", `type=bind,src=${probe},dst=/probe,readonly`] : []),
			image, "node", "--import", "/startup-gate/stage.mjs", entry,
		];
		ran = true;
		let result: SpawnSyncReturns<string>;
		try { result = spawnSync("docker", args, { encoding: "utf8", timeout: 25_000, maxBuffer: 2_000_000 }); }
		catch { throw new Error("STARTUP_GATE_DOCKER_FAILED"); }
		let events: ProbeEvent[];
		try { events = probeEvents(result.stdout ?? ""); }
		catch { throw new Error("STARTUP_GATE_PROBE_INVALID"); }
		const timeout = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
		const [configured, database] = events;
		const passed = !result.error && events.length === 2 && configured?.stage === "configuration-completed" &&
			database?.stage === "database-failed" && database.configurationCompleted && result.status === 67;
		return { passed, component, imageDigest: image.slice(image.lastIndexOf("@") + 1), events, exit: result.status, timeout };
	} finally {
		try {
			if (ran) {
				const cleanup = spawnSync("docker", ["rm", "-f", name], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
				check(cleanup.status === 0 || (cleanup.status === 1 && cleanup.stderr.includes(`No such container: ${name}`)), "STARTUP_GATE_CLEANUP_FAILED");
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
}
