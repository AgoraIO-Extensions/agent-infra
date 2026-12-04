import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { previewClusterInventory } from "../deploy/ack/preview-cluster-objects.ts";
import { destroyPreviewInstallation } from "../deploy/ack/preview-destroy.ts";

test("p5 destroy requires its exact confirmation, material UID and cluster identity before querying Helm", (t) => {
	const work = mkdtempSync(join(tmpdir(), "preview-destroy-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const namespace = "agent-infra-preview-p5";
	const slot = {
		id: "p5",
		laneRoot: work,
		kubeconfig: join(work, "kubeconfig"),
	};
	const put = (path, data) => {
		const file = join(work, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
	};
	put("environments/p5/lane.json", {
		namespace,
		environment: "p5",
		release: "agent-infra",
		cluster: { kubeSystemUid: "expected-cluster" },
	});
	const installation = (namespaceUid) =>
		put(".secrets/p5/material/installation.json", {
			namespace,
			environment: "p5",
			namespaceUid,
			installationId: "installation",
		});
	const uid = "uid";
	installation(uid);
	const write = () => assert.fail("did not expect an external call");
	assert.throws(
		() =>
			destroyPreviewInstallation(
				slot,
				uid,
				work,
				{ CONFIRM_DESTROY: "agent-infra-preview-p4/" + uid },
				write,
			),
		/PREVIEW_DESTROY_CONFIRMATION_REQUIRED/,
	);
	installation("stale-uid");
	const env = { CONFIRM_DESTROY: namespace + "/" + uid };
	assert.throws(
		() => destroyPreviewInstallation(slot, uid, work, env, write),
		/PREVIEW_DESTROY_TARGET_CHANGED/,
	);
	installation(uid);
	const calls = [];
	assert.throws(
		() =>
			destroyPreviewInstallation(slot, uid, work, env, (args) => {
				calls.push(args);
				return "other-cluster";
			}),
		/PREVIEW_DESTROY_TARGET_CHANGED/,
	);
	assert.deepEqual(calls, [
		["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"],
	]);
});

test("a p5 Helm inventory cannot authorize removal of cluster objects from other lanes", () => {
	const namespace = "agent-infra-preview-p5";
	const kinds = [
		"eci.alibabacloud.com/v1 ImageCache " + namespace + "-cache-test -",
		"cert-manager.io/v1 Certificate preview-tls " + namespace,
	];
	const inventory = (...objects) =>
		previewClusterInventory("manifest", namespace, "agent-infra", () =>
			objects.join("\n"),
		);
	assert.deepEqual(inventory(...kinds), {
		includesCertificate: true,
		objects: ["ImageCache.eci.alibabacloud.com " + namespace + "-cache-test"],
	});
	for (const other of [
		"agent-infra-preview-p1",
		"agent-infra-preview-p2",
		"agent-infra",
	]) {
		assert.throws(
			() =>
				inventory(
					...kinds,
					"eci.alibabacloud.com/v1 ImageCache " + other + "-cache-test -",
				),
			/PREVIEW_CLUSTER_OBJECT_INVALID/,
		);
	}
});
