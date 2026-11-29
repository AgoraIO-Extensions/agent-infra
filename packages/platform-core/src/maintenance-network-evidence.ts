import { isDeepStrictEqual } from "node:util";

/** Private release input assembled from the maintenance Pod and policy readbacks. */
export interface MaintenanceAcsNetworkEvidenceV1 {
	clusterUid: string;
	namespace: string;
	workerServiceAccountUid: string;
	nodeUid: string;
	release: string;
	image: string;
	expiresAt: string;
	policy: { uid: string; spec: unknown };
	observation: {
		at: string;
		namespaceUid: string;
		pods: {
			name: string;
			role: string;
			uid: string;
			compute: string;
			node: string;
			imageId: string;
		}[];
		policy: { uid: string; resourceVersion: string };
		port: number;
		final: { at: string; policyUid: string; temporaryPolicyAbsent: boolean };
		trials: {
			phase: "allow" | "deny" | "recovery";
			temporaryPolicyUid: string | null;
			at: string;
			checks: {
				from: string;
				to: string;
				observed: string;
				clientExit: number;
			}[];
		}[];
	};
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const networkEvidenceMaxAgeMsV1 = 7 * 24 * 60 * 60 * 1000;

export function maintenanceNetworkPolicySpecV1(labels: Record<string, string>) {
	return {
		podSelector: { matchLabels: labels },
		policyTypes: ["Ingress", "Egress"],
		ingress: [],
		egress: [],
	};
}

export function verifiedMaintenanceAcsSampleV1(
	evidence: MaintenanceAcsNetworkEvidenceV1,
	now: number,
) {
	const reject = () => {
		throw new Error("ACS maintenance isolation unverified");
	};
	const { observation, policy } = evidence;
	const at = Date.parse(observation.at);
	const expires = Date.parse(evidence.expiresAt);
	if (
		!(
			at <= now &&
			now < expires &&
			expires - at <= networkEvidenceMaxAgeMsV1
		) ||
		![
			evidence.clusterUid,
			observation.namespaceUid,
			evidence.workerServiceAccountUid,
			evidence.nodeUid,
			policy.uid,
		].every((v) => uuid.test(v)) ||
		observation.policy.uid !== policy.uid ||
		!/^[1-9]\d*$/.test(observation.policy.resourceVersion) ||
		!evidence.namespace ||
		!evidence.release ||
		!/@sha256:[a-f0-9]{64}$/.test(evidence.image)
	)
		reject();
	const pods = observation.pods;
	const target = pods.find((p) => p.role === "maintenance");
	if (
		!target?.name.startsWith("maint-") ||
		!uuid.test(target.name.slice(6)) ||
		pods.length < 2 ||
		pods.filter((p) => p.role === "maintenance").length !== 1 ||
		[
			pods.map((p) => p.name),
			pods.map((p) => p.uid),
			pods.map((p) => p.compute),
		].some((ids) => new Set(ids).size !== pods.length) ||
		!pods.every(
			(p) => uuid.test(p.uid) && /^acs-[a-z0-9]{1,64}$/.test(p.compute),
		) ||
		!target.node ||
		!/@sha256:[a-f0-9]{64}$/.test(target.imageId)
	)
		throw new Error("Invalid maintenance probe identities");
	const directory = target.name.slice(6);
	const spec = policy.spec as Record<string, unknown>;
	// Kubernetes omits both empty rule arrays on readback.
	const expected = maintenanceNetworkPolicySpecV1({
		"agent-infra.agora.io/agent": directory,
		"agent-infra.agora.io/maintenance-directory": directory,
		"app.kubernetes.io/component": "agent-maintenance",
		"app.kubernetes.io/instance": evidence.release,
	});
	if (!isDeepStrictEqual({ ingress: [], egress: [], ...spec }, expected))
		reject();
	const phases = ["allow", "deny", "recovery"] as const;
	const finished = Date.parse(observation.final.at);
	if (
		!Number.isSafeInteger(observation.port) ||
		observation.port < 1 ||
		observation.port > 65535 ||
		observation.final.policyUid !== policy.uid ||
		observation.final.temporaryPolicyAbsent !== true ||
		!(finished <= at) ||
		observation.trials.length !== phases.length
	)
		reject();
	let previous = Number.NEGATIVE_INFINITY;
	for (const [index, trial] of observation.trials.entries()) {
		const tested = Date.parse(trial.at);
		const deny = trial.phase === "deny";
		if (
			trial.phase !== phases[index] ||
			!(
				previous < tested &&
				tested <= finished &&
				at - tested <= networkEvidenceMaxAgeMsV1
			) ||
			(deny
				? trial.temporaryPolicyUid !== null
				: !uuid.test(trial.temporaryPolicyUid ?? "") ||
					trial.temporaryPolicyUid === policy.uid)
		)
			reject();
		previous = tested;
		for (const peer of pods.filter((p) => p !== target)) {
			for (const [from, to] of [
				[target, peer],
				[peer, target],
			] as const) {
				const matches = trial.checks.filter(
					(c) => c.from === from.name && c.to === to.name,
				);
				const check = matches[0];
				if (
					matches.length !== 1 ||
					check?.clientExit !== 0 ||
					check.observed !== (deny ? "QA_TIMEOUT" : "reachable")
				)
					reject();
			}
		}
	}
	return target;
}
