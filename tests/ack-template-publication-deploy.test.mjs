import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	publicationControlRequest,
	publicationPhaseRequest,
	publicationPlan,
	runPublicationPhase,
} from "../deploy/ack/template-publication-deploy.ts";

const hash = (c) => `sha256:${c.repeat(64)}`;
function values(changes = {}, publicationIds = {}) {
	const api = {};
	for (const templateId of ["codex", "pi", "claude", "opencode"]) {
		const imageDigest = hash(changes[templateId] ?? "a");
		api[`template-validation-${templateId}.json`] = Buffer.from(
			JSON.stringify({
				schemaVersion: 2,
				candidate: { templateId, imageDigest, configurationRevision: "v1" },
				adoption: { target: { installationId: "installation-1" } },
			}),
		).toString("base64");
	}
	return {
		configuration: { api },
		automaticTemplatePublication: {
			enabled: true,
			origin: "https://api.test",
			secretRef: { name: "publication", key: "publications.json" },
			publicationIds,
		},
	};
}

test("each changed catalog digest requires its own durable ID and an already enabled deployment", () => {
	assert.throws(
		() =>
			publicationPlan(
				values(),
				values({ pi: "b", codex: "c" }, { pi: "pi-1" }),
			),
		/codex/,
	);
	const old = values();
	delete old.automaticTemplatePublication;
	assert.throws(
		() => publicationPlan(old, values({ pi: "b" }, { pi: "pi-1" })),
		/stage/i,
	);
	assert.deepEqual(publicationPlan(old, values()), []);
	assert.deepEqual(publicationPlan({}, {}), []);
	assert.deepEqual(publicationPlan(null, values()), []);
});

test("formal deployments compare the official catalog even when both policies are off", () => {
	const images = Object.fromEntries(
		["codex", "claude", "pi", "opencode"].map((id) => [
			id,
			{ digest: hash("a") },
		]),
	);
	const legacy = {
		imageCaches: {
			images: Object.keys(images).map(
				(id) => `registry/team/agent-runtime-${id}@${hash("a")}`,
			),
		},
	};
	const release = {
		deploymentRelease: { manifests: { "templates-amd64": { images } } },
	};
	assert.deepEqual(publicationPlan(legacy, release), []);
	assert.deepEqual(publicationPlan(release, legacy, true), []);
	assert.deepEqual(publicationPlan(null, release), []);
	const changed = structuredClone(release);
	changed.deploymentRelease.manifests["templates-amd64"].images.pi.digest =
		hash("c");
	assert.throws(() => publicationPlan(release, changed), /pi/);
	assert.throws(() => publicationPlan(changed, legacy, true), /pi/);
	assert.throws(() => publicationPlan({}, release), /catalog/);
});

const previewNamespace = "agent-infra-preview-p1";
const publicationEntry = fileURLToPath(
	new URL("../deploy/ack/template-publication-deploy.ts", import.meta.url),
);
const chart = fileURLToPath(new URL("../deploy/ack/chart/", import.meta.url));

test("formal upgrades scope the empty publication plan to the unconfigured preview shown in the chart", async (t) => {
	const work = mkdtempSync(join(tmpdir(), "p1-publication-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const images = Object.fromEntries(
		["claude", "codex", "opencode", "pi"].map((id) => [
			id,
			{ digest: hash(id === "claude" ? "b" : "a") },
		]),
	);
	const current = {
		bootstrap: { databaseOnly: true },
		imageCaches: {
			images: Object.keys(images).map(
				(id) => `registry/team/agent-runtime-${id}@${hash("a")}`,
			),
		},
	};
	const target = {
		deploymentRelease: {
			source: { previewSlot: "p1" },
			manifests: { "templates-amd64": { images } },
		},
	};
	const previousFile = join(work, "previous.json");
	const targetFile = join(work, "target.json");
	const manifest = join(work, "rendered.yaml");
	const overlayFile = join(work, "overlay.json");
	function plan({
		previous = current,
		desired = target,
		namespace = previewNamespace,
		overlay = {},
		action = "deploy",
	} = {}) {
		writeFileSync(previousFile, JSON.stringify(previous));
		writeFileSync(targetFile, JSON.stringify(desired));
		writeFileSync(overlayFile, JSON.stringify(overlay));
		const args = [publicationEntry, previousFile, targetFile, action];
		if (action === "deploy") {
			writeFileSync(
				manifest,
				execFileSync("helm", [
					"template",
					"agent-infra",
					chart,
					"-n",
					namespace,
					"-f",
					overlayFile,
					"-f",
					targetFile,
				]),
			);
			args.push(manifest);
		}
		return spawnSync(process.execPath, args, { encoding: "utf8" });
	}
	function expectError(result, message) {
		assert.equal(result.status, 1, result.stderr);
		assert.equal(result.stdout, "");
		assert.match(result.stderr, message);
	}
	const stage =
		/stage publication transport on the previous catalog before switching claude/;

	await t.test("deployed bootstrap revision, with both policies off", () => {
		for (const previous of [
			current,
			{
				...current,
				automaticTemplatePublication: { enabled: false, publicationIds: {} },
			},
		]) {
			const result = plan({ previous });
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stdout.trim(), "[]");
		}
	});

	await t.test("p2 and p5 can upgrade only from their own render", () => {
		for (const slot of ["p2", "p5"]) {
			const desired = structuredClone(target);
			desired.deploymentRelease.source.previewSlot = slot;
			const result = plan({
				desired,
				namespace: "agent-infra-preview-" + slot,
			});
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stdout.trim(), "[]");
			expectError(plan({ desired }), stage);
		}
	});

	await t.test(
		"the protected source slot and its rendered namespace must agree",
		() => {
			expectError(plan({ namespace: "agent-infra" }), stage);
			expectError(plan({ namespace: "agent-infra-preview-p2" }), stage);
			expectError(
				plan({ overlay: { workloadNamespace: "agent-infra" } }),
				stage,
			);
			const desired = structuredClone(target);
			delete desired.deploymentRelease.source;
			expectError(plan({ desired }), stage);
		},
	);

	await t.test(
		"enabled or bound p1 policies use the existing publication checks",
		() => {
			const enabled = values().automaticTemplatePublication;
			const configuration = {
				enabled: true,
				api: {
					"configuration.mjs": Buffer.from("export {}").toString("base64"),
				},
				worker: {
					"configuration.mjs": Buffer.from("export {}").toString("base64"),
				},
			};
			const overlay = { automaticTemplatePublication: enabled, configuration };
			expectError(plan({ overlay }), stage);
			expectError(
				plan({
					previous: { ...current, automaticTemplatePublication: enabled },
					overlay,
				}),
				/fresh publication ID required for claude/,
			);
			for (const binding of [
				{ publicationIds: { claude: "claude-2" } },
				{ bootstrapPrepareIds: { claude: "claude-2" } },
				{ successorOf: { claude: "claude-1" } },
			]) {
				expectError(
					plan({
						previous: {
							...current,
							automaticTemplatePublication: { enabled: false, ...binding },
						},
					}),
					stage,
				);
			}
			const bound = { enabled: false, publicationIds: { claude: "claude-2" } };
			expectError(
				plan({ overlay: { automaticTemplatePublication: bound } }),
				stage,
			);
		},
	);

	await t.test(
		"rollback and invalid catalog or policy inputs remain blocked",
		() => {
			expectError(
				plan({ action: "rollback" }),
				/rollback of claude requires a new forward deployment/,
			);
			const desired = structuredClone(target);
			desired.deploymentRelease.manifests["templates-amd64"].images.pi.digest =
				"invalid";
			expectError(
				plan({ desired }),
				/cannot establish official catalog for pi/,
			);
			expectError(
				plan({ previous: { ...current, automaticTemplatePublication: null } }),
				stage,
			);
		},
	);
});

test("the first switch uses template IDs prepared on the old catalog", () => {
	const staged = values();
	staged.automaticTemplatePublication.bootstrapPrepareIds = { pi: "pi-1" };
	assert.deepEqual(publicationPlan(values(), staged), []);
	assert.equal(
		publicationPlan(staged, values({ pi: "b" }, { pi: "pi-1" }))[0]
			.publicationId,
		"pi-1",
	);
	assert.throws(
		() => publicationPlan(staged, values({ pi: "b" }, { pi: "other" })),
		/staged.*pi/,
	);
	assert.throws(
		() => publicationPlan(staged, values({ codex: "c" }, { codex: "codex-1" })),
		/staged.*codex/,
	);
});

test("a retry resumes original ID after switch and cannot substitute a new same-digest ID", () => {
	const next = values({ pi: "b" }, { pi: "pi-1" });
	const [change] = publicationPlan(values(), next);
	assert.equal(change.publicationId, "pi-1");
	assert.equal(change.imageDigest, hash("b"));
	assert.equal(change.change, true);
	assert.equal(publicationPlan(next, next)[0].change, false);
	assert.throws(
		() => publicationPlan(next, values({ pi: "b" }, { pi: "pi-2" })),
		/unchanged/i,
	);
	assert.throws(
		() => publicationPlan(next, values({ pi: "c" }, { pi: "pi-1" })),
		/fresh/i,
	);
});

test("retirement of an unchanged completed publication verifies durable completion before removing its ID", async () => {
	const selected = values({ pi: "b" }, { pi: "pi-1" });
	const plan = publicationPlan(selected, values({ pi: "b" }));
	assert.equal(plan.length, 1);
	assert.equal(plan[0].publicationId, "pi-1");
	for (const status of ["active", "blocked", "partial", "prepared"]) {
		await assert.rejects(
			runPublicationPhase("check", plan, async () => ({ status })),
			/must complete/,
		);
	}
	await assert.rejects(
		runPublicationPhase("check", plan, async () => {
			throw new Error("denied");
		}),
		/denied/,
	);
	await runPublicationPhase("check", plan, async () => ({
		status: "completed",
	}));
	await runPublicationPhase("activate", plan, () =>
		assert.fail("no write after retiring a completed binding"),
	);
});

test("expired status uses only the separately signed completion reader, and activation always uses the execution identity", async () => {
	const observed = [];
	const auth = {
		currentKey: (id) => `execution-${id}`,
		completedStatusReader: (id) => ({ material: `reader-${id}` }),
	};
	const transport = ({ currentKey }) => ({
		request: async (req) => {
			observed.push([
				req.method,
				await currentKey(),
				req.headers.get("x-platform-template-publication-completion"),
			]);
			return new Response();
		},
	});
	const expired = {
		publicationId: "pi-1",
		expiresAt: new Date(0).toISOString(),
	};
	const fresh = {
		...expired,
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
	};
	await publicationControlRequest(
		"status",
		expired,
		"https://api.test",
		auth,
		transport,
	);
	await publicationControlRequest(
		"prepared-status",
		expired,
		"https://api.test",
		auth,
		transport,
	);
	await publicationControlRequest(
		"status",
		fresh,
		"https://api.test",
		auth,
		transport,
	);
	await publicationControlRequest(
		"activate",
		expired,
		"https://api.test",
		auth,
		transport,
	);
	assert.deepEqual(observed, [
		["GET", "reader-pi-1", "1"],
		["GET", "execution-pi-1", null],
		["GET", "execution-pi-1", null],
		["POST", "execution-pi-1", null],
	]);
});

test("prepare checks all changed records and a bad read prevents any activation", async () => {
	const plan = publicationPlan(
		values(),
		values({ pi: "b", codex: "b" }, { pi: "pi-1", codex: "codex-1" }),
	);
	const seen = [];
	await assert.rejects(
		runPublicationPhase("check", plan, async (op, item) => {
			seen.push(op);
			return { status: item.templateId === "pi" ? "revoked" : "prepared" };
		}),
		/revoked/,
	);
	assert.deepEqual(seen, ["prepared-status", "prepared-status"]);
});

test("#5509 a deploy check reads each changed record first and refuses a record that is not prepared", async () => {
	const plan = publicationPlan(
		values(),
		values({ pi: "b", codex: "b" }, { pi: "pi-1", codex: "codex-1" }),
	);
	const seen = [];
	await assert.rejects(
		runPublicationPhase(
			"check",
			plan,
			async (op, item) => {
				seen.push(op);
				if (op === "binding") return { bound: true };
				return { status: item.templateId === "pi" ? "revoked" : "prepared" };
			},
			() => assert.fail("the deploy check never waits"),
			true,
		),
		/pi-1 is revoked; only an absent or prepared record can be published/,
	);
	// A readable record needs no binding the deploy could prepare.
	assert.deepEqual(seen, ["prepared-status", "prepared-status"]);
});

test("#5509 AC-1 one deploy checks the standing identity before Helm, then prepares and activates without an administrator", async () => {
	const plan = publicationPlan(values(), values({ pi: "b" }, { pi: "pi-1" }));
	const checks = [];
	const checked = await runPublicationPhase(
		"check",
		plan,
		async (op) => {
			checks.push(op);
			if (op === "binding") return { bound: true };
			throw new Error("no record before the deploy prepares it");
		},
		() => assert.fail("the deploy check never waits"),
		true,
	);
	assert.deepEqual(checked, []);
	assert.deepEqual(checks, ["prepared-status", "binding"]);
	const waits = [];
	const commands = [];
	let prepares = 0;
	const activated = await runPublicationPhase(
		"activate",
		plan,
		async (op) => {
			commands.push(op);
			if (op === "status") throw new Error("no record yet");
			if (op === "prepare") {
				if (++prepares < 3) throw new Error("API not ready yet");
				return { publicationId: "pi-1", status: "prepared" };
			}
			assert.equal(op, "activate");
			return { publicationId: "pi-1", status: "active" };
		},
		async (ms) => waits.push(ms),
		true,
	);
	assert.deepEqual(waits, [10_000, 10_000]);
	assert.deepEqual(commands, [
		"status",
		"prepare",
		"status",
		"prepare",
		"status",
		"prepare",
		"activate",
	]);
	assert.deepEqual(
		activated.map((result) => result.status),
		["active"],
	);
});

test("#5509 a rerun of the same version continues the deployed ID's absent or prepared record", async () => {
	const next = values({ pi: "b" }, { pi: "pi-1" });
	const plan = publicationPlan(next, next);
	assert.equal(plan[0].change, false);
	// The check reads the record first and needs the binding only when it is absent.
	const checks = [];
	await runPublicationPhase(
		"check",
		plan,
		async (op) => {
			checks.push(op);
			if (op === "status") throw new Error("absent");
			return { bound: true };
		},
		undefined,
		true,
	);
	assert.deepEqual(checks, ["status", "binding"]);
	const started = [];
	assert.deepEqual(
		await runPublicationPhase(
			"check",
			plan,
			async (op) => {
				started.push(op);
				return { publicationId: "pi-1", status: "completed" };
			},
			undefined,
			true,
		),
		[{ publicationId: "pi-1", status: "completed" }],
	);
	assert.deepEqual(started, ["status"]);
	const commands = [];
	const [result] = await runPublicationPhase(
		"activate",
		plan,
		async (op) => {
			commands.push(op);
			return op === "activate"
				? { publicationId: "pi-1", status: "active" }
				: { publicationId: "pi-1", status: "prepared" };
		},
		undefined,
		true,
	);
	assert.equal(result.status, "active");
	assert.deepEqual(commands, ["status", "activate"]);
	// Without the deploy's authorization a prepared unchanged record is never activated.
	await assert.rejects(
		runPublicationPhase("activate", plan, async () => ({
			status: "prepared",
		})),
		/resume the same publication/,
	);
});

test("#5509 AC-3 no Helm write without the standing identity and no activation without a confirmed preparation", async () => {
	const plan = publicationPlan(values(), values({ pi: "b" }, { pi: "pi-1" }));
	// No derivable, current binding stops before Helm with the fixed code and no wait.
	const reads = [];
	await assert.rejects(
		runPublicationPhase(
			"check",
			plan,
			async (op) => {
				reads.push(op);
				throw new Error("mounted publication does not match Helm target");
			},
			() => assert.fail("the deploy check never waits"),
			true,
		),
		/^Error: PRODUCTION_PUBLICATION_AUTHORITY_UNAVAILABLE$/u,
	);
	assert.deepEqual(reads, ["prepared-status", "binding"]);
	// A preparation the API keeps refusing stops after 5 minutes without any activation.
	let waits = 0;
	let clock = 0;
	const commands = [];
	await assert.rejects(
		runPublicationPhase(
			"activate",
			plan,
			async (op) => {
				commands.push(op);
				throw new Error("protected API refused the operation");
			},
			async (ms) => {
				waits++;
				clock += ms;
			},
			true,
			() => clock,
		),
		/^Error: PRODUCTION_PUBLICATION_PREPARE_UNCONFIRMED$/u,
	);
	assert.equal(waits, 30);
	assert.equal(clock, 300_000);
	assert.ok(!commands.includes("activate"));
	// A refused activation is not retried, with this or another key.
	let activations = 0;
	await assert.rejects(
		runPublicationPhase(
			"activate",
			plan,
			async (op) => {
				if (op === "activate") {
					activations++;
					throw new Error("protected API refused the operation");
				}
				return { publicationId: "pi-1", status: "prepared" };
			},
			() => assert.fail("a refused activation is not retried"),
			true,
		),
		/resume the same publication/,
	);
	assert.equal(activations, 1);
	// A record the API no longer accepts is not prepared again.
	await assert.rejects(
		runPublicationPhase(
			"activate",
			plan,
			async () => ({ publicationId: "pi-1", status: "revoked" }),
			() => assert.fail("a revoked record is final"),
			true,
		),
		/pi-1 is revoked/,
	);
});

test("#5509 slow requests use up the 5-minute preparation budget and a late preparation is not activated", async () => {
	const plan = publicationPlan(values(), values({ pi: "b" }, { pi: "pi-1" }));
	let clock = 0;
	const calls = [];
	const waits = [];
	await assert.rejects(
		runPublicationPhase(
			"activate",
			plan,
			async (op, _item, _cursor, signal) => {
				assert.ok(signal instanceof AbortSignal);
				calls.push([op, clock]);
				// Each request takes its full 30-second timeout.
				clock += 30_000;
				if (op === "status") throw new Error("no record yet");
				if (op === "prepare" && clock > 300_000)
					return { publicationId: "pi-1", status: "prepared" };
				throw new Error("API not ready yet");
			},
			async (ms) => {
				waits.push(ms);
				clock += ms;
			},
			true,
			() => clock,
		),
		/^Error: PRODUCTION_PUBLICATION_PREPARE_UNCONFIRMED$/u,
	);
	// Requests and waits share one deadline: five rounds, not 30 waits on top of the request time.
	assert.deepEqual(waits, [10_000, 10_000, 10_000, 10_000]);
	assert.equal(calls.filter(([op]) => op === "prepare").length, 5);
	assert.ok(calls.every(([op]) => op !== "activate"));
	assert.ok(calls.every(([, at]) => at < 300_000 + 30_000));
});

test("#5509 AC-1 a per-ID row is reused only with its prepared record and otherwise stops before Helm", async () => {
	const plan = publicationPlan(values(), values({ pi: "b" }, { pi: "pi-1" }));
	const explicit = {
		schemaVersion: 1,
		publicationId: "pi-1",
		deploymentRef: "installation-1",
		catalogRevision: "v1",
		templateId: "pi",
		targetImageDigest: hash("b"),
		validationRef: "validation-1",
		servicePrincipalRef: "row-publisher",
		authorizationRevision: "row-1",
		expiresAt: "2099-01-01T00:00:00.000Z",
		expectedPreviousPublicationId: null,
		operatorIds: ["operator-1"],
	};
	let record;
	const sent = [];
	const request = publicationPhaseRequest({
		config: {
			loadBinding: async () => explicit,
			serviceAuthentication: { currentKey: async () => "row-key-fixture" },
		},
		createTransport: () => ({
			request: async (request) => {
				sent.push(new URL(request.url).pathname.split("/").at(-1));
				if (!record) return new Response(null, { status: 503 });
				const status = request.method === "GET" ? record : "active";
				return Response.json(
					{ publicationId: "pi-1", status, counts: {} },
					{ status: request.method === "GET" ? 200 : 202 },
				);
			},
		}),
		parseStatus: (value) => value,
		deployment: {
			run: "47900000001",
			attempt: "1",
			approval: "skipped",
			version: "v0.1.26",
		},
	});
	const never = () => assert.fail("the deploy check never waits");
	// The row binds the target, but without its prepared record this deploy cannot prepare it.
	await assert.rejects(
		runPublicationPhase("check", plan, request, never, true),
		/^Error: PRODUCTION_PUBLICATION_AUTHORITY_UNAVAILABLE$/u,
	);
	assert.deepEqual(sent, ["status-automatic"]);
	// A record its administrator already prepared is reused under the same ID and activated.
	record = "prepared";
	sent.length = 0;
	assert.deepEqual(
		await runPublicationPhase("check", plan, request, never, true),
		[{ publicationId: "pi-1", status: "prepared", counts: {} }],
	);
	const [activated] = await runPublicationPhase(
		"activate",
		plan,
		request,
		never,
		true,
	);
	assert.equal(activated.status, "active");
	assert.deepEqual(sent, [
		"status-automatic",
		"status-automatic",
		"activate-automatic",
	]);
});

test("#5509 AC-3 AC-4 a derived binding is checked without transport and prepared with the run facts only", async () => {
	const [item] = publicationPlan(values(), values({ pi: "b" }, { pi: "pi-1" }));
	const key = "signing-key-material-fixture";
	const derived = {
		schemaVersion: 1,
		publicationId: "pi-1",
		deploymentRef: "installation-1",
		catalogRevision: "v1",
		templateId: "pi",
		targetImageDigest: hash("b"),
		servicePrincipalRef: "deployment-publisher",
		authorizationRevision: "deployment-1",
		expiresAt: "2099-01-01T00:00:00.000Z",
		authority: "deployment",
	};
	const explicit = {
		...derived,
		authority: undefined,
		validationRef: "validation-1",
		expectedPreviousPublicationId: "pi-0",
		operatorIds: ["operator-1"],
	};
	delete explicit.authority;
	const deployment = {
		run: "47900000001",
		attempt: "1",
		approval: "skipped",
		version: "v0.1.26",
	};
	const sent = [];
	const phase = (binding, options = {}) =>
		publicationPhaseRequest({
			config: {
				loadBinding: async () => binding,
				serviceAuthentication: { currentKey: async () => key },
			},
			createTransport: ({ currentKey }) => ({
				request: async (request) => {
					assert.equal(await currentKey(), key);
					sent.push([
						request.method,
						new URL(request.url).pathname,
						await request.text(),
					]);
					return Response.json(
						{ publicationId: "pi-1", status: "prepared", counts: {} },
						{ status: 202 },
					);
				},
			}),
			parseStatus: (value) => value,
			...options,
		});
	const offline = (binding) =>
		publicationPhaseRequest({
			config: {
				loadBinding: async () => binding,
				serviceAuthentication: {
					currentKey: async () => assert.fail(`no key read: ${key}`),
				},
			},
			publicationFetch: async () => assert.fail("no network for a binding"),
			createTransport: () => assert.fail("no transport for a binding"),
			parseStatus: (value) => value,
		})("binding", item);
	await assert.rejects(
		offline({ ...derived, expiresAt: "2000-01-01T00:00:00.000Z" }),
		/mounted publication authorization expired/,
	);
	await assert.rejects(
		offline({ ...derived, targetImageDigest: hash("c") }),
		/does not match Helm target/,
	);
	// A per-ID row cannot be prepared by the deploy, so it does not pass as a binding to prepare.
	await assert.rejects(offline(explicit), /not derived by the deployment/);
	const bound = await offline(derived);
	assert.deepEqual(bound, { bound: true });
	assert.ok(!JSON.stringify(bound).includes(key));
	// The API fixes a derived binding's validation and predecessor; the plan's do not apply.
	const prepared = await phase(derived, { deployment })("prepare", {
		...item,
		validationRef: "other-validation",
	});
	assert.deepEqual(prepared, {
		publicationId: "pi-1",
		status: "prepared",
		counts: {},
	});
	assert.deepEqual(sent, [
		[
			"POST",
			"/internal/ops/standard-template-releases/pi-1/prepare-automatic",
			JSON.stringify({ schemaVersion: 1, deployment }),
		],
	]);
	assert.ok(!JSON.stringify(sent).includes(key));
	// The preparation deadline also ends the request.
	let aborted;
	await publicationPhaseRequest({
		config: {
			loadBinding: async () => derived,
			serviceAuthentication: { currentKey: async () => key },
		},
		createTransport: () => ({
			request: async (request) => {
				aborted = request.signal.aborted;
				return Response.json(
					{ publicationId: "pi-1", status: "prepared", counts: {} },
					{ status: 202 },
				);
			},
		}),
		parseStatus: (value) => value,
		deployment,
	})("prepare", item, undefined, AbortSignal.abort());
	assert.equal(aborted, true);
	// Only the deploy executor prepares, and only a deployment-derived binding.
	await assert.rejects(
		phase(derived)("prepare", item),
		/only the deploy executor/,
	);
	await assert.rejects(
		phase(explicit, { deployment })("prepare", item),
		/only the deploy executor/,
	);
	await assert.rejects(
		phase(explicit, { deployment })("status", {
			...item,
			validationRef: "other-validation",
		}),
		/does not match Helm target/,
	);
	assert.equal(sent.length, 1);
});

test("waits for Worker adoption on the original ID before activating every changed template", async () => {
	const plan = publicationPlan(
		values(),
		values({ pi: "b", codex: "b" }, { pi: "pi-1", codex: "codex-1" }),
	);
	const attempts = [];
	const waits = [];
	const request = async (command, item) => {
		if (command === "status") return { status: "prepared" };
		assert.equal(command, "activate");
		attempts.push(item.publicationId);
		if (attempts.length === 1) return { waitingForWorker: true };
		return { status: "active" };
	};
	const results = await runPublicationPhase(
		"activate",
		plan,
		request,
		async (ms) => waits.push(ms),
	);
	assert.deepEqual(waits, [5000]);
	assert.deepEqual(attempts, ["codex-1", "codex-1", "pi-1"]);
	assert.deepEqual(
		results.map((result) => result.status),
		["active", "active"],
	);
});

test("does not activate unchanged publication bindings during a configuration-only upgrade", async () => {
	const selected = values(
		{},
		{
			pi: "pi-1",
			codex: "codex-1",
			claude: "claude-1",
			opencode: "opencode-1",
		},
	);
	const plan = publicationPlan(selected, selected);
	const commands = [];
	const results = await runPublicationPhase(
		"activate",
		plan,
		async (command) => {
			commands.push(command);
			return { status: "partial" };
		},
	);
	assert.deepEqual(commands, ["status", "status", "status", "status"]);
	assert.deepEqual(
		results.map((result) => result.status),
		["partial", "partial", "partial", "partial"],
	);
	for (const status of ["prepared", "revoked"]) {
		await assert.rejects(
			runPublicationPhase("activate", plan, async () => ({ status })),
			new RegExp(`is ${status}`),
		);
	}
});

test("worker adoption wait is bounded and an unknown activation never resubmits a prepared record", async () => {
	const plan = publicationPlan(values(), values({ pi: "b" }, { pi: "pi-1" }));
	let pauses = 0;
	await assert.rejects(
		runPublicationPhase(
			"activate",
			plan,
			async (command) =>
				command === "status"
					? { status: "prepared" }
					: { waitingForWorker: true },
			async () => {
				pauses++;
			},
		),
		/worker.*pi-1|pi-1.*worker/i,
	);
	assert.equal(pauses, 24);
	let writes = 0;
	await assert.rejects(
		runPublicationPhase(
			"activate",
			plan,
			async (command) => {
				if (command === "status") return { status: "prepared" };
				writes++;
				throw new Error("unknown outcome");
			},
			() => assert.fail("unknown response must be reconciled"),
		),
		/prepared/,
	);
	assert.equal(writes, 1);
});

test("lost activation response reads the same publication; replay of an active or completed ID does not re-activate", async () => {
	const plan = publicationPlan(values(), values({ pi: "b" }, { pi: "pi-1" }));
	let status = "prepared";
	const commands = [];
	const request = async (command, item) => {
		commands.push([command, item.publicationId]);
		if (command === "activate") {
			status = "active";
			throw new Error("response lost");
		}
		return { status };
	};
	await runPublicationPhase("activate", plan, request);
	await runPublicationPhase("activate", plan, request);
	assert.deepEqual(
		commands,
		["status", "activate", "status", "status"].map((op) => [op, "pi-1"]),
	);
});

function successorValues() {
	const previous = values({ pi: "b" }, { pi: "pi-1" });
	previous.deploymentRelease = {
		version: "v0.1.13",
		manifests: {
			"templates-amd64": {
				images: Object.fromEntries(
					["claude", "codex", "opencode", "pi"].map((id) => [
						id,
						{ digest: hash(id === "pi" ? "b" : "a") },
					]),
				),
			},
		},
	};
	const next = structuredClone(previous);
	next.automaticTemplatePublication.publicationIds.pi = "pi-2";
	next.automaticTemplatePublication.successorOf = { pi: "pi-1" };
	return [previous, next];
}

test("the same-digest successor records the predecessor across deploy and resume", () => {
	const [previous, next] = successorValues();
	const [planned] = publicationPlan(previous, next);
	assert.equal(planned.change, false);
	assert.equal(planned.publicationId, "pi-2");
	assert.equal(planned.expectedPreviousPublicationId, "pi-1");
	assert.equal(
		publicationPlan(next, next)[0].expectedPreviousPublicationId,
		"pi-1",
	);
});

test("same-target successor plans are linked, version-bound and forward only", () => {
	const [previous, next] = successorValues();
	for (const mutate of [
		(v) => {
			delete v.automaticTemplatePublication.successorOf;
		},
		(v) => {
			v.automaticTemplatePublication.successorOf.pi = "other-old";
		},
		(v) => {
			v.automaticTemplatePublication.successorOf.pi = "pi-2";
		},
		(v) => {
			v.automaticTemplatePublication.successorOf.codex = "pi-1";
		},
		(v) => {
			v.deploymentRelease.version = "v0.1.14";
		},
		(v) => {
			v.automaticTemplatePublication.enabled = false;
		},
		(v) => {
			v.automaticTemplatePublication.origin = "https://other.test";
		},
		(v) => {
			v.automaticTemplatePublication.secretRef.name = "other";
		},
		(v) => {
			v.configuration.api["template-validation-pi.json"] = Buffer.from(
				JSON.stringify({
					schemaVersion: 2,
					candidate: {
						templateId: "pi",
						imageDigest: hash("b"),
						configurationRevision: "v2",
					},
					adoption: { target: { installationId: "installation-1" } },
				}),
			).toString("base64");
		},
		(v) => {
			v.deploymentRelease.manifests["templates-amd64"].images.pi.digest =
				hash("c");
		},
	]) {
		const changed = structuredClone(next);
		mutate(changed);
		assert.throws(() => publicationPlan(previous, changed));
	}
	assert.throws(
		() => publicationPlan(previous, next, true),
		/invalid same-target successor/,
	);
	assert.throws(() => publicationPlan(next, previous, true), /unchanged/);
	const secondSuccessor = structuredClone(next);
	secondSuccessor.automaticTemplatePublication.publicationIds.pi = "pi-3";
	secondSuccessor.automaticTemplatePublication.successorOf.pi = "pi-2";
	assert.throws(
		() => publicationPlan(next, secondSuccessor),
		/invalid same-target successor/,
	);
	const unlinked = structuredClone(next);
	delete unlinked.automaticTemplatePublication.successorOf;
	assert.throws(
		() => publicationPlan(next, unlinked),
		/cannot change the predecessor/,
	);
});

const sortedTargets = Array.from({ length: 257 }, (_, i) => ({
	batchRef: "batch-test",
	attempt: 1,
	targetRef: `target-${i.toString(16).padStart(64, "0")}`,
	agentId: `agent-${i}`,
	status: "rejected",
	configurationRevision: null,
	errorCode: "not_admitted",
}));
const rejectedCounts = { pending: 0, unknown: 0, applied: 0, rejected: 257 };
const originalStatus = (targets, nextCursor = null) => ({
	schemaVersion: 1,
	publicationId: "pi-1",
	status: "partial",
	counts: rejectedCounts,
	targets,
	nextCursor,
});
const firstPage = originalStatus(
	sortedTargets.slice(0, 256),
	sortedTargets[255].targetRef,
);
const lastPage = originalStatus(sortedTargets.slice(256));
const newStatus = (status) => ({
	schemaVersion: 1,
	publicationId: "pi-2",
	status,
	counts: { pending: 0, unknown: 0, applied: 0, rejected: 0 },
	targets: [],
	nextCursor: null,
});
const endpoint = "/internal/ops/standard-template-releases/";
const originalBinding = {
	schemaVersion: 1,
	publicationId: "pi-1",
	deploymentRef: "installation-1",
	catalogRevision: "v1",
	templateId: "pi",
	targetImageDigest: hash("b"),
	validationRef: "validation-1",
	servicePrincipalRef: "principal-1",
	authorizationRevision: "auth-1",
	expiresAt: "2099-01-01T00:00:00.000Z",
	expectedPreviousPublicationId: null,
	operatorIds: ["operator-1", "operator-2"],
};
const successorBinding = {
	...originalBinding,
	publicationId: "pi-2",
	expectedPreviousPublicationId: "pi-1",
};

function protectedPhase(
	respond,
	bindings = [originalBinding, successorBinding],
) {
	const calls = [];
	const request = publicationPhaseRequest({
		config: {
			loadBinding: async (id) => {
				const binding = bindings.find(
					(candidate) => candidate.publicationId === id,
				);
				assert.ok(binding);
				return binding;
			},
			serviceAuthentication: { currentKey: async (id) => id },
		},
		createTransport: ({ currentKey }) => ({
			request: async (request) => {
				const url = new URL(request.url);
				const key = await currentKey();
				calls.push([
					request.method,
					key,
					url.pathname,
					url.search,
					await request.text(),
				]);
				return respond(request.method, key, url.searchParams.get("cursor"));
			},
		}),
		parseStatus: (value) => value,
	});
	return { request, calls };
}

test("check and resume page through the original signed status before selecting the prepared successor", async () => {
	const [previous, next] = successorValues();
	const plan = publicationPlan(previous, next);
	const state = { status: "prepared" };
	const { request, calls } = protectedPhase((method, key, cursor) => {
		if (key === "pi-1") return Response.json(cursor ? lastPage : firstPage);
		if (method === "POST") {
			state.status = "active";
			throw new Error("lost original activation response");
		}
		return Response.json(newStatus(state.status));
	});
	await runPublicationPhase("check", plan, request);
	const resume = publicationPlan(next, next);
	const [result] = await runPublicationPhase("activate", resume, request);
	assert.deepEqual(result, {
		publicationId: "pi-2",
		status: "active",
		counts: newStatus("active").counts,
	});
	await runPublicationPhase("activate", resume, request);
	const readNew = ["GET", "pi-2", `${endpoint}pi-2/status-automatic`, "", ""];
	const readOriginal = [
		"GET",
		"pi-1",
		`${endpoint}pi-1/status-automatic`,
		"",
		"",
	];
	const readNext = [
		"GET",
		"pi-1",
		`${endpoint}pi-1/status-automatic`,
		`?cursor=${firstPage.nextCursor}`,
		"",
	];
	assert.deepEqual(calls, [
		readNew,
		readOriginal,
		readNext,
		readNew,
		readOriginal,
		readNext,
		[
			"POST",
			"pi-2",
			`${endpoint}pi-2/activate-automatic`,
			"",
			'{"schemaVersion":1}',
		],
		readNew,
		readNew,
	]);
});

test("check requires a prepared successor and signed proof of every definitely rejected target", async () => {
	const plan = publicationPlan(...successorValues());
	const withCounts = (changes) => ({
		...firstPage,
		counts: { ...rejectedCounts, ...changes },
	});
	const badTarget = (changes) => ({
		...lastPage,
		targets: [{ ...lastPage.targets[0], ...changes }],
	});
	const unacceptable = [
		["not prepared", firstPage, lastPage, "active", /must be prepared/],
		["incomplete discovery", { ...firstPage, status: "active" }, lastPage],
		["not current", { ...firstPage, status: "superseded" }, lastPage],
		["unknown", withCounts({ unknown: 1 }), lastPage],
		["applied", withCounts({ applied: 1 }), lastPage],
		["pending", withCounts({ pending: 1 }), lastPage],
		["no rejections", withCounts({ rejected: 0 }), lastPage],
		[
			"not exact ID",
			{ ...firstPage, publicationId: "other" },
			lastPage,
			"prepared",
			/unexpected publication status/,
		],
		[
			"counts changed",
			firstPage,
			{ ...lastPage, counts: { ...rejectedCounts, rejected: 258 } },
		],
		[
			"historical committed configuration",
			firstPage,
			badTarget({ configurationRevision: 2 }),
		],
		["historical unknown", firstPage, badTarget({ status: "unknown" })],
		[
			"wrong cause",
			firstPage,
			badTarget({ errorCode: "idempotency_conflict" }),
		],
		[
			"duplicate agent",
			firstPage,
			badTarget({ agentId: sortedTargets[0].agentId }),
		],
		[
			"non-advancing target cursor",
			firstPage,
			badTarget({ targetRef: firstPage.nextCursor }),
		],
		[
			"cursor skips rows",
			{ ...firstPage, nextCursor: sortedTargets[256].targetRef },
			lastPage,
		],
		[
			"short nonterminal page",
			{ ...firstPage, targets: firstPage.targets.slice(1) },
			lastPage,
		],
		["missing terminal page", firstPage, { ...lastPage, targets: [] }],
		["truncated terminal page", { ...firstPage, nextCursor: null }, lastPage],
		["failed page", firstPage, null, "prepared", /protected API refused/],
	];
	for (const [
		name,
		first,
		last,
		newState = "prepared",
		error = /lacks complete pre-commit/,
	] of unacceptable) {
		const { request, calls } = protectedPhase((_method, key, cursor) => {
			if (key === "pi-2") return Response.json(newStatus(newState));
			const page = cursor ? last : first;
			return page ? Response.json(page) : new Response(null, { status: 503 });
		});
		await assert.rejects(
			runPublicationPhase("check", plan, request),
			error,
			name,
		);
		assert.ok(
			calls.every(([method]) => method === "GET"),
			name,
		);
	}
});

test("a different mounted predecessor, scope, validation, operator list or deadline denies the successor", async () => {
	const plan = publicationPlan(...successorValues());
	for (const mutation of [
		{ deploymentRef: "other" },
		{ catalogRevision: "other" },
		{ templateId: "codex" },
		{ targetImageDigest: hash("a") },
		{ validationRef: "other" },
		{ servicePrincipalRef: "other" },
		{ authorizationRevision: "other" },
		{ operatorIds: ["operator-1"] },
		{ expiresAt: "2099-01-02T00:00:00.000Z" },
		{ expectedPreviousPublicationId: "other" },
	]) {
		const { request, calls } = protectedPhase(
			() => Response.json(newStatus("prepared")),
			[originalBinding, { ...successorBinding, ...mutation }],
		);
		await assert.rejects(
			runPublicationPhase("check", plan, request),
			/mounted/,
		);
		assert.ok(
			calls.every(([method, key]) => method === "GET" && key === "pi-2"),
		);
	}
	const deadline = { expiresAt: "2000-01-01T00:00:00.000Z" };
	const { request, calls } = protectedPhase(
		() => Response.json(newStatus("prepared")),
		[
			{ ...originalBinding, ...deadline },
			{ ...successorBinding, ...deadline },
		],
	);
	await assert.rejects(runPublicationPhase("check", plan, request), /mounted/);
	assert.deepEqual(
		calls.map(([_method, key]) => key),
		["pi-2"],
	);
});

test("rereads every predecessor page before retrying after Worker readiness", async () => {
	const plan = publicationPlan(...successorValues());
	let posts = 0;
	const { request, calls } = protectedPhase((method, key, cursor) => {
		if (key === "pi-1") return Response.json(cursor ? lastPage : firstPage);
		if (method === "GET") return Response.json(newStatus("prepared"));
		if (++posts === 1)
			return new Response(null, {
				status: 409,
				headers: { "retry-after": "5" },
			});
		return Response.json(newStatus("active"), { status: 202 });
	});
	await runPublicationPhase("activate", plan, request, async () => {});
	assert.deepEqual(
		calls.map(([method, key]) => [method, key]),
		[
			["GET", "pi-2"],
			["GET", "pi-1"],
			["GET", "pi-1"],
			["POST", "pi-2"],
			["GET", "pi-2"],
			["GET", "pi-1"],
			["GET", "pi-1"],
			["POST", "pi-2"],
		],
	);
});

test("a revoked predecessor, unknown target or changed later page blocks a new POST after waiting or resuming", async () => {
	const [previous, next] = successorValues();
	const transitions = [
		[
			"revoked",
			() => new Response(null, { status: 403 }),
			/protected API refused/,
		],
		[
			"unknown",
			() =>
				Response.json({
					...firstPage,
					counts: { ...rejectedCounts, unknown: 1 },
				}),
			/pre-commit/,
		],
		[
			"changed target on the last page",
			(cursor) =>
				Response.json(
					cursor
						? {
								...lastPage,
								targets: [
									{ ...lastPage.targets[0], errorCode: "stale_revision" },
								],
							}
						: firstPage,
				),
			/pre-commit/,
		],
	];
	for (const [name, changedResponse, expected] of transitions) {
		for (const attempt of ["worker wait", "unknown response"]) {
			let posts = 0;
			let changed = false;
			const { request } = protectedPhase((method, key, cursor) => {
				if (key === "pi-1")
					return changed
						? changedResponse(cursor)
						: Response.json(cursor ? lastPage : firstPage);
				if (method === "GET") return Response.json(newStatus("prepared"));
				posts++;
				if (attempt === "worker wait") {
					return new Response(null, {
						status: 409,
						headers: { "retry-after": "5" },
					});
				}
				throw new Error("lost response");
			});
			const plan = publicationPlan(previous, next);
			const resume = publicationPlan(next, next);
			if (attempt === "unknown response") {
				await assert.rejects(
					runPublicationPhase("activate", plan, request),
					/resume the same publication/,
				);
				changed = true;
				await assert.rejects(
					runPublicationPhase("activate", resume, request),
					expected,
					name,
				);
			} else {
				await assert.rejects(
					runPublicationPhase("activate", plan, request, async () => {
						changed = true;
						// Bound the red test if the second POST escapes the proof.
						assert.equal(posts, 1, name);
					}),
					expected,
					name,
				);
			}
			assert.equal(posts, 1, name);
		}
	}
});
