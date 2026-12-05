import { S3Client } from "@aws-sdk/client-s3";
import { expect, it } from "vitest";
import {
	readEvaluationStorageVersioning,
	UnapprovedEvaluationVersioning,
} from "./evaluation-storage-versioning.js";

async function versioning(xml: string) {
	const client = new S3Client({
		endpoint: "http://versioning.example.invalid",
		region: "us-east-1",
		forcePathStyle: true,
		credentials: { accessKeyId: "fixture", secretAccessKey: "unused" },
		requestHandler: {
			handle: async () => ({
				response: { statusCode: 200, headers: {}, body: Buffer.from(xml) },
			}),
		},
	});
	try {
		return await readEvaluationStorageVersioning(
			client,
			"agent-infra-eval",
			AbortSignal.timeout(1000),
		);
	} finally {
		client.destroy();
	}
}

it("distinguishes valid bootstrap state from an explicit enabled state", async () => {
	await expect(versioning("<VersioningConfiguration/>")).resolves.toBe(
		"Unconfigured",
	);
	await expect(
		versioning(
			'<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
				"<Status>Enabled</Status></VersioningConfiguration>",
		),
	).resolves.toBe("Enabled");
});

it.each([
	"",
	"<Other><Status>Enabled</Status></Other>",
	"<VersioningConfiguration><Status>Enabled</Status>",
	"<VersioningConfiguration><Status>Enabled</Status><Status>Suspended</Status></VersioningConfiguration>",
	"<VersioningConfiguration><Status>Enabled</Status><ExcludeFolders>true</ExcludeFolders></VersioningConfiguration>",
])("refuses missing, ambiguous, or changed XML settings (%#)", async (xml) => {
	await expect(versioning(xml)).rejects.toBeInstanceOf(
		UnapprovedEvaluationVersioning,
	);
});
