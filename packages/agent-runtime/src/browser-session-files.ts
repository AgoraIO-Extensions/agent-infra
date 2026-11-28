import { createHash } from "node:crypto";
import { FileDescriptorV1Schema } from "@agent-infra/contracts/files";
import type { BrowserArtifactV1 } from "./browser-observe.js";
import {
	type RuntimeFileBridgePortV1,
	type RuntimeFileResultReceiptV1,
	RuntimeFileResultUnconfirmedError,
	readBoundedInput,
} from "./runtime-file-bridge.js";
import {
	SANDBOX_ATTACHMENT_DIRECTORY_V1,
	SANDBOX_ATTACHMENT_MAX_BYTES_V1,
	sandboxAttachmentNameV1,
	sandboxAttachmentRefV1,
} from "./sandbox-attachments.js";

export function createBrowserSessionFilesV1(
	bridge: RuntimeFileBridgePortV1,
	inputFileIds: readonly string[],
	recordResult: (receipt: RuntimeFileResultReceiptV1) => Promise<void>,
) {
	return {
		async readUpload(
			attachmentRef: string,
			maxBytes: number,
			operationRef: string,
			signal?: AbortSignal,
		) {
			signal?.throwIfAborted();
			const [directory, attachments, ref, name, ...rest] =
				attachmentRef.split("/");
			const fileId = inputFileIds.find(
				(id) => sandboxAttachmentRefV1(id) === ref,
			);
			if (
				!bridge.readBrowserInput ||
				!fileId ||
				`${directory}/${attachments}` !== SANDBOX_ATTACHMENT_DIRECTORY_V1 ||
				!name ||
				rest.length
			)
				throw new Error("BROWSER_UPLOAD_FILE_UNAUTHORIZED");
			const source = await bridge.readBrowserInput(
				fileId,
				operationRef,
				signal,
			);
			try {
				const descriptor = FileDescriptorV1Schema.parse(source.descriptor);
				if (
					source.fileId !== fileId ||
					name !==
						sandboxAttachmentNameV1(descriptor.name, descriptor.mediaType)
				)
					throw new Error("BROWSER_UPLOAD_FILE_UNAUTHORIZED");
				if (
					!Number.isSafeInteger(maxBytes) ||
					maxBytes < 0 ||
					descriptor.sizeBytes >
						Math.min(maxBytes, SANDBOX_ATTACHMENT_MAX_BYTES_V1)
				)
					throw new Error("BROWSER_UPLOAD_LIMIT_EXCEEDED");
				const bytes = await readBoundedInput(
					source.body,
					descriptor.sizeBytes,
					signal,
				);
				source.revalidate();
				signal?.throwIfAborted();
				if (
					createHash("sha256").update(bytes).digest("hex") !== descriptor.sha256
				)
					throw new Error("BROWSER_UPLOAD_DIGEST_MISMATCH");
				return { descriptor, bytes, revalidate: source.revalidate };
			} catch (error) {
				void source.body.cancel().catch(() => {});
				throw error;
			}
		},
		async publish(artifact: BrowserArtifactV1) {
			const { descriptor, bytes } = artifact;
			const receipt = await bridge.writeResult(
				descriptor,
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(bytes);
						controller.close();
					},
				}),
				{ workspaceReference: null },
			);
			try {
				await recordResult(receipt);
			} catch (cause) {
				throw new RuntimeFileResultUnconfirmedError({ cause });
			}
			const { name, mediaType, sizeBytes } = receipt.projection.descriptor;
			return { name, mediaType, sizeBytes };
		},
	};
}

export type BrowserSessionFilesV1 = ReturnType<
	typeof createBrowserSessionFilesV1
>;
