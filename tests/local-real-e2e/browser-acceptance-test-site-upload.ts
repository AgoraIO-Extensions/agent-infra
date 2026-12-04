import type { IncomingMessage } from "node:http";

const maxRequestBytes = 32 * 1024;
const maxFileBytes = 16 * 1024;

export async function readSyntheticUpload(
	request: IncomingMessage,
): Promise<File | 400 | 413 | 415> {
	const contentType = request.headers["content-type"] ?? "";
	if (!/^multipart\/form-data\s*;/i.test(contentType)) return 415;
	if (Number(request.headers["content-length"]) > maxRequestBytes) return 413;

	try {
		let bytes = 0;
		const chunks: Buffer[] = [];
		for await (const chunk of request.iterator({ destroyOnReturn: false })) {
			bytes += chunk.length;
			if (bytes > maxRequestBytes) return 413;
			chunks.push(chunk);
		}
		const form = await new Response(Buffer.concat(chunks), {
			headers: { "content-type": contentType },
		}).formData();
		const file = form.get("sample");
		if (!(file instanceof File) || [...form].length !== 1 || file.size === 0)
			return 400;
		if (file.size > maxFileBytes) return 413;
		if (file.type !== "text/plain") return 415;
		return file;
	} catch {
		return 400;
	}
}
