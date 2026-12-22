import { spawnSync } from "node:child_process";
import type {
	CacheKind,
	CacheReference,
	ReviewRunnerConfig,
} from "./config.ts";

export const reviewImage =
	"pragent/pr-agent@sha256:31b9aac6ab067bada9a0c1b001d30ebc500ea4487e00a93c18c59b9ef5fa66db";
export const cacheAnnotation = "k8s.aliyun.com/eci-imc-id";
export const cacheOwnerLabel = "agent-infra.agora.io/cache-owner";
export const cacheApiVersion = "eci.alibabacloud.com/v1";
export const cacheDeadlineSeconds = 960;

export function reviewPullImage(config: ReviewRunnerConfig) {
	return config.jobImageRegistryHost
		? `${config.jobImageRegistryHost}/${reviewImage}`
		: reviewImage;
}

export type VerifiedCache = CacheReference & {
	kind: CacheKind;
	images: string[];
	expiresAt: string;
};

export function verifyReviewCaches(
	config: ReviewRunnerConfig,
	kubeconfig: string | undefined,
): VerifiedCache[] {
	if (!Object.keys(config.jobImageCaches).length) {
		if (kubeconfig)
			throw new Error(
				"--cache-kubeconfig requires review image cache references",
			);
		return [];
	}
	if (!kubeconfig)
		throw new Error(
			"provide --cache-kubeconfig for explicit review image caches",
		);
	const verified: VerifiedCache[] = [];
	for (const kind of ["job", "action"] as const) {
		const reference = config.jobImageCaches[kind];
		if (!reference) continue;
		const result = spawnSync(
			"kubectl",
			[
				"--kubeconfig",
				kubeconfig,
				"--request-timeout=10s",
				"get",
				"imagecaches.eci.alibabacloud.com",
				reference.name,
				"-o",
				"json",
			],
			{ encoding: "utf8", timeout: 15_000 },
		);
		if (result.status !== 0 || !result.stdout) {
			throw new Error("could not read dedicated review ImageCache");
		}
		const images =
			kind === "job"
				? [reviewPullImage(config), config.runnerImage]
				: [reviewPullImage(config)];
		const cache = JSON.parse(result.stdout);
		const metadata = cache?.metadata;
		const spec = cache?.spec;
		const status = cache?.status;
		if (
			cache?.apiVersion !== cacheApiVersion ||
			cache?.kind !== "ImageCache" ||
			metadata?.name !== reference.name ||
			metadata?.uid !== reference.uid ||
			metadata?.namespace ||
			metadata?.deletionTimestamp ||
			metadata?.labels?.[cacheOwnerLabel] !== config.name ||
			metadata?.annotations?.["k8s.aliyun.com/imc-enable-reuse"] !== "false" ||
			metadata?.annotations?.["k8s.aliyun.com/imc-enable-flash"] === "true" ||
			(spec?.imagePullSecrets !== undefined &&
				(!Array.isArray(spec.imagePullSecrets) ||
					spec.imagePullSecrets.length !== 0)) ||
			!Array.isArray(spec?.images) ||
			spec.images.length !== images.length ||
			!images.every((image) => spec.images.includes(image))
		) {
			throw new Error("dedicated review ImageCache source or images mismatch");
		}
		if (
			status?.imageCacheId !== reference.id ||
			status?.phase !== "Ready" ||
			status?.progress !== "100%"
		) {
			throw new Error(
				"dedicated review ImageCache is not ready with the expected ID",
			);
		}
		const expiresAt = status.expireDateTime;
		if (
			typeof expiresAt !== "string" ||
			!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u.test(
				expiresAt,
			) ||
			!(Date.parse(expiresAt) > Date.now() + cacheDeadlineSeconds * 1000)
		) {
			throw new Error(
				"dedicated review ImageCache is expired or has insufficient validity",
			);
		}
		verified.push({ ...reference, kind, images, expiresAt });
	}
	return verified;
}
