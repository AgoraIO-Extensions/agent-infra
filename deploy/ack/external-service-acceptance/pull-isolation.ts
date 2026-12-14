import { digest, namespace, runtimePullSecret } from "./objects.ts";
import { installedNamespaceUid } from "./bootstrap.ts";

const reviewApi = "authorization.k8s.io/v1";
const identityApi = "authentication.k8s.io/v1";
const access = [
	["get", runtimePullSecret, false],
	["list", "", false], ["watch", "", false],
	["list", runtimePullSecret, true], ["watch", runtimePullSecret, true],
	["create", "", false], ["update", runtimePullSecret, false],
	["patch", runtimePullSecret, false], ["delete", runtimePullSecret, false],
	["deletecollection", "", false],
] as const;

export function pullReviewDeclarations() {
	return access.map(([verb, name, scoped]) => ({
		apiVersion: reviewApi,
		kind: "SelfSubjectAccessReview",
		spec: {
			resourceAttributes: {
				group: "", version: "v1", namespace, resource: "secrets", verb, name,
				...(scoped && { fieldSelector: { requirements: [{ key: "metadata.name", operator: "In", values: [name] }] } }),
			},
		},
	}));
}

type Review = {
	apiVersion?: string;
	kind?: string;
	spec?: { resourceAttributes?: Record<string, unknown>; nonResourceAttributes?: unknown };
	status?: { allowed?: unknown; denied?: unknown; evaluationError?: unknown };
};
export type PullReviewMatrix = {
	checkpoint?: string;
	identity?: { apiVersion?: string; kind?: string; status?: { userInfo?: { username?: string } } };
	reviews?: Review[];
};
const identityDeclaration = { apiVersion: identityApi, kind: "SelfSubjectReview" } as const;
type ReviewDeclaration = typeof identityDeclaration | ReturnType<typeof pullReviewDeclarations>[number];
type SubjectIdentity = NonNullable<PullReviewMatrix["identity"]>;

type Isolation = {
	namespaceUid?: string;
	guardSha256?: string;
	authorizationSha256?: string;
	actors?: Record<string, PullReviewMatrix>;
};

function matchingAccess(review: Review, expected: ReturnType<typeof pullReviewDeclarations>[number]) {
	const actual = review.spec?.resourceAttributes;
	if (!actual || review.apiVersion !== reviewApi || review.kind !== "SelfSubjectAccessReview" ||
		review.spec?.nonResourceAttributes != null || review.status?.allowed !== false ||
		(review.status?.denied !== undefined && typeof review.status.denied !== "boolean") ||
		(review.status?.evaluationError !== undefined && review.status.evaluationError !== "")) return false;
	const { fieldSelector, labelSelector, subresource, ...attributes } = actual;
	for (const selector of [fieldSelector, labelSelector]) {
		if (selector != null && (typeof selector !== "object" || Array.isArray(selector))) return false;
	}
	const normalized = { group: "", name: "", ...attributes };
	const expectedAttributes = expected.spec.resourceAttributes;
	const selector = fieldSelector as { requirements?: unknown; rawSelector?: string } | undefined;
	const labels = labelSelector as { requirements?: unknown; rawSelector?: string } | undefined;
	return digest(normalized) === digest(Object.fromEntries(Object.entries(expectedAttributes).filter(([key]) => key !== "fieldSelector"))) &&
		(subresource === undefined || subresource === "") &&
		(selector?.rawSelector === undefined || selector.rawSelector === "") &&
		digest(selector?.requirements ?? []) === digest(expectedAttributes.fieldSelector?.requirements ?? []) &&
		(labels?.rawSelector === undefined || labels.rawSelector === "") &&
		digest(labels?.requirements ?? []) === digest([]);
}

export const isolationCheckpointPattern = /^[a-f0-9]{64}$/u;
export function pullIsolationCheckpoint(guardSha256: string, authorizationSha256: string) {
	return digest({ namespaceUid: installedNamespaceUid, guardSha256, authorizationSha256 });
}

export function verifyPullIsolation(
	proof: Isolation,
	guardSha256: string,
	authorizationSha256: string,
	actors: Record<string, string>,
) {
	if (proof?.namespaceUid !== installedNamespaceUid || proof.guardSha256 !== guardSha256 ||
		proof.authorizationSha256 !== authorizationSha256 || !proof.actors ||
		digest(Object.keys(proof.actors).sort()) !== digest(Object.keys(actors).sort()) ||
		!Object.entries(actors).every(([role, expected]) => {
			const actor = proof.actors?.[role];
			return actor?.checkpoint === pullIsolationCheckpoint(guardSha256, authorizationSha256) &&
				verifiedPullReviews(actor, expected);
		}))
		throw new Error("ACK_4438_PULL_ISOLATION_UNVERIFIED");
	return digest({ namespaceUid: installedNamespaceUid, guardSha256, authorizationSha256, actors: proof.actors });
}

export function verifiedPullReviews(record: PullReviewMatrix | undefined, username: string) {
	const required = pullReviewDeclarations();
	const identity = record?.identity;
	return identity?.apiVersion === identityApi && identity.kind === "SelfSubjectReview" &&
		identity.status?.userInfo?.username === username && record?.reviews?.length === required.length &&
		required.every((request, index) => matchingAccess(record.reviews![index], request));
}

// Keep the observed identity, echoed access target, and decision. User groups,
// authorizer reasons, and other credential metadata stay out of the receipt.
export async function collectPullReviews(
	username: string,
	review: (declaration: ReviewDeclaration) => Promise<unknown>,
): Promise<PullReviewMatrix | undefined> {
	const readIdentity = async () => {
		const identity = await review(identityDeclaration) as SubjectIdentity | undefined;
		if (identity?.apiVersion !== identityApi || identity.kind !== identityDeclaration.kind ||
			identity.status?.userInfo?.username !== username) return undefined;
		return { apiVersion: identity.apiVersion, kind: identity.kind, status: { userInfo: { username: identity.status.userInfo.username } } };
	};
	const identity = await readIdentity();
	if (!identity) return undefined;
	const reviewed: Review[] = [];
	for (const declaration of pullReviewDeclarations()) {
		const observed = await review(declaration) as Review | undefined;
		if (!observed || !matchingAccess(observed, declaration)) return undefined;
		const { apiVersion, kind, spec, status } = observed;
		reviewed.push({ apiVersion, kind, spec: { resourceAttributes: spec!.resourceAttributes },
			status: { allowed: status!.allowed, ...(status!.denied !== undefined && { denied: status!.denied }),
				...(status!.evaluationError !== undefined && { evaluationError: status!.evaluationError }) } });
	}
	if (!await readIdentity()) return undefined;
	return { identity, reviews: reviewed };
}
