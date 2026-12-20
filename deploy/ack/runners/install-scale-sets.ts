import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import { installRunnerLogStorage } from "./install-storage.ts";
import { imageByDigest, scaleSetOciDigest, scaleSetOptions, verifyScaleSetArchive } from "./scale-set-contract.ts";

const runnerNamespace = "agent-infra-runners";
const ciRelease = "ack-eci";
const appSecret = "arc-github-app";
const ciEgress = "ci-runner-egress";
const controllerDigest = "sha256:c2497a6dedaaa723322abfe9ea2f5a81b9b8fbb90b38e45d7835b6c7629a3aae";
const upgradeOptions = ["--atomic", "--wait", "--timeout", "5m", "--history-max", "5"];
const metadataMedia = "application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1";
const endpointError = "RUNNER_ARC_API_ENDPOINTS_INVALID";
const cacheError = "RUNNER_ARC_CI_CACHE_INVALID";
const ciImageByDigest = /^[a-z0-9.-]+(?:\/[a-z0-9._-]+)+@sha256:([a-f0-9]{64})$/u;

type ClusterInput = {
	/** Trusted production declaration and reviewed cluster manifest from the deployment repository. */
	kubeSystemUid: string;
	clusterManifest: string;
};
type CiInput = ClusterInput & {
	chartRepository: string;
	ciValues: string;
	ciCacheManifest: string;
};
type FullInput = CiInput & {
	controllerValues: string;
	runnerValues: string;
	deployRunnerImage: string;
};
type StorageInstaller = Parameters<typeof installRunnerLogStorage>[0];
type CommandResult = Awaited<ReturnType<StorageInstaller["kubectl"]>>;
type Installer = StorageInstaller & {
	/** Helm, kubectl and HTTP must use the same approved API endpoint and existing installer identity. */
	helm(args: string[], input?: string): Promise<CommandResult>;
};
type ObjectRecord = Record<string, unknown>;

function requireValue(condition: unknown, code: string): asserts condition {
	if (!condition) throw new Error(code);
}
function record(value: unknown): value is ObjectRecord {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
async function run(execute: () => Promise<CommandResult>, code: string) {
	try {
		const result = await execute();
		if (result.status === 0 && typeof result.stdout === "string") return result.stdout;
	} catch {
		// Kubernetes and Helm can return private render details in transport errors.
	}
	throw new Error(code);
}
function kube(io: Pick<Installer, "kubectl">, args: string[], code: string, body?: string) {
	return run(() => io.kubectl(["--request-timeout=30s", ...args], body), code);
}
function json(text: string, code: string): unknown {
	try { return JSON.parse(text) as unknown; } catch { throw new Error(code); }
}
function documents(text: string, code: string, kubernetes = false) {
	try {
		return parseAllDocuments(text, kubernetes ? { version: "1.1", merge: true } : undefined).flatMap(document => {
			requireValue(document.errors.length === 0 && (!kubernetes || document.warnings.length === 0), code);
			const resource: unknown = document.toJS();
			if (resource === null) return [];
			requireValue(record(resource) && typeof resource.kind === "string", code);
			return [resource];
		});
	} catch {
		throw new Error(code);
	}
}
function singleDocument(text: string, code: string) {
	const entries = documents(text, code);
	requireValue(entries.length === 1, code);
	return entries[0]!;
}

const policyApi = "networking.k8s.io/v1";

function declaredAddresses(manifest: string) {
	const addresses: string[] = [];
	const active = new Set<unknown>();
	const enter = (value: unknown) => {
		requireValue(!active.has(value), endpointError);
		active.add(value);
	};
	// Keep the original comparison against every IPv4 /32 declared in the applied policies.
	const collect = (value: unknown) => {
		if (!Array.isArray(value) && !record(value)) return;
		enter(value);
		for (const [key, child] of Object.entries(value)) {
			if (key === "cidr") {
				requireValue(typeof child === "string", endpointError);
				if (child.endsWith("/32")) {
					const address = child.slice(0, -3);
					requireValue(isIP(address) === 4, endpointError);
					addresses.push(address);
				}
			} else {
				collect(child);
			}
		}
		active.delete(value);
	};
	const visit = (resource: unknown, root: boolean, inferredPolicy = false) => {
		requireValue(record(resource), endpointError);
		const kind = inferredPolicy ? "NetworkPolicy" : resource.kind;
		const apiVersion = inferredPolicy ? policyApi : resource.apiVersion;
		requireValue(typeof kind === "string" && kind && typeof apiVersion === "string" && apiVersion, endpointError);
		if (kind === "List" || kind === "NetworkPolicyList") {
			const typed = kind === "NetworkPolicyList";
			const { metadata, items } = resource;
			requireValue(apiVersion === (typed ? policyApi : "v1") && Array.isArray(items) &&
				(metadata === undefined || (record(metadata) && !metadata.continue && !metadata.remainingItemCount)),
				endpointError);
			enter(resource);
			for (const item of items) {
				requireValue(record(item), endpointError);
				// A top-level typed API list supplies both GVK fields when both are omitted.
				const infer = typed && root && !Object.hasOwn(item, "kind") && !Object.hasOwn(item, "apiVersion");
				requireValue(!typed || (!Object.hasOwn(item, "items") &&
					(infer || (item.kind === "NetworkPolicy" && item.apiVersion === policyApi))), endpointError);
				visit(item, false, infer);
			}
			active.delete(resource);
			return;
		}
		// Kubectl can interpret an items field as a list. Reject unrecognized containers before apply.
		requireValue(!kind.endsWith("List") && !Object.hasOwn(resource, "items"), endpointError);
		if (kind === "NetworkPolicy") {
			requireValue(apiVersion === policyApi && record(resource.metadata) &&
				typeof resource.metadata.name === "string" && resource.metadata.name && record(resource.spec), endpointError);
			collect(resource.spec);
		}
	};
	for (const resource of documents(manifest, endpointError, true)) visit(resource, true);
	return addresses.sort();
}

function endpointAddresses(text: string) {
	const list = json(text, endpointError);
	requireValue(record(list) && ((list.apiVersion === "v1" && list.kind === "List") ||
		(list.apiVersion === "discovery.k8s.io/v1" && list.kind === "EndpointSliceList")) &&
		record(list.metadata) && !list.metadata.continue && !list.metadata.remainingItemCount &&
		Array.isArray(list.items) && list.items.length > 0, endpointError);
	return list.items.flatMap(slice => {
		requireValue(record(slice) && slice.apiVersion === "discovery.k8s.io/v1" && slice.kind === "EndpointSlice" &&
			slice.addressType === "IPv4" && record(slice.metadata) && slice.metadata.namespace === "default" &&
			typeof slice.metadata.name === "string" && slice.metadata.name && record(slice.metadata.labels) &&
			slice.metadata.labels["kubernetes.io/service-name"] === "kubernetes" && Array.isArray(slice.endpoints), endpointError);
		return slice.endpoints.flatMap((endpoint: unknown) => {
			requireValue(record(endpoint) && Array.isArray(endpoint.addresses) && endpoint.addresses.length > 0 &&
				endpoint.addresses.every(address => typeof address === "string" && isIP(address) === 4), endpointError);
			return endpoint.addresses as string[];
		});
	}).sort();
}

function apply(io: Pick<Installer, "kubectl">, body: string, code: string) {
	return kube(io, ["apply", "--server-side", "--field-manager=agent-infra-runners", "-f", "-"], code, body);
}

export async function applyRunnerClusterManifest(input: ClusterInput, io: Pick<Installer, "kubectl">) {
	const { kubeSystemUid, clusterManifest } = input;
	const uidError = "RUNNER_ARC_CLUSTER_UID_INVALID";
	requireValue(typeof kubeSystemUid === "string" && kubeSystemUid && kubeSystemUid.trim() === kubeSystemUid, uidError);
	const uid = await kube(io, ["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"], uidError);
	requireValue(uid.replace(/\n+$/u, "") === kubeSystemUid, uidError);
	const live = endpointAddresses(await kube(io, ["get", "endpointslices", "-n", "default",
		"-l", "kubernetes.io/service-name=kubernetes", "-o", "json"], endpointError));
	requireValue(live.length > 0 && isDeepStrictEqual(live, declaredAddresses(clusterManifest)), endpointError);
	await apply(io, clusterManifest, "RUNNER_ARC_CLUSTER_APPLY_FAILED");
}

async function requireMetadata(io: Installer, path: string, name: string, code: string) {
	try {
		const reply = await io.request({ method: "GET", path, headers: { Accept: metadataMedia } });
		const body = reply.body;
		if (reply.status === 200 && record(body) && body.kind === "PartialObjectMetadata" && body.apiVersion === "meta.k8s.io/v1" &&
			Object.keys(body).every(key => key === "apiVersion" || key === "kind" || key === "metadata") &&
			record(body.metadata) && body.metadata.name === name && body.metadata.namespace === runnerNamespace &&
			!body.metadata.deletionTimestamp) return;
	} catch {
		// Do not forward the HTTP response or any diagnostics.
	}
	throw new Error(code);
}
function requireAppSecret(io: Installer) {
	return requireMetadata(io, "/api/v1/namespaces/" + runnerNamespace + "/secrets/" + appSecret, appSecret, "RUNNER_ARC_APP_SECRET_UNAVAILABLE");
}
function verifyScaleArchive(path: string) {
	try {
		requireValue(lstatSync(path).isFile(), "RUNNER_ARC_SCALE_ARCHIVE_INVALID");
		verifyScaleSetArchive(path);
	} catch {
		throw new Error("RUNNER_ARC_SCALE_ARCHIVE_INVALID");
	}
}
async function pull(io: Installer, source: string, destination: string) {
	const error = "RUNNER_ARC_CHART_PULL_FAILED";
	try {
		mkdirSync(destination, { mode: 0o700 });
		await run(() => io.helm(["pull", source, "-d", destination]), error);
		const archives = readdirSync(destination).filter(file => file.endsWith(".tgz"));
		requireValue(archives.length === 1, error);
		const archive = join(destination, archives[0]!);
		requireValue(lstatSync(archive).isFile(), error);
		return archive;
	} catch {
		throw new Error(error);
	}
}

function runnerImage(object: unknown) {
	const error = "RUNNER_ARC_CI_RENDER_INVALID";
	requireValue(record(object) && object.kind === "AutoscalingRunnerSet" && object.apiVersion === "actions.github.com/v1alpha1" &&
		record(object.metadata) && object.metadata.name === ciRelease && object.metadata.namespace === runnerNamespace &&
		record(object.spec) && record(object.spec.template) && record(object.spec.template.spec) &&
		Array.isArray(object.spec.template.spec.containers), error);
	const runners = object.spec.template.spec.containers.filter(container => record(container) && container.name === "runner");
	requireValue(runners.length === 1 && typeof runners[0].image === "string", error);
	return runners[0].image as string;
}
function checkCache(object: unknown, image: string, name: string) {
	requireValue(record(object) && object.apiVersion === "eci.alibabacloud.com/v1" && object.kind === "ImageCache" &&
		record(object.metadata) && object.metadata.name === name && object.metadata.namespace === undefined &&
		record(object.spec) && isDeepStrictEqual(object.spec.images, [image]), cacheError);
}

function upgrade(io: Installer, name: string, archive: string, namespace: string, values: string,
	flags: string[] = [], createNamespace = false) {
	return run(() => io.helm(["upgrade", "--install", name, archive, "-n", namespace,
		...(createNamespace ? ["--create-namespace"] : []), "-f", "-", ...flags, ...upgradeOptions], values), "RUNNER_ARC_UPGRADE_FAILED");
}

async function installCi(input: CiInput, io: Installer, scale: string) {
	await requireAppSecret(io);
	await requireMetadata(io, "/apis/networking.k8s.io/v1/namespaces/" + runnerNamespace + "/networkpolicies/" + ciEgress,
		ciEgress, "RUNNER_ARC_CI_EGRESS_UNAVAILABLE");

	const renderError = "RUNNER_ARC_CI_RENDER_INVALID";
	verifyScaleArchive(scale);
	const rendered = await run(() => io.helm(["template", ciRelease, scale, "-n", runnerNamespace, "-f", "-",
		...scaleSetOptions("ci", ciRelease, undefined, true)], input.ciValues), renderError);
	const runner = runnerImage(singleDocument(rendered, renderError));
	const parseClient = (body: string, code: string) => kube(io, ["create", "--dry-run=client", "-f", "-", "-o", "json"], code, body);
	const runnerDraft = json(await parseClient(rendered, renderError), renderError);
	const cacheDraft = json(await parseClient(input.ciCacheManifest, cacheError), cacheError);

	const digest = ciImageByDigest.exec(runner)?.[1];
	requireValue(digest && runnerImage(runnerDraft) === runner, renderError);
	const name = "agent-infra-ci-runner-" + digest.slice(0, 8);
	checkCache(singleDocument(input.ciCacheManifest, cacheError), runner, name);
	checkCache(cacheDraft, runner, name);

	verifyScaleArchive(scale);
	await apply(io, input.ciCacheManifest, "RUNNER_ARC_CI_CACHE_APPLY_FAILED");
	verifyScaleArchive(scale);
	await upgrade(io, ciRelease, scale, runnerNamespace, input.ciValues);
}

async function install(input: CiInput, io: Installer, full?: FullInput) {
	requireValue(/^oci:\/\/[a-z0-9.-]+(?::[1-9][0-9]*)?(?:\/[a-z0-9._-]+)+$/u.test(input.chartRepository), "RUNNER_ARC_INPUT_INVALID");
	if (full) requireValue(imageByDigest.test(full.deployRunnerImage), "RUNNER_ARC_INPUT_INVALID");
	await applyRunnerClusterManifest(input, io);
	if (full) {
		try {
			await installRunnerLogStorage({
				kubectl: (args, body) => io.kubectl(["--request-timeout=30s", ...args], body),
				request: request => io.request(request),
				delay: io.delay?.bind(io),
			});
		} catch {
			throw new Error("RUNNER_ARC_LOG_STORAGE_FAILED");
		}
	}

	const work = mkdtempSync(join(tmpdir(), "agent-infra-runners-"));
	try {
		const scale = await pull(io, input.chartRepository + "/gha-runner-scale-set@" + scaleSetOciDigest, join(work, "scale-set"));
		verifyScaleArchive(scale);
		if (full) {
			const controller = await pull(io, input.chartRepository + "/gha-runner-scale-set-controller@" + controllerDigest, join(work, "controller"));
			await upgrade(io, "arc", controller, "arc-systems", full.controllerValues, [], true);
			await requireAppSecret(io);
			for (const [role, name] of [["deploy", "agent-infra-deploy"], ["mirror", "agent-infra-mirror"]] as const) {
				verifyScaleArchive(scale);
				await upgrade(io, name, scale, runnerNamespace, full.runnerValues,
					scaleSetOptions(role, name, role === "deploy" ? full.deployRunnerImage : undefined));
			}
		}
		await installCi(input, io, scale);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

export async function installCiRunners(input: CiInput, io: Installer) {
	await install({ ...input }, io);
}

export async function installRunnerScaleSets(input: FullInput, io: Installer) {
	const frozen = { ...input };
	await install(frozen, io, frozen);
}
