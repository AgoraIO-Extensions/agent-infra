// kubectl/Helm exec credential plugin for the in-cluster deploy executor (workflow Spec §10.3).
// It requests a GitHub Actions OIDC token for the given audience and returns it as the bearer
// token; the API server maps its `sub` to the RBAC user. Clients re-run the plugin when the
// token is about to expire, so long Helm waits keep working. The token is never printed elsewhere.
//
//   node deploy/ack/github-oidc-credential.ts <audience>
import { pathToFileURL } from "node:url";

export const inClusterKubernetesServer = "https://kubernetes.default.svc";
export const kubernetesRunnerCaFile = "/etc/agent-infra/kube-ca/ca.crt";

export function oidcKubeconfig(audience: string, credentialScript: string, ca: string, node = process.execPath, impersonate?: string): string {
	return JSON.stringify({
		apiVersion: "v1",
		kind: "Config",
		clusters: [{ name: "ack", cluster: { server: inClusterKubernetesServer, "certificate-authority": ca } }],
		users: [{
			name: "github-actions-oidc",
			user: {
				...(impersonate ? { as: impersonate } : {}),
				exec: { apiVersion: "client.authentication.k8s.io/v1", command: node, args: [credentialScript, audience], interactiveMode: "Never" },
			},
		}],
		contexts: [{ name: "ack", context: { cluster: "ack", user: "github-actions-oidc" } }],
		"current-context": "ack",
	});
}

export function execCredential(token: string, now: number): string {
	const payload = token.split(".")[1];
	if (!payload) throw new Error("OIDC token is not a JWT");
	const { exp } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown };
	if (typeof exp !== "number" || !Number.isFinite(exp)) throw new Error("OIDC token has no expiry");
	// Renew a minute early; never report a time already past.
	const expires = Math.max(now + 1_000, exp * 1_000 - 60_000);
	return JSON.stringify({
		apiVersion: "client.authentication.k8s.io/v1",
		kind: "ExecCredential",
		status: { token, expirationTimestamp: new Date(expires).toISOString().replace(/\.\d{3}Z$/u, "Z") },
	});
}

export async function kubernetesOidcToken(audience: string, env = process.env) {
	const url = env.ACTIONS_ID_TOKEN_REQUEST_URL ?? "";
	const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? "";
	if (!/^[\w.:-]{1,128}$/u.test(audience)) throw new Error("usage: github-oidc-credential.ts <audience>");
	if (!url.startsWith("https://") || !requestToken) throw new Error("the job needs permissions: id-token: write");
	const request = new URL(url);
	request.searchParams.set("audience", audience);
	const response = await fetch(request, {
		headers: { authorization: `Bearer ${requestToken}`, accept: "application/json" },
		signal: AbortSignal.timeout(30_000),
	});
	if (!response.ok) throw new Error(`OIDC token request failed with HTTP ${response.status}`);
	const { value } = (await response.json()) as { value?: unknown };
	if (typeof value !== "string") throw new Error("OIDC token response has no value");
	return value;
}

/** Request an audience-bound JWT using the existing protected job OIDC permission. */
export async function protectedJobOidcToken(audience: string, signal: AbortSignal) {
	const endpoint = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? "");
	const token = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
	if (endpoint.protocol !== "https:" || !endpoint.hostname.endsWith(".actions.githubusercontent.com") ||
		endpoint.username || endpoint.password || endpoint.port || endpoint.hash || !token)
		throw new Error("PROTECTED_JOB_OIDC_UNAVAILABLE");
	endpoint.searchParams.set("audience", audience);
	const response = await fetch(endpoint, {
		headers: { Authorization: `Bearer ${token}` },
		redirect: "error", signal,
	});
	if (!response.ok) throw new Error("PROTECTED_JOB_OIDC_UNAVAILABLE");
	const content: unknown = await response.json();
	if (!content || typeof content !== "object" || !("value" in content) ||
		typeof content.value !== "string" || content.value.length > 8192) throw new Error("PROTECTED_JOB_OIDC_UNAVAILABLE");
	return content.value;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	// The cluster's route to GitHub drops requests at times; a failed refresh fails Helm's wait and rollback.
	const withRetry = async (audience: string) => {
		for (let attempt = 1; ; attempt++) {
			try {
				return await kubernetesOidcToken(audience);
			} catch (error) {
				if (attempt >= 5) throw error;
				await new Promise(resolve => setTimeout(resolve, 2_000 * attempt));
			}
		}
	};
	withRetry(process.argv[2] ?? "").then(token => {
		process.stdout.write(`${execCredential(token, Date.now())}\n`);
	}).catch((error: unknown) => {
		console.error(`github-oidc-credential: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	});
}
