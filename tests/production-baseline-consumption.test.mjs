import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { confirmHistoricalOrdinaryReadbacks } from "../deploy/ack/historical-ordinary-readback-records.ts";
import {
	baselineDigest,
	historicalResultWriteBoundary,
	readBaselineConsumption,
	proveHistoricalBaseline as validateHistoricalBaseline,
} from "../deploy/ack/production-baseline-confirmation.ts";
import { historicalApplySteps } from "../deploy/release/production-baseline-history.ts";
import { ordinaryReadbackScopeNameV1 } from "../packages/contracts/src/pilot/ordinary-production-readback.ts";
import { actionsFixture } from "./support/production-baseline-actions.mjs";
import {
	audit,
	baseline,
	digest,
	evidence,
	gateBounds,
	measuredHistoricalEvidence,
	planWindows,
	resultData,
	resultRequest,
	snapshot,
	sources,
	uid,
} from "./support/production-baseline-evidence.mjs";
import {
	addVerifyToExistingGate,
	historicalRedemptionFixture,
	syntheticHistoricalScopes,
} from "./support/production-baseline-redemptions.mjs";

const proveHistoricalBaseline = (events, live, logs) =>
	validateHistoricalBaseline(events, live, logs, gateBounds, planWindows);

test("the historical measured publication binds complete CAS inputs, outcomes and readbacks", async (t) => {
	const ledgerKey = "measurement-attempts.v1.gz";
	const archive = resultData["results.gz"];
	const changeData = (event, alter) => {
		const data = { ...event.responseObject.data };
		alter(data);
		event.responseObject = { ...event.responseObject, data };
		if (event.requestObject) event.requestObject[2].value = data;
	};
	const changeLedger = (event, alter) =>
		changeData(event, (data) => {
			const ledger = JSON.parse(
				gunzipSync(Buffer.from(data[ledgerKey], "base64")),
			);
			alter(ledger.records);
			data[ledgerKey] = gzipSync(JSON.stringify(ledger)).toString("base64");
		});
	const prove = async (alter) => {
		const measured = await measuredHistoricalEvidence(
			archive,
			digest,
			(events) => {
				alter?.(
					(id) => events.find((event) => event.auditID === "event-" + id),
					events,
				);
			},
		);
		return validateHistoricalBaseline(
			measured.events,
			measured.snapshot,
			measured.sources,
			gateBounds,
			planWindows,
			undefined,
			{
				keys: measured.keys,
				plan: digest,
				tool: measured.tool,
				approval: null,
			},
		);
	};
	assert.match(await prove(), /^[a-f0-9]{64}$/u);
	for (const [name, alter] of [
		[
			"original preparation declares a different API",
			(event) => {
				event(599).objectRef.apiGroup = "apps";
			},
		],
		[
			"missing original cutover",
			(event) =>
				changeLedger(event(599), (records) => delete records["e".repeat(64)]),
		],
		[
			"temporarily removed original cutover",
			(event) =>
				changeLedger(event(601), (records) => delete records["e".repeat(64)]),
		],
		[
			"origin changes and reverts",
			(event) =>
				changeLedger(event(601), (records) => {
					Object.values(records).find(
						(record) => record.attempts,
					).attempts[0].origin.validationId = "another";
				}),
		],
		[
			"terminal write temporarily adds data",
			(event) =>
				changeData(event(601), (data) => {
					data.other = "YQ==";
				}),
		],
		[
			"terminal write temporarily publishes results",
			(event) =>
				changeData(event(601), (data) => {
					data["results.gz"] = archive;
				}),
		],
		[
			"one write registers two attempts",
			(event) =>
				changeLedger(event(600), (records) => {
					const record = Object.values(records).find(
						(record) => record.attempts,
					);
					const [attempt] = record.attempts;
					record.attempts.push({
						...attempt,
						attemptId: "another",
						origin: { ...attempt.origin, validationId: "another" },
					});
				}),
		],
		[
			"first readback omits the ledger",
			(event) => changeData(event(608), (data) => delete data[ledgerKey]),
		],
		[
			"first readback adds a data field",
			(event) =>
				changeData(event(608), (data) => {
					data.other = "YQ==";
				}),
		],
		[
			"second readback carries a different ledger",
			(event) =>
				changeLedger(event(609), (records) => delete records["e".repeat(64)]),
		],
	])
		await t.test(name, () => assert.rejects(() => prove(alter)));
	const early = (read) => ({
		...read,
		stage: "RequestReceived",
		responseStatus: undefined,
		responseObject: undefined,
		objectRef: {
			...read.objectRef,
			uid: undefined,
			resourceVersion: undefined,
		},
	});
	const intermediate = (event) => {
		const write = event(600);
		const timestamp = "2026-12-14T16:37:01.000Z";
		return {
			...write,
			auditID: "fixture-intermediate-read",
			verb: "get",
			requestObject: undefined,
			requestReceivedTimestamp: timestamp,
			stageTimestamp: timestamp,
			objectRef: {
				...write.objectRef,
				resourceVersion: write.responseObject.metadata.resourceVersion,
			},
			responseObject: structuredClone(write.responseObject),
		};
	};
	const middle = (alter) => (event, events) => {
		const read = intermediate(event);
		alter(read);
		events.push(read);
	};
	assert.match(await prove(middle(() => {})), /^[a-f0-9]{64}$/u);
	for (const id of [599, 609]) {
		await t.test(
			"matching ref version and optional early metadata " + id,
			async () => {
				assert.match(
					await prove((event, events) => {
						const read = event(id);
						read.objectRef.resourceVersion =
							read.responseObject.metadata.resourceVersion;
						events.push(early(read));
					}),
					/^[a-f0-9]{64}$/u,
				);
			},
		);
		await t.test("contradictory terminal ref version " + id, () => {
			return assert.rejects(() =>
				prove((event) => {
					event(id).objectRef.resourceVersion = "999";
				}),
			);
		});
		await t.test("contradictory early ref version " + id, () => {
			return assert.rejects(() =>
				prove((event, events) => {
					const first = early(event(id));
					first.objectRef.resourceVersion = "999";
					events.push(first);
				}),
			);
		});
	}
	for (const [name, alter] of [
		[
			"different UID",
			(read) => {
				read.responseObject.metadata.uid = "replaced";
			},
		],
		[
			"different version",
			(read) => {
				read.responseObject.metadata.resourceVersion = "999";
			},
		],
		[
			"different data for the same version",
			(read) => {
				read.responseObject.data.other = "YQ==";
			},
		],
		["no terminal observation", (read) => Object.assign(read, early(read))],
	])
		await t.test("intermediate read: " + name, () =>
			assert.rejects(() => prove(middle(alter))),
		);
});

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

test("the frozen result history rejects every extra PATCH before consumption", () => {
	const runs = [
		[49489674128, "2026-12-15T07:48:14Z"],
		[49535013176, "2026-12-15T12:15:14Z"],
		[49666752955, "2026-12-15T22:57:14Z"],
	];
	const cases = [
		...Array.from({ length: 8 }, (_, mask) =>
			[2, 1, 0].map((bit) => (mask & (1 << bit) ? 200 : 0)),
		),
		...[200, 409, 422].flatMap((left) =>
			[200, 409, 422].map((right) => [0, left, right]),
		),
	];
	for (const statuses of cases) {
		const observations = evidence();
		const live = structuredClone(snapshot);
		for (const [index, [run, time]] of runs.entries()) {
			const code = statuses[index];
			if (!code) continue;
			if (code === 200) live.results.version = String(401 + index);
			observations.push(
				resultRequest(run, 200 + index, time, {
					code,
					version: live.results.version,
				}),
			);
		}
		if (statuses.every((code) => !code))
			assert.match(
				proveHistoricalBaseline(observations, live, sources),
				/^[a-f0-9]{64}$/u,
			);
		else
			assert.throws(
				() => proveHistoricalBaseline(observations, live, sources),
				undefined,
				statuses.join("/"),
			);
	}
});

test("the named historical evidence binds the actual Helm object and all three result-store readbacks", () => {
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
		/anchored object and version|last confirmed terminal write/u,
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
		(events) =>
			events.splice(
				events.findIndex((event) => event.auditID === "event-111"),
				1,
			),
		(events) =>
			(events.find((event) => event.auditID === "event-121").stage =
				"RequestReceived"),
		(events) =>
			(events.find((event) => event.auditID === "event-121").user.extra[
				"agent-infra.agora.io/github-run-id"
			] = ["some-other-run"]),
		(events) =>
			(events.find((event) => event.auditID === "event-121").stageTimestamp =
				"2026-12-16T05:00:00Z"),
	]) {
		const events = evidence();
		mutate(events);
		assert.throws(() => proveHistoricalBaseline(events, snapshot, sources));
	}
});

test("an authenticated publication must match the exact adopted first archive", () => {
	const observations = evidence();
	observations.find(
		(event) => event.auditID === "event-4",
	).resultPublication.firstArchive = "f".repeat(64);
	assert.throws(
		() => proveHistoricalBaseline(observations, snapshot, sources),
		/last confirmed terminal write/u,
	);
});

test("a successful result from a second audit request cannot identify the original terminal anchor", () => {
	const observations = evidence();
	const finish = resultRequest(49325066018, 140, "2026-12-14T16:41:00Z");
	assert.throws(
		() => proveHistoricalBaseline([...observations, finish], snapshot, sources),
		/last confirmed terminal write/u,
	);
	const earlier = resultRequest(49325066018, 141, "2026-12-14T16:39:00Z", {
		version: "399",
	});
	earlier.resultPublication.previousVersion = "389";
	assert.throws(
		() =>
			proveHistoricalBaseline([...observations, earlier], snapshot, sources),
		/one publication from reused or imported evidence/u,
	);
});

test("an unrelated writer's accepted migration Job after the last old Apply has no closed database outcome", () => {
	for (const domain of ["directory", "platform"]) {
		const job = audit(
			99,
			47,
			`agent-infra-${domain}-migration`,
			"agent-infra",
			"2026-12-16T05:30:00Z",
			{ verb: "create", code: 201 },
		);
		job.user = {
			username: "system:serviceaccount:agent-infra:another-executor",
		};
		job.objectRef.resource = "jobs";
		job.requestURI = "/apis/batch/v1/namespaces/agent-infra/jobs";
		assert.throws(
			() => proveHistoricalBaseline([...evidence(), job], snapshot, sources),
			/Job creation/u,
		);
		assert.throws(
			() =>
				proveHistoricalBaseline(
					[...evidence(), { ...job, objectRef: undefined }],
					snapshot,
					sources,
				),
			/Job creation/u,
		);
		job.requestReceivedTimestamp = "2026-12-15T12:20:19Z";
		job.stageTimestamp = "2026-12-15T12:20:22Z";
		const pending = {
			...job,
			stage: "RequestReceived",
			stageTimestamp: job.requestReceivedTimestamp,
			responseStatus: undefined,
		};
		assert.throws(
			() =>
				proveHistoricalBaseline(
					[...evidence(), { ...pending, objectRef: undefined }],
					snapshot,
					sources,
				),
			/writer or derived request/u,
		);
		assert.doesNotThrow(() =>
			proveHistoricalBaseline(
				[
					...evidence(),
					{
						...pending,
						objectRef: undefined,
						requestURI: "/apis/batch/v1/namespaces/unrelated/jobs",
					},
				],
				snapshot,
				sources,
			),
		);
		assert.throws(
			() =>
				proveHistoricalBaseline(
					[...evidence(), pending, job],
					snapshot,
					sources,
				),
			/Job creation/u,
		);
	}
});

test("the current installation label cannot conceal an intermediate change", () => {
	const replace = (id, stamp, value) => {
		const event = audit(99, id, "agent-infra", undefined, stamp);
		event.user = { username: "another-admin" };
		event.objectRef = {
			resource: "namespaces",
			name: "agent-infra",
			uid: snapshot.namespaceUid,
		};
		event.requestURI = "/api/v1/namespaces/agent-infra";
		event.installationId = value;
		return event;
	};
	assert.throws(
		() =>
			proveHistoricalBaseline(
				[
					...evidence(),
					replace(50, "2026-12-15T06:00:00Z", "replacement"),
					replace(51, "2026-12-15T09:00:00Z", snapshot.installationId),
				],
				snapshot,
				sources,
			),
		/namespace identity changed/u,
	);
});

test("replacing the reception time of the same original request changes the proof", () => {
	const events = evidence();
	const earlier = proveHistoricalBaseline(events, snapshot, sources);
	events.find(
		(event) =>
			event.objectRef.name === "production-preflight-results" &&
			event.user.extra?.["agent-infra.agora.io/github-run-id"]?.[0] ===
				"49535013176",
	).requestReceivedTimestamp = "2026-12-15T12:14:49Z";
	assert.notEqual(proveHistoricalBaseline(events, snapshot, sources), earlier);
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
		/historical preflight result mutation/u,
	);
});

test("an accepted redemption after a reported 403 leaves the old execution unresolved", () => {
	const rejected =
		"$ deploy.sh prod diff\n$ deploy.sh prod gate --output /runner/_temp/deploy-executor/gate.json\n$ deploy.sh prod deploy\nORDINARY_READBACK_REDEEM_HTTP 403\n";
	assert.equal(
		historicalResultWriteBoundary(49535013176, rejected),
		"failed-deploy",
	);
	assert.throws(
		() =>
			historicalResultWriteBoundary(
				49535013176,
				`${rejected}ORDINARY_READBACK_REDEEM_HTTP 202\n`,
			),
		/terminal gate are unbound/u,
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
		readBaselineConsumption([event], baseline, digest, hash, {
			...baseline,
			version: event.objectRef.resourceVersion,
			marker: "different",
		}).state,
		"unknown",
	);
	assert.equal(
		readBaselineConsumption(
			[
				rejected,
				{ ...competing, stage: "RequestReceived", user: { username: "other" } },
			],
			baseline,
			digest,
			hash,
			baseline,
		).state,
		"unknown",
	);
	const earlier = {
		...competing,
		stage: "RequestReceived",
		requestReceivedTimestamp: "2026-12-16T07:33:59Z",
		stageTimestamp: "2026-12-16T07:33:59Z",
		responseStatus: undefined,
		user: { username: "other" },
	};
	assert.equal(
		readBaselineConsumption(
			[earlier, rejected],
			baseline,
			digest,
			hash,
			baseline,
		).state,
		"unknown",
	);
	const settledEarlier = {
		...earlier,
		stage: "ResponseComplete",
		responseStatus: { code: 200 },
		objectRef: { ...earlier.objectRef, resourceVersion: baseline.version },
	};
	assert.equal(
		readBaselineConsumption(
			[earlier, settledEarlier, rejected],
			baseline,
			digest,
			hash,
			baseline,
		).state,
		"rejected",
	);
	const unnamed = {
		...earlier,
		objectRef: { ...earlier.objectRef, name: undefined },
	};
	const collection = {
		...unnamed,
		verb: "deletecollection",
		requestURI: "/api/v1/namespaces/agent-infra-deployer/secrets",
	};
	const unrelated = {
		...unnamed,
		requestURI:
			"/api/v1/namespaces/agent-infra-deployer/secrets/another-secret",
	};
	const inconsistent = { ...earlier, requestURI: unrelated.requestURI };
	const filtered = {
		...collection,
		requestURI: `${collection.requestURI}?fieldSelector=metadata.name%3Danother-secret`,
	};
	for (const mutation of [
		unnamed,
		collection,
		inconsistent,
		{
			...settledEarlier,
			objectRef: { ...earlier.objectRef, resourceVersion: "501" },
		},
	]) {
		assert.equal(
			readBaselineConsumption(
				[mutation, rejected],
				baseline,
				digest,
				hash,
				baseline,
			).state,
			"unknown",
		);
	}
	for (const noise of [unrelated, filtered]) {
		assert.equal(
			readBaselineConsumption(
				[noise, rejected],
				baseline,
				digest,
				hash,
				baseline,
			).state,
			"rejected",
		);
	}
	const create = {
		...unnamed,
		verb: "create",
		requestURI: collection.requestURI,
		stageTimestamp: "2026-12-16T07:34:01Z",
	};
	const unrelatedCreated = {
		...create,
		stage: "ResponseComplete",
		responseStatus: { code: 201 },
		objectRef: { ...create.objectRef, name: "another-secret" },
	};
	assert.equal(
		readBaselineConsumption(
			[rejected, create],
			baseline,
			digest,
			hash,
			baseline,
		).state,
		"unknown",
	);
	assert.equal(
		readBaselineConsumption(
			[rejected, create, unrelatedCreated],
			baseline,
			digest,
			hash,
			baseline,
		).state,
		"rejected",
	);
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

test("both terminal outcomes require a consistent request across all observed Kubernetes stages", () => {
	const manager = "production-baseline-5758-" + "1".repeat(48);
	const terminal = audit(
		55,
		90,
		"production-secret-baseline",
		"agent-infra-deployer",
		requestAt,
		{ version: "501" },
	);
	terminal.requestURI += `?fieldManager=${manager}`;
	terminal.stageTimestamp = "2026-12-16T07:34:03Z";
	const received = {
		...terminal,
		stage: "RequestReceived",
		stageTimestamp: requestAt,
		responseStatus: undefined,
		objectRef: { resource: "secrets", namespace: "agent-infra-deployer" },
	};
	const started = {
		...received,
		stage: "ResponseStarted",
		stageTimestamp: "2026-12-16T07:34:02Z",
	};
	const hash = baselineDigest(manager);
	for (const code of [200, 409]) {
		const response = { ...terminal, responseStatus: { code } };
		const live =
			code === 409 ? baseline : { ...baseline, version: "501", marker: digest };
		const state = (events) =>
			readBaselineConsumption(events, baseline, digest, hash, live).state;
		assert.equal(state([response]), code === 200 ? "consumed" : "rejected");
		assert.equal(
			state([response, started, received]),
			code === 200 ? "consumed" : "rejected",
		);
		for (const changes of [
			{ requestReceivedTimestamp: "2026-12-16T07:33:59Z" },
			{ stageTimestamp: "2026-12-16T07:34:04Z" },
			{ user: { username: "other" } },
			{ impersonatedUser: { username: "other" } },
			{ verb: "delete" },
			{ requestURI: terminal.requestURI + "changed" },
			{ objectRef: { ...terminal.objectRef, name: "unrelated" } },
			{ objectRef: { ...terminal.objectRef, uid: "another-uid" } },
			{ responseStatus: { code: 403 } },
		]) {
			assert.equal(
				state([received, { ...started, ...changes }, response]),
				"unknown",
				JSON.stringify(changes),
			);
		}
	}
});

test("audit claims cannot contradict the frozen run, attempt, identity or Apply window", () => {
	const manager = `production-baseline-5758-${"2".repeat(48)}`;
	const terminal = audit(
		55,
		95,
		"production-secret-baseline",
		"agent-infra-deployer",
		requestAt,
		{ version: "501" },
	);
	terminal.requestURI += `?fieldManager=${manager}`;
	const live = { ...baseline, version: "501", marker: digest };
	const window = {
		start: requestAt,
		end: "2026-12-16T07:35:00Z",
		run: "55",
		attempt: "1",
		identity: "direct-oidc",
	};
	const outcome = (value, observed = window) =>
		readBaselineConsumption(
			[value],
			baseline,
			digest,
			baselineDigest(manager),
			live,
			observed,
		).state;
	assert.equal(outcome(terminal), "consumed");
	const userWithoutOptionalClaims = { username: terminal.user.username };
	assert.equal(
		outcome({ ...terminal, user: userWithoutOptionalClaims }),
		"consumed",
	);
	for (const extra of [
		{ "agent-infra.agora.io/github-run-id": ["56"] },
		{ "agent-infra.agora.io/github-run-attempt": ["2"] },
	])
		assert.equal(
			outcome({ ...terminal, user: { ...terminal.user, extra } }),
			"unknown",
		);
	const impersonatedUser = {
		username: "system:serviceaccount:agent-infra-deployer:production-deployer",
	};
	assert.equal(outcome({ ...terminal, impersonatedUser }), "unknown");
	assert.equal(
		outcome(terminal, { ...window, identity: "service-account" }),
		"unknown",
	);
	assert.equal(
		outcome(
			{ ...terminal, impersonatedUser },
			{ ...window, identity: "service-account" },
		),
		"consumed",
	);
	assert.equal(
		outcome(terminal, { ...window, start: "2026-12-16T07:34:01Z" }),
		"unknown",
	);
});

test("receiver decisions and downstream completion must independently match every frozen request", async () => {
	const fixture = actionsFixture();
	const archives = [...fixture.archives.values()];
	await syntheticHistoricalScopes(archives, snapshot);
	const windows = [...historicalApplySteps]
		.slice(1)
		.map(([run, [from, to]]) => ({
			run,
			dispatchSha: fixture.runs.get(run).head_sha,
			candidate: { sourceSha: snapshot.adoption.sourceSha, version: "v0.1.27" },
			from,
			to,
			requiresRedeemRejection: run === 49535013176 || run === 49666752955,
			scopes: archives.filter(
				(archive) =>
					archive.run.id === run &&
					archive.name.startsWith("ordinary-readback-scope-"),
			),
		}));
	const read = (records, readbackWindows = windows) =>
		confirmHistoricalOrdinaryReadbacks(
			records,
			readbackWindows,
			snapshot,
			"2026-12-16T06:00:00Z",
		);
	await assert.rejects(
		() => read(undefined),
		/original receiver and downstream records unavailable/u,
	);
	const original = historicalRedemptionFixture(
		archives,
		snapshot.installationId,
	);
	assert.equal((await read(original)).originals.length, 3);
	for (const changedCandidate of [
		{ sourceSha: "8".repeat(40) },
		{ version: "v0.1.99" },
	]) {
		const mismatched = structuredClone(original);
		const pinned = structuredClone(windows);
		const scopeId = mismatched.submissions[0].scopeId;
		const sameScope = [
			...mismatched.submissions,
			...mismatched.decisions,
		].filter((entry) => entry.scopeId === scopeId);
		for (const entry of sameScope) {
			entry.scope.candidate = { ...entry.scope.candidate, ...changedCandidate };
			entry.scopeName = await ordinaryReadbackScopeNameV1(entry.scope);
		}
		pinned
			.flatMap((window) => window.scopes)
			.find((scope) => scope.id === scopeId).name = sameScope[0].scopeName;
		await assert.rejects(
			() => read(mismatched, pinned),
			/cannot be attributed to the frozen scope/u,
		);
	}
	const mixed = structuredClone(original);
	addVerifyToExistingGate(mixed);
	await assert.rejects(
		() => read(mixed),
		/cannot be attributed to the frozen scope/u,
	);
	const otherTarget = structuredClone(original);
	for (const entry of [...otherTarget.submissions, ...otherTarget.decisions])
		entry.scope.target.namespaceUid = "b".repeat(36);
	await assert.rejects(
		() => read(otherTarget),
		/cannot be attributed to the frozen scope/u,
	);
	const otherRender = structuredClone(original);
	for (const entry of [...otherRender.submissions, ...otherRender.decisions])
		entry.scope.candidate.renderSha256 = "f".repeat(64);
	await assert.rejects(
		() => read(otherRender),
		/cannot be attributed to the frozen scope/u,
	);
	const receiver200WithUnknownDirectory = structuredClone(original);
	const laterRejection = receiver200WithUnknownDirectory.decisions.find(
		(decision) => decision.run === 49535013176 && decision.status === 403,
	);
	const outerSuccess = receiver200WithUnknownDirectory.decisions.find(
		(decision) => decision.run === 49535013176 && decision.stage === "gate",
	);
	const laterRequest = receiver200WithUnknownDirectory.submissions.find(
		(submission) => submission.request === laterRejection.request,
	);
	const companion = {
		...laterRejection,
		request: "redeem-companion",
		pod: "companion-receiver-pod",
		status: 200,
		stage: "gate",
		gate: { ...outerSuccess.gate, directoryMigrationTime: null },
		finishedAt: "2026-12-15T12:20:27Z",
		receiverTimeline: {
			workerReturnedAt: "2026-12-15T12:20:25.000Z",
			platformStartedAt: "2026-12-15T12:20:25.100Z",
			directoryStartedAt: "2026-12-15T12:20:25.200Z",
		},
	};
	const companionChallenge = "challenge-companion";
	receiver200WithUnknownDirectory.submissions.push(
		{
			...laterRequest,
			request: "discover-companion",
			pod: companion.pod,
			kind: "discover",
			sentAt: "2026-12-15T12:20:15Z",
		},
		{
			...laterRequest,
			request: companion.request,
			pod: companion.pod,
			sentAt: "2026-12-15T12:20:19Z",
			challenge: companionChallenge,
		},
	);
	receiver200WithUnknownDirectory.decisions.push(
		{
			...companion,
			request: "discover-companion",
			receivedAt: "2026-12-15T12:20:16Z",
			finishedAt: "2026-12-15T12:20:17Z",
			challenge: companionChallenge,
			expiresAt: "2026-12-15T12:21:00Z",
			stage: undefined,
			gate: undefined,
			receiverTimeline: undefined,
		},
		{
			...companion,
			receivedAt: "2026-12-15T12:20:22Z",
			challenge: companionChallenge,
		},
	);
	for (const [domain, startedAt, finishedAt] of [
		[
			"workers",
			"2026-12-15T12:20:23.100Z",
			companion.receiverTimeline.workerReturnedAt,
		],
		[
			"platform",
			companion.receiverTimeline.platformStartedAt,
			"2026-12-15T12:20:26.200Z",
		],
		[
			"directory",
			companion.receiverTimeline.directoryStartedAt,
			"2026-12-15T12:20:26Z",
		],
	]) {
		receiver200WithUnknownDirectory.operations.push({
			id: domain + "-companion",
			domain,
			request: companion.request,
			installation: snapshot.installationId,
			startedAt,
			finishedAt,
			state: domain === "directory" ? "rejected" : "completed",
		});
	}

	assert.equal(
		(await read(receiver200WithUnknownDirectory)).originals.length,
		3,
	);
	const repeatedDiscovery = structuredClone(receiver200WithUnknownDirectory);
	const firstDiscovery = repeatedDiscovery.submissions.find(
		(row) =>
			row.scopeId === laterRequest.scopeId &&
			row.kind === "discover" &&
			row.pod === laterRequest.pod,
	);
	const firstDiscoveryReply = repeatedDiscovery.decisions.find(
		(row) => row.request === firstDiscovery.request,
	);
	const rediscovered = "discover-same-replica-while-pending";
	repeatedDiscovery.submissions.push({
		...firstDiscovery,
		request: rediscovered,
		sentAt: "2026-12-15T12:15:23.100Z",
	});
	repeatedDiscovery.decisions.push({
		...firstDiscoveryReply,
		request: rediscovered,
		challenge: "challenge-unused-same-replica",
		receivedAt: "2026-12-15T12:15:23.200Z",
		finishedAt: "2026-12-15T12:15:23.300Z",
	});
	const { replicaBudgets } = await read(repeatedDiscovery);
	assert.deepEqual(
		replicaBudgets.find((budget) => budget.discoveredPods === 2),
		{
			manifestRevision: snapshot.adoption.revision,
			discoveries: 3,
			mostRedemptions: 1,
			discoveredPods: 2,
			lastNewDiscovery: 3,
			collected: true,
		},
	);
	const discoveryWithGate = structuredClone(receiver200WithUnknownDirectory);
	discoveryWithGate.decisions.find(
		(row) => row.request === "discover-companion",
	).gate = companion.gate;
	await assert.rejects(
		() => read(discoveryWithGate),
		/original challenge issuance is incomplete/u,
	);
	const repeatedPod = structuredClone(receiver200WithUnknownDirectory);
	for (const row of [...repeatedPod.submissions, ...repeatedPod.decisions]) {
		if (
			row.request === "discover-companion" ||
			row.request === companion.request
		)
			row.pod = laterRejection.pod;
	}
	await assert.rejects(
		() => read(repeatedPod),
		/not bound to its receiver challenge/u,
	);
	const altered = (change) => {
		const clone = structuredClone(receiver200WithUnknownDirectory);
		const decision = clone.decisions.find(
			(row) => row.request === companion.request,
		);
		const operation = (domain) =>
			clone.operations.find(
				(row) => row.request === decision.request && row.domain === domain,
			);
		const boundary = (domain, timestamp) => {
			const field =
				domain === "workers" ? "workerReturnedAt" : domain + "StartedAt";
			decision.receiverTimeline[field] = timestamp;
			operation(domain)[domain === "workers" ? "finishedAt" : "startedAt"] =
				timestamp;
		};
		change({ clone, decision, operation, boundary });
		return clone;
	};
	for (const status of [200, 503]) {
		for (const domain of ["directory", "platform"])
			await assert.rejects(
				() =>
					read(
						altered(({ decision, boundary }) => {
							decision.status = status;
							if (status === 503) delete decision.gate;
							boundary(domain, "2026-12-15T12:20:24.900Z");
						}),
					),
				/ordinary gate phase order/u,
			);
		for (const state of ["rejected", "cancelled"])
			await assert.rejects(
				() =>
					read(
						altered(({ decision, operation }) => {
							decision.status = status;
							if (status === 503) delete decision.gate;
							operation("workers").state = state;
						}),
					),
				/ordinary gate phase order/u,
			);
	}
	for (const change of [
		({ clone, decision }) => {
			clone.submissions.find(
				(row) => row.request === decision.request,
			).receiverTimeline = decision.receiverTimeline;
			delete decision.receiverTimeline;
		},
		({ decision }) => {
			delete decision.receiverTimeline.directoryStartedAt;
		},
		({ operation }) => {
			operation("directory").startedAt = "2026-12-15T12:20:25.300Z";
		},
		({ boundary }) => {
			boundary("directory", "2026-12-15T12:20:25.000Z");
		},
		({ boundary }) => {
			boundary("workers", "2026-12-15T12:20:25Z");
		},
		({ boundary }) => {
			boundary("workers", "2026-12-15T12:20:25.000100002Z");
			boundary("directory", "2026-12-15T12:20:25.000100001Z");
		},
	])
		await assert.rejects(
			() => read(altered(change)),
			/ordinary gate phase order/u,
		);
	for (const change of [
		({ boundary }) => {
			boundary("directory", "2026-12-15T13:20:25.200+01:00");
		},
		({ boundary, operation }) => {
			boundary("directory", "2026-12-15T12:20:25.400901Z");
			operation("directory").finishedAt = "2026-12-15T12:20:25.400899Z";
		},
		({ decision, operation }) => {
			decision.receivedAt = "2026-12-15T12:20:22.000100002Z";
			operation("workers").startedAt = "2026-12-15T12:20:22.000100001Z";
		},
		({ decision, operation }) => {
			decision.finishedAt = "2026-12-15T12:20:26.200100001Z";
			operation("platform").finishedAt = "2026-12-15T12:20:26.200100002Z";
		},
	])
		await assert.rejects(() => read(altered(change)), /no terminal record/u);
	const precise = altered(({ clone, decision, operation, boundary }) => {
		decision.status = 503;
		delete decision.gate;
		boundary("workers", "2026-12-15T12:20:25.000100001Z");
		boundary("directory", "2026-12-15T12:20:25.000100002Z");
		operation("platform").finishedAt = "2026-12-15T12:20:25.900Z";
		clone.operations.reverse();
	});
	assert.equal((await read(precise)).originals.length, 3);
	const retry = altered(({ clone, decision }) => {
		const request = "redeem-wrong-pod";
		const pod = "other-receiver-pod";
		const sender = clone.submissions.find(
			(row) => row.request === decision.request,
		);
		clone.submissions.splice(clone.submissions.indexOf(sender), 0, {
			...sender,
			request,
			pod,
			sentAt: "2026-12-15T12:20:18.000Z",
		});
		clone.decisions.push({
			...decision,
			request,
			pod: "another-receiver-pod",
			status: 421,
			stage: "before-binding",
			receivedAt: "2026-12-15T12:20:18.100Z",
			finishedAt: "2026-12-15T12:20:18.200Z",
		});
	});
	await assert.rejects(
		() => read(retry),
		/not bound to its receiver challenge/u,
	);

	for (const changed of [
		(records) => {
			records.submissions[1].sentAt = "2026-12-15T07:47:59Z";
		},
		(records) => {
			records.submissions[0].purpose = records.decisions[0].purpose = "verify";
		},
		(records) => {
			records.decisions[0].expiresAt = records.decisions[1].receivedAt;
		},
		(records) => {
			records.decisions[1].finishedAt = "2026-12-16T06:15:00Z";
		},
		(records) => {
			const rejection = records.decisions.find(
				(decision) => decision.run === 49535013176 && decision.status === 403,
			);
			rejection.status = 503;
			rejection.stage = "workers";
			records.operations.push({
				id: "workers-last",
				request: rejection.request,
				domain: "workers",
				installation: snapshot.installationId,
				state: "rejected",
				startedAt: rejection.receivedAt,
				finishedAt: rejection.finishedAt,
			});
		},
		(records) => {
			records.operations.find(
				(operation) => operation.domain === "directory",
			).state = "rejected";
		},
		(records) => records.decisions.pop(),
		(records) => records.operations.pop(),
		(records) => {
			records.decisions.at(-1).status = 202;
		},
		(records) => {
			records.submissions[0].scopeId = 100;
		},
		(records) => {
			records.operations.at(-1).state = "running";
		},
	]) {
		const records = structuredClone(original);
		changed(records);
		await assert.rejects(() => read(records));
	}
});

const kubernetesFixture = "./tests/support/production-baseline-kubernetes.mjs";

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
			kubernetesFixture,
			"--input-type=module",
			"-e",
			`
			import { readFileSync } from "node:fs";
			import { join } from "node:path";
			import { baselineObject, reserveBaselineConfirmation } from "./deploy/ack/production-baseline-confirmation.ts";
			const root = process.env.BASELINE_TEST_APIS;
			const readObject = () => baselineObject(JSON.parse(readFileSync(join(root, "object.json"), "utf8")));
			try {
				const result = await reserveBaselineConfirmation({ env: process.env, job: Number(process.env.BASELINE_TEST_JOB || 42), snapshot: { baseline: readObject() },
					marker: "${digest}", recordRequest: (hash) => console.log(hash), readObject,
					readAudit: () => readFileSync(join(root, "audit.jsonl"), "utf8").trim().split("\\n").map(JSON.parse) });
				console.log(result.result.state);
			} catch (error) {
				if (error instanceof SyntaxError) throw error;
				console.log("refused");
			}`,
		];
		const child = spawn(process.execPath, processArgs, {
			stdio: ["ignore", "pipe", "inherit"],
			env: {
				...process.env,
				BASELINE_TEST_APIS: root,
				RUNNER_TEMP: root,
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
	const lines = (name) => {
		try {
			return readFileSync(join(root, name), "utf8").trim().split("\n");
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
			return [];
		}
	};
	const events = () => lines("audit.jsonl").map(JSON.parse);
	return { root, run, events, submissions: () => lines("patch-submissions") };
}

function checkObjectPublication(t) {
	const args = ["--import", kubernetesFixture, "--input-type=module", "-e"];
	const patch = `
		import https from "node:https";
		const url = new URL("https://kubernetes.default.svc/api/v1/namespaces/agent-infra-deployer/secrets/production-secret-baseline");
		const request = https.request(url, {
			method: "PATCH", headers: { authorization: "Bearer synthetic-federated-credential" },
		}, response => response.on("data", data => console.log(JSON.stringify([response.statusCode, JSON.parse(data)]))));
		await request.end(JSON.stringify([
			{ op: "test", path: "/metadata/uid", value: "${uid}" },
			{ op: "test", path: "/metadata/resourceVersion", value: "500" },
			{ op: "add", path: "/metadata/annotations/agent-infra.agora.io~1baseline-confirmation-5758", value: "${digest}" },
		]));
	`;
	// Split the real fixture's JSON write in the writer process only. The other
	// PATCH must finish reading while just the first byte is on disk.
	const splitWrite = `
		import fs from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		import { execFileSync } from "node:child_process";
		const write = fs.writeFileSync;
		fs.writeFileSync = (path, data, options) => {
			if (typeof data !== "string" || !data.startsWith("{") || !JSON.parse(data).metadata)
				return write(path, data, options);
			write(path, "{", options);
			if (process.env.INTERRUPT) process.exit(86);
			execFileSync(process.execPath, ${JSON.stringify([...args, patch])}, { stdio: "inherit" });
			fs.appendFileSync(path, data.slice(1));
		};
		syncBuiltinESMExports();
	`;
	const submit = (root, setup = "", interrupt = "") =>
		spawnSync(process.execPath, [...args, setup + patch], {
			env: { BASELINE_TEST_APIS: root, INTERRUPT: interrupt },
			encoding: "utf8",
		});
	const { root } = simulatedClaims(t);
	const read = (dir) =>
		JSON.parse(readFileSync(join(dir, "object.json"), "utf8"));
	const original = read(root);
	const updated = structuredClone(original);
	updated.metadata.resourceVersion = "501";
	updated.metadata.annotations[
		"agent-infra.agora.io/baseline-confirmation-5758"
	] = digest;
	const result = submit(root, splitWrite);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.stdout.trim().split("\n").map(JSON.parse), [
		[409, original],
		[200, updated],
	]);
	assert.deepEqual(read(root), updated);

	const interrupted = simulatedClaims(t);
	const stopped = submit(interrupted.root, splitWrite, "1");
	assert.equal(stopped.status, 86, stopped.stderr);
	assert.deepEqual(read(interrupted.root), original);
	assert.deepEqual(interrupted.events(), []);

	const corrupt = simulatedClaims(t);
	writeFileSync(join(corrupt.root, "object.json"), "{");
	const invalid = submit(corrupt.root);
	assert.equal(invalid.status, 1);
	assert.match(invalid.stderr, /SyntaxError/u);
	assert.deepEqual(corrupt.submissions(), ["PATCH"]);
	assert.deepEqual(corrupt.events(), []);
}

test("a same-job restart after an unaudited request timeout sends no second PATCH", async (t) => {
	const cluster = simulatedClaims(t);
	const first = await cluster.run({ BASELINE_TEST_UNAUDITED_TIMEOUT: "1" });
	assert.equal(first.at(-1), "refused");
	assert.equal(cluster.submissions().length, 1);
	assert.deepEqual(cluster.events(), []);
	const second = await cluster.run();
	assert.equal(second.at(-1), "refused");
	assert.equal(cluster.submissions().length, 1);
	assert.equal(
		cluster.events().filter((event) => event.responseStatus.code === 200)
			.length,
		0,
	);
	assert.equal(
		[first, second].filter((result) => result.includes("consumed")).length,
		0,
	);
});

test("two independent Apply contexts cannot both consume the frozen Kubernetes object", async (t) => {
	const { run, events, submissions } = simulatedClaims(t);
	const [first, second] = await Promise.all([
		run({ BASELINE_TEST_APPLY_RACE: "2", BASELINE_TEST_JOB: "43" }),
		run({ BASELINE_TEST_APPLY_RACE: "2", BASELINE_TEST_JOB: "44" }),
	]);
	assert.deepEqual([first.at(-1), second.at(-1)].sort(), [
		"consumed",
		"refused",
	]);
	assert.equal(
		events().filter((event) => event.responseStatus.code === 200).length,
		1,
	);
	assert.equal(submissions().length, 2);
	checkObjectPublication(t);
});

test("a lost successful response grants no write authority and is read back without another PATCH", async (t) => {
	const { run, events, submissions } = simulatedClaims(t);
	const [hash, outcome] = await run({ BASELINE_TEST_LOSE_RESPONSE: "1" });
	assert.equal(outcome, "refused");
	assert.equal(
		readBaselineConsumption(events(), baseline, digest, hash).state,
		"consumed",
	);
	assert.deepEqual(await run(), ["refused"]);
	assert.equal(submissions().length, 1);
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
