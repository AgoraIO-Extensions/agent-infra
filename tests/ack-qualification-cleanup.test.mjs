import assert from "node:assert/strict";
import test from "node:test";
import { qualificationResources } from "../deploy/ack/isolated-recovery-qualification.ts";
import { cleanupQualificationResources } from "../deploy/ack/template-qualification-cleanup.ts";

const namespace = "ack-community-m1-4405";
const owner = "93a7edb2-f14a-488a-a214-a775c5dd2888";
const name = `ack-preflight-codex-${owner.slice(0, 8)}`;
// Each synthetic API call advances a virtual clock, so minutes of ECI Pod deletion take about a second.
const callMs = 100_000;

function slowPodDeletion(t, podGoneAfterMs) {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const objects = new Map(
		qualificationResources.map(({ resource, kind, apiVersion }) => [
			resource,
			{
				kind,
				apiVersion,
				metadata: {
					namespace,
					name,
					uid: `uid-${resource}`,
					resourceVersion: "1",
					labels: { "agent-infra.validation-owner": owner },
				},
			},
		]),
	);
	const identities = new Map(
		qualificationResources.map(({ resource, kind }) => [
			kind,
			{ kind, name, uid: `uid-${resource}`, state: "created" },
		]),
	);
	const deletes = [];
	let podDeletedAt;
	const kube = (args, input) => {
		now += callMs;
		const [, verb, ...rest] = args;
		if (verb === "get") {
			if (
				rest[0] === "pods" &&
				podDeletedAt !== undefined &&
				now - podDeletedAt > podGoneAfterMs
			)
				objects.delete("pods");
			const object = objects.get(rest[0]);
			return object ? JSON.stringify(object) : "";
		}
		assert.equal(verb, "delete");
		const resource = rest[1].split("/").at(-2);
		const object = objects.get(resource);
		assert.deepEqual(JSON.parse(input).preconditions, {
			uid: object.metadata.uid,
			resourceVersion: object.metadata.resourceVersion,
		});
		deletes.push(resource);
		if (resource === "pods") {
			// The API accepts the deletion while ECI still retires the instance.
			podDeletedAt = now;
			object.metadata = {
				...object.metadata,
				resourceVersion: "2",
				deletionTimestamp: "2026-12-15T04:53:00Z",
			};
		} else objects.delete(resource);
		return "";
	};
	return {
		cleanup: () =>
			cleanupQualificationResources({
				namespace,
				owner,
				identities,
				kube,
				persistIdentities: async () => {},
			}),
		deletes,
		identities,
		objects,
		podAbsenceWaitMs: () => now - podDeletedAt,
	};
}

test("a Pod that ECI retires after 60 seconds still releases its four dependencies", async (t) => {
	const fixture = slowPodDeletion(t, 150_000);
	const failures = await fixture.cleanup();
	assert.deepEqual([...failures], []);
	assert.deepEqual(fixture.deletes, [
		"pods",
		"secrets",
		"persistentvolumeclaims",
		"networkpolicies",
		"serviceaccounts",
	]);
	assert.equal(fixture.objects.size, 0);
	assert.deepEqual(
		[...fixture.identities.values()].map(({ state }) => state),
		Array(5).fill("absent"),
	);
	assert(fixture.podAbsenceWaitMs() > 60_000);
});

test("a Pod still present after the 10-minute budget keeps its network boundary", async (t) => {
	const fixture = slowPodDeletion(t, Number.POSITIVE_INFINITY);
	const failures = await fixture.cleanup();
	assert.deepEqual([...failures], [["Pod", "absence-timeout"]]);
	assert.deepEqual(fixture.deletes, ["pods"]);
	assert.equal(fixture.objects.size, 5);
	assert.deepEqual(
		[...fixture.identities].map(([kind, { state }]) => [kind, state]),
		qualificationResources.map(({ kind }) => [
			kind,
			kind === "Pod" ? "cleanup-unverified" : "created",
		]),
	);
	const waited = fixture.podAbsenceWaitMs();
	assert(waited >= 600_000 && waited <= 600_000 + callMs, String(waited));
});
