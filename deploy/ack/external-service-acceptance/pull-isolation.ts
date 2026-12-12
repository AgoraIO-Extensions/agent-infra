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
	identity?: { apiVersion?: string; kind?: string; status?: { userInfo?: { username?: string } } };
	reviews?: Review[];
};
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

export function verifyPullIsolation(
	proof: Isolation,
	guardSha256: string,
	authorizationSha256: string,
	actors: Record<string, string>,
) {
	if (proof?.namespaceUid !== installedNamespaceUid || proof.guardSha256 !== guardSha256 ||
		proof.authorizationSha256 !== authorizationSha256 || !proof.actors ||
		digest(Object.keys(proof.actors).sort()) !== digest(Object.keys(actors).sort()) ||
		!Object.entries(actors).every(([role, expected]) => verifiedPullReviews(proof.actors?.[role], expected)))
		throw new Error("ACK_4438_PULL_ISOLATION_UNVERIFIED");
	return digest({ namespaceUid: installedNamespaceUid, guardSha256, authorizationSha256, actors });
}

export function verifiedPullReviews(record: PullReviewMatrix | undefined, username: string) {
	const required = pullReviewDeclarations();
	const identity = record?.identity;
	return identity?.apiVersion === identityApi && identity.kind === "SelfSubjectReview" &&
		identity.status?.userInfo?.username === username && record?.reviews?.length === required.length &&
		required.every((request, index) => matchingAccess(record.reviews![index], request));
}

// Exclude authorizer reasons and groups from the transferable result.
export async function collectPullReviews(
	username: string,
	review: (declaration: ReturnType<typeof pullReviewDeclarations>[number]) => Promise<unknown>,
): Promise<PullReviewMatrix | undefined> {
	const declarations = pullReviewDeclarations();
	const reviewed: Review[] = [];
	for (const declaration of declarations) {
		const response = await review(declaration);
		if (!response || typeof response !== "object") return undefined;
		reviewed.push(response as Review);
	}
	const identity = { apiVersion: identityApi, kind: "SelfSubjectReview", status: { userInfo: { username } } };
	if (!verifiedPullReviews({ identity, reviews: reviewed }, username)) return undefined;
	return { identity, reviews: declarations.map((declaration) => ({ ...declaration, status: { allowed: false } })) };
}
