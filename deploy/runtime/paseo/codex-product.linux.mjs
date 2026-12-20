import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { watch } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync, zstdDecompressSync } from "node:zlib";

import {
	openPaseoRuntime,
	verifyPaseoFixedSkill,
} from "/app/node_modules/@agent-infra/agent-runtime/dist/index.mjs";

const revision = process.argv[2];
const runtimeModule =
	"/app/node_modules/@agent-infra/agent-runtime/dist/index.mjs";
const providerSockets = "/run/pi-sockets";
const model = "gpt-5.4";
const parameter = "format=bullets";
const relayKey = randomBytes(32).toString("base64url");
const selection = {
	schemaVersion: 1,
	modelOptionId: "primary",
	reasoningLevel: "high",
};
const owner = {
	agentId: "probe-agent",
	conversationId: "probe-conversation",
	sessionGeneration: 1,
};
const keyBinding = {
	purpose: "personal",
	subjectId: "probe-user",
	ciphertextRef: "probe-key",
	version: 1,
};
const digest = (value) => createHash("sha256").update(value).digest("hex");
const requests = [];
const grants = [];
let stage = "installation";
let active;
let session;
let violation = false;

function operation(executionId) {
	return {
		...owner,
		executionId,
		operationId: executionId,
		turnId: `turn-${executionId}`,
		...(session && { nativeSessionRef: session }),
	};
}

function authority(executionId) {
	const expiresAt = Date.now() + 30_000;
	const signal = AbortSignal.timeout(30_000);
	const assertCurrent = () => {
		signal.throwIfAborted();
		assert.equal(active, executionId);
		return {
			principal: { kind: "user", id: "probe-user" },
			scope: { ...owner, executionId },
		};
	};
	return {
		nativeSessionRef: session,
		expiresAt,
		signal,
		assertCurrent,
		revalidate: async () => assertCurrent(),
		assertOperationCurrent: assertCurrent,
	};
}

function authorize(action) {
	assert.equal(action.kind, "model");
	assert.equal(action.executionId, active);
	assert.equal(action.runtimeOperationId, active);
	if (session) assert.equal(action.nativeSessionRef, session);
	grants.push({
		executionId: action.executionId,
		operationRef: action.operationRef,
		attemptRef: action.attemptRef,
	});
	return {
		relayKey,
		revalidate: () => assert.equal(action.executionId, active),
	};
}

function sendResponse(response, index) {
	const text = "Synthetic routine summary. Connection query unavailable.";
	const item = {
		type: "message",
		id: `msg_probe_${index}`,
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	const identity = { id: `resp_probe_${index}`, model, object: "response" };
	const events = [
		{
			type: "response.created",
			response: { ...identity, status: "in_progress", output: [] },
		},
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { ...item, status: "in_progress", content: [] },
		},
		{
			type: "response.output_text.delta",
			item_id: item.id,
			output_index: 0,
			content_index: 0,
			delta: text,
		},
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: {
				...identity,
				status: "completed",
				output: [item],
				usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
			},
		},
	];
	response.writeHead(200, { "content-type": "text/event-stream" });
	response.end(
		events
			.map(
				(event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
			)
			.join(""),
	);
}

const relay = createServer(async (request, response) => {
	try {
		assert.equal(request.method, "POST");
		assert.equal(request.url, "/responses");
		assert.ok(request.headers.authorization === `Bearer ${relayKey}`);
		assert.ok(active && grants.at(-1)?.executionId === active);
		const chunks = [];
		let size = 0;
		const limit = 1_048_576;
		for await (const chunk of request) {
			size += chunk.length;
			assert.ok(size <= limit);
			chunks.push(chunk);
		}
		const encoding = request.headers["content-encoding"];
		const wire = Buffer.concat(chunks);
		assert.ok(
			encoding === undefined || encoding === "gzip" || encoding === "zstd",
		);
		const body = JSON.parse(
			encoding === "gzip"
				? gunzipSync(wire, { maxOutputLength: limit })
				: encoding === "zstd"
					? zstdDecompressSync(wire, { maxOutputLength: limit })
					: wire,
		);
		assert.equal(body.model, model);
		assert.equal(body.stream, true);
		if (active === "skill") {
			assert.equal(body.tool_choice, "none");
			assert.deepEqual(body.tools ?? [], []);
			const selectedInput =
				body.input?.filter(({ role }) => role === "user") ?? [];
			assert.ok(
				selectedInput.some(({ content }) =>
					content?.some(
						({ text }) =>
							typeof text === "string" &&
							/(?:^|\s)format=bullets(?:\s|$)/u.test(text),
					),
				),
			);
		}
		assert.ok(requests.every((id) => id !== active));
		requests.push(active);
		sendResponse(response, requests.length);
	} catch {
		violation = true;
		response.writeHead(400, { "content-type": "application/json" });
		response.end("{}");
	}
});

async function completed(driver, command, context) {
	const accepted = await driver.execute(command, context);
	assert.equal(accepted.result.outcome, "accepted");
	session ??= accepted.nativeSessionRef;
	assert.equal(accepted.nativeSessionRef, session);
	const signal = AbortSignal.timeout(30_000);
	while ((await driver.getStatus(session, command.executionId)) === "running")
		await delay(50, undefined, { signal });
	assert.equal(
		await driver.getStatus(session, command.executionId),
		"completed",
	);
	assert.equal(violation, false);
}

let root;
let driver;
let proof;
let failure;
try {
	assert.equal(process.platform, "linux");
	const clientRoot = dirname(
		dirname(createRequire(runtimeModule).resolve("@getpaseo/client")),
	);
	for (const path of [
		join(clientRoot, "package.json"),
		"/opt/paseo/node_modules/@getpaseo/server/package.json",
	]) {
		assert.equal(JSON.parse(await readFile(path, "utf8")).version, "0.17.4");
	}
	const installed = await verifyPaseoFixedSkill("codex", revision);
	assert.equal(installed.nativeVersion, "0.153.0");
	root = await mkdtemp("/tmp/codex-product-");
	relay.listen(0, "127.0.0.1");
	await once(relay, "listening");
	const open = () =>
		openPaseoRuntime("codex", {
			path: root,
			configVersion: "codex-product-probe",
			defaultModelOptionId: "primary",
			defaultReasoningLevel: "high",
			stdioCandidate: {
				provider: "codex",
				sha256: digest(revision),
				sourceCommit: revision,
				validUntil: Date.now() + 170_000,
			},
			modelOptions: [
				{
					modelOptionId: "primary",
					model,
					reasoningLevels: ["high"],
					endpoint: `http://127.0.0.1:${relay.address().port}`,
					authentication: "bearer",
				},
			],
			textOnly: false,
			authorizeInitialModelAction: authorize,
			authorizeModelAction: authorize,
		});
	driver = await open();
	const journal = async () =>
		JSON.parse(await readFile(join(root, session, "state.json"), "utf8"));
	const ordinary = (id, text) => ({
		...operation(id),
		schemaVersion: 2,
		kind: "submit-turn",
		selection,
		input: { text, attachments: [] },
	});
	stage = "native-session";
	for (const id of ["seed-a", "seed-b"]) {
		active = id;
		await completed(
			driver,
			ordinary(id, "Return a short synthetic summary without using tools."),
		);
	}
	const originalThread = (await journal()).codexThreadId;
	assert.ok(originalThread);
	await assert.rejects(
		driver.execute(ordinary("goal", "/goal keep this as an unavailable draft")),
		{ code: "RUNTIME_TURN_NOT_SUBMITTED" },
	);
	assert.deepEqual(requests, ["seed-a", "seed-b"]);

	stage = "fixed-skill";
	active = "skill";
	const skillAuthority = authority(active);
	const skills = await driver.readNativeMetadataV1("skills", skillAuthority);
	const selected = skills.capabilities.find(
		({ name }) => name === installed.name,
	);
	assert.ok(selected && skills.capabilities.length === 1);
	const fixed = {
		...operation(active),
		schemaVersion: 1,
		kind: "native-capability",
		capabilityId: selected.id,
		capabilityName: selected.name,
		capabilitySourceVersion: selected.source.version,
		directoryRevision: skills.revision,
		packageDigest: installed.packageSha256,
		manifestDigest: installed.manifestSha256,
		parameters: parameter,
		parametersDigest: digest(parameter),
	};
	assert.throws(() =>
		driver.createNativeSkillCommand({ ...fixed, parameters: "format=brief" }),
	);
	const skill = driver.createNativeSkillCommand(fixed);
	await assert.rejects(driver.execute(skill), {
		code: "RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED",
	});
	assert.deepEqual(requests, ["seed-a", "seed-b"]);
	await completed(driver, skill, { nativeSkill: skillAuthority });
	const skillFact = (await journal()).turns.find(
		({ executionId }) => executionId === "skill",
	)?.paseoSkill;
	assert.equal(skillFact?.acceptance?.nativeSessionId, originalThread);
	assert.ok(skillFact.acceptance.process && skillFact.acceptance.requestId);
	assert.equal(skillFact.sourceCommit, revision);
	assert.equal(skillFact.packageDigest, installed.packageSha256);
	assert.equal(skillFact.manifestDigest, installed.manifestSha256);
	assert.equal(skillFact.load, "LOAD_UNPROVEN");
	assert.equal(skillFact.reason, "NO_TRUSTED_LOAD_RECEIPT");
	assert.equal(skillFact.connection, "CONNECTION_NOT_CONFIGURED");

	stage = "manual-compaction";
	active = "compact";
	const compactAuthority = authority(active);
	const commands = await driver.readNativeMetadataV2(
		"commands",
		compactAuthority,
	);
	const capability = commands.capabilities.find(
		({ name }) => name === "compact",
	);
	assert.ok(
		capability && !commands.capabilities.some(({ name }) => name === "goal"),
	);
	const compact = driver.createNativeCommandCommandV2({
		...operation(active),
		schemaVersion: 2,
		kind: "native-command",
		capabilityId: capability.id,
		capabilityName: capability.name,
		capabilitySourceVersion: capability.source.version,
		directoryRevision: commands.revision,
		parameters: "",
		parametersDigest: digest(""),
		effect: "state_changing",
		authorizationRecordId: "probe-authorization",
		keyBinding,
		selection,
	});
	await completed(driver, compact, { nativeCommand: compactAuthority });
	const compactState = await journal();
	const turn = compactState.turns.find(
		({ executionId }) => executionId === "compact",
	);
	const bound = turn?.codexCompaction;
	assert.equal(compactState.codexThreadId, originalThread);
	assert.equal(bound?.thread, originalThread);
	assert.ok(
		bound.item &&
			bound.turn &&
			bound.process &&
			bound.turn !== skillFact.acceptance.requestId,
	);
	assert.notEqual(bound.process, skillFact.acceptance.process);
	const compactGrant = grants.find(
		({ executionId }) => executionId === "compact",
	);
	assert.ok(compactGrant);
	assert.deepEqual(
		turn.operationFacts.map(({ operationRef, attemptRef, phase, kind }) => [
			operationRef,
			attemptRef,
			phase,
			kind,
		]),
		["intent", "started", "completed"].map((phase) => [
			compactGrant.operationRef,
			compactGrant.attemptRef,
			phase,
			"model",
		]),
	);
	assert.deepEqual(requests, ["seed-a", "seed-b", "skill", "compact"]);
	assert.deepEqual(
		grants.map(({ executionId }) => executionId),
		requests,
	);

	stage = "cold-readback";
	active = undefined;
	await driver.close();
	const retired = AbortSignal.timeout(5_000);
	while ((await readdir(providerSockets)).length !== 0)
		await delay(50, undefined, { signal: retired });
	let newNativeSockets = 0;
	const watcher = watch(providerSockets, (_event, file) => {
		if (!file || file.endsWith(".sock")) newNativeSockets++;
	});
	try {
		driver = await open();
		for (const command of [skill, compact]) {
			const original = await driver.lookupOperation(command);
			assert.equal(original.state, "found");
			assert.equal(original.record.result.status, "completed");
			assert.equal(
				await driver.getStatus(session, command.executionId),
				"completed",
			);
		}
		assert.deepEqual((await journal()).turns, compactState.turns);
		assert.deepEqual(await readdir(providerSockets), []);
		await delay(50);
		assert.equal(newNativeSockets, 0);
	} finally {
		watcher.close();
	}
	assert.deepEqual(requests, ["seed-a", "seed-b", "skill", "compact"]);
	assert.equal(grants.length, 4);
	assert.equal(violation, false);
	proof = {
		schemaVersion: 1,
		sourceRevision: revision,
		provider: "codex",
		nativeVersion: installed.nativeVersion,
		paseoVersion: "0.17.4",
		skill: {
			accepted: true,
			parameter,
			load: skillFact.load,
			reason: skillFact.reason,
		},
		compact: {
			originalTurn: true,
			contextCompaction: true,
			authorizedRequests: 1,
			completed: true,
		},
		readback: { originalSession: true, modelRequests: 0, newNativeSockets },
	};
} catch {
	failure = stage;
} finally {
	try {
		await driver?.close();
		relay.closeAllConnections();
		if (relay.listening)
			await new Promise((resolve, reject) =>
				relay.close((error) => (error ? reject(error) : resolve())),
			);
		if (root) await rm(root, { recursive: true, force: true });
	} catch {
		failure ??= "cleanup";
	}
}
if (failure) process.exitCode = 1;
process.stdout.write(JSON.stringify(failure ? { failure } : proof));
