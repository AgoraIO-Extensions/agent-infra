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

export function createPiWorkspaceReadTool(
	workspace: string,
	operations: ReadOperations,
): ReturnType<typeof createReadToolDefinition> {
	return {
		...createReadToolDefinition(workspace),
		execute(...args) {
			// Pi requests the MIME type and contents in separate callbacks. Keep
			// one file snapshot per tool call, including when reads run in parallel.
			let contents: Promise<Buffer> | undefined;
			const readFile = (path: string) =>
				(contents ??= operations.readFile(path));
			const read = createReadToolDefinition(workspace, {
				operations: {
					access: operations.access,
					readFile,
					async detectImageMimeType(path) {
						const bytes = await readFile(path);
						// Match the prefix read by Pi's file detector.
						return (await mime).detectSupportedImageMimeType(
							bytes.subarray(0, 4100),
						);
					},
				},
			});
			return read.execute(...args);
		},
	};
}
