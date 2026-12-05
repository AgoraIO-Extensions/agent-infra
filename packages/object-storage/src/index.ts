import { randomUUID } from "node:crypto";
import type {
	FileDescriptorV1,
	StoredFileObjectV1,
} from "@agent-infra/platform-core";

export * from "./types.js";

import {
	createContentProbe,
	type ObjectContentPolicyV1,
} from "@agent-infra/file-content";
import {
	type ObjectDownloadV1,
	type ObjectStorageDataV1,
	ObjectStorageError,
	type ObjectUploadV1,
} from "./types.js";

function requireReference(value: string) {
	if (
		!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
			value,
		)
	)
		throw new ObjectStorageError("invalid");
}
function requireActive(expiresAt: string, signal?: AbortSignal) {
	if (
		signal?.aborted ||
		!Number.isFinite(Date.parse(expiresAt)) ||
		Date.parse(expiresAt) <= Date.now()
	)
		throw new ObjectStorageError("expired");
}
function sameContent(actual: StoredFileObjectV1, expected: FileDescriptorV1) {
	if (
		actual.sha256 !== expected.sha256 ||
		actual.mediaType !== expected.mediaType ||
		actual.sizeBytes !== expected.sizeBytes
	)
		throw new ObjectStorageError("conflict");
}
// Fake keeps bytes only for bounded contract tests; production uses streaming S3 I/O.
export class FakeObjectStorageV1 implements ObjectStorageDataV1 {
	readonly #contentPolicy: ObjectContentPolicyV1;
	readonly #maxObjectBytes: number;
	constructor(
		options: {
			readonly contentPolicy?: ObjectContentPolicyV1;
			readonly maxObjectBytes?: number;
		} = {},
	) {
		this.#contentPolicy = options.contentPolicy ?? "file";
		this.#maxObjectBytes =
			options.maxObjectBytes ??
			(this.#contentPolicy === "workspace-checkpoint" ? 1024 ** 3 : 1024 ** 2);
		if (!Number.isSafeInteger(this.#maxObjectBytes) || this.#maxObjectBytes < 1)
			throw new ObjectStorageError("invalid");
	}
	private objects = new Map<
		string,
		{ bytes: Uint8Array; metadata: StoredFileObjectV1; createdAt: string }
	>();
	private fences = new Map<string, { version: string; createdAt: string }>();
	async fenceUpload(objectRef: string) {
		requireReference(objectRef);
		let fence = this.fences.get(objectRef);
		if (!fence) {
			fence = { version: randomUUID(), createdAt: new Date().toISOString() };
			this.fences.set(objectRef, fence);
		}
		return { version: fence.version };
	}
	async scan(cursor: string | null, limit: number, objectRef?: string) {
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
			throw new ObjectStorageError("invalid");
		if (objectRef !== undefined) requireReference(objectRef);
		const values = [
			...[...this.objects].map(([ref, value]) => ({
				objectRef: ref,
				version: value.metadata.version,
				createdAt: value.createdAt,
			})),
			...[...this.fences].map(([ref, value]) => ({
				objectRef: ref,
				...value,
			})),
		]
			.map((value) => ({ key: `${value.objectRef}:${value.version}`, value }))
			.sort((left, right) =>
				left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
			)
			.filter(
				({ value }) => objectRef === undefined || value.objectRef === objectRef,
			)
			.filter(({ key }) => !cursor || key > cursor)
			.slice(0, limit);
		return {
			objects: values.map(({ value }) => value),
			cursor: values.length === limit ? (values.at(-1)?.key ?? null) : null,
		};
	}
	async remove(objectRef: string, version: string) {
		requireReference(objectRef);
		if (this.fences.get(objectRef)?.version === version)
			throw new ObjectStorageError("conflict");
		if (this.objects.get(objectRef)?.metadata.version === version)
			this.objects.delete(objectRef);
	}
	async inspect(objectRef: string, version?: string, signal?: AbortSignal) {
		requireReference(objectRef);
		if (signal?.aborted) throw new ObjectStorageError("expired");
		const fence = this.fences.get(objectRef);
		if (fence && (version === undefined || version === fence.version))
			throw new ObjectStorageError("conflict");
		const value = this.objects.get(objectRef);
		return value &&
			(version === undefined || value.metadata.version === version)
			? structuredClone(value.metadata)
			: null;
	}
	async upload(request: ObjectUploadV1) {
		requireReference(request.objectRef);
		requireActive(request.expiresAt, request.signal);
		if (
			!Number.isSafeInteger(request.descriptor.sizeBytes) ||
			request.descriptor.sizeBytes < 0 ||
			request.descriptor.sizeBytes > this.#maxObjectBytes ||
			!/^[a-f0-9]{64}$/.test(request.descriptor.sha256)
		) {
			await request.body.cancel().catch(() => undefined);
			throw new ObjectStorageError("invalid");
		}
		if (this.fences.has(request.objectRef)) {
			await request.body.cancel();
			throw new ObjectStorageError("conflict");
		}
		const existing = this.objects.get(request.objectRef);
		if (existing) {
			await request.body.cancel();
			sameContent(existing.metadata, request.descriptor);
			return structuredClone(existing.metadata);
		}
		const chunks: Uint8Array[] = [];
		const probe = createContentProbe(
			request.descriptor.sizeBytes,
			request.descriptor.mediaType,
			this.#contentPolicy,
		);
		try {
			for await (const chunk of request.body.pipeThrough(
				new TransformStream<Uint8Array, Uint8Array>(),
				{
					signal: AbortSignal.any([
						AbortSignal.timeout(
							Math.max(
								1,
								Math.min(300000, Date.parse(request.expiresAt) - Date.now()),
							),
						),
						...(request.signal ? [request.signal] : []),
					]),
				},
			)) {
				requireActive(request.expiresAt, request.signal);
				try {
					probe.write(chunk);
				} catch {
					throw new ObjectStorageError("conflict");
				}
				chunks.push(chunk.slice());
			}
		} catch (error) {
			if (error instanceof ObjectStorageError) throw error;
			throw new ObjectStorageError("unavailable");
		}
		let measured: Awaited<ReturnType<typeof probe.finish>>;
		try {
			measured = await probe.finish();
		} catch {
			throw new ObjectStorageError("conflict");
		}
		const metadata = { ...measured, etag: randomUUID(), version: randomUUID() };
		sameContent(metadata, request.descriptor);
		requireActive(request.expiresAt, request.signal);
		// Match S3's condition at commit, including a fence installed during body I/O.
		if (this.fences.has(request.objectRef))
			throw new ObjectStorageError("conflict");
		const raced = this.objects.get(request.objectRef);
		if (raced) {
			sameContent(raced.metadata, request.descriptor);
			return structuredClone(raced.metadata);
		}
		this.objects.set(request.objectRef, {
			bytes: Buffer.concat(chunks),
			createdAt: new Date().toISOString(),
			metadata,
		});
		return structuredClone(metadata);
	}
	async download(request: ObjectDownloadV1) {
		requireReference(request.objectRef);
		requireActive(request.expiresAt, request.signal);
		const value = this.objects.get(request.objectRef);
		if (
			!value ||
			value.metadata.version !== request.version ||
			value.metadata.etag !== request.etag ||
			(request.expectedMetadata !== undefined &&
				(value.metadata.sizeBytes !== request.expectedMetadata.sizeBytes ||
					value.metadata.mediaType !== request.expectedMetadata.mediaType))
		)
			throw new ObjectStorageError("missing");
		return new ReadableStream<Uint8Array>({
			start(controller) {
				requireActive(request.expiresAt, request.signal);
				controller.enqueue(value.bytes.slice());
				controller.close();
			},
		});
	}
}
/**
 * 按实际字节识别媒体类型并计算大小与 SHA-256，与 Fake、S3 Adapter 写入时的识别方式一致；
 * 服务端内部写入（例如企微入站媒体，#3227）据此在创建上传意图前得到可被确认的描述。
 */
export { createContentProbe as createObjectContentProbeV1 } from "@agent-infra/file-content";
export { provisionAckEvaluationObjectStorageV1 } from "./evaluation-minio-bootstrap.js";
export {
	createEvaluationObjectStorageV1,
	requireEvaluationObjectStorageV1,
} from "./evaluation-storage.js";
export {
	createAckEvaluationObjectStorageV1,
	parseEvaluationStorageBindingV1,
} from "./evaluation-storage-deployment.js";
export {
	createS3ObjectStorageV1,
	type S3ObjectStorageOptionsV1,
} from "./s3.js";
export * from "./skill-package-admission.js";
export { createClamAvSkillPackageScannerV1 } from "./skill-package-clamav.js";
export * from "./skill-package-consumer.js";
export { readAdmittedSkillPackageEntryV1 } from "./skill-package-content.js";
export {
	type SkillPackageMaterializationDetailsV1,
	type SkillPackageMaterializationInputV1,
	type SkillPackageMaterializationResultV1,
	SkillPackageMaterializerErrorV1,
	SkillPackageMaterializerV1,
} from "./skill-package-materializer.js";
export {
	createSkillSpectorAdapterV1,
	createSkillSpectorPackageScannerV1,
	decideSkillPackageAdmissionV1,
	type SkillPackageAutomaticAdmissionDecisionV1,
	type SkillPackageAutomaticAdmissionPolicyV1,
	type SkillSpectorFindingV1,
	type SkillSpectorScanReportV1,
} from "./skill-package-skillspector.js";
export {
	type SkillPackageAdmissionPolicyV1,
	type SkillPackageSupplierOptionsV1,
	SkillPackageSupplierV1,
	type SkillPackageSupplyInputV1,
} from "./skill-package-supplier.js";
export { createSkillProjectSourceVerifierV1 } from "./skill-project-source.js";
