import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setImmediate, setTimeout } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { prefixPattern } from "../../release/image-mirror.ts";
import { isPreviewInputStorageClass } from "../preview-input-guards.ts";
import { previewNamespace } from "../preview-slot.ts";
import { privateBytesSync } from "../private-input.ts";
import { installPreviewDeploy } from "./install-preview-deploy.ts";

const invalid = "RUNNER_PREVIEW_DEPLOY_INSTALLATION_INPUT_INVALID";
const changed = "RUNNER_PREVIEW_DEPLOY_SOURCE_INVALID";
const interrupted = "RUNNER_PREVIEW_DEPLOY_INTERRUPTED";
const failure = "RUNNER_PREVIEW_DEPLOY_INSTALLATION_FAILED";
const slot = "p1";
const release = "agent-infra";
const published = "ghcr.io/agoraio-extensions/agent-infra";
const timeout = "--request-timeout=30s";
const dnsName = /^[a-z0-9](?:[-a-z0-9.]*[a-z0-9])?$/u;
const capacityPath = ".secrets/p1/config/worker/session-capacity.json";

type Input = Parameters<typeof installPreviewDeploy>[0];
type ProtectedFile = { path: string; text: string; requireUnchanged(): void };
type Installer = Parameters<typeof installPreviewDeploy>[1] & {
	/** Use the approved deployment and the same verified target for all requests and input reads. */
	protectedSource(path: string, error: string): ProtectedFile;
};
type Selection = { deploymentRoot: string; env: NodeJS.ProcessEnv };

function directory(path: string) {
	assert(isAbsolute(path) && realpathSync(path) === path);
	const stat = lstatSync(path);
	assert(stat.isDirectory());
	return { dev: stat.dev, ino: stat.ino };
}

function sourceUid(production: string, preview: string) {
	const prod = JSON.parse(production);
	const lane = JSON.parse(preview);
	const uid: unknown = prod?.cluster?.kubeSystemUid;
	assert((prod?.environment === undefined || prod.environment === "prod") &&
		(prod?.namespace === undefined || prod.namespace === release) &&
		(prod?.release === undefined || prod.release === release) &&
		(lane?.environment === undefined || lane.environment === slot) &&
		lane?.namespace === previewNamespace(slot) && lane.release === release &&
		typeof uid === "string" && uid && !/[\s\u0000-\u001f\u007f]/u.test(uid) && lane.cluster?.kubeSystemUid === uid);
	return { uid, lane };
}

function admissionInputs(lane: ReturnType<typeof sourceUid>["lane"], certificate: string, capacity: string): Input["admission"] {
	const overlay = JSON.parse(certificate);
	const { host, tlsSecret } = overlay?.ingress ?? {};
	const cert = overlay?.certificates?.[0];
	const issuer = cert?.clusterIssuer;
	assert(typeof host === "string" && host.startsWith(slot + ".") && dnsName.test(host) &&
		overlay?.publicOrigin === "https://" + host &&
		Array.isArray(lane.productionHosts) && lane.productionHosts.every((name: unknown) =>
			typeof name === "string" && name.toLowerCase().replace(/\.$/u, "") !== host) &&
		Array.isArray(overlay.certificates) && overlay.certificates.length === 1 &&
		typeof tlsSecret === "string" && dnsName.test(tlsSecret) && cert?.name === tlsSecret && cert.secretName === tlsSecret &&
		isDeepStrictEqual(cert.dnsNames, [host]) && typeof issuer === "string" && dnsName.test(issuer) &&
		overlay.previewCertificateBackup?.name === slot + "-certificate-backup" &&
		overlay.previewCertificateBackup.namespace === "agent-infra-preview-control");
	const imagePrefix: unknown = lane.images?.pullPrefix;
	assert(typeof imagePrefix === "string" && prefixPattern.test(imagePrefix) && imagePrefix !== published &&
		!imagePrefix.includes("/preview/") && (lane.images.releasePullPrefix === undefined ||
			lane.images.releasePullPrefix === imagePrefix + "/preview/" + slot));
	const storageClass: unknown = JSON.parse(capacity)?.storageClassName;
	assert(isPreviewInputStorageClass(storageClass));
	return { slot, host, imagePrefix, storageClass, issuer };
}

/** Install the existing p1 defenses using the approved deployment and bound installer. */
export async function installPreviewDeployFromDeployment(
	{ deploymentRoot, env }: Selection,
	io: Installer,
): Promise<void> {
	const { signal } = io;
	const checkSignal = () => { if (signal.aborted) throw new Error(interrupted); };
	const sources: ProtectedFile[] = [];
	let sourceChanged = false;
	let root: ReturnType<typeof directory>;
	checkSignal();
	try { root = directory(deploymentRoot); } catch { throw new Error(invalid); }
	const requireCurrent = () => {
		checkSignal();
		if (sourceChanged) throw new Error(changed);
		try {
			assert(isDeepStrictEqual(directory(deploymentRoot), root));
			io.requireUnchanged();
			for (const source of sources) source.requireUnchanged();
		} catch {
			sourceChanged = true;
			throw new Error(changed);
		}
		checkSignal();
	};
	const read = (relativePath: string) => {
		const path = join(deploymentRoot, relativePath);
		const source = io.protectedSource(path, invalid);
		assert(source.path === path && !/[\u0000\ufffd]/u.test(source.text));
		sources.push(source);
		return source.text;
	};
	requireCurrent();
	let approved: Omit<Input, "platform">;
	let path: string | undefined;
	try {
		const chart = env.AGENT_INFRA_CHART_DIR ?? "";
		const sourceSha = env.AGENT_INFRA_PREVIEW_EXECUTOR_SHA ?? "";
		assert(isAbsolute(chart) && realpathSync(chart) === chart && /^[a-f0-9]{40}$/u.test(sourceSha));
		path = env.PATH;
		const { uid, lane } = sourceUid(read("environments/prod/lane.json"), read("environments/p1/lane.json"));
		const certificate = read("environments/p1/certificate.json");
		const capacity = read(capacityPath);
		assert(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
			.decode(privateBytesSync(join(deploymentRoot, capacityPath))) === capacity);
		const admission = admissionInputs(lane, certificate, capacity);
		read("values-p1.yaml");
		read("values-generic-chart-p1.yaml");
		approved = { kubeSystemUid: uid, chart, sourceSha, admission };
	} catch {
		checkSignal();
		throw new Error(invalid);
	}
	requireCurrent();
	let work: string | undefined;
	try {
		work = mkdtempSync(join(realpathSync(tmpdir()), "runner-preview-input-"));
		const toolEnv = {
			PATH: path,
			KUBECONFIG: join(work, "unused-kubeconfig"),
			HELM_CONFIG_HOME: join(work, "helm-config"),
			HELM_CACHE_HOME: join(work, "helm-cache"),
			HELM_DATA_HOME: join(work, "helm-data"),
		};
		await installPreviewDeploy({ ...approved, platform: { laneRoot: deploymentRoot, work, env: toolEnv } }, {
			signal,
			requireUnchanged: requireCurrent,
			async kubectl(args, input) {
				const [requested, ...command] = args;
				assert(requested === timeout && command.every(arg => !/^--request-timeout(?:=|$)/u.test(arg)), invalid);
				await setImmediate();
				requireCurrent();
				try { return await io.kubectl(args, input); } finally {
					await setImmediate();
					requireCurrent();
				}
			},
			delay: ms => io.delay ? io.delay(ms) : setTimeout(ms, undefined, { signal }),
		});
	} catch (error) {
		checkSignal();
		if (sourceChanged) throw new Error(changed);
		if (error instanceof Error && /^RUNNER_PREVIEW_DEPLOY_[A-Z_]+$/u.test(error.message)) throw new Error(error.message);
		throw new Error(failure);
	} finally {
		if (work) {
			try { rmSync(work, { recursive: true, force: true }); } catch { throw new Error(failure); }
		}
	}
}
