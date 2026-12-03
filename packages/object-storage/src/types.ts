import type {
	FileDescriptorV1,
	FileReconciliationStorageV1,
	ObjectStoragePortV1,
	StoredFileObjectV1,
} from "@agent-infra/platform-core";
export class ObjectStorageError extends Error {
	constructor(
		readonly code:
			| "invalid"
			| "conflict"
			| "unavailable"
			| "expired"
			| "missing",
	) {
		super(`Object storage ${code}`);
	}
}
export interface ObjectUploadV1 {
	readonly objectRef: string;
	readonly descriptor: FileDescriptorV1;
	readonly expiresAt: string;
	readonly body: ReadableStream<Uint8Array>;
	readonly signal?: AbortSignal;
}
export interface ObjectDownloadV1 {
	/** Fixed internal evidence metadata, checked against the selected object version. */
	readonly expectedMetadata?: {
		readonly sizeBytes: number;
		readonly mediaType: string;
	};
	readonly objectRef: string;
	readonly version: string;
	readonly etag: string;
	readonly expiresAt: string;
	readonly signal?: AbortSignal;
}
export interface ObjectStorageDataV1
	extends ObjectStoragePortV1,
		FileReconciliationStorageV1 {
	inspect(
		objectRef: string,
		version?: string,
		signal?: AbortSignal,
	): Promise<StoredFileObjectV1 | null>;
	upload(request: ObjectUploadV1): Promise<StoredFileObjectV1>;
	download(request: ObjectDownloadV1): Promise<ReadableStream<Uint8Array>>;
	/** Trusted recovery only: retain a zero-byte current version that blocks conditional uploads. */
	fenceUpload(objectRef: string): Promise<{ readonly version: string }>;
}

/** Short-lived, exact-version read capability for platform-owned materializers. */
export interface ObjectStorageReadUrlV1 {
	readonly objectRef: string;
	readonly version: string;
	readonly expiresInSeconds: number;
}
