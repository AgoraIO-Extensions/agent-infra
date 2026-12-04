import assert from "node:assert/strict";
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { applyPreviewHelm } from "../deploy/ack/preview-helm-write.ts";

function fixture(t, id, failure = "") {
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
	const release = { source: { sha: sourceSha, previewSlot: id } };
	const env = {
		GITHUB_WORKSPACE: work,
		AGENT_INFRA_CHART_DIR: work,
		AGENT_INFRA_RELEASE_FILE: file("release.json", release),
	};
	const state = (event) => phase.push(event);
	const io = {
		verifyPreviewPlatformAccess(target) {
			assert.deepEqual(target, { id, namespace, laneRoot: work });
			state("platform access");
		},
		renderPreviewChart({ slot: target, options, provenance }) {
			assert.deepEqual(target, slot);
			assert.deepEqual(provenance, { previewSlot: { slot: id } });
			assert.equal(options.expectedUid, uid);
			state(options.pending ? "preflight render" : "deployment render");
			return {
				manifest: "",
				manifestPath: work + "/manifest",
				valuesArgs: ["-f", `values-${id}.yaml`],
				documents: [],
				values: { values: { deploymentRelease: release } },
			};
		},
		async verifyRenderedPreviewRegistry(target) {
			assert.deepEqual(target, slot);
			state("registry admission");
		},
		async verifyPreviewPullImages(target) {
			assert.deepEqual(target, slot);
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
					assert(first);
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
		updateSlot(event, target, _, opts, __, previous) {
			assert.equal(target, namespace);
			assert.equal(opts.AGENT_INFRA_PREVIEW_NAMESPACE_UID, uid);
			if (event === "values") return { previewSlot: { slot: id } };
			state(event);
			if (event === "changing") return "version-1";
			if (event === "helm-start") {
				assert.equal(previous, "version-1");
				return "version-2";
			}
			assert.equal(event, "reconcile");
			assert.equal(previous, "version-2");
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
		},
		verifyPreviewPreflight(target, revision, archive) {
			assert.deepEqual(target, slot);
			assert.equal(revision, 2);
			assert.equal(archive, work + "/measured");
			state("verify measured revision");
		},
	};
	const kube = (args) => {
		if (args[2] === "kube-system") return "test-cluster";
		if (args[1] === "ingress") return JSON.stringify({ items: [] });
		assert.equal(args[2], namespace);
		return JSON.stringify({
			metadata: {
				name: namespace,
				uid,
				labels: {
					"agent-infra.agora.io/environment": id,
					"agent-infra.agora.io/preview-status": "ready",
				},
			},
		});
	};
	const helm = (args) => {
		assert.ok(args.includes(namespace));
		if (args[0] === "list") return "";
		if (args[0] === "get") {
			assert.deepEqual(args.slice(-2), ["--revision", "2"]);
			return "deployed manifest";
		}
		if (args[0] === "test") {
			state("Helm test");
			return "";
		}
		assert.equal(args[0], "upgrade");
		assert.ok(args.includes("--atomic"));
		assert.ok(args.includes(`values-${id}.yaml`));
		if (args.includes("bootstrap.databaseOnly=true")) state("install database");
		else {
			assert.ok(
				args.includes("deploymentPreflightResults=" + work + "/measured"),
			);
			state("upgrade workload");
			if (failure) throw Error(failure);
		}
		return "";
	};
	const log = openSync(join(work, "log"), "a", 0o600);
	t.after(() => closeSync(log));
	return {
		sourceSha,
		phase,
		run: () =>
			applyPreviewHelm(
				{ slot, work, env, namespaceUid: uid, kube, helm, log },
				io,
			),
	};
}

for (const slot of ["p2", "p5"]) {
	test(`${slot} Helm writes follow the same namespace-bound deployment and verification sequence`, async (t) => {
		const f = fixture(t, slot);
		assert.deepEqual(await f.run(), { sourceSha: f.sourceSha, revision: 2 });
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
