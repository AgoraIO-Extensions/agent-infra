import { createServer } from "node:http";
import type { AgentVolumeReclamationStoreV1 } from "@agent-infra/platform-core";
import { KubeConfig } from "@kubernetes/client-node";
import { expect, it, vi } from "vitest";
import { runAgentVolumeReclamationV1 } from "./agent-volume-reclamation-cli.js";

const target = {
	agentId: "agent-a",
	namespace: "agent-infra",
	name: "agent-a51d7389ba2cb760d233154216317fce-data",
	uid: "claim-1",
	resourceVersion: "12",
};
const { namespace } = target;
const binding = {
	...target,
	controllerUid: "controller-1",
	fence: 2,
	workloadRevision: 4,
};
const controllerName = target.name.slice(0, -"-data".length);
const annotations = {
	"agent-infra.agora.io/agent-id": target.agentId,
	"agent-infra.agora.io/fence": "2",
};
const volume = {
	apiVersion: "v1",
	kind: "PersistentVolumeClaim",
	metadata: {
		namespace,
		name: target.name,
		uid: target.uid,
		resourceVersion: target.resourceVersion,
		annotations,
		labels: { "agent-infra.agora.io/agent": controllerName },
	},
	spec: { volumeName: "bound-volume" },
	status: { phase: "Bound" },
};
const controller = {
	metadata: {
		namespace,
		name: controllerName,
		uid: binding.controllerUid,
		generation: 4,
		annotations,
		labels: { "agent-infra.agora.io/revision": "4" },
	},
	spec: {
		replicas: 0,
		template: {
			spec: {
				containers: [{ name: "host" }],
				volumes: [
					{
						name: "workspace",
						persistentVolumeClaim: { claimName: target.name },
					},
				],
			},
		},
	},
	status: { replicas: 0, observedGeneration: 4 },
};

const pvcListPath = `/api/v1/namespaces/${namespace}/persistentvolumeclaims`;

function snapshot(items: unknown[], pagination: Record<string, unknown> = {}) {
	return {
		apiVersion: "v1",
		kind: "PersistentVolumeClaimList",
		metadata: { resourceVersion: "42", ...pagination },
		items,
	};
}

function clone(
	field: "dataSource" | "dataSourceRef",
	sourceName = target.name,
) {
	return {
		metadata: {
			namespace,
			name: "pending-clone",
			uid: "claim-2",
			resourceVersion: "20",
		},
		spec: {
			[field]: { kind: "PersistentVolumeClaim", name: sourceName },
		},
		status: { phase: "Pending" },
	};
}

type ClaimList = (query: URLSearchParams) => {
	body: unknown;
	status?: number;
	contentRange?: string;
};

async function withOperator(
	list: ClaimList,
	run: (operator: {
		dryRun: () => Promise<unknown>;
		execute: () => Promise<unknown>;
		record: ReturnType<typeof vi.fn>;
		remove: ReturnType<typeof vi.fn>;
	}) => Promise<void>,
) {
	let removed = false;
	const remove = vi.fn(() => {
		removed = true;
	});
	let journal: "started" | "completed" | null = null;
	const record = vi.fn(async (status: "started" | "completed") => {
		journal = status;
	});
	const store: AgentVolumeReclamationStoreV1 = {
		find: async () => binding,
		inspect: async () => journal,
		locked: async (_target, apply) => apply({ binding, journal, record }),
	};
	const server = createServer((request, reply) => {
		const url = new URL(request.url ?? "/", "http://localhost");
		const { pathname } = url;
		let body: unknown;
		reply.setHeader("Content-Type", "application/json");
		reply.setHeader("Connection", "close");
		if (pathname === "/apis") {
			body = { apiVersion: "v1", kind: "APIGroupList", groups: [] };
		} else if (pathname === "/api/v1" || pathname === "/apis/apps/v1") {
			const resources =
				pathname === "/api/v1"
					? [
							{ name: "persistentvolumeclaims", kind: "PersistentVolumeClaim" },
							{ name: "pods", kind: "Pod" },
						]
					: [{ name: "statefulsets", kind: "StatefulSet" }];
			body = {
				apiVersion: "v1",
				kind: "APIResourceList",
				groupVersion: pathname === "/api/v1" ? "v1" : "apps/v1",
				resources: resources.map((resource) => ({
					...resource,
					namespaced: true,
				})),
			};
		} else if (pathname === pvcListPath) {
			const response = list(url.searchParams);
			reply.statusCode = response.status ?? 200;
			if (response.contentRange)
				reply.setHeader("Content-Range", response.contentRange);
			body = response.body;
		} else if (pathname === `${pvcListPath}/${target.name}`) {
			if (request.method === "DELETE") {
				remove();
				body = { apiVersion: "v1", kind: "Status", status: "Success" };
			} else if (removed) {
				reply.statusCode = 404;
				body = { apiVersion: "v1", kind: "Status", reason: "NotFound" };
			} else {
				body = volume;
			}
		} else {
			const kinds: Record<string, readonly [string, string]> = {
				pods: ["v1", "Pod"],
				statefulsets: ["apps/v1", "StatefulSet"],
				deployments: ["apps/v1", "Deployment"],
				replicasets: ["apps/v1", "ReplicaSet"],
				daemonsets: ["apps/v1", "DaemonSet"],
				jobs: ["batch/v1", "Job"],
				cronjobs: ["batch/v1", "CronJob"],
			};
			const listType = kinds[pathname.split("/").at(-1) ?? ""];
			if (listType) {
				const [apiVersion, kind] = listType;
				body = {
					apiVersion,
					kind: `${kind}List`,
					items: kind === "StatefulSet" ? [controller] : [],
				};
			} else {
				reply.statusCode = 404;
				body = { apiVersion: "v1", kind: "Status", reason: "NotFound" };
			}
		}
		reply.end(JSON.stringify(body));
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
					name: "fixture",
					server: `http://127.0.0.1:${address.port}`,
					skipTLSVerify: true,
				},
			],
			users: [{ name: "fixture" }],
			contexts: [{ name: "fixture", cluster: "fixture", user: "fixture" }],
			currentContext: "fixture",
		});
		const policy = { namespace, retainedAgentIds: [] };
		await run({
			dryRun: () =>
				runAgentVolumeReclamationV1(
					"dry-run",
					policy,
					[target.agentId],
					config,
					store,
				),
			execute: () =>
				runAgentVolumeReclamationV1("execute", policy, target, config, store),
			record,
			remove,
		});
	} finally {
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
	}
}

it("keeps an eligible candidate when the namespace claims reference another source", async () => {
	await withOperator(
		(query) => ({
			body:
				query.get("continue") === "next/+="
					? snapshot([clone("dataSource", "another-source")])
					: snapshot([volume], { continue: "next/+=", remainingItemCount: 1 }),
		}),
		async ({ dryRun, execute, record, remove }) => {
			await expect(dryRun()).resolves.toEqual([target]);
			await expect(execute()).resolves.toBe("completed");
			expect(remove).toHaveBeenCalledOnce();
			expect(record.mock.calls).toEqual([["started"], ["completed"]]);
		},
	);
});

it.each(["dataSource", "dataSourceRef"] as const)(
	"retains the source of an existing Pending claim using %s",
	async (field) => {
		await withOperator(
			(query) => ({
				body: query.get("continue")
					? snapshot([clone(field)])
					: snapshot([volume], { continue: "next", remainingItemCount: 1 }),
			}),
			async ({ dryRun, execute, record, remove }) => {
				await expect.soft(dryRun()).resolves.toEqual([]);
				await expect
					.soft(execute())
					.rejects.toThrow("AGENT_VOLUME_NOT_ELIGIBLE");
				expect.soft(remove).not.toHaveBeenCalled();
				expect.soft(record).not.toHaveBeenCalled();
			},
		);
	},
);

const unknownLists: Record<string, ClaimList> = {
	"HTTP partial content": () => ({ status: 206, body: snapshot([volume]) }),
	"Content-Range on HTTP 200": () => ({
		body: snapshot([volume]),
		contentRange: "items 0-0/2",
	}),
	"missing LIST permission": () => ({ status: 403, body: { kind: "Status" } }),
	"malformed items": () => ({ body: { ...snapshot([]), items: {} } }),
	"missing target identity": () => ({ body: snapshot([]) }),
	"same name with a different UID": () => ({
		body: snapshot([
			{ ...volume, metadata: { ...volume.metadata, uid: "new" } },
		]),
	}),
	"a malformed data source": () => ({
		body: snapshot([
			volume,
			{ ...clone("dataSourceRef"), spec: { dataSourceRef: {} } },
		]),
	}),
	"a page from a different snapshot": (query) => ({
		body: query.get("continue")
			? snapshot([clone("dataSource", "another-source")], {
					resourceVersion: "43",
				})
			: snapshot([volume], { continue: "next", remainingItemCount: 1 }),
	}),
	"a duplicate claim across pages": (query) => ({
		body: query.get("continue")
			? snapshot([volume])
			: snapshot([volume], { continue: "next", remainingItemCount: 1 }),
	}),
	"unaccounted-for remaining items": (query) => ({
		body: query.get("continue")
			? snapshot([])
			: snapshot([volume], { continue: "next", remainingItemCount: 1 }),
	}),
};
it.each(Object.entries(unknownLists))(
	"preserves the volume on %s",
	async (_case, list) => {
		await withOperator(list, async ({ dryRun, execute, record, remove }) => {
			await expect(dryRun()).rejects.toThrow(
				"AGENT_VOLUME_CLAIM_SOURCES_UNKNOWN",
			);
			await expect(execute()).rejects.toThrow(
				"AGENT_VOLUME_CLAIM_SOURCES_UNKNOWN",
			);
			expect(remove).not.toHaveBeenCalled();
			expect(record).not.toHaveBeenCalled();
		});
	},
);

it("rechecks clone sources immediately before deleting an approved volume", async () => {
	let snapshots = 0;
	await withOperator(
		() => ({
			body: snapshot(
				++snapshots < 3 ? [volume] : [volume, clone("dataSourceRef")],
			),
		}),
		async ({ dryRun, execute, record, remove }) => {
			await expect(dryRun()).resolves.toEqual([target]);
			await expect(execute()).rejects.toThrow("AGENT_VOLUME_NOT_ELIGIBLE");
			expect(remove).not.toHaveBeenCalled();
			expect(record.mock.calls).toEqual([["started"]]);
		},
	);
});
