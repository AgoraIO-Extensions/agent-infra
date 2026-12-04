import { createServer } from "node:http";
import { createAgentVolumeReclamationV1 } from "@agent-infra/platform-core";
import { KubeConfig } from "@kubernetes/client-node";
import { expect, it, vi } from "vitest";
import { agentVolumeHasSandboxDeclarationV1 } from "./agent-volume-sandbox-declarations.js";

const namespace = "agent-infra";
const claimName = "agent-a51d7389ba2cb760d233154216317fce-data";
const listPath = `/apis/agents.x-k8s.io/v1beta1/namespaces/${namespace}/sandboxes`;
const discovery = (groups: unknown) => ({
	apiVersion: "v1",
	kind: "APIGroupList",
	groups,
});
const sandbox = (spec: unknown) => ({
	apiVersion: "agents.x-k8s.io/v1beta1",
	kind: "Sandbox",
	spec: { podTemplate: { spec } },
});
const podSpec = (volumes: unknown[]) => ({
	containers: [{ name: "fixture", image: "fixture:latest" }],
	volumes,
});
const page = (
	items: unknown[],
	metadata: unknown = { resourceVersion: "42" },
) => ({
	apiVersion: "agents.x-k8s.io/v1beta1",
	kind: "SandboxList",
	items,
	metadata,
});

async function withSandboxApi(
	responses: Record<string, { body: unknown; status?: number }>,
	run: (check: () => Promise<boolean>, paths: string[]) => Promise<void>,
) {
	const paths: string[] = [];
	const server = createServer((request, reply) => {
		const path = request.url ?? "";
		paths.push(path);
		const response = responses[path];
		reply.statusCode = response?.status ?? (response ? 200 : 404);
		reply.setHeader("Content-Type", "application/json");
		reply.end(JSON.stringify(response?.body ?? {}));
	});
	try {
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("Missing test server");
		const config = new KubeConfig();
		config.loadFromOptions({
			clusters: [
				{
					name: "cluster",
					server: `http://127.0.0.1:${address.port}`,
					skipTLSVerify: true,
				},
			],
			users: [],
			contexts: [{ name: "current", cluster: "cluster", user: "" }],
			currentContext: "current",
		});
		await run(
			() => agentVolumeHasSandboxDeclarationV1(config, namespace, claimName),
			paths,
		);
	} finally {
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
	}
}

const discovered = {
	body: discovery([{ name: "agents.x-k8s.io" }]),
};
const firstPage = {
	body: page([], { resourceVersion: "42", continue: "next" }),
};
const nextPagePath = `${listPath}?continue=next`;

it("runs the declaration scan across every page and finds a dormant claim", async () => {
	await withSandboxApi(
		{
			"/apis": discovered,
			[listPath]: firstPage,
			[nextPagePath]: {
				body: page([
					sandbox(
						podSpec([
							{ name: "old-skill", persistentVolumeClaim: { claimName } },
						]),
					),
				]),
			},
		},
		async (check, paths) => {
			await expect(check()).resolves.toBe(true);
			expect(paths).toEqual(["/apis", listPath, nextPagePath]);
		},
	);
});

it("confirms absence for complete discovery or a fully read list with no matching claim", async () => {
	await withSandboxApi(
		{ "/apis": { body: { kind: "APIGroupList", groups: [{ name: "apps" }] } } },
		async (check, paths) => {
			await expect(check()).resolves.toBe(false);
			expect(paths).toEqual(["/apis"]);
		},
	);
	await withSandboxApi(
		{
			"/apis": discovered,
			[listPath]: firstPage,
			[nextPagePath]: {
				body: page([
					{
						spec: {
							podTemplate: {
								spec: {
									containers: [{ name: "fixture", image: "fixture:latest" }],
								},
							},
						},
					},
					sandbox(
						podSpec([
							{ name: "ephemeral-workspace", emptyDir: {} },
							{
								name: "another-claim",
								persistentVolumeClaim: { claimName: "foreign" },
							},
						]),
					),
				]),
			},
		},
		async (check, paths) => {
			await expect(check()).resolves.toBe(false);
			expect(paths).toEqual(["/apis", listPath, nextPagePath]);
		},
	);
});

const unknownReads: Array<
	[string, Record<string, { body: unknown; status?: number }>]
> = [
	["discovery group without a name", { "/apis": { body: discovery([{}]) } }],
	["string in discovery groups", { "/apis": { body: discovery("") } }],
	[
		"invalid discovery group name",
		{ "/apis": { body: discovery([{ name: 3 }]) } },
	],
	["untyped discovery envelope", { "/apis": { body: { groups: [] } } }],
	["denied list", { [listPath]: { body: {}, status: 403 } }],
	["missing template spec", { [listPath]: { body: page([{ spec: {} }]) } }],
	["primitive template spec", { [listPath]: { body: page([sandbox(1)]) } }],
	["array template spec", { [listPath]: { body: page([sandbox([])]) } }],
	["missing pod fields", { [listPath]: { body: page([sandbox({})]) } }],
	[
		"invalid volume",
		{ [listPath]: { body: page([sandbox(podSpec([false]))]) } },
	],
	[
		"unidentified volume source",
		{
			[listPath]: {
				body: page([sandbox(podSpec([{ name: "data", unknownVolume: {} }]))]),
			},
		},
	],
	[
		"null PVC source",
		{
			[listPath]: {
				body: page([
					sandbox(podSpec([{ name: "data", persistentVolumeClaim: null }])),
				]),
			},
		},
	],
	[
		"invalid PVC claim name",
		{
			[listPath]: {
				body: page([
					sandbox(
						podSpec([
							{ name: "data", persistentVolumeClaim: { claimName: 7 } },
						]),
					),
				]),
			},
		},
	],
	[
		"missing list metadata",
		{ [listPath]: { body: { ...page([]), metadata: undefined } } },
	],
	[
		"malformed continuation",
		{
			[listPath]: {
				body: page([], { resourceVersion: "42", continue: false }),
			},
		},
	],
	[
		"missing continuation",
		{
			[listPath]: {
				body: page([], { resourceVersion: "42", remainingItemCount: 1 }),
			},
		},
	],
	[
		"repeated continuation",
		{ [listPath]: firstPage, [nextPagePath]: firstPage },
	],
	[
		"missing items from an earlier page count",
		{
			[listPath]: {
				body: page([], {
					resourceVersion: "42",
					continue: "next",
					remainingItemCount: 1,
				}),
			},
			[nextPagePath]: { body: page([]) },
		},
	],
	[
		"changed snapshot",
		{
			[listPath]: firstPage,
			[nextPagePath]: { body: page([], { resourceVersion: "43" }) },
		},
	],
	[
		"inaccessible later page",
		{ [listPath]: firstPage, [nextPagePath]: { body: {}, status: 403 } },
	],
];

it.each(unknownReads)(
	"blocks dry-run and execution when Kubernetes reports %s",
	async (_reason, responses) => {
		await withSandboxApi(
			{ "/apis": discovered, ...responses },
			async (check) => {
				const target = {
					agentId: "agent-a",
					namespace,
					name: claimName,
					uid: "pvc-1",
					resourceVersion: "12",
				};
				const binding = {
					...target,
					controllerUid: "controller-1",
					workloadRevision: 4,
					fence: 2,
				};
				const remove = vi.fn(async () => {});
				const record = vi.fn(async () => {});
				const command = createAgentVolumeReclamationV1({
					policy: { namespace, retainedAgentIds: [] },
					store: {
						find: async () => binding,
						inspect: async () => null,
						locked: async (_target, apply) =>
							apply({ binding, journal: null, record }),
					},
					volumes: {
						read: async () => target,
						unreferenced: async () => !(await check()),
						remove,
					},
				});
				await expect(command.dryRun([target.agentId])).rejects.toThrow();
				await expect(command.execute(target)).rejects.toThrow();
				expect(record).not.toHaveBeenCalled();
				expect(remove).not.toHaveBeenCalled();
			},
		);
	},
);
