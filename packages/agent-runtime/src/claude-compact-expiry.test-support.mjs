import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";

const source = new URL("./", import.meta.url);
const query = new URL("claude-query.ts", source);
const observedQuery = `data:text/javascript,${encodeURIComponent(`
import { claudeQuery as original } from ${JSON.stringify(query.href)};
export let sends = 0;
export function claudeQuery(...args) {
	const native = original(...args);
	return { ...native, send(message) {
		sends++;
		native.send(message);
	} };
}
`)}`;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (
			specifier.startsWith(".") &&
			specifier.endsWith(".js") &&
			context.parentURL?.startsWith(source.href)
		)
			return nextResolve(
				specifier === "./claude-query.js"
					? observedQuery
					: `${specifier.slice(0, -3)}.ts`,
				context,
			);
		return nextResolve(specifier, context);
	},
});

const { claudeCommand, claudeNativeFixture } = await import(
	"./claude-native.test-support.ts"
);
const { runtimeAuthorizationDenied } = await import(
	"./runtime-authorization.ts"
);
const observed = await import(observedQuery);
const fixture = await claudeNativeFixture(true, process.argv[2]);

try {
	const seed = claudeCommand("compact-expiry-seed");
	const { nativeSessionRef } = await fixture.driver.execute(seed);
	await fixture.settled(nativeSessionRef, seed.executionId);
	const binding = {
		principal: { kind: "user", id: "reader-1" },
		scope: {
			agentId: seed.agentId,
			conversationId: seed.conversationId,
			executionId: seed.executionId,
			sessionGeneration: seed.sessionGeneration,
		},
	};
	const read = {
		nativeSessionRef,
		signal: new AbortController().signal,
		expiresAt: Date.now() + 10_000,
		assertCurrent: () => binding,
		revalidate: async () => binding,
	};
	const projection = await fixture.driver.readNativeMetadataV2(
		"commands",
		read,
	);
	const compact = projection.capabilities.find(
		({ name }) => name === "compact",
	);
	assert.ok(compact);

	const executionId = "execution-compact-expiry";
	const scope = { ...binding.scope, executionId };
	const command = {
		schemaVersion: 2,
		kind: "native-command",
		...scope,
		operationId: executionId,
		turnId: "turn-compact-expiry",
		nativeSessionRef,
		capabilityId: compact.id,
		directoryRevision: projection.revision,
		capabilityName: compact.name,
		capabilitySourceVersion: compact.source.version,
		parameters: "",
		parametersDigest: createHash("sha256").update("").digest("hex"),
		effect: "state_changing",
		selection: seed.selection,
		keyBinding: {
			purpose: "agent-default",
			subjectId: seed.agentId,
			ciphertextRef: "synthetic-compact-key",
			version: 1,
		},
		authorizationRecordId: "compact-grant",
	};

	let confirmations = 0;
	let expiredDeadlineReads = 0;
	const assertCurrent = () => {
		if (confirmations >= 2)
			runtimeAuthorizationDenied("operation-business-expired");
		return { ...binding, scope };
	};
	const result = await fixture.driver.execute(command, {
		nativeCommand: {
			...read,
			get expiresAt() {
				if (confirmations >= 2) expiredDeadlineReads++;
				assertCurrent();
				return read.expiresAt;
			},
			assertCurrent,
			revalidate: async () => {
				confirmations++;
				return assertCurrent();
			},
		},
	});
	assert.equal(confirmations, 2);
	assert.equal(expiredDeadlineReads, 1);
	assert.equal(observed.sends, 0);
	assert.equal(result.result.code, "RUNTIME_NATIVE_COMMAND_NOT_SUBMITTED");
	assert.equal(result.result.reason, "authorization_expired");
	await fixture.restart();
	assert.deepEqual(await fixture.driver.lookupOperation(command), {
		state: "found",
		record: result,
	});
	assert.equal(
		await fixture.driver.getStatus(nativeSessionRef, executionId),
		"failed",
	);
} finally {
	await fixture.close();
}
process.stdout.write("recovered-unsent-expired-command\n");
