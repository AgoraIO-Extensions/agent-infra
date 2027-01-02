import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openPaseoRuntime } from "../packages/agent-runtime/dist/index.mjs";
import { isolatedCodexSession } from "./support/pilot-codex-session.mjs";

const owner = {
	agentId: "isolated",
	conversationId: "one-session",
	sessionGeneration: 1,
};
const selection = {
	schemaVersion: 1,
	modelOptionId: "primary",
	reasoningLevel: "high",
};
const digest = (text) => createHash("sha256").update(text).digest("hex");

async function runSession(t, fault) {
	let driver;
	t.after(async () => driver?.close());
	const {
		root,
		modelEndpoint,
		sends,
		attempts,
		receipts,
		errors,
		compactEnded,
	} = await isolatedCodexSession(t, fault);
	const bytes = await readFile(
		"deploy/runtime/skills/workspace-summary.manifest.json",
	);
	const manifest = JSON.parse(bytes);
	const entry = await readFile(
		"deploy/runtime/skills/workspace-summary/SKILL.md",
	);
	assert.equal(digest(entry), manifest.files[0].sha256);
	const installation = {
		schemaVersion: 1,
		manifest,
		manifestSha256: digest(bytes),
		deployment: {
			configVersion: "pilot-codex",
			imageSourceRevision: "a".repeat(40),
		},
	};
	const grants = [];
	const acknowledgements = [];
	const intentSeen = Promise.withResolvers();
	const releaseIntent = Promise.withResolvers();
	const readFault = fault?.startsWith("read ");
	let allowed = true;
	let ref;
	let current;
	const authorize = async (action) => {
		assert.equal(action.kind, "model");
		assert.equal(action.executionId, current);
		assert.equal(action.runtimeOperationId, current);
		if (ref) assert.equal(action.nativeSessionRef, ref);
		const executionId = current;
		grants.push(action);
		return {
			relayKey: "isolated-model-key",
			revalidate: () => assert.equal(executionId, current),
		};
	};
	const open = (installed = true) =>
		openPaseoRuntime("codex", {
			pilotCodexSession: true,
			...(installed && {
				workspaceSummary: {
					read: async () =>
						fault === "read replaced package" &&
						acknowledgements.includes("completed")
							? { ...installation, manifestSha256: "f".repeat(64) }
							: installation,
					async resolveOriginal(reference) {
						assert.deepEqual(reference, {
							...owner,
							executionId: current,
							nativeSessionRef: ref,
						});
						return {
							principal: {
								kind: "user",
								id: fault === "read foreign user" ? "other" : "isolated",
							},
							scope: {
								...owner,
								executionId: current,
								...(fault === "read foreign agent" && { agentId: "other" }),
								...(fault === "read foreign session" && {
									conversationId: "other",
								}),
							},
						};
					},
					async authorize(action) {
						assert.equal(action.toolId, "workspace.read_text_file");
						assert.equal(action.kind, "tool");
						assert.equal(action.nativeSessionRef, ref);
						assert.equal(action.executionId, "summary");
						assert.equal(action.runtimeOperationId, current);
						await driver.validateExternalAction(action);
						return {
							revalidate: () => {
								assert.equal(current, "summary");
								if (!allowed) throw new Error("RUNTIME_AUTHORIZATION_DENIED");
							},
						};
					},
					async awaitAck(reference, cursor, signal) {
						signal.throwIfAborted();
						assert.deepEqual(reference, {
							...owner,
							executionId: current,
							nativeSessionRef: ref,
						});
						const events = fault
							? await driver.replayEvents(ref, current)
							: await driver.replayJournalEvents(ref, current);
						const fact = events.find((event) => event.cursor === cursor);
						assert.equal(fact.payload.toolId, "workspace.read_text_file");
						acknowledgements.push(fact.payload.phase);
						if (
							fault === "read concurrent replay" &&
							fact.payload.phase === "intent"
						) {
							intentSeen.resolve();
							await releaseIntent.promise;
						}
						if (fault === `read revoked ${fact.payload.phase}`) allowed = false;
						if (fault === "read missing ack")
							throw new Error("ack unavailable");
					},
				},
			}),
			path: join(root, "driver"),
			configVersion: "pilot-codex",
			defaultModelOptionId: "primary",
			defaultReasoningLevel: "high",
			modelOptions: [
				{
					modelOptionId: "primary",
					model: "fixture",
					authentication: "bearer",
					reasoningLevels: ["high"],
					endpoint: modelEndpoint,
				},
			],
			authorizeInitialModelAction: authorize,
			authorizeModelAction: authorize,
		});
	driver = await open();
	const operation = (id) => ({
		...owner,
		executionId: id,
		operationId: id,
		turnId: `turn-${id}`,
		...(ref && { nativeSessionRef: ref }),
	});
	const message = (id, text) => ({
		...operation(id),
		schemaVersion: 2,
		kind: "submit-turn",
		selection,
		input: { text, attachments: [] },
	});
	const complete = async (command, context) => {
		current = command.executionId;
		const result = await driver.execute(command, context);
		if (errors.length) throw errors[0];
		assert.equal(result.result.outcome, "accepted");
		ref ??= result.nativeSessionRef;
		assert.equal(result.nativeSessionRef, ref);
		const signal = AbortSignal.timeout(5000);
		while ((await driver.getStatus(ref, current)) === "running") {
			if (errors.length) throw errors[0];
			await delay(10, null, { signal });
		}
		if (errors.length) throw errors[0];
		assert.equal(await driver.getStatus(ref, current), "completed");
		return context?.nativeSkill?.skillEvidenceVersion
			? driver.replayJournalEvents(ref, current)
			: driver.replayEvents(ref, current);
	};
	const retained = randomUUID();
	const seed = `${retained} ${"context ".repeat(24)}`;
	await complete(message("seed", seed));
	await assert.rejects(driver.execute(message("goal", "/goal keep my draft")), {
		code: "RUNTIME_TURN_NOT_SUBMITTED",
	});
	const authority = (id) => {
		const assertCurrent = () => {
			assert.equal(current, id);
			return {
				principal: { kind: "user", id: "isolated" },
				scope: { ...owner, executionId: id },
			};
		};
		return {
			nativeSessionRef: ref,
			signal: AbortSignal.timeout(8000),
			expiresAt: Date.now() + 8000,
			assertCurrent,
			revalidate: async () => assertCurrent(),
			assertOperationCurrent: assertCurrent,
		};
	};
	let compact;
	let original;
	let events;
	if (!readFault) {
		current = "manual";
		const nativeCommand = authority(current);
		const commands = await driver.readNativeMetadataV2(
			"commands",
			nativeCommand,
		);
		const capability = commands.capabilities.find(
			(row) => row.name === "compact",
		);
		assert.ok(capability);
		assert.ok(!commands.capabilities.some((row) => row.name === "goal"));
		assert.ok(!commands.discoveredCommands.some((row) => row.name === "goal"));
		compact = driver.createNativeCommandCommandV2({
			...operation(current),
			schemaVersion: 2,
			kind: "native-command",
			selection,
			capabilityId: capability.id,
			capabilityName: "compact",
			capabilitySourceVersion: capability.source.version,
			directoryRevision: commands.revision,
			parameters: "",
			parametersDigest: digest(""),
			effect: "state_changing",
			authorizationRecordId: "auth-manual",
			keyBinding: {
				purpose: "personal",
				subjectId: "isolated",
				ciphertextRef: "isolated",
				version: 1,
			},
		});
		if (fault) {
			await driver.execute(compact, { nativeCommand });
			await compactEnded;
			const signal = AbortSignal.timeout(3000);
			while ((await driver.getStatus(ref, "manual")) === "running")
				await delay(10, null, { signal });
			assert.equal(await driver.getStatus(ref, "manual"), "unknown");
			await driver.close();
			driver = await open();
			assert.equal(await driver.getStatus(ref, "manual"), "unknown");
			const before = await driver.lookupOperation(compact);
			await driver.execute(compact, { nativeCommand });
			assert.deepEqual(await driver.lookupOperation(compact), before);
			assert.ok(
				!(await driver.replayEvents(ref, "manual")).some(
					(event) => event.payload.name === "native.compact",
				),
			);
			assert.deepEqual(
				sends.map((row) => row.messageId),
				["seed", "manual"],
			);
			assert.equal(attempts.length, fault === "missing item" ? 2 : 1);
			return;
		}
		events = await complete(compact, { nativeCommand });
		assert.deepEqual(
			receipts.map((event) => event.type),
			["armed", "bound", "terminal"],
		);
		for (const proof of receipts.slice(1)) {
			assert.equal(proof.thread, sends[0].thread);
			assert.equal(proof.turn, sends[1].turnId);
			assert.ok(proof.item && proof.item === receipts[1].item);
		}
		const model = events.filter(
			(event) => event.type === "operation" && event.payload.kind === "model",
		);
		assert.deepEqual(
			model.map((event) => event.payload.phase),
			["intent", "started", "completed"],
		);
		assert.ok(
			model.every(
				(event) =>
					event.executionId === "manual" &&
					event.payload.operationRef === grants[1].operationRef &&
					event.payload.attemptRef === grants[1].attemptRef,
			),
		);
		assert.ok(
			events.some(
				(event) =>
					event.type === "tool" &&
					event.payload.name === "native.compact" &&
					event.payload.phase === "completed",
			),
		);
		const after = await complete(message("after", "continue"));
		assert.equal(attempts[1].input[0].content[0].text, seed);
		assert.ok(!JSON.stringify(attempts[1]).includes("/compact"));
		assert.equal(attempts[2].input[0].content[0].text, retained);
		assert.ok(!JSON.stringify(attempts[2]).includes("context "));
		assert.ok(
			after.some(
				(event) =>
					event.type === "text" &&
					event.payload.delta === `retained ${retained}`,
			),
		);
		original = await driver.lookupOperation(compact);
		assert.equal(original.state, "found");
		assert.equal(original.record.result.status, "completed");
	}
	current = "summary";
	const nativeSkill = {
		...authority(current),
		...(!fault && { skillEvidenceVersion: 1 }),
	};
	const skills = await driver.readNativeMetadataV1("skills", nativeSkill);
	assert.deepEqual(
		skills.capabilities.map((row) => row.name),
		["workspace-summary"],
	);
	const [selected] = skills.capabilities;
	const parameters = `report-${randomUUID()}.txt`;
	const marker = randomUUID();
	const workspace = join(root, "work", ref, "workspace");
	if (fault === "read symlink")
		await symlink(
			join(workspace, "unselected.txt"),
			join(workspace, parameters),
		);
	else
		await writeFile(
			join(workspace, parameters),
			fault === "read byte limit" ? marker + "x".repeat(5000) : marker,
			{ flag: "wx" },
		);
	await writeFile(join(workspace, "unselected.txt"), "must not be sent", {
		flag: "wx",
	});
	const selectionInput = {
		...operation(current),
		schemaVersion: 1,
		kind: "native-capability",
		capabilityId: selected.id,
		capabilityName: selected.name,
		capabilitySourceVersion: selected.source.version,
		directoryRevision: skills.revision,
		parameters,
		parametersDigest: digest(parameters),
	};
	const binding = driver.resolveNativeSkillBinding(selectionInput);
	assert.equal(binding.packageDigest, manifest.packageDigest.sha256);
	assert.equal(binding.manifestDigest, digest(bytes));
	const input = { ...selectionInput, ...binding };
	assert.throws(() =>
		driver.createNativeSkillCommand({ ...input, parameters: "different.txt" }),
	);
	assert.throws(() =>
		driver.createNativeSkillCommand({
			...input,
			capabilityName: "connection-result",
		}),
	);
	assert.throws(() =>
		driver.createNativeSkillCommand({
			...input,
			parameters: "../file",
			parametersDigest: digest("../file"),
		}),
	);
	const skill = driver.createNativeSkillCommand(input);
	await assert.rejects(driver.execute(skill), {
		code: "RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED",
	});
	if (fault === "read concurrent replay") {
		const original = await driver.execute(skill, { nativeSkill });
		try {
			await intentSeen.promise;
			assert.deepEqual(await driver.execute(skill, { nativeSkill }), original);
			assert.equal(attempts.length, 1);
			assert.deepEqual(acknowledgements, ["intent"]);
		} finally {
			releaseIntent.resolve();
		}
		const signal = AbortSignal.timeout(4000);
		while ((await driver.getStatus(ref, current)) === "running")
			await delay(10, null, { signal });
		assert.equal(await driver.getStatus(ref, current), "completed");
		assert.deepEqual(acknowledgements, ["intent", "completed"]);
		assert.equal(attempts.length, 2);
		assert.deepEqual(
			sends.map((row) => row.messageId),
			["seed", "summary"],
		);
		return;
	}
	if (readFault && fault !== "read byte limit" && fault !== "read symlink") {
		await driver.execute(skill, { nativeSkill });
		const signal = AbortSignal.timeout(4000);
		while ((await driver.getStatus(ref, current)) === "running")
			await delay(10, null, { signal });
		assert.equal(await driver.getStatus(ref, current), "unknown");
		const facts = (await driver.replayEvents(ref, current)).filter(
			(event) => event.payload.toolId === "workspace.read_text_file",
		);
		assert.deepEqual(
			facts.map((row) => row.payload.phase),
			fault === "read revoked completed" || fault === "read replaced package"
				? ["intent", "started", "completed"]
				: fault.startsWith("read foreign") || fault.endsWith(" parameter")
					? []
					: ["intent", "failed"],
		);
		assert.equal(attempts.length, 1);
		const previous = await driver.lookupOperation(skill);
		await driver.close();
		driver = await open();
		await driver.execute(skill, { nativeSkill });
		assert.deepEqual(await driver.lookupOperation(skill), previous);
		assert.equal(attempts.length, 1);
		assert.deepEqual(
			sends.map((row) => row.messageId),
			["seed", "summary"],
		);
		return;
	}
	const skillEvents = await complete(skill, { nativeSkill });
	if (readFault) {
		const last = attempts.at(-1);
		const { result } = JSON.parse(last.input[0].content[1].text);
		if (fault === "read byte limit") {
			assert.equal(result.truncated, true);
			assert.equal(result.bytesRead, 4096);
			assert.equal(result.text, marker + "x".repeat(4096 - marker.length));
		} else {
			assert.deepEqual(result, { reason: "workspace_file_unavailable" });
			assert.ok(!JSON.stringify(last).includes("must not be sent"));
			assert.deepEqual(acknowledgements, ["intent", "failed"]);
		}
		return;
	}
	assert.deepEqual(
		receipts.slice(-3).map((event) => event.type),
		["armed", "skill-accepted", "skill-terminal"],
	);
	assert.equal(receipts.at(-2).turn, sends[3].turnId);
	assert.ok(sends.every((row) => row.thread === receipts.at(-2).thread));
	const evidence = skillEvents.filter(
		(event) => event.type === "skill.evidence",
	);
	assert.deepEqual(
		evidence.map((event) => event.payload.fact),
		["bytes_verified", "native_accepted"],
	);
	assert.notEqual(evidence[0].cursor, evidence[1].cursor);
	// The private Skill submission and model request have separate operation and attempt IDs.
	const { operationRef, attemptRef } = evidence[0].payload;
	assert.notEqual(operationRef, grants[3].operationRef);
	assert.notEqual(attemptRef, grants[3].attemptRef);
	for (const { executionId, adapterEventKey, payload } of evidence) {
		assert.equal(executionId, "summary");
		assert.equal(adapterEventKey, `skill:${attemptRef}:${payload.fact}`);
		assert.deepEqual(payload, {
			fact: payload.fact,
			provider: "codex",
			sourceCommit: installation.deployment.imageSourceRevision,
			version: manifest.version,
			packageDigest: manifest.packageDigest.sha256,
			manifestDigest: digest(bytes),
			capabilityId: selectionInput.capabilityId,
			directoryRevision: selectionInput.directoryRevision,
			parametersDigest: selectionInput.parametersDigest,
			operationRef,
			attemptRef,
		});
	}
	const skillModel = skillEvents.filter(
		(event) => event.type === "operation" && event.payload.kind === "model",
	);
	assert.deepEqual(
		skillModel.map((event) => event.payload.phase),
		["intent", "started", "completed"],
	);
	assert.ok(
		skillModel.every(
			(event) =>
				event.executionId === "summary" &&
				event.payload.operationRef === grants[3].operationRef &&
				event.payload.attemptRef === grants[3].attemptRef,
		),
	);
	assert.equal(attempts[3].tool_choice, "none");
	assert.equal(attempts[3].input.length, 1);
	assert.equal(
		attempts[3].input[0].content[0].text,
		`$workspace-summary ${parameters}`,
	);
	assert.deepEqual(acknowledgements, ["intent", "completed"]);
	const tool = skillEvents.filter(
		(event) => event.type === "operation" && event.payload.kind === "tool",
	);
	assert.deepEqual(
		tool.map((event) => event.payload.phase),
		["intent", "started", "completed"],
	);
	assert.ok(
		tool.every(
			(event) =>
				event.executionId === "summary" &&
				event.payload.toolId === "workspace.read_text_file" &&
				event.payload.operationRef === tool[0].payload.operationRef &&
				event.payload.attemptRef === tool[0].payload.attemptRef &&
				event.payload.parentOperationRef === grants[3].operationRef,
		),
	);
	assert.ok(
		!JSON.stringify(tool).includes(parameters) &&
			!JSON.stringify(tool).includes(marker),
	);
	assert.ok(
		skillEvents.some(
			(event) =>
				event.type === "tool" &&
				event.payload.name === "workspace.read_text_file" &&
				event.payload.phase === "completed",
		),
	);
	const result = JSON.parse(attempts[3].input[0].content[1].text);
	assert.deepEqual(result, {
		tool: "workspace.read_text_file",
		result: { path: parameters, text: marker, bytesRead: 36, truncated: false },
	});
	assert.ok(!JSON.stringify(attempts).includes("must not be sent"));
	assert.ok(
		skillEvents.some(
			(event) =>
				event.type === "text" && event.payload.delta === `Read ${marker}`,
		),
	);
	await writeFile(join(workspace, parameters), "replacement");
	const invocation = await driver.lookupOperation(skill);
	assert.equal(invocation.state, "found");
	await driver.close();
	driver = await open(false);
	assert.deepEqual(await driver.lookupOperation(compact), original);
	assert.deepEqual(await driver.replayEvents(ref, "manual"), events);
	assert.deepEqual(await driver.execute(compact), original.record);
	assert.deepEqual(await driver.execute(skill), invocation.record);
	assert.deepEqual(
		await driver.replayJournalEvents(ref, "summary"),
		skillEvents,
	);
	await assert.rejects(driver.replayEvents(ref, "summary"), {
		code: "RUNTIME_GRANT_INVALID",
	});
	current = "withdrawn";
	const withdrawn = {
		...skill,
		...operation(current),
		input: { text: "ordinary fallback", attachments: [] },
	};
	await assert.rejects(
		driver.execute(withdrawn, { nativeSkill: authority(current) }),
		{ code: "RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED" },
	);
	assert.deepEqual(await driver.lookupOperation(withdrawn), {
		state: "missing",
	});
	assert.deepEqual(
		sends.map((row) => [row.agentId, row.messageId]),
		[
			[ref, "seed"],
			[ref, "manual"],
			[ref, "after"],
			[ref, "summary"],
		],
	);
	assert.deepEqual(
		grants.map((row) => row.executionId),
		["seed", "manual", "after", "summary"],
	);
	assert.equal(attempts.length, 4);
	assert.deepEqual(acknowledgements, ["intent", "completed"]);
}

test(
	"formal SDK Codex correlates manual compact, continuation and the installed Skill on the same thread without replay",
	{ timeout: 15000 },
	(t) => runSession(t),
);

for (const fault of ["auto", "foreign turn", "missing item"]) {
	test(
		`formal Codex leaves compact unknown without replay after ${fault}`,
		{ timeout: 15000 },
		(t) => runSession(t, fault),
	);
}

for (const fault of [
	"read foreign user",
	"read foreign agent",
	"read foreign session",
	"read revoked intent",
	"read revoked completed",
	"read replaced package",
	"read wrong parameter",
	"read historical parameter",
	"read missing ack",
	"read symlink",
	"read byte limit",
	"read concurrent replay",
]) {
	test(
		`formal workspace-summary enforces the original boundary for ${fault}`,
		{ timeout: 12000 },
		(t) => runSession(t, fault),
	);
}
