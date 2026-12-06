import { Agent } from "node:https";
import {
	createContentProbe,
	type ObjectContentPolicyV1,
} from "@agent-infra/file-content";
import type { StoredFileObjectV1 } from "@agent-infra/platform-core";
import {
	DeleteObjectCommand,
	GetBucketVersioningCommand,
	GetObjectCommand,
	HeadObjectCommand,
	type HeadObjectCommandOutput,
	ListObjectVersionsCommand,
	PutObjectCommand,
	S3Client,
	type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import {
	type ObjectDownloadV1,
	type ObjectStorageDataV1,
	ObjectStorageError,
	type ObjectStorageReadUrlV1,
	type ObjectUploadV1,
} from "./types.js";

export interface S3ObjectStorageOptionsV1 {
	/** Server-only package evidence storage; requires the separate skill-packages/ prefix. */
	readonly contentPolicy?: ObjectContentPolicyV1;
	readonly endpoint?: string;
	/** Optional deployment-owned CA bundle for a private HTTPS object-storage endpoint. */
	readonly ca?: string | Uint8Array;
	readonly region: string;
	readonly credentials?: S3ClientConfig["credentials"];
	readonly bucket: string;
	readonly prefix: string;
	readonly maxObjectBytes: number;
	readonly timeoutMs: number;
}
function status(error: unknown) {
	return (error as { $metadata?: { httpStatusCode?: number } })?.$metadata
		?.httpStatusCode;
}
const uploadFenceMetadata = "agent-infra-upload-fence";
const uploadFenceMediaType = "application/vnd.agent-infra.upload-fence";
type FenceHead = Pick<
	HeadObjectCommandOutput,
	"Metadata" | "ContentLength" | "ContentType" | "VersionId"
>;
function isUploadFence(
	head: FenceHead,
): head is FenceHead & { VersionId: string } {
	if (head.Metadata?.[uploadFenceMetadata] === undefined) return false;
	if (
		head.Metadata[uploadFenceMetadata] !== "v1" ||
		head.ContentLength !== 0 ||
		head.ContentType !== uploadFenceMediaType ||
		!head.VersionId ||
		head.VersionId === "null" ||
		head.VersionId.length > 256 ||
		!head.VersionId.isWellFormed() ||
		[...head.VersionId].some(
			(character) =>
				character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
		)
	)
		throw new ObjectStorageError("unavailable");
	return true;
}
export function createS3ObjectStorageV1(
	options: S3ObjectStorageOptionsV1,
): ObjectStorageDataV1 & {
	verifyCredentials(): Promise<void>;
	close(): void;
	createReadUrl(
		input: ObjectStorageReadUrlV1,
	): Promise<{ signedUrl: string; expiresAt: string }>;
} {
	if (
		(options.contentPolicy === "skill-package" &&
			options.prefix !== "skill-packages/") ||
		!options.bucket ||
		!/^[a-zA-Z0-9_-]+\/$/.test(options.prefix) ||
		!Number.isSafeInteger(options.maxObjectBytes) ||
		options.maxObjectBytes < 1 ||
		!Number.isSafeInteger(options.timeoutMs) ||
		options.timeoutMs < 1
	)
		throw new ObjectStorageError("invalid");
	const client = new S3Client({
		region: options.region,
		endpoint: options.endpoint,
		credentials: options.credentials,
		...(options.ca === undefined
			? {}
			: {
					requestHandler: new NodeHttpHandler({
						httpsAgent: new Agent({
							ca:
								typeof options.ca === "string"
									? options.ca
									: Buffer.from(options.ca),
							rejectUnauthorized: true,
						}),
					}),
				}),
		forcePathStyle: true,
		maxAttempts: 1,
		requestChecksumCalculation: "WHEN_REQUIRED",
		responseChecksumValidation: "WHEN_REQUIRED",
	});
	function key(ref: string) {
		if (
			!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
				ref,
			)
		)
			throw new ObjectStorageError("invalid");
		return `${options.prefix}${ref}`;
	}
	function signal(expiresAt?: string, parent?: AbortSignal) {
		const remaining =
			expiresAt === undefined
				? options.timeoutMs
				: Date.parse(expiresAt) - Date.now();
		if (!Number.isFinite(remaining) || remaining <= 0 || parent?.aborted)
			throw new ObjectStorageError("expired");
		const timeout = AbortSignal.timeout(Math.min(remaining, options.timeoutMs));
		return parent ? AbortSignal.any([timeout, parent]) : timeout;
	}
	async function headCurrent(objectRef: string, abortSignal: AbortSignal) {
		try {
			return await client.send(
				new HeadObjectCommand({ Bucket: options.bucket, Key: key(objectRef) }),
				{ abortSignal },
			);
		} catch (error) {
			if (status(error) === 404) return null;
			throw error;
		}
	}
	async function inspect(
		objectRef: string,
		version?: string,
		parentSignal?: AbortSignal,
	): Promise<StoredFileObjectV1 | null> {
		try {
			const abortSignal = signal(undefined, parentSignal);
			const head = await client.send(
				new HeadObjectCommand({
					Bucket: options.bucket,
					Key: key(objectRef),
					...(version === undefined ? {} : { VersionId: version }),
				}),
				{ abortSignal },
			);
			if (isUploadFence(head)) throw new ObjectStorageError("conflict");
			if (
				(version !== undefined && head.VersionId !== version) ||
				!head.VersionId ||
				head.VersionId === "null" ||
				!head.ETag ||
				head.ContentLength === undefined ||
				head.ContentLength > options.maxObjectBytes
			)
				throw new ObjectStorageError("unavailable");
			const object = await client.send(
				new GetObjectCommand({
					Bucket: options.bucket,
					Key: key(objectRef),
					VersionId: head.VersionId,
					IfMatch: head.ETag,
				}),
				{ abortSignal },
			);
			if (
				!object.Body ||
				object.ETag !== head.ETag ||
				object.VersionId !== head.VersionId
			) {
				await object.Body?.transformToWebStream()
					.cancel()
					.catch(() => undefined);
				throw new ObjectStorageError("unavailable");
			}
			const probe = createContentProbe(
				options.maxObjectBytes,
				head.ContentType,
				options.contentPolicy,
			);
			await object.Body.transformToWebStream().pipeTo(
				new WritableStream<Uint8Array>({
					write: (chunk) => probe.write(chunk),
				}),
				{ signal: abortSignal },
			);
			const measured = await probe.finish().catch(() => {
				throw new ObjectStorageError("conflict");
			});
			if (
				measured.sizeBytes !== head.ContentLength ||
				measured.mediaType !== head.ContentType
			)
				throw new ObjectStorageError("conflict");
			return { ...measured, etag: head.ETag, version: head.VersionId };
		} catch (error) {
			if (status(error) === 404) return null;
			if (error instanceof ObjectStorageError) throw error;
			throw new ObjectStorageError("unavailable");
		}
	}
	return {
		async verifyCredentials() {
			try {
				const credentials = await client.config.credentials();
				if (
					!credentials.accessKeyId ||
					!credentials.secretAccessKey ||
					(credentials.expiration &&
						credentials.expiration.getTime() <= Date.now())
				)
					throw new ObjectStorageError("unavailable");
			} catch {
				throw new ObjectStorageError("unavailable");
			}
		},
		inspect,
		async fenceUpload(objectRef) {
			try {
				const abortSignal = signal();
				const initial = await headCurrent(objectRef, abortSignal);
				if (initial && isUploadFence(initial))
					return { version: initial.VersionId };
				const versioning = await client.send(
					new GetBucketVersioningCommand({ Bucket: options.bucket }),
					{ abortSignal },
				);
				if (versioning.Status !== "Enabled")
					throw new ObjectStorageError("unavailable");
				for (let attempt = 0; attempt < 3; attempt++) {
					// Retain the current zero-byte version: deleting the key would reopen
					// If-None-Match writes. A bounded retry handles a provider that has
					// not made the first fence PUT visible yet.
					try {
						await client.send(
							new PutObjectCommand({
								Bucket: options.bucket,
								Key: key(objectRef),
								Body: new Uint8Array(),
								ContentLength: 0,
								ContentType: uploadFenceMediaType,
								Metadata: { [uploadFenceMetadata]: "v1" },
							}),
							{ abortSignal },
						);
					} catch (error) {
						// A provider may reject a fence PUT while an older conditional
						// PUT is still completing. Only a documented conditional conflict
						// is retryable; a lost response remains unknown to the caller.
						const code = status(error);
						if (code !== 409 && code !== 412) throw error;
						if (attempt === 2) throw error;
						continue;
					}
					const fenced = await headCurrent(objectRef, abortSignal);
					if (fenced && isUploadFence(fenced))
						return { version: fenced.VersionId };
					// A successful PUT followed by an unconfirmed HEAD is unknown;
					// do not issue another fence PUT that could create extra markers.
					throw new ObjectStorageError("unavailable");
				}
				throw new ObjectStorageError("unavailable");
			} catch (error) {
				if (error instanceof ObjectStorageError) throw error;
				throw new ObjectStorageError("unavailable");
			}
		},
		async createReadUrl(input) {
			if (
				!input.version ||
				input.version === "null" ||
				input.version.length > 256 ||
				[...input.version].some((character) => character.charCodeAt(0) < 32) ||
				!Number.isSafeInteger(input.expiresInSeconds) ||
				input.expiresInSeconds < 1 ||
				input.expiresInSeconds > 900
			)
				throw new ObjectStorageError("invalid");
			const object = await inspect(input.objectRef, input.version);
			if (!object || object.version !== input.version)
				throw new ObjectStorageError("missing");
			const signingDate = new Date();
			const signedUrl = await getSignedUrl(
				client,
				new GetObjectCommand({
					Bucket: options.bucket,
					Key: key(input.objectRef),
					VersionId: input.version,
				}),
				{ expiresIn: input.expiresInSeconds, signingDate },
			);
			return {
				signedUrl,
				expiresAt: new Date(
					Math.floor(signingDate.getTime() / 1000) * 1000 +
						input.expiresInSeconds * 1000,
				).toISOString(),
			};
		},
		async scan(cursor: string | null, limit: number, objectRef?: string) {
			try {
				if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
					throw new ObjectStorageError("invalid");
				const scanPrefix =
					objectRef === undefined ? options.prefix : key(objectRef);
				const position: { key?: string; version?: string } = cursor
					? JSON.parse(cursor)
					: {};
				const decodedPositionKey = position.key
					? decodeURIComponent(position.key)
					: undefined;
				if (
					decodedPositionKey &&
					(objectRef === undefined
						? !decodedPositionKey.startsWith(options.prefix)
						: decodedPositionKey !== scanPrefix)
				)
					throw new ObjectStorageError("invalid");
				const page = await client.send(
					new ListObjectVersionsCommand({
						Bucket: options.bucket,
						Prefix: scanPrefix,
						MaxKeys: limit,
						KeyMarker: position.key,
						VersionIdMarker: position.version,
					}),
					{ abortSignal: signal() },
				);
				const objects = [
					...(page.Versions ?? []),
					...(page.DeleteMarkers ?? []),
				].map((value) => {
					if (
						!value.Key ||
						!value.VersionId ||
						!value.LastModified ||
						(objectRef !== undefined && value.Key !== scanPrefix)
					)
						throw new ObjectStorageError("unavailable");
					const returnedRef = value.Key.slice(options.prefix.length);
					key(returnedRef);
					return {
						objectRef: returnedRef,
						version: value.VersionId,
						createdAt: value.LastModified.toISOString(),
					};
				});
				if (page.IsTruncated && !page.NextKeyMarker)
					throw new ObjectStorageError("unavailable");
				return {
					objects,
					cursor: page.IsTruncated
						? JSON.stringify({
								// A ref-scoped scan never advances to another key. Some
								// S3-compatible providers return an encoded or omitted
								// NextKeyMarker for same-key version pages; keep the
								// scope canonical and advance only by VersionIdMarker.
								key: objectRef === undefined ? page.NextKeyMarker : scanPrefix,
								version: page.NextVersionIdMarker,
							})
						: null,
				};
			} catch (error) {
				if (error instanceof ObjectStorageError) throw error;
				throw new ObjectStorageError("unavailable");
			}
		},
		async remove(objectRef: string, version: string) {
			try {
				if (!version || version === "null")
					throw new ObjectStorageError("invalid");
				const current = await headCurrent(objectRef, signal());
				if (current && isUploadFence(current) && current.VersionId === version)
					throw new ObjectStorageError("conflict");
				await client.send(
					new DeleteObjectCommand({
						Bucket: options.bucket,
						Key: key(objectRef),
						VersionId: version,
					}),
					{ abortSignal: signal() },
				);
			} catch (error) {
				if (error instanceof ObjectStorageError) throw error;
				throw new ObjectStorageError("unavailable");
			}
		},
		async upload(request: ObjectUploadV1) {
			try {
				const abortSignal = signal(request.expiresAt, request.signal);
				if (
					!Number.isSafeInteger(request.descriptor.sizeBytes) ||
					request.descriptor.sizeBytes < 0 ||
					request.descriptor.sizeBytes > options.maxObjectBytes ||
					!/^[a-f0-9]{64}$/.test(request.descriptor.sha256)
				)
					throw new ObjectStorageError("invalid");
				const existing = await inspect(
					request.objectRef,
					undefined,
					abortSignal,
				);
				if (existing) {
					await request.body.cancel();
					if (
						existing.sha256 !== request.descriptor.sha256 ||
						existing.sizeBytes !== request.descriptor.sizeBytes ||
						existing.mediaType !== request.descriptor.mediaType
					)
						throw new ObjectStorageError("conflict");
					return existing;
				}
				const versioning = await client.send(
					new GetBucketVersioningCommand({ Bucket: options.bucket }),
					{ abortSignal },
				);
				if (versioning.Status !== "Enabled")
					throw new ObjectStorageError("unavailable");
				const checksum = Buffer.from(request.descriptor.sha256, "hex").toString(
					"base64",
				);
				const url = await getSignedUrl(
					client,
					new PutObjectCommand({
						Bucket: options.bucket,
						Key: key(request.objectRef),
						ContentType: request.descriptor.mediaType,
						ContentLength: request.descriptor.sizeBytes,
						ChecksumSHA256: checksum,
						IfNoneMatch: "*",
					}),
					{
						expiresIn: Math.max(
							1,
							Math.ceil(
								Math.min(
									Date.parse(request.expiresAt) - Date.now(),
									options.timeoutMs,
								) / 1000,
							),
						),
						unhoistableHeaders: new Set(["x-amz-checksum-sha256"]),
					},
				);
				const probe = createContentProbe(
					request.descriptor.sizeBytes,
					request.descriptor.mediaType,
					options.contentPolicy,
				);
				const body = request.body.pipeThrough(
					new TransformStream<Uint8Array, Uint8Array>({
						transform(chunk, controller) {
							probe.write(chunk);
							controller.enqueue(chunk);
						},
						async flush() {
							const measured = await probe.finish();
							if (
								measured.sizeBytes !== request.descriptor.sizeBytes ||
								measured.sha256 !== request.descriptor.sha256 ||
								measured.mediaType !== request.descriptor.mediaType
							)
								throw new ObjectStorageError("conflict");
						},
					}),
					{ signal: abortSignal },
				);
				const init: RequestInit & { duplex: "half" } = {
					method: "PUT",
					body,
					duplex: "half",
					redirect: "error",
					signal: abortSignal,
					headers: {
						"Content-Type": request.descriptor.mediaType,
						"Content-Length": String(request.descriptor.sizeBytes),
						"x-amz-checksum-sha256": checksum,
						"If-None-Match": "*",
					},
				};
				const response = await fetch(url, init);
				await response.body?.cancel();
				if (!response.ok && response.status !== 412)
					throw new ObjectStorageError(
						response.status >= 500 ? "unavailable" : "conflict",
					);
				const object = await inspect(request.objectRef, undefined, abortSignal);
				if (
					!object ||
					object.sha256 !== request.descriptor.sha256 ||
					object.sizeBytes !== request.descriptor.sizeBytes ||
					object.mediaType !== request.descriptor.mediaType
				)
					throw new ObjectStorageError("conflict");
				return object;
			} catch (error) {
				if (!request.body.locked)
					await request.body.cancel().catch(() => undefined);
				if (error instanceof ObjectStorageError) throw error;
				// Fetch wraps errors raised by the request body stream in TypeError.
				if (
					error instanceof TypeError &&
					error.cause instanceof ObjectStorageError
				)
					throw error.cause;
				throw new ObjectStorageError("unavailable");
			}
		},
		async download(request: ObjectDownloadV1) {
			try {
				const abortSignal = signal(request.expiresAt, request.signal);
				if (!request.version || !request.etag)
					throw new ObjectStorageError("invalid");
				const object = await client.send(
					new GetObjectCommand({
						Bucket: options.bucket,
						Key: key(request.objectRef),
						VersionId: request.version,
						IfMatch: request.etag,
					}),
					{ abortSignal },
				);
				if (
					!object.Body ||
					object.Metadata?.[uploadFenceMetadata] !== undefined ||
					object.VersionId !== request.version ||
					object.ETag !== request.etag ||
					object.ContentLength === undefined ||
					!Number.isSafeInteger(object.ContentLength) ||
					object.ContentLength < 0 ||
					object.ContentLength > options.maxObjectBytes ||
					(request.expectedMetadata !== undefined &&
						(object.ContentLength !== request.expectedMetadata.sizeBytes ||
							object.ContentType !== request.expectedMetadata.mediaType))
				) {
					await object.Body?.transformToWebStream()
						.cancel()
						.catch(() => undefined);
					throw new ObjectStorageError("missing");
				}
				const expectedBytes = object.ContentLength;
				let count = 0;
				return object.Body.transformToWebStream().pipeThrough(
					new TransformStream<Uint8Array, Uint8Array>({
						transform(chunk, controller) {
							count += chunk.byteLength;
							if (abortSignal.aborted || count > expectedBytes)
								throw new ObjectStorageError("unavailable");
							controller.enqueue(chunk);
						},
						flush() {
							if (count !== expectedBytes)
								throw new ObjectStorageError("unavailable");
						},
					}),
					{ signal: abortSignal },
				);
			} catch (error) {
				if (error instanceof ObjectStorageError) throw error;
				throw new ObjectStorageError(
					status(error) === 404 || status(error) === 412
						? "missing"
						: "unavailable",
				);
			}
		},
		close() {
			client.destroy();
		},
	};
}
