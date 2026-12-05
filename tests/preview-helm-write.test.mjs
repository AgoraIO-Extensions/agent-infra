import assert from "node:assert/strict";
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { applyPreviewHelm } from "../deploy/ack/preview-helm-write.ts";
import { updateSlot } from "../deploy/ack/preview-slot-writer.ts";
import { main as previewStatus } from "../deploy/ack/preview-status.ts";
import { measurePreparedPreviewJobs } from "../deploy/ack/preview-template-preflight.ts";

function fixture(
	t,
	id,
	failure = "",
	site = undefined,
	priorFixture = undefined,
) {
	const work = mkdtempSync(join(tmpdir(), "preview-helm-write-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const namespace = "agent-infra-preview-" + id;
	const slot = { laneRoot: work, id, kubeconfig: join(work, "kubeconfig") };
	const sourceSha = "f".repeat(40);
	const uid = "test-uid";
	const phase = [];
	const file = (name, value) => {
		const out = join(work, name);
		mkdirSync(dirname(out), { recursive: true });
		writeFileSync(out, JSON.stringify(value), { mode: 0o600 });
		return out;
	};
	file(`environments/${id}/lane.json`, {
		namespace,
		release: "agent-infra",
		environment: id,
		cluster: { kubeSystemUid: "test-cluster" },
		productionHosts: ["prod.example.test"],
		images: { pullSecret: "slot-pull" },
	});
	const repository = "AgoraIO-Extensions/agent-infra";
	const branch = "topic/helm-fence";
	const run = { runId: "42", attempt: "1" };
	const provenance = {
		...(id === "p1" ? {} : { slot: id }),
		branch,
		sourceSha,
		...run,
	};
	const siteImage = `registry.example.test/preview/${id}/platform-api@sha256:${"d".repeat(64)}`;
	const executorSha = "e".repeat(40);
	const release = {
		source: { repository, branch, sha: sourceSha, previewSlot: id },
		manifests: {
			"templates-amd64": {
				images: Object.fromEntries(
					["claude", "codex", "opencode", "pi"].map((template) => [
						template,
						{ digest: `sha256:${"d".repeat(64)}` },
					]),
				),
			},
		},
	};
	const markerFile = file("marker.json", {});
	const namespaceFile = file("namespace.json", {});
	let markerVersion = 0;
	const saveMarker = (data) =>
		writeFileSync(
			markerFile,
			JSON.stringify({
				metadata: {
					name: "preview-slot-status",
					namespace,
					uid: "marker-uid",
					resourceVersion: String(++markerVersion),
				},
				data: Object.fromEntries(
					Object.entries({ ...data, slot: id, namespaceUid: uid }).map(
						([key, value]) => [key, Buffer.from(value).toString("base64")],
					),
				),
			}),
		);
	const prior = { ...provenance, runId: "41", sourceSha: "8".repeat(40) };
	const hadFixture = Boolean(priorFixture && priorFixture !== "omitted");
	let fixtureActive = hadFixture && priorFixture !== "revoked";
	saveMarker(
		priorFixture
			? {
					...prior,
					state: "deployed",
					revision: "2",
					...(hadFixture && {
						browserSite: JSON.stringify({ fixture: priorFixture }),
					}),
				}
			: { state: "initializing", freshDestroy: "true" },
	);
	const history = priorFixture ? [{ revision: 2, status: "deployed" }] : [];
	const readValues = (revision) =>
		JSON.stringify({
			...(revision === "1" ? { bootstrap: { databaseOnly: true } } : {}),
			previewSlot: priorFixture ? prior : provenance,
			...(priorFixture && {
				deploymentRelease: {
					...release,
					source: { ...release.source, sha: prior.sourceSha },
				},
			}),
		});
	const env = {
		...process.env,
		GITHUB_WORKSPACE: work,
		GITHUB_SHA: executorSha,
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/deploy-preview.yml@refs/heads/main`,
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_RUN_ID: run.runId,
		GITHUB_RUN_ATTEMPT: run.attempt,
		GITHUB_EVENT_PATH: file("event.json", {
			inputs: { slot: id, branch, source_sha: sourceSha },
		}),
		AGENT_INFRA_KUBECONFIG: slot.kubeconfig,
		AGENT_INFRA_CHART_DIR: work,
		AGENT_INFRA_RELEASE_FILE: file("release.json", release),
	};
	const state = (event) => phase.push(event);
	const io = {
		verifyPreviewPlatformAccess(target) {
			assert.deepEqual(target, { id, namespace, laneRoot: work });
			state("platform access");
		},
		renderPreviewChart({
			slot: target,
			options,
			provenance: observed,
			ingressClassName,
			skillHubEnabled,
			postgresInitializationSecret,
			browserSite,
			browserSiteRevision,
		}) {
			assert.deepEqual(target, slot);
			assert.deepEqual(observed, { previewSlot: provenance });
			assert.equal(options.expectedUid, uid);
			assert.equal(ingressClassName, "fixture-nginx");
			assert.equal(skillHubEnabled, true);
			assert.equal(postgresInitializationSecret, "fixture-postgres-init");
			state(options.pending ? "preflight render" : "deployment render");
			assert.deepEqual(browserSite, options.pending ? undefined : site);
			if (browserSiteRevision !== undefined)
				assert.equal(browserSiteRevision, 2);
			return {
				manifest: "",
				manifestPath: work + "/manifest",
				valuesArgs: ["-f", `values-${id}.yaml`],
				documents: [],
				values: { values: { deploymentRelease: release } },
			};
		},
		retireBrowserSite(targetNamespace, targetUid) {
			assert.equal(targetNamespace, namespace);
			assert.equal(targetUid, uid);
			state("retire browser site");
			fixtureActive = false;
		},
		installBrowserSite(target, _documents, revision, _kube, check) {
			assert.deepEqual(target, site);
			assert.equal(revision, 2);
			check();
			state("install browser site");
			fixtureActive = true;
		},
		verifyBrowserSiteAdmission(target, expectedUid) {
			assert.deepEqual(target, site);
			assert.equal(expectedUid, uid);
			state("site admission");
		},
		previewImagePullContext(target, receipt) {
			assert.deepEqual(target, slot);
			assert.deepEqual(receipt, release);
			return {
				reference(name) {
					assert.equal(name, "platform-api");
					return siteImage;
				},
			};
		},
		projectBrowserSite(target, installed) {
			assert.deepEqual(target, site);
			assert.deepEqual(installed, {
				namespaceUid: uid,
				executorSha,
				sourceSha,
				image: siteImage,
			});
			return site;
		},
		verifyPreviewBrowserSite(target, revision) {
			assert.deepEqual(target, site);
			assert.equal(revision, 2);
			state("verify browser site");
			if (failure === "verify browser site") throw Error(failure);
			return {
				binding: {
					slot: id,
					namespace,
					namespaceUid: uid,
					executorSha,
					sourceSha,
					revision,
					image: siteImage,
				},
				podUid: "fixture-pod",
				instance: "fixture-instance",
			};
		},
		async verifyRenderedPreviewRegistry(target) {
			assert.deepEqual(target, slot);
			state("registry admission");
		},
		async verifyPreviewPullImages(target, _release, config) {
			assert.deepEqual(target, slot);
			assert.equal(config.postgresImage, "fixture-postgres");
			state("digest verification");
		},
		runPreviewNetworkPolicy({ slot: target }) {
			assert.deepEqual(target, slot);
			state("network policy");
		},
		bootstrapPreviewRegistryPull(target) {
			assert.equal(target.namespace, namespace);
			state("pull secret");
		},
		measurePreviewTemplatePreflight({ slot: target }) {
			assert.deepEqual(target, slot);
			state("model evidence");
			return work + "/measured";
		},
		previewSingleAgentRelease(target) {
			assert.deepEqual(target, slot);
			return {
				prepare(first) {
					assert.equal(first, !priorFixture);
					state("prepare grant");
				},
				publish() {
					state("confirm grant");
				},
			};
		},
		previewClusterInventory(_, target) {
			assert.equal(target, namespace);
			return { objects: [] };
		},
		updateSlot(event, target, releaseName, opts, _, ...rest) {
			assert.equal(target, namespace);
			assert.equal(opts.AGENT_INFRA_PREVIEW_NAMESPACE_UID, uid);
			if (event !== "values") state(event);
			return updateSlot(
				event,
				target,
				releaseName,
				opts,
				(tool, args) => {
					if (tool === "gh" && priorFixture)
						return JSON.stringify({
							status: "completed",
							id: Number(prior.runId),
							run_attempt: Number(prior.attempt),
							repository: { full_name: repository },
							head_repository: { full_name: repository },
							path: ".github/workflows/deploy-preview.yml",
							event: "workflow_dispatch",
							head_branch: "main",
							conclusion: "success",
							display_title: `deploy-preview | ${id} | deploy`,
						});
					assert.deepEqual(args.slice(0, 2), ["--kubeconfig", slot.kubeconfig]);
					if (tool === "helm") {
						if (args.includes("history")) return JSON.stringify(history);
						if (args.includes("manifest") && priorFixture)
							return "original Platform manifest";
						assert.ok(args.includes("values"));
						return readValues(args[args.indexOf("--revision") + 1]);
					}
					assert.equal(tool, "kubectl");
					if (args.includes("namespace")) return kube(args.slice(2));
					if (args.includes("get")) return readFileSync(markerFile, "utf8");
					const patch = JSON.parse(
						readFileSync(args[args.indexOf("--patch-file") + 1], "utf8"),
					);
					assert.deepEqual(patch.metadata, {
						uid: "marker-uid",
						resourceVersion: String(markerVersion),
					});
					saveMarker(patch.stringData);
					return String(markerVersion);
				},
				...rest,
			);
		},
		runPreviewCertificate([event, selected, target]) {
			assert.deepEqual([event, selected, target], ["restore", id, namespace]);
			state("certificate");
		},
		deployedPreviewRevision(target) {
			assert.deepEqual(target, slot);
			return 2;
		},
		verifyPreviewWorkers(target, resolved, expected, live) {
			assert.deepEqual(target, slot);
			assert.deepEqual(resolved, release);
			assert.equal(expected, uid);
			assert.equal(live, "deployed manifest");
			state("verify live worker");
			if (failure === "verify live worker") throw Error(failure);
		},
		verifyPreviewPreflight(target, revision, archive) {
			assert.deepEqual(target, slot);
			assert.equal(revision, 2);
			assert.equal(archive, work + "/measured");
			state("verify measured revision");
			if (failure === "verify measured revision") throw Error(failure);
		},
	};
	writeFileSync(
		namespaceFile,
		JSON.stringify({
			metadata: {
				name: namespace,
				uid,
				creationTimestamp: "2026-12-04T12:00:00Z",
				labels: {
					"agent-infra.agora.io/environment": id,
					"agent-infra.agora.io/preview-status": "ready",
				},
			},
		}),
	);
	const kube = (args, input) => {
		if (
			args[0] === "create" &&
			args[2]?.endsWith("/selfsubjectaccessreviews")
		) {
			const { apiVersion, kind, spec } = JSON.parse(input);
			assert.deepEqual(spec.resourceAttributes, {
				namespace,
				group: "rbac.authorization.k8s.io",
				resource: "rolebindings",
				name: "browser-acceptance-site-reader",
				verb: "get",
			});
			state("read site authorization");
			return JSON.stringify({
				apiVersion,
				kind,
				status: { allowed: fixtureActive },
			});
		}
		if (args.includes("--ignore-not-found")) {
			assert(
				!["rolebindings", "roles"].includes(args[1]),
				"ordinary writer must not probe forbidden fixture RBAC",
			);
			return "";
		}
		if (args[2] === "kube-system") return "test-cluster";
		if (args[1] === "ingress") return JSON.stringify({ items: [] });
		assert.equal(args[2], namespace);
		return readFileSync(namespaceFile, "utf8");
	};
	const helm = (args) => {
		assert.ok(args.includes(namespace));
		if (args[0] === "list") return priorFixture ? "agent-infra" : "";
		if (args[0] === "get") {
			if (priorFixture && args.includes("values")) return readValues("2");
			assert.deepEqual(args.slice(-2), ["--revision", "2"]);
			return "deployed manifest";
		}
		if (args[0] === "test") {
			state("Helm test");
			if (failure === "Helm test") throw Error(failure);
			return "";
		}
		assert.equal(args[0], "upgrade");
		assert.ok(args.includes("--atomic"));
		assert.ok(args.includes(`values-${id}.yaml`));
		if (site) assert.ok(args.includes("browserAcceptanceSite=null"));
		if (args.includes("bootstrap.databaseOnly=true")) {
			state("install database");
			history.push({ revision: 1, status: "deployed" });
		} else {
			assert.ok(
				args.includes("deploymentPreflightResults=" + work + "/measured"),
			);
			state("upgrade workload");
			if (failure === "fixture upgrade failure") {
				if (priorFixture) {
					assert.equal(fixtureActive, false);
					history[0].status = "superseded";
					history.push(
						{ revision: 3, status: "failed" },
						{ revision: 4, status: "deployed" },
					);
				}
				throw Error(failure);
			}
			history[0].status = "superseded";
			history.push({ revision: 2, status: "deployed" });
		}
		return "";
	};
	writeFileSync(
		join(work, "kubectl"),
		`#!/bin/sh
case "$5" in
  namespace) exec cat "$RUNNER_TEMP/namespace.json" ;;
  secret) exec cat "$RUNNER_TEMP/marker.json" ;;
  --raw)
    workload=\${6%/status}
    workload=\${workload##*/}
    printf '{"metadata":{"name":"%s","namespace":"${namespace}","generation":1},"spec":{"replicas":1},"status":{"readyReplicas":1,"observedGeneration":1}}\n' "$workload"
    ;;
  *) exit 1 ;;
esac
`,
		{ mode: 0o700 },
	);
	const log = openSync(join(work, "log"), "a", 0o600);
	t.after(() => closeSync(log));
	return {
		sourceSha,
		phase,
		fixtureActive: () => fixtureActive,
		marker: () => JSON.parse(readFileSync(markerFile, "utf8")),
		status: () =>
			previewStatus("status", {
				...env,
				PREVIEW_SLOT: id,
				RUNNER_TEMP: work,
				PATH: `${work}:${process.env.PATH}`,
				KUBERNETES_OIDC_AUDIENCE: "test-audience",
			}),
		run: () =>
			applyPreviewHelm(
				{
					slot,
					work,
					env,
					namespaceUid: uid,
					approved: {
						messagingEnabled: false,
						skillHubEnabled: true,
						ingressClassName: "fixture-nginx",
						postgresInitializationSecret: "fixture-postgres-init",
						postgresImage: "fixture-postgres",
					},
					kube,
					helm,
					log,
					browserSite: site,
					assertMaterialsCurrent: failure.startsWith("material version changed")
						? () => {
								const boundary = {
									"material version changed during initial preflight":
										"network policy",
									"material version changed during Helm test": "Helm test",
									"material version changed": "verify measured revision",
								}[failure];
								if (phase.includes(boundary)) throw Error(failure);
							}
						: undefined,
				},
				io,
			),
	};
}

for (const slot of ["p2", "p5"]) {
	test(`${slot} Helm writes follow the same namespace-bound deployment and verification sequence`, async (t) => {
		const f = fixture(t, slot);
		assert.deepEqual(await f.run(), { sourceSha: f.sourceSha, revision: 2 });
		const published = f.status();
		assert.equal(published.state, "deployed");
		assert.equal(published.sourceSha, f.sourceSha);
		assert.equal(published.revision, 2);
		assert.deepEqual(f.phase, [
			"platform access",
			"preflight render",
			"registry admission",
			"digest verification",
			"network policy",
			"pull secret",
			"model evidence",
			"deployment render",
			"registry admission",
			"digest verification",
			"network policy",
			"changing",
			"certificate",
			"prepare grant",
			"pull secret",
			"helm-start",
			"install database",
			"upgrade workload",
			"Helm test",
			"confirm grant",
			"verify live worker",
			"verify measured revision",
			"reconcile",
		]);
	});
}

test("a failed p5 atomic upgrade reconciles its state and produces no verify result", async (t) => {
	const f = fixture(t, "p5", "fixture upgrade failure");
	await assert.rejects(f.run(), /fixture upgrade failure/);
	assert.deepEqual(f.phase.slice(-3), [
		"install database",
		"upgrade workload",
		"reconcile",
	]);
});

for (const failedGate of [
	"Helm test",
	"verify live worker",
	"verify measured revision",
]) {
	test(`a p2 release that fails ${failedGate} remains incomplete in public status`, async (t) => {
		const f = fixture(t, "p2", failedGate);
		await assert.rejects(f.run(), new RegExp(failedGate));
		assert.ok(f.phase.includes("upgrade workload"));
		assert.equal(f.phase.at(-1), "reconcile");
		assert.deepEqual(f.status(), { slot: "p2", state: "incomplete" });
	});
}

for (const failure of ["", "verify browser site"]) {
	test(`fixture verification ${failure ? "failure retains incomplete" : "publishes the confirmed fixture instance"}`, async (t) => {
		const f = fixture(t, "p5", failure, {
			slot: "p5",
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		});
		const outcome = f.run();
		if (failure) {
			await assert.rejects(outcome, /verify browser site/);
			assert.deepEqual(f.status(), { slot: "p5", state: "incomplete" });
			assert.equal(f.marker().data.browserSite, undefined);
		} else {
			assert.equal((await outcome).revision, 2);
			assert.equal(f.status().state, "deployed");
			assert.equal(
				JSON.parse(
					Buffer.from(f.marker().data.browserSite, "base64").toString(),
				).instance,
				"fixture-instance",
			);
		}
		assert.ok(
			f.phase.indexOf("verify browser site") >
				f.phase.indexOf("verify measured revision"),
		);
		assert.ok(
			f.phase.indexOf("install browser site") >
				f.phase.indexOf("verify measured revision"),
		);
		assert.ok(
			f.phase.indexOf("retire browser site") <
				f.phase.indexOf("upgrade workload"),
		);
		if (failure)
			assert.equal(
				f.phase.filter((step) => step === "retire browser site").length,
				2,
			);
		assert.ok(
			f.phase.indexOf("verify browser site") < f.phase.indexOf("reconcile"),
		);
	});
}

for (const state of ["rotated", "revoked", "expired"]) {
	test(`the Platform rollback restores its verified snapshot after the fixture is ${state}`, async (t) => {
		const f = fixture(
			t,
			"p5",
			"fixture upgrade failure",
			state === "rotated"
				? {
						slot: "p5",
						expiresAt: new Date(Date.now() + 60_000).toISOString(),
					}
				: undefined,
			state,
		);
		await assert.rejects(f.run(), /fixture upgrade failure/);
		assert.equal(f.fixtureActive(), false);
		assert.equal(f.phase.includes("install browser site"), false);
		assert.equal(f.marker().data.browserSite, undefined);
		assert.deepEqual(f.status(), { slot: "p5", state: "incomplete" });
		const read = (key) =>
			Buffer.from(f.marker().data[key], "base64").toString();
		assert.equal(read("recoveredPlatformRevision"), "4");
		assert.equal(
			JSON.parse(read("previousDeployment")).sourceSha,
			"8".repeat(40),
		);
	});
}

test("ordinary p1 rollback does not require inspection of unregistered fixture RBAC", async (t) => {
	const f = fixture(t, "p1", "fixture upgrade failure", undefined, "omitted");
	await assert.rejects(f.run(), /fixture upgrade failure/);
	assert.ok(f.phase.includes("read site authorization"));
	assert.ok(!f.phase.includes("retire browser site"));
	assert.equal(
		Buffer.from(f.marker().data.state, "base64").toString(),
		"deployed",
	);
	assert.equal(Buffer.from(f.marker().data.revision, "base64").toString(), "4");
});

test("a rotating protected material source cannot publish the new verified revision", async (t) => {
	const f = fixture(t, "p2", "material version changed");
	await assert.rejects(f.run(), /material version changed/);
	assert.ok(f.phase.includes("upgrade workload"));
	assert.ok(f.phase.includes("verify measured revision"));
	assert.deepEqual(f.status(), { slot: "p2", state: "incomplete" });
});

test("a material rotation during the initial preflight prevents creating the pull Secret", async (t) => {
	const f = fixture(
		t,
		"p2",
		"material version changed during initial preflight",
	);
	await assert.rejects(
		f.run(),
		/material version changed during initial preflight/,
	);
	assert.ok(f.phase.includes("network policy"));
	assert.equal(f.phase.includes("pull secret"), false);
	assert.equal(f.phase.includes("changing"), false);
});

test("a material rotation during Helm test prevents publication and reconciles incomplete", async (t) => {
	const f = fixture(t, "p5", "material version changed during Helm test");
	await assert.rejects(f.run(), /material version changed during Helm test/);
	assert.ok(f.phase.includes("Helm test"));
	assert.equal(f.phase.includes("confirm grant"), false);
	assert.equal(f.phase.at(-1), "reconcile");
	assert.deepEqual(f.status(), { slot: "p5", state: "incomplete" });
});

for (const firstExit of [0, 1]) {
	test(`material rotation prevents a ${firstExit ? "retry" : "second template"} from being spawned`, (t) => {
		const work = mkdtempSync(join(tmpdir(), "preview-template-material-"));
		t.after(() => rmSync(work, { recursive: true, force: true }));
		const record = join(work, "started.jsonl");
		const version = join(work, "source-version");
		writeFileSync(version, "original");
		mkdirSync(join(work, "deploy/ack"), { recursive: true });
		writeFileSync(
			join(work, "deploy/ack/template-model-preflight.mjs"),
			[
				'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
				"const task = JSON.parse(readFileSync(process.argv[2]));",
				`appendFileSync(${JSON.stringify(record)}, JSON.stringify(task) + "\\n");`,
				`writeFileSync(${JSON.stringify(version)}, "rotated");`,
				`process.exitCode = ${firstExit};`,
			].join("\n"),
		);
		const prepared = ["claude", "opencode"].map((templateId) => {
			const file = join(work, templateId + ".json");
			writeFileSync(
				file,
				JSON.stringify({ templateId, outputDirectory: join(work, templateId) }),
			);
			return file;
		});
		assert.throws(
			() =>
				measurePreparedPreviewJobs({
					prepared,
					stage: work,
					workspace: work,
					env: process.env,
					attempts: 2,
					check() {},
					assertMaterialsCurrent() {
						assert.equal(
							readFileSync(version, "utf8"),
							"original",
							"material rotated",
						);
					},
				}),
			/material rotated/,
		);
		assert.deepEqual(
			readFileSync(record, "utf8").trim().split("\n").map(JSON.parse),
			[{ templateId: "claude", outputDirectory: join(work, "claude-r1") }],
		);
	});
}
