import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { connectionSystemAccessFingerprintV1 } from "@agent-infra/contracts/connection-consumer-profile";
import { validateAgentWorkloadDesiredV1 } from "@agent-infra/contracts/workload";
import type { V1Secret } from "@kubernetes/client-node";
import { ObjectSerializer } from "@kubernetes/client-node/dist/gen/models/ObjectSerializer.js";
import { expect, it } from "vitest";
import { runtimeTlsFixture } from "../../../tests/runtime-tls-fixture.js";
import { createSessionSandboxResourceInputResolverV1 } from "./conversation-deployment.js";
import {
	workloadDesiredFixture,
	workloadTestPolicy,
} from "./kubernetes.fixture.js";
import { sessionSandboxResourcesV1 } from "./session-workload-adapter.js";
import {
	sessionSandboxModelProjectionFixture,
	sessionSandboxRuntimeAuthFixture,
	sessionSandboxTemplateBindingFixture,
} from "./test-support/session-sandbox-v4.js";
import { workloadResourceConfigurationHashV1 } from "./workload-runtime.js";

const source = "e423c29734e17aad2414c2ed09fba6dc0586ee21";
const digest =
	"sha256:ba852a40e4ec1cfc81c3d05ca92a4c44c5ce71093304909429baece13e372cb1";
const namespace = "files-3054-startup";
const resourceName = "sandbox-files3054";
const agentId = "agent-files3054";
const outputDirectory = process.env.CODEX_BOUNDARY_OUTPUT_DIR;

function secret(name: string, values: Record<string, string>): V1Secret {
	return {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: { name, namespace },
		data: Object.fromEntries(
			Object.entries(values).map(([key, value]) => [
				key,
				Buffer.from(value).toString("base64"),
			]),
		),
	};
}

// The kind job runs this fixture in the immutable Worker release checkout.
it.skipIf(!outputDirectory)(
	"renders a signed Codex Session with the Connection install listener for kind",
	async () => {
		if (!outputDirectory)
			throw new Error("CODEX_BOUNDARY_OUTPUT_DIR is required");
		expect(
			execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
		).toBe(source);
		const repository =
			"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex";
		const policy = {
			...workloadTestPolicy,
			namespace,
			imageRepository: repository,
			codexContainerBoundaryEnabled: true,
			runtimeAuth: sessionSandboxRuntimeAuthFixture,
			resourceProfileRef: "ack-small-e1-v1",
			storageSize: "20Gi",
			resources: {
				requests: {
					cpu: "100m",
					memory: "128Mi",
					"ephemeral-storage": "256Mi",
				},
				limits: { cpu: "1", memory: "2Gi", "ephemeral-storage": "1Gi" },
			},
		};
		const configuration = {
			schemaVersion: 1 as const,
			publicOrigin: "https://connection.example.test",
			mcpPath: "/mcp",
			audience: "connection-api",
			egressProfile: { ref: "local-egress", revision: "r1" },
			issuer: "https://connection.example.test/",
			oauthCallbackUrl: "https://platform.example.test/connection/callback",
		};
		const resolve = createSessionSandboxResourceInputResolverV1(
			{
				policy,
				templateModelBindings: [sessionSandboxTemplateBindingFixture(digest)],
			},
			{
				serviceToken: randomBytes(32).toString("base64url"),
				connectionInstallBootstrap: {
					port: 9443,
					workerOrigin: `https://local-worker.${namespace}.svc:3444/`,
					apiSelector: { component: "platform-api" },
					clientName: "Boundary kind",
					configuration,
					approval: {
						schemaVersion: 1,
						configFingerprint:
							connectionSystemAccessFingerprintV1(configuration),
						egressEnforced: true,
						source: { ref: "local-approval", revision: "r1" },
					},
					tlsSecretForSandbox: (name) => ({
						name: `${name}-tls`,
						certKey: "tls.crt",
						keyKey: "tls.key",
					}),
					callbackAuthSecretRef: { name: "local-callback", key: "auth" },
					workerCaSecretRef: { name: "local-worker-ca", key: "ca.crt" },
				},
			},
		);
		const desired = workloadDesiredFixture(1, agentId, "internal-only");
		const runtimeManifest = {
			...desired.runtimeManifest,
			service: { port: 3003 },
		};
		const allocation = resolve(
			{
				schemaVersion: 1,
				agentId,
				sessionId: "conversation-files3054",
				sandboxId: "files3054",
				workspaceScope: "files3054",
				resourceName,
				generation: 1,
			},
			{
				namespace,
				resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
				configurationRevision: 1,
				workloadRevision: 1,
				managementFence: 1,
				imageDigest: digest,
			},
			validateAgentWorkloadDesiredV1({
				...desired,
				imageDigest: digest,
				service: { ...desired.service, port: 3003 },
				runtimeManifest,
				registryAdmission: {
					...desired.registryAdmission,
					runtimeManifest,
					immutableDigest: digest,
					policyEvidence: {
						...desired.registryAdmission.policyEvidence,
						imageDigest: digest,
					},
				},
			}),
			sessionSandboxModelProjectionFixture({
				agentId,
				configurationRevision: 1,
				imageDigest: digest,
			}),
			"running",
			1,
			1,
		);
		const resources = sessionSandboxResourcesV1({
			...allocation,
			principal: { kind: "user", id: "synthetic-owner" },
			channelId: "web",
		});
		const tls = await runtimeTlsFixture({
			dnsNames: [`${resourceName}.${namespace}.svc`],
		});
		try {
			const objects = [
				...resources,
				secret(`${resourceName}-tls`, {
					"tls.crt": tls.cert,
					"tls.key": tls.key,
				}),
				secret("local-callback", {
					auth: randomBytes(32).toString("base64url"),
				}),
				secret("local-worker-ca", { "ca.crt": tls.ca }),
			];
			// Kubernetes wire serialization translates the NetworkPolicy peer field "_from".
			const items = objects.map((item) =>
				ObjectSerializer.serialize(item, `V1${item.kind}`, ""),
			);
			const manifest = `${JSON.stringify({ apiVersion: "v1", kind: "List", items })}\n`;
			const receipt = {
				source,
				runtimeImage: `${repository}@${digest}`,
				mode: "container-boundary",
				syntheticOnly: true,
				rendered: true,
				manifestSha256: createHash("sha256").update(manifest).digest("hex"),
			};
			for (const [name, file] of [
				["resources.json", manifest],
				["render-receipt.json", `${JSON.stringify(receipt, null, 2)}\n`],
			] as const) {
				writeFileSync(join(outputDirectory, name), file, {
					flag: "wx",
					mode: 0o600,
				});
			}
		} finally {
			await tls.cleanup();
		}
	},
);
