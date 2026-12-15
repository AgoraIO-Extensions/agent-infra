import { setTimeout as delay } from "node:timers/promises";
import { qualificationResources } from "./isolated-recovery-qualification.ts";

const readBudgetMs = 10_000;
const cleanupBudgetMs = 60_000;
const commandBudgetMs = 5_000;
const resources = ["Pod", "Secret", "PersistentVolumeClaim", "NetworkPolicy", "ServiceAccount"]
	.map(kind => qualificationResources.find(resource => resource.kind === kind));

async function confirmRemoval({ group, apiVersion, resource, kind }, { namespace, name, owner, uid, kube }) {
	let deadline = performance.now() + readBudgetMs;
	const remaining = () => deadline - performance.now();
	const command = (args, input) => {
		const timeout = Math.min(commandBudgetMs, Math.floor(remaining()));
		if (timeout <= 0) throw new Error("Cleanup deadline reached");
		return kube(["--request-timeout=" + timeout + "ms", ...args], input, timeout);
	};
	const read = () => {
		const output = command(["get", resource, name, "--ignore-not-found", "-o", "json"]);
		if (output === "") return { state: "absent" };
		const object = JSON.parse(output);
		const metadata = object?.metadata;
		if (object?.kind !== kind || object?.apiVersion !== apiVersion ||
			metadata?.namespace !== namespace || metadata.name !== name || metadata.uid !== uid ||
			metadata.labels?.["agent-infra.validation-owner"] !== owner ||
			typeof metadata.resourceVersion !== "string" || !metadata.resourceVersion)
			return { state: "identity-drift" };
		return { state: "present", metadata };
	};

	const wait = async () => {
		if (remaining() > 0) await delay(Math.min(500, remaining()));
	};

	let first;
	while (remaining() >= 1 && !first) {
		try {
			first = read();
		} catch {
			await wait();
		}
	}
	if (!first) return "initial-read";
	if (first.state !== "present") return first.state;

	let failure = "absence-timeout";
	if (!first.metadata.deletionTimestamp) {
		deadline = performance.now() + commandBudgetMs;
		const path = (group ? "/apis/" : "/api/") + apiVersion + "/namespaces/" + namespace + "/" + resource + "/" + name;
		try {
			command(["delete", "--raw", path, "-f", "-"], JSON.stringify({
				apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid, resourceVersion: first.metadata.resourceVersion },
			}));
		} catch {
			failure = "delete-unconfirmed";
		}
	}
	// The API can acknowledge deletion early, or finish it after the client lost the response.
	// Read the exact name until absence is confirmed. Never send a second DELETE.
	deadline = performance.now() + cleanupBudgetMs;
	let unconfirmed = failure;
	while (remaining() >= 1) {
		try {
			const current = read();
			if (current.state !== "present") return current.state;
			unconfirmed = failure;
		} catch {
			unconfirmed = "readback-unconfirmed";
		}
		await wait();
	}
	return unconfirmed;
}

export async function cleanupQualificationResources({ namespace, owner, identities, kube, persistIdentities }) {
	const failures = new Map();
	for (const resource of resources) {
		const { kind } = resource;
		const identity = identities.get(kind);
		if (!identity) continue;
		const state = identity.uid
			? await confirmRemoval(resource, { namespace, owner, name: identity.name, uid: identity.uid, kube })
			: "create-unconfirmed";
		if (state !== "absent") failures.set(kind, state);
		else identity.state = "absent";
		if (identity.uid && state !== "absent") identity.state = "cleanup-unverified";
		try {
			await persistIdentities();
		} catch {
			if (!failures.has(kind)) failures.set(kind, "ledger-write");
		}
		// Unknown creation and unconfirmed removal both leave the process boundary intact.
		if (kind === "Pod" && state !== "absent") break;
	}
	return failures;
}
