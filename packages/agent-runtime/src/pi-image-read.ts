import {
	createReadToolDefinition,
	type ReadOperations,
} from "@earendil-works/pi-coding-agent";

// Pi 0.99.0 exports its path-based detector publicly. Its byte detector lives
// beside the package entry and can examine the already authorized file.
const mime = import(
	new URL(
		"./utils/mime.js",
		import.meta.resolve("@earendil-works/pi-coding-agent"),
	).href
) as Promise<{
	detectSupportedImageMimeType(bytes: Uint8Array): string | null;
}>;

/** Pi reads the MIME type and contents in separate callbacks. Bind both to
 * one authorized snapshot for the lifetime of this tool call. */
export function piWorkspaceImageReadOperations(operations: ReadOperations) {
	let contents: Promise<Buffer> | undefined;
	const readFile = (path: string) => (contents ??= operations.readFile(path));
	return {
		access: operations.access,
		readFile,
		async detectImageMimeType(path: string) {
			const bytes = await readFile(path);
			// Match the prefix read by Pi's file detector.
			return (await mime).detectSupportedImageMimeType(bytes.subarray(0, 4100));
		},
	};
}

export function createPiWorkspaceReadTool(
	workspace: string,
	operations: ReadOperations,
): ReturnType<typeof createReadToolDefinition> {
	return {
		...createReadToolDefinition(workspace),
		execute(...args) {
			const read = createReadToolDefinition(workspace, {
				operations: piWorkspaceImageReadOperations(operations),
			});
			return read.execute(...args);
		},
	};
}
