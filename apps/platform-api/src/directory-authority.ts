import {
	createDirectoryClient,
	createDirectoryOrganizationResolverV1,
	type DirectoryDepartment,
	type DirectoryOrganizationAuthorityV1,
} from "@agent-infra/enterprise-directory";
import type { EmployeeAccount } from "@agent-infra/identity";

export interface DirectorySnapshotDeploymentInputV1 {
	readonly endpoint: string;
	readonly token: string;
	/** Optional deployment budget; the directory client keeps its 5s default. */
	readonly timeoutMs?: number;
	readonly fetch?: typeof fetch;
	readonly organizationIdForDepartment: (
		department: DirectoryDepartment,
	) => string | null;
}

/** Deployment-owned Platform consumer for current directory organization facts. */
export function createDirectoryOrganizationIdsResolverV1(
	input: DirectorySnapshotDeploymentInputV1,
): (account: EmployeeAccount) => Promise<readonly string[]> {
	const resolveAuthority =
		createDirectoryOrganizationAuthorityResolverV1(input);
	return async (account) => (await resolveAuthority(account)).organizationIds;
}

/** Full sidecar for consumers that can carry snapshot binding metadata. */
export function createDirectoryOrganizationAuthorityResolverV1(
	input: DirectorySnapshotDeploymentInputV1,
	fresh?: true,
): (account: EmployeeAccount) => Promise<DirectoryOrganizationAuthorityV1> {
	const client = createDirectoryClient(input);
	const resolver = createDirectoryOrganizationResolverV1({
		snapshot: fresh ? { loadCurrent: client.loadFresh } : client,
		organizationIdForDepartment: input.organizationIdForDepartment,
	});
	return async (account) => resolver.resolve({ email: account.email });
}
