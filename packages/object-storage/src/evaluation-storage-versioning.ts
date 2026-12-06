import { GetBucketVersioningCommand, type S3Client } from "@aws-sdk/client-s3";
import { SaxesParser } from "saxes";

const s3Namespace = "http://s3.amazonaws.com/doc/2006-03-01/";
const maxVersioningBytes = 16 * 1024;
type Versioning = "Enabled" | "Suspended" | "Unconfigured";

export class UnapprovedEvaluationVersioning extends Error {
	constructor() {
		super("Unapproved Eval bucket versioning configuration");
	}
}

function parseVersioning(bytes: Uint8Array): Versioning {
	let depth = 0;
	let rootNamespace: string | undefined;
	let hasStatus = false;
	let status = "";
	const invalid = () => {
		throw new UnapprovedEvaluationVersioning();
	};
	const parser = new SaxesParser({ xmlns: true });
	parser.on("error", invalid);
	parser.on("doctype", invalid);
	parser.on("cdata", invalid);
	parser.on("opentag", (tag) => {
		depth++;
		if (depth === 1) {
			if (
				tag.local !== "VersioningConfiguration" ||
				(tag.uri !== s3Namespace && tag.uri !== "") ||
				Object.values(tag.attributes).some(
					(attribute) => attribute.uri !== "http://www.w3.org/2000/xmlns/",
				)
			)
				invalid();
			rootNamespace = tag.uri;
		} else {
			// The dedicated Eval bucket is approved without versioning exclusions.
			if (
				depth !== 2 ||
				hasStatus ||
				tag.local !== "Status" ||
				tag.uri !== rootNamespace ||
				Object.keys(tag.attributes).length !== 0
			)
				invalid();
			hasStatus = true;
		}
	});
	parser.on("text", (text) => {
		if (depth === 2) status += text;
		else if (text.trim()) invalid();
	});
	parser.on("closetag", () => {
		depth--;
	});
	try {
		parser
			.write(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
			.close();
	} catch {
		invalid();
	}
	if (rootNamespace === undefined) return invalid();
	if (!hasStatus) return "Unconfigured";
	if (status === "Enabled" || status === "Suspended") return status;
	return invalid();
}

type Body = Uint8Array | AsyncIterable<Uint8Array>;

async function readBody(body: Body | undefined) {
	if (!body) throw new UnapprovedEvaluationVersioning();
	if (body instanceof Uint8Array) {
		if (body.byteLength > maxVersioningBytes)
			throw new UnapprovedEvaluationVersioning();
		return body;
	}
	const chunks: Uint8Array[] = [];
	let length = 0;
	for await (const chunk of body) {
		length += chunk.byteLength;
		if (length > maxVersioningBytes) throw new UnapprovedEvaluationVersioning();
		chunks.push(chunk);
	}
	return Buffer.concat(chunks, length);
}

export async function readEvaluationStorageVersioning(
	client: S3Client,
	bucket: string,
	abortSignal: AbortSignal,
): Promise<Versioning> {
	let result: Versioning | undefined;
	const command = new GetBucketVersioningCommand({ Bucket: bucket });
	// Inspect the signed S3 response before the SDK discards MinIO-only fields.
	command.middlewareStack.add(
		(next) => async (args) => {
			const output = await next(args);
			const response = output.response as { statusCode: number; body?: Body };
			if (response.statusCode === 200) {
				const body = await readBody(response.body);
				result = parseVersioning(body);
				response.body = body;
			}
			return output;
		},
		{
			name: "readCompleteEvalVersioning",
			step: "deserialize",
			priority: "low",
		},
	);
	await client.send(command, { abortSignal });
	if (!result) throw new UnapprovedEvaluationVersioning();
	return result;
}
