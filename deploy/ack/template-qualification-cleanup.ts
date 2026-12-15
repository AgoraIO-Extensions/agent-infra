import { setTimeout as delay } from "node:timers/promises";
import { qualificationResources } from "./isolated-recovery-qualification.ts";

const readBudgetMs = 10_000;
const cleanupBudgetMs = 60_000;
// ECI can take minutes to retire a Pod that is still pulling its image (#5686).
const podCleanupBudgetMs = 600_000;
const commandBudgetMs = 5_000;
type QualificationResource = typeof qualificationResources[number];
type Kind = QualificationResource["kind"];
type Identity = { name: string; uid: string | null; state: "create-attempted" | "created" | "absent" | "cleanup-unverified" };
type Scope = { namespace: string; owner: string; name: string; uid: string; kube: Kubectl };
type Kubectl = (args: string[], input: string | undefined, timeout: number) => string;
type Metadata = { resourceVersion: string; deletionTimestamp?: string };
type Readback = { state: "absent" | "identity-drift" } | { state: "present"; metadata: Metadata };
type ResourceFailure = "create-unconfirmed" | "initial-read" | "identity-drift" | "delete-unconfirmed" |
	"readback-unconfirmed" | "absence-timeout" | "ledger-write";

const cleanupOrder: Record<Kind, number> = {
	Pod: 0,
	Secret: 1,
	PersistentVolumeClaim: 2,
	NetworkPolicy: 3,
	ServiceAccount: 4,
};
// Keep all four dependencies until Pod absence has been confirmed.
const resources = [...qualificationResources].sort((a, b) => cleanupOrder[a.kind] - cleanupOrder[b.kind]);

async function confirmRemoval({ group, apiVersion, resource, kind }: QualificationResource, { namespace, name, owner, uid, kube }: Scope): Promise<"absent" | ResourceFailure> {
	let deadline = performance.now() + readBudgetMs;
	const remaining = () => deadline - performance.now();
	const command = (args: string[], input?: string) => {
		const timeout = Math.min(commandBudgetMs, Math.floor(remaining()));
		if (timeout <= 0) throw new Error("Cleanup deadline reached");
		return kube(["--request-timeout=" + timeout + "ms", ...args], input, timeout);
	};
	const read = (): Readback => {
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

	let first: Readback | undefined;
	while (remaining() >= 1 && !first) {
		try {
			first = read();
		} catch {
			await wait();
		}
	}
	if (!first) return "initial-read";
	if (first.state !== "present") return first.state;

	let failure: ResourceFailure = "absence-timeout";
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
	deadline = performance.now() + (kind === "Pod" ? podCleanupBudgetMs : cleanupBudgetMs);
	let unconfirmed: ResourceFailure = failure;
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

export async function cleanupQualificationResources({ namespace, owner, identities, kube, persistIdentities }: {
	namespace: string; owner: string; identities: Map<Kind, Identity>; kube: Kubectl; persistIdentities: () => Promise<void>;
}): Promise<Map<string, string>> {
	const failures = new Map<string, string>();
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
