import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FileRuntimeStore, RuntimeHost } from "@agent-infra/agent-runtime";
import { expect, it } from "vitest";
import {
	signV3Fixture,
	submitV3Fixture,
	verifyRuntimeV2Fixture,
} from "../../../packages/agent-runtime/src/grant-v2-fixture.test-support.js";
import { PiRuntimeDriver } from "../../../packages/agent-runtime/src/pi-runtime-driver.js";
import { readCatalogAnchorFixture } from "./native-catalog-anchor.test-support.js";

it("carries the Web command projection to the original default Pi RPC Host and keeps its empty Hub directory", async () => {
	const path = await mkdtemp(join(tmpdir(), "pi-catalog-anchor-"));
	const store = await FileRuntimeStore.open(join(path, "host.json"));
	let launches = 0;
	const driver = await PiRuntimeDriver.open({
		path: join(path, "driver"),
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "configured/model",
				reasoningLevels: ["high"],
			},
		],
		launch: async () => {
			launches++;
			return {
				command: process.execPath,
				args: [
					fileURLToPath(
						new URL(
							"../../../packages/agent-runtime/src/pi-peer.test-support.mjs",
							import.meta.url,
						),
					),
				],
				env: {},
			};
		},
	});
	const host = await RuntimeHost.open({
		store,
		driver,
		grantValidation: { expectedIssuer: "platform-fixture" },
		grantValidationV2: {
			expectedIssuer: "platform-fixture",
			expectedWorkerId: "worker-fixture",
		},
	});
	try {
		const submit = signV3Fixture(submitV3Fixture(), "turn.submit", {
			now: Date.now(),
		});
		const accepted = await host.submitTurnV3(
			submit,
			verifyRuntimeV2Fixture(submit.grant),
		);
		const input = {
			host,
			userId: submit.principal.id,
			agentId: submit.agentId,
			conversationId: submit.conversationId,
			executionId: submit.executionId,
			sandboxPolicy: {
				namespace: "fixture",
				resourceConfigurationHash: "a".repeat(64),
			},
			query: {
				readNativeMetadataObjectScopeV1: async () => ({
					schemaVersion: 1 as const,
					principal: submit.principal,
					channelId: submit.channelId,
					agentId: submit.agentId,
					conversationId: submit.conversationId,
					executionId: submit.executionId,
					sessionGeneration: submit.sessionGeneration,
					authorizationRevision: "native-v6-auth",
					originalHostScopeRef: accepted.hostSessionRef,
				}),
				readNativeMetadataRuntimeTargetScopeV1: async () => ({
					originalHostScopeRef: accepted.hostSessionRef,
				}),
			},
		};
		const commands = await readCatalogAnchorFixture({
			...input,
			selector: "commands",
		});
		expect(commands.response?.status).toBe(409);
		expect(commands.error).toMatchObject({
			code: "ACTION_UNAVAILABLE",
			message:
				"The original Session protocol does not support this catalog projection.",
			retryable: false,
		});
		const skills = await readCatalogAnchorFixture({
			...input,
			selector: "skills",
		});
		expect(skills.response?.status).toBe(200);
		expect(skills.data).toMatchObject({
			selector: "skills",
			capabilities: [],
		});
		expect(launches).toBe(1);
	} finally {
		await host.close();
		await store.close();
		await rm(path, { recursive: true, force: true });
	}
}, 20_000);
