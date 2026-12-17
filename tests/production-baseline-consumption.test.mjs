import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	baselineDigest,
	proveHistoricalBaseline,
	readBaselineConsumption,
} from "../deploy/ack/production-baseline-confirmation.ts";

import {
	audit,
	baseline,
	digest,
	evidence,
	snapshot,
	sources,
	uid,
} from "./support/production-baseline-evidence.mjs";

test("historical proof rejects missing anchor, wrong namespace, inconsistent target and unresolved descendant requests", () => {
	for (const alter of [
		(events, live, logs) => logs.delete(49325066018),
		(events, live, logs) =>
			logs.set(49325066018, {
				uid: "different",
				namespace: "agent-infra-deploy-logs",
			}),
		(events, live) => (live.namespaceUid = "different"),
		(events, live) => (live.installationId = "different"),
		(events) =>
			(events[4].requestURI =
				"/api/v1/namespaces/agent-infra-deployer/secrets/unrelated"),
		(events) => {
			const late = audit(
				49489674128,
				40,
				"late-job",
				"agent-infra",
				"2026-12-16T06:00:00Z",
				{ stage: "RequestReceived" },
			);
			late.objectRef.resource = "jobs";
			late.requestURI = "/apis/batch/v1/namespaces/agent-infra/jobs/late-job";
			events.push(late);
		},
		(events) => {
			const unknown = audit(
				49489674128,
				41,
				"unknown-job",
				"agent-infra",
				"2026-12-15T07:48:00Z",
				{ stage: "RequestReceived" },
			);
			unknown.objectRef.resource = "jobs";
			unknown.requestURI =
				"/apis/batch/v1/namespaces/agent-infra/jobs/unknown-job";
			delete unknown.user.extra;
			events.push(unknown);
		},
		(events) => {
			const delegated = audit(
				49489674128,
				42,
				"delegated-job",
				"agent-infra",
				"2026-12-15T07:50:00Z",
				{ stage: "RequestReceived" },
			);
			delegated.objectRef.resource = "jobs";
			delegated.requestURI =
				"/apis/batch/v1/namespaces/agent-infra/jobs/delegated-job";
			delegated.user = {
				username: "system:serviceaccount:agent-infra:job-controller",
			};
			events.push(delegated);
		},
		(events) => {
			const collection = audit(
				99,
				43,
				"unused",
				"agent-infra",
				"2026-12-16T05:00:00Z",
				{ verb: "deletecollection" },
			);
			delete collection.objectRef.name;
			collection.requestURI =
				"/api/v1/namespaces/agent-infra/secrets?labelSelector=owner%3Dhelm";
			events.push(collection);
		},
		(events) => {
			const pending = audit(
				49325066018,
				44,
				"production-preflight-results",
				"agent-infra-deployer",
				"2026-12-14T17:25:01Z",
				{ stage: "RequestReceived" },
			);
			events.push(pending);
		},
		(events) => {
			const delegated = audit(
				49535013176,
				45,
				"directory-migrations",
				"agent-infra",
				"2026-12-15T12:15:00Z",
				{ verb: "create", code: 201 },
			);
			delegated.objectRef.resource = "jobs";
			delegated.requestURI = "/apis/batch/v1/namespaces/agent-infra/jobs";
			delegated.user.username = "system:serviceaccount:agent-infra:directory";
			events.push(delegated);
		},
	]) {
		const events = evidence();
		const live = structuredClone(snapshot);
		const logs = new Map(sources);
		alter(events, live, logs);
		assert.throws(() => proveHistoricalBaseline(events, live, logs));
	}
});

test("the named historical evidence binds the actual Helm object and all three result-store attempts", () => {
	assert.match(
		proveHistoricalBaseline(evidence(), snapshot, sources),
		/^[a-f0-9]{64}$/u,
	);
	assert.throws(
		() =>
			proveHistoricalBaseline(
				evidence(),
				{ ...snapshot, helm: { ...snapshot.helm, uid: "replacement" } },
				sources,
			),
		/installed Helm object/u,
	);
	assert.throws(
		() =>
			proveHistoricalBaseline(
				evidence(),
				{ ...snapshot, results: { ...snapshot.results, version: "401" } },
				sources,
			),
		/last confirmed terminal write/u,
	);
	assert.throws(
		() =>
			proveHistoricalBaseline(
				evidence(),
				{ ...snapshot, baseline: { ...baseline, marker: digest } },
				sources,
			),
		/already exists/u,
	);
	for (const mutate of [
		(events) => events.splice(4, 1),
		(events) => (events[4].stage = "RequestReceived"),
		(events) =>
			(events[4].user.extra["agent-infra.agora.io/github-run-id"] = [
				"some-other-run",
			]),
		(events) => (events[4].stageTimestamp = "2026-12-16T05:00:00Z"),
	]) {
		const events = evidence();
		mutate(events);
		assert.throws(() => proveHistoricalBaseline(events, snapshot, sources));
	}
});

test("a result PATCH contradicts the first failed outer gate and cannot be used as proof", () => {
	const events = evidence();
	events.push(
		audit(
			49489674128,
			78,
			"production-preflight-results",
			"agent-infra-deployer",
			"2026-12-15T07:48:00Z",
		),
	);
	assert.throws(
		() => proveHistoricalBaseline(events, snapshot, sources),
		/contradicts the failed outer gate/u,
	);
});

test("interrupted consumption requires a uniquely correlated terminal server result", () => {
	const manager = "production-baseline-5758-a485977bbfc7de2cf8a25eb2";
	const event = audit(
		42,
		8,
		"production-secret-baseline",
		"agent-infra-deployer",
		requestAt,
	);
	event.requestURI += `?fieldManager=${manager}`;
	const hash = baselineDigest(manager);
	const rejected = { ...event, responseStatus: { code: 409 } };
	const competing = {
		...event,
		auditID: "competing",
		requestURI: event.requestURI.replace(
			manager,
			"production-baseline-5758-801803dd71c743143330f1a1",
		),
	};
	assert.equal(
		readBaselineConsumption(
			[
				{
					...event,
					objectRef: { ...event.objectRef, resourceVersion: baseline.version },
				},
			],
			baseline,
			digest,
			hash,
		).state,
		"unknown",
	);
	assert.equal(
		readBaselineConsumption(
			[rejected, competing],
			baseline,
			digest,
			hash,
			baseline,
		).state,
		"unknown",
	);
	assert.equal(
		readBaselineConsumption([rejected], baseline, digest, hash, {
			...baseline,
			marker: digest,
		}).state,
		"unknown",
	);
	assert.deepEqual(readBaselineConsumption([event], baseline, digest, hash), {
		state: "consumed",
		marker: digest,
		auditId: "event-8",
	});
	assert.equal(
		readBaselineConsumption([], baseline, digest, hash).state,
		"unknown",
	);
	assert.equal(
		readBaselineConsumption(
			[event, { ...event, auditID: "event-9" }],
			baseline,
			digest,
			hash,
		).state,
		"unknown",
	);
	assert.equal(
		readBaselineConsumption(
			[{ ...event, responseStatus: { code: 409 } }],
			baseline,
			digest,
			hash,
			baseline,
		).state,
		"rejected",
	);
	assert.equal(
		readBaselineConsumption(
			[{ ...event, stage: "RequestReceived" }],
			baseline,
			digest,
			hash,
		).state,
		"unknown",
	);
});
const requestAt = "2026-12-16T07:34:00Z";

function simulatedClaims(t) {
	const root = mkdtempSync(join(tmpdir(), "production-baseline-claim-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const secret = {
		metadata: { uid, resourceVersion: "500", annotations: {} },
		data: { "files.gz": "fixture" },
	};
	writeFileSync(join(root, "object.json"), JSON.stringify(secret));
	writeFileSync(join(root, "ca.pem"), "offline mock");
	const run = async (extras = {}) => {
		const processArgs = [
			"--import",
			"./tests/support/production-baseline-kubernetes.mjs",
			"--input-type=module",
			"-e",
			`
			import { readFileSync } from "node:fs";
			import { join } from "node:path";
			import { baselineObject, reserveBaselineConfirmation } from "./deploy/ack/production-baseline-confirmation.ts";
			const root = process.env.BASELINE_TEST_APIS;
			const readObject = () => baselineObject(JSON.parse(readFileSync(join(root, "object.json"), "utf8")));
			try {
				const result = await reserveBaselineConfirmation({ env: process.env, snapshot: { baseline: readObject() },
					marker: "${digest}", recordRequest: (hash) => console.log(hash), readObject,
					readAudit: () => readFileSync(join(root, "audit.jsonl"), "utf8").trim().split("\\n").map(JSON.parse) });
				console.log(result.result.state);
			} catch {
				console.log("refused");
			}`,
		];
		const child = spawn(process.execPath, processArgs, {
			stdio: ["ignore", "pipe", "inherit"],
			env: {
				...process.env,
				BASELINE_TEST_APIS: root,
				KUBERNETES_CA_FILE: join(root, "ca.pem"),
				ACTIONS_ID_TOKEN_REQUEST_URL:
					"https://oidc.actions.githubusercontent.com/test",
				ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic",
				KUBERNETES_OIDC_AUDIENCE: "test",
				...extras,
			},
		});
		let stdout = "";
		child.stdout.setEncoding("utf8").on("data", (value) => {
			stdout += value;
		});
		assert.deepEqual(await once(child, "close"), [0, null]);
		return stdout.trim().split("\n");
	};
	const events = () =>
		readFileSync(join(root, "audit.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map(JSON.parse);
	return { run, events };
}

test("two independent Apply contexts cannot both consume the frozen Kubernetes object", async (t) => {
	const { run, events } = simulatedClaims(t);
	const [first, second] = await Promise.all([
		run({ BASELINE_TEST_APPLY_RACE: "2" }),
		run({ BASELINE_TEST_APPLY_RACE: "2" }),
	]);
	assert.deepEqual([first.at(-1), second.at(-1)].sort(), [
		"consumed",
		"refused",
	]);
	assert.equal(
		events().filter((event) => event.responseStatus.code === 200).length,
		1,
	);
});

test("a lost successful response grants no write authority and is read back without another PATCH", async (t) => {
	const { run, events } = simulatedClaims(t);
	const [hash, outcome] = await run({ BASELINE_TEST_LOSE_RESPONSE: "1" });
	assert.equal(outcome, "refused");
	assert.equal(
		readBaselineConsumption(events(), baseline, digest, hash).state,
		"consumed",
	);
	assert.deepEqual(await run(), ["refused"]);
	assert.equal(events().length, 1);
});

test("a matching consumption marker cannot authorize a replaced archive or object version", async (t) => {
	const { run, events } = simulatedClaims(t);
	const [hash, outcome] = await run({ BASELINE_TEST_DRIFT_AFTER_CLAIM: "1" });
	assert.equal(outcome, "refused");
	assert.equal(
		readBaselineConsumption(events(), baseline, digest, hash).state,
		"consumed",
	);
	assert.equal(events().length, 1);
});
