import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	appendFileSync,
	existsSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const directory = process.env.BASELINE_TEST_APIS;

function publishObject(object) {
	// Other Apply processes must see a complete snapshot even mid-write.
	const next = join(directory, `object-${randomUUID()}.tmp`);
	writeFileSync(next, JSON.stringify(object), { flag: "wx" });
	renameSync(next, join(directory, "object.json"));
}

const originalRequest = https.request;
const originalFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
	if (String(url).startsWith("https://oidc.actions.githubusercontent.com/"))
		return Promise.resolve(
			Response.json({ value: "synthetic-federated-credential" }),
		);
	return originalFetch(url, options);
};
https.request = (url, options, callback) => {
	if (url.hostname !== "kubernetes.default.svc")
		return originalRequest(url, options, callback);
	assert.equal(
		url.pathname,
		"/api/v1/namespaces/agent-infra-deployer/secrets/production-secret-baseline",
	);
	assert.equal(
		options.headers.authorization,
		"Bearer synthetic-federated-credential",
	);
	const request = new EventEmitter();
	request.end = async (data) => {
		if (options.method === "GET") {
			const current = JSON.parse(
				readFileSync(join(directory, "object.json"), "utf8"),
			);
			const id = randomUUID();
			const now = new Date().toISOString();
			appendFileSync(
				join(directory, "audit.jsonl"),
				JSON.stringify({
					auditID: id,
					stage: "ResponseComplete",
					verb: "get",
					requestURI: url.pathname,
					user: {
						username:
							"repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production",
					},
					requestReceivedTimestamp: now,
					stageTimestamp: now,
					responseStatus: { code: 200 },
					objectRef: {
						resource: "secrets",
						namespace: "agent-infra-deployer",
						name: "production-secret-baseline",
						uid: current.metadata.uid,
						resourceVersion: current.metadata.resourceVersion,
					},
				}) + "\n",
			);
			const response = new EventEmitter();
			response.statusCode = 200;
			response.headers = { "audit-id": id };
			callback(response);
			response.emit("data", Buffer.from(JSON.stringify(current)));
			response.emit("end");
			return;
		}
		assert.equal(options.method, "PATCH");
		appendFileSync(join(directory, "patch-submissions"), "PATCH\n");
		if (process.env.BASELINE_TEST_UNAUDITED_TIMEOUT) {
			request.emit(
				"error",
				new Error("external API timed out before audit publication"),
			);
			return;
		}
		const patch = JSON.parse(data);
		const pending = join(directory, `pending-${process.pid}`);
		writeFileSync(pending, "");
		const required = Number(process.env.BASELINE_TEST_APPLY_RACE ?? "0");
		if (required) {
			appendFileSync(join(directory, "pending"), `${process.pid}\n`);
			for (let retry = 0; retry < 100; retry++) {
				if (
					readFileSync(join(directory, "pending"), "utf8").trim().split("\n")
						.length === required
				)
					break;
				await delay(10);
			}
		}
		const current = JSON.parse(
			readFileSync(join(directory, "object.json"), "utf8"),
		);
		const winning =
			!process.env.BASELINE_TEST_REJECT_CLAIM &&
			!existsSync(join(directory, "winner")) &&
			patch[0].op === "test" &&
			patch[0].path === "/metadata/uid" &&
			patch[0].value === current.metadata.uid &&
			patch[1].op === "test" &&
			patch[1].path === "/metadata/resourceVersion" &&
			patch[1].value === current.metadata.resourceVersion;
		const code = winning ? 200 : 409;
		if (winning) {
			try {
				writeFileSync(join(directory, "winner"), "web-server committed", {
					flag: "wx",
				});
			} catch {
				request.emit("error", new Error("concurrent update"));
				return;
			}
			current.metadata.resourceVersion = "501";
			current.metadata.annotations[
				"agent-infra.agora.io/baseline-confirmation-5758"
			] = patch[2].value;
			publishObject(current);
		}
		const id = winning
			? "9eeff7b7-0860-465f-ad78-4ffbb9791e03"
			: "9eeff7b7-0860-465f-ad78-4ffbb9791e04";
		const now =
			process.env.BASELINE_TEST_CLAIM_TIMESTAMP ?? new Date().toISOString();
		appendFileSync(
			join(directory, "audit.jsonl"),
			JSON.stringify({
				auditID: id,
				stage: "ResponseComplete",
				verb: "patch",
				requestURI: url.pathname + url.search,
				user: {
					username:
						"repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production",
				},
				requestReceivedTimestamp: now,
				stageTimestamp: now,
				responseStatus: { code },
				objectRef: {
					resource: "secrets",
					namespace: "agent-infra-deployer",
					name: "production-secret-baseline",
					uid: current.metadata.uid,
					resourceVersion: current.metadata.resourceVersion,
				},
			}) + "\n",
		);
		if (winning && process.env.BASELINE_TEST_LOSE_RESPONSE) {
			request.emit("error", new Error("external API response lost"));
			return;
		}
		if (winning && process.env.BASELINE_TEST_DRIFT_AFTER_CLAIM) {
			const drifted = structuredClone(current);
			drifted.data["history.gz"] = "replacement-archive";
			drifted.metadata.resourceVersion = "502";
			publishObject(drifted);
		}
		const response = new EventEmitter();
		response.statusCode = code;
		response.headers = { "audit-id": id };
		callback(response);
		response.emit("data", Buffer.from(JSON.stringify(current)));
		response.emit("end");
	};
	return request;
};
syncBuiltinESMExports();
