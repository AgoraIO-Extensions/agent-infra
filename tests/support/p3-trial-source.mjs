import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import {
	configurationVersionBytes,
	encodePreviewConfigurationPackage,
	initialRegistryOperation,
	initialRegistryPublication,
	previewConfigurationMarker,
} from "../../deploy/ack/preview-configuration-package.ts";
import {
	approvedPreviewConfig,
	projectPreviewDeployMaterials,
	provisionPreviewDeployMaterials,
} from "../../deploy/ack/preview-deploy-materials.ts";
import { previewDeploymentPrincipal } from "../../deploy/ack/preview-slot-writer.ts";
import { suppliedInitialRegistry } from "../../deploy/ack/registry-bootstrap.ts";
import { trialScope } from "./p3-initial-results.mjs";

const encode = (value) => Buffer.from(value).toString("base64");
const encoded = (value) => encode(JSON.stringify(value));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const namespace = "agent-infra-preview-control";
const name = "p3-deploy-material-source";
const annotations = {
	"agent-infra.agora.io/preview-deploy-material-source": "p3",
};
const apiGroup = "rbac.authorization.k8s.io";

export function reader(kind) {
	const metadata = { name: name + "-reader", namespace, annotations };
	const apiVersion = apiGroup + "/v1";
	if (kind === "role")
		return {
			apiVersion,
			kind: "Role",
			metadata,
			rules: [
				{
					apiGroups: [""],
					resources: ["secrets"],
					resourceNames: [name],
					verbs: ["get"],
				},
			],
		};
	assert.equal(kind, "rolebinding");
	return {
		apiVersion,
		kind: "RoleBinding",
		metadata,
		roleRef: { apiGroup, kind: "Role", name: metadata.name },
		subjects: [{ apiGroup, kind: "User", name: previewDeploymentPrincipal }],
	};
}

// The only doubles here are the original supplier and the two cluster
// sources. No measurement, material reader, or admission hook is replaced.
export function trialSource(fault) {
	let record;
	let source;
	let previous;
	return {
		prepare(value, now, installation) {
			const issues = trialScope();
			const {
				reference,
				configurationVersion,
				materialVersion,
				clusterUid,
				namespaceUid,
				installationId,
				purpose,
				subject,
				payer,
				keyVersion,
				keySha256,
			} = issues[0];
			record = {
				schemaVersion: 1,
				transport: "native",
				reference,
				configurationVersion,
				materialVersion,
				clusterUid,
				namespaceUid,
				installationId,
				purpose,
				subject: hash(subject),
				payer: hash(payer),
				keyVersion: hash(keyVersion),
				keySha256,
				...installation,
				templates: issues.map(
					({
						templateId,
						modelId,
						modelOptionId,
						runtimeConfigVersion,
						reasoningLevel,
					}) => ({
						templateId,
						modelId,
						modelOptionId,
						runtimeConfigVersion,
						reasoningLevel,
						validFrom: now - 1000,
						expiresAt: now + 30000,
					}),
				),
			};
			if (fault === "expired-scope") record.templates[0].expiresAt = now;
			if (fault === "expiry-at-issuer" || fault === "expiry-at-key")
				record.templates.find((t) => t.templateId === "codex").expiresAt =
					now + 1;
			if (fault === "wrong-selection")
				record.templates[0].modelOptionId = "test:other";
			if (fault === "wrong-installation") record.namespaceUid = randomUUID();
			if (fault === "ambiguous-template")
				record.templates[0] = record.templates[1];
			if (fault === "static-admission") record.templates[1].revoked = false;
			const path = "environments/p3/deploy-materials.json";
			const descriptor = JSON.parse(Buffer.from(value.files[path], "base64"));
			descriptor.initialTrialSha256 = hash(JSON.stringify(record));
			value.files[path] = encoded(descriptor);
			for (const role of ["api", "worker"]) {
				if (fault === role + "-sdk" || fault === "declared-sdk") continue;
				const file = ".secrets/p3/config/" + role + "/configuration.mjs";
				const text = Buffer.from(value.files[file], "base64").toString();
				value.files[file] = encode(
					text.replaceAll('"transport":"paseo-sdk-pod",', ""),
				);
			}
			if (fault === "preflight-sdk" || fault === "configuration-change") {
				const file = "environments/p3/template-preflight.json";
				const settings = JSON.parse(Buffer.from(value.files[file], "base64"));
				if (fault === "preflight-sdk")
					settings.templates.pi.transport = "paseo-sdk-pod";
				else settings.templates.pi.configurationRevision = "changed";
				value.files[file] = encoded(settings);
			}
			return encoded(record);
		},
		publish(value, binding, executorSha) {
			const { reviewId, previousVersion, configurationSha256, run, attempt } =
				binding;
			const identity = { uid: randomUUID(), resourceVersion: "2" };
			const operation = initialRegistryOperation(
				value,
				identity.uid,
				reviewId,
				executorSha,
				previousVersion,
			);
			const receipt = hash("isolated original creation");
			const supplied = suppliedInitialRegistry(
				operation,
				receipt,
				Buffer.from(
					JSON.stringify({
						auths: { "registry.example": { auth: encode("isolated-node") } },
					}),
				),
			);
			const origin = encoded({
				reviewId,
				executorSha,
				previousVersion,
				operation,
				receipt,
				supplied,
			});
			binding.sourceIdentity = identity;
			binding.initialRegistrySha256 = initialRegistryPublication(
				identity,
				configurationSha256,
				origin,
				run,
				attempt,
			);
			source = {
				apiVersion: "v1",
				kind: "Secret",
				type: "Opaque",
				metadata: {
					name: "p3-input-source",
					namespace,
					...identity,
					annotations: { [previewConfigurationMarker]: value.installationId },
				},
				data: {
					"configuration-package": encode(
						encodePreviewConfigurationPackage(value),
					),
					"configuration-binding.json": encode(
						configurationVersionBytes(value),
					),
					"initial-registry.json": origin,
				},
			};
			previous = {
				schemaVersion: 1,
				slot: "p3",
				namespace: value.namespace,
				version: previousVersion,
				clusterUid: record.clusterUid,
				installationId: value.installationId,
			};
		},
		async project({ slot, env }, counts, files, window) {
			let material = {
				apiVersion: "v1",
				kind: "Secret",
				type: "Opaque",
				metadata: {
					name,
					namespace,
					annotations,
					uid: "source",
					resourceVersion: "1",
				},
				data: {
					"binding.json": encoded(previous),
					"material.json": encoded({}),
				},
			};
			let writes = 0;
			let reading = false;
			const kube = ([verb, kind, target], input) => {
				if (verb === "replace") {
					assert(!reading && ++writes === 1);
					const next = JSON.parse(input);
					assert.deepEqual(next.metadata, material.metadata);
					assert.deepEqual(Object.keys(next.data).sort(), [
						"binding.json",
						"material.json",
					]);
					assert.deepEqual(
						JSON.parse(Buffer.from(next.data["material.json"], "base64")),
						files,
					);
					next.metadata.resourceVersion = "2";
					material = next;
					return name;
				}
				assert.equal(verb, "get");
				if (kind === "namespace")
					return target === "kube-system"
						? record.clusterUid
						: record.namespaceUid;
				if (kind !== "secret") return JSON.stringify(reader(kind));
				if (target === "p3-input-source") return JSON.stringify(source);
				assert.equal(target, name);
				if (reading) counts.get++;
				return JSON.stringify(material);
			};
			const sha = env.PREVIEW_PRIVATE_SHA;
			const supply = (delivery) =>
				provisionPreviewDeployMaterials(
					slot,
					sha,
					delivery,
					kube,
					approvedPreviewConfig("p3", slot.laneRoot, sha, false, kube),
				);
			if (fault === "four-bindings")
				for (const invalid of [
					files,
					{
						files,
						initialTrial: encoded({ ...record, payer: hash("unrelated") }),
					},
					{
						files: {
							...files,
							"material/relay-key": encode("unrelated".repeat(5)),
						},
						initialTrial: encoded(record),
					},
				])
					await assert.rejects(supply(invalid), {
						message: "PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE",
					});
			assert.equal(writes, 0);
			const delivery = { files, initialTrial: encoded(record) };
			if (
				[
					"wrong-installation",
					"ambiguous-template",
					"static-admission",
				].includes(fault)
			) {
				await assert.rejects(supply(delivery), {
					message: "PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE",
				});
				assert.equal(writes, 0);
				assert(
					!fs.existsSync(
						join(slot.laneRoot, ".secrets/p3/material/.initial-trial"),
					),
				);
				return;
			}
			await supply(delivery);
			assert.equal(writes, 1);
			reading = true;
			const current = await projectPreviewDeployMaterials(
				slot,
				env,
				kube,
				window,
			);
			const path = join(slot.laneRoot, ".secrets/p3/material/.initial-trial");
			assert.equal(fs.statSync(path).mode & 0o777, 0o600);
			assert.deepEqual(JSON.parse(fs.readFileSync(path)), record);
			assert.equal(typeof current.initialRegistry, "function");
			return current;
		},
	};
}
