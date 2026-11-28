/**
 * Read-only file limits fixture for the conversation file picker. The picker
 * reads the current limits per conversation before it enables an upload.
 */
export const controlledFileLimits = () => ({
	schemaVersion: 1,
	revision: "web-intersection",
	expiresAt: "2099-01-01T00:00:00Z",
	mediaTypes: ["text/plain", "application/pdf"],
	maxBytes: 10 * 1024 * 1024,
});

export const isFileLimitsRequest = (method: string, pathname: string) =>
	method === "GET" &&
	/^\/api\/v1\/conversations\/[^/]+\/files\/limits$/.test(pathname);
