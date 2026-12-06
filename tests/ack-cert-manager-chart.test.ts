import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import { parseAllDocuments, stringify } from "yaml";
import {
	checkExistingInputs,
	requiredInputs,
} from "../deploy/ack/bootstrap-inputs.ts";
import { atomicRolloutPeerV1 } from "../deploy/ack/networkpolicy-enforcement.mjs";

const chart = "deploy/ack/chart";
const exactHost = "apps.example.test";

type ChartResource = {
	kind?: string;
	metadata?: {
		name?: string;
		namespace?: string;
		annotations?: Record<string, string>;
	};
	spec?: {
		acme?: {
			disableAccountKeyGeneration?: boolean;
			privateKeySecretRef?: { name?: string };
			solvers?: Array<{ selector?: { dnsNames?: string[] } }>;
		};
		dnsNames?: string[];
		secretName?: string;
		issuerRef?: { name?: string };
	};
};

const renderManifest = (...args: string[]) =>
	execFileSync("helm", ["template", "cert-manager-test", chart, ...args], {
		encoding: "utf8",
	});

const render = (...args: string[]): ChartResource[] =>
	parseAllDocuments(renderManifest(...args))
		.map((document) => document.toJSON() as ChartResource)
		.filter((document) => Boolean(document));

const certManagerResources = (documents: ChartResource[]) =>
	documents.filter((document) =>
		["Issuer", "Certificate"].includes(document.kind ?? ""),
	);

const certManagerArgs = (
	options: {
		readonly databaseOnly?: boolean;
		readonly authorizationRef?: string;
		readonly dnsName?: string;
	} = {},
) => [
	...(options.databaseOnly
		? ["--set", "bootstrap.databaseOnly=true", "--set", "postgres.enabled=true"]
		: []),
	"--set",
	"certManager.enabled=true",
	"--set",
	"certManager.renewalOwner=sre-pki",
	"--set",
	"certManager.issuer.name=agent-infra-apps-letsencrypt-prod",
	"--set",
	"certManager.issuer.accountSecretName=d-letsencrypt-account",
	...(options.authorizationRef
		? [
				"--set",
				`certManager.issuer.acmeAuthorizationRef=${options.authorizationRef}`,
			]
		: []),
	"--set",
	"certManager.certificate.name=agent-infra-apps-tls",
	"--set",
	"certManager.certificate.secretName=agent-infra-apps-tls",
	"--set",
	`certManager.certificate.dnsNames[0]=${options.dnsName ?? exactHost}`,
];

test("CERT-B stays default-off and renders no cert-manager resources", () => {
	assert.deepEqual(certManagerResources(render()), []);
});

test("CERT-B does not render during database-only bootstrap", () => {
	assert.deepEqual(
		certManagerResources(
			render(
				...certManagerArgs({
					databaseOnly: true,
					authorizationRef: "workorder-26458",
				}),
			),
		),
		[],
	);
});

test("CERT-B opt-in renders the configured Issuer and Certificate without key material", () => {
	const resources = certManagerResources(
		render(
			"--namespace",
			"agent-infra-d-ws-1103",
			...certManagerArgs({ authorizationRef: "workorder-26458" }),
		),
	);
	assert.deepEqual(resources.map((resource) => resource.kind).sort(), [
		"Certificate",
		"Issuer",
	]);
	const issuer = resources.find((resource) => resource.kind === "Issuer");
	const certificate = resources.find(
		(resource) => resource.kind === "Certificate",
	);
	assert(issuer?.metadata && issuer.spec?.acme && certificate?.spec);
	assert.equal(issuer.metadata.namespace, "agent-infra-d-ws-1103");
	assert.equal(issuer.spec.acme.disableAccountKeyGeneration, true);
	assert.equal(
		issuer.spec.acme.privateKeySecretRef?.name,
		"d-letsencrypt-account",
	);
	assert.deepEqual(issuer.spec.acme.solvers?.[0]?.selector?.dnsNames, [
		exactHost,
	]);
	assert.equal(
		issuer.metadata.annotations?.[
			"agent-infra.agora.io/acme-authorization-ref"
		],
		"workorder-26458",
	);
	assert.deepEqual(certificate.spec.dnsNames, [exactHost]);
	assert.equal(certificate.spec.secretName, "agent-infra-apps-tls");
	assert.equal(certificate.spec.issuerRef?.name, issuer.metadata.name);
});

test("the deployment gates reserve the file credential Secret from the namespaced ACME Issuer", async (t) => {
	const workloadNamespace = "fixture-workload";
	const name = "d-letsencrypt-account";
	const args = [
		"--namespace",
		"fixture-history",
		"--set",
		`workloadNamespace=${workloadNamespace}`,
		...certManagerArgs({ authorizationRef: "fixture-approval" }),
		"--set",
		"files.enabled=true",
		"--set",
		"configuration.enabled=true",
		...["api", "worker"].flatMap((component) => [
			"--set-string",
			`configuration.${component}.configuration\\.mjs=${Buffer.from("export const fixture = 1;").toString("base64")}`,
		]),
	];
	const aliased = renderManifest(
		...args,
		"--set",
		`files.storageCredentialsSecretRef.name=${name}`,
	);
	await t.test("ordinary input discovery rejects the alias", () => {
		assert.throws(
			() => requiredInputs(aliased, "fixture-history"),
			/FILE_STORAGE_CREDENTIALS_ALIAS/,
		);
	});
	await t.test("deploy rejects the alias before reading Kubernetes", () => {
		let reads = 0;
		assert.throws(
			() =>
				checkExistingInputs(
					aliased,
					() => {
						reads++;
						throw new Error("unexpected Kubernetes reader");
					},
					workloadNamespace,
				),
			/FILE_STORAGE_CREDENTIALS_ALIAS/,
		);
		assert.equal(reads, 0);
	});
	await t.test("atomic rollout rejects the alias", () => {
		assert.throws(() => atomicRolloutPeerV1(aliased, workloadNamespace), {
			code: "FILE_STORAGE_CREDENTIALS_ALIAS",
		});
	});

	const dedicated = renderManifest(
		...args,
		"--set",
		"files.storageCredentialsSecretRef.name=fixture-file-storage",
	);
	assert.doesNotThrow(() => atomicRolloutPeerV1(dedicated, workloadNamespace));
	const dependencies = requiredInputs(dedicated, "fixture-history");
	assert.equal(
		dependencies.find((entry) => entry.externalStorageCredentials)?.namespace,
		workloadNamespace,
	);
	assert(!dependencies.some((entry) => entry.name === name));

	const documents = parseAllDocuments(aliased)
		.map((document) => document.toJSON())
		.filter(Boolean);
	documents.find((object) => object.kind === "Issuer").metadata.namespace =
		"other-workload";
	const separateNamespaces = documents
		.map((document) => stringify(document))
		.join("---\n");
	assert.doesNotThrow(() =>
		requiredInputs(separateNamespaces, "fixture-history"),
	);
});

test("the Issuer and Certificate keep numeric and boolean-like namespaces as strings", () => {
	for (const namespace of ["123", "true", "no", "null"]) {
		for (const options of [
			["--namespace", namespace],
			[
				"--namespace",
				"history",
				"--set-string",
				`workloadNamespace=${namespace}`,
			],
		]) {
			const resources = certManagerResources(
				render(
					...options,
					...certManagerArgs({ authorizationRef: "owner-decision" }),
				),
			);
			assert.deepEqual(resources.map((resource) => resource.kind).sort(), [
				"Certificate",
				"Issuer",
			]);
			for (const resource of resources)
				assert.equal(resource.metadata?.namespace, namespace);
		}
	}
});

test("CERT-B rejects an enabled configuration without an authorization reference", () => {
	const result = spawnSync(
		"helm",
		["template", "cert-manager-test", chart, ...certManagerArgs()],
		{ encoding: "utf8" },
	);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /acmeAuthorizationRef|certManager/);
});

test("CERT-B rejects wildcard DNS names", () => {
	const result = spawnSync(
		"helm",
		[
			"template",
			"cert-manager-test",
			chart,
			...certManagerArgs({
				authorizationRef: "workorder-26458",
				dnsName: "*.example.test",
			}),
		],
		{ encoding: "utf8" },
	);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /dnsNames|certManager/);
});

test("existing D Issuer renders only the exact Certificate without account input or Issuer ownership", () => {
	const resources = certManagerResources(
		render(
			"--namespace",
			"agent-infra-d-ws-1103",
			...certManagerArgs({ authorizationRef: "owner-decision" }),
			"--set",
			"certManager.issuer.create=false",
			"--set",
			"certManager.issuer.name=d-letsencrypt-prod",
			"--set",
			"certManager.issuer.accountSecretName=",
		),
	);
	assert.equal(resources.length, 1);
	assert.equal(resources[0]?.kind, "Certificate");
	assert.equal(resources[0]?.spec?.issuerRef?.name, "d-letsencrypt-prod");
	assert.deepEqual(resources[0]?.spec?.dnsNames, [exactHost]);
	assert.equal(resources[0]?.spec?.secretName, "agent-infra-apps-tls");
});
test("existing Issuer references accept a namespace-scoped issuer name", () => {
	const resources = certManagerResources(
		render(
			"--namespace",
			"another-environment",
			...certManagerArgs({ authorizationRef: "owner-decision" }),
			"--set",
			"certManager.issuer.create=false",
			"--set",
			"certManager.issuer.name=shared-issuer",
			"--set",
			"certManager.issuer.accountSecretName=",
		),
	);
	assert.deepEqual(
		resources.map((resource) => resource.kind),
		["Certificate"],
	);
	assert.equal(resources[0]?.spec?.issuerRef?.name, "shared-issuer");
});

test("existing Issuer references reject an invalid issuer name", () => {
	const result = spawnSync(
		"helm",
		[
			"template",
			"cert-manager-test",
			chart,
			...certManagerArgs({ authorizationRef: "owner-decision" }),
			"--set",
			"certManager.issuer.create=false",
			"--set",
			"certManager.issuer.name=invalid/name",
		],
		{ encoding: "utf8" },
	);
	assert.notEqual(result.status, 0);
});
test("existing Issuer reference still requires authorization and remains disabled during bootstrap", () => {
	const args = [
		"--namespace",
		"agent-infra-d-ws-1103",
		...certManagerArgs(),
		"--set",
		"certManager.issuer.create=false",
		"--set",
		"certManager.issuer.name=d-letsencrypt-prod",
	];
	assert.notEqual(
		spawnSync("helm", ["template", "cert-manager-test", chart, ...args], {
			encoding: "utf8",
		}).status,
		0,
	);
	assert.deepEqual(
		certManagerResources(
			render(
				...args,
				"--set",
				"certManager.issuer.acmeAuthorizationRef=owner-decision",
				"--set",
				"bootstrap.databaseOnly=true",
				"--set",
				"postgres.enabled=true",
			),
		),
		[],
	);
	assert.deepEqual(
		certManagerResources(render(...args, "--set", "certManager.enabled=false")),
		[],
	);
});
