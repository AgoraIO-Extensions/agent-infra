import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

globalThis.fetch = async (request, options) => {
	assert.equal(
		new URL(request.url).origin,
		"https://agent-infra-template-publication.agent-infra.svc:4443",
	);
	assert.ok(
		options.dispatcher,
		"the protected TLS adapter selected a CA-backed dispatcher",
	);
	const match =
		/^\/internal\/ops\/standard-template-releases\/(next-[a-z]+)\/(status|activate)-automatic$/u.exec(
			new URL(request.url).pathname,
		);
	assert.ok(match);
	const [, publicationId, operation] = match;
	assert.equal(request.method, operation === "status" ? "GET" : "POST");
	const f = JSON.parse(readFileSync(process.env.RECOVERY_FIXTURE, "utf8"));
	const record = f.records.find(
		(row) => row.binding.publicationId === publicationId,
	);
	const { createTemplatePublicationServiceVerifierV1 } = await import(
		"@agent-infra/platform-core"
	);
	const verifier = createTemplatePublicationServiceVerifierV1({
		currentKey: async () => ({
			key: Buffer.from(record.keyBase64, "base64"),
			principalRef: record.binding.servicePrincipalRef,
			issuer: record.issuer,
			keyVersion: record.keyVersion,
			publicationId,
			deploymentRef: record.binding.deploymentRef,
		}),
		consumeNonce: async () => true,
	});
	const verified = await verifier.resolveService(request.clone());
	assert.equal(verified?.purpose, operation === "status" ? "read" : "activate");
	assert.equal(verified?.publicationId, publicationId);
	appendFileSync(
		join(f.root, "publication-http.log"),
		`${request.method} ${publicationId}\n`,
	);
	const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
	if (operation === "activate") {
		assert.deepEqual(await request.json(), { schemaVersion: 1 });
		assert.equal(state[publicationId], "prepared");
		if (process.env.RECOVERY_LOST_REPLY === "unconfirmed")
			throw new Error("lost reply before acceptance");
		state[publicationId] = "active";
		writeFileSync(f.stateFile, JSON.stringify(state));
		if (
			process.env.RECOVERY_LOST_REPLY === "accepted" &&
			publicationId === "next-codex"
		)
			throw new Error("lost reply after acceptance");
	}
	return Response.json(
		{
			schemaVersion: 1,
			publicationId,
			status: state[publicationId],
			counts: {
				pending: 0,
				unknown: 0,
				applied: state[publicationId] === "completed" ? 2 : 0,
				rejected: 0,
			},
			targets: [],
			nextCursor: null,
		},
		{ status: operation === "status" ? 200 : 202 },
	);
};
