import { createServer } from "node:http";
import { KubeConfig } from "@kubernetes/client-node";
import { expect, it } from "vitest";
import { agentVolumeHasSandboxDeclarationV1 } from "./agent-volume-sandbox-declarations.js";

it("detects a dormant Sandbox claim and fails closed when declared API evidence is incomplete", async () => {
	const namespace = "agent-infra";
	const claimName = "agent-fixture-data";
	let response: "absent" | "reference" | "other" | "forbidden" | "malformed" =
		"reference";
	const paths: string[] = [];
	const server = createServer((request, reply) => {
		paths.push(request.url ?? "");
		reply.setHeader("Content-Type", "application/json");
		if (request.url === "/apis") {
			reply.end(
				JSON.stringify({
					groups: response === "absent" ? [] : [{ name: "agents.x-k8s.io" }],
				}),
			);
			return;
		}
		if (response === "forbidden") reply.statusCode = 403;
		const items = [
			{
				spec: {
					podTemplate: {
						spec: {
							volumes: [
								{
									persistentVolumeClaim: {
										claimName: response === "reference" ? claimName : "foreign",
									},
								},
							],
						},
					},
				},
			},
		];
		reply.end(
			JSON.stringify(
				response === "malformed" ? { items: [{ spec: {} }] } : { items },
			),
		);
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
		const check = () =>
			agentVolumeHasSandboxDeclarationV1(config, namespace, claimName);
		await expect(check()).resolves.toBe(true);
		expect(paths).toEqual([
			"/apis",
			`/apis/agents.x-k8s.io/v1beta1/namespaces/${namespace}/sandboxes`,
		]);
		response = "other";
		await expect(check()).resolves.toBe(false);
		response = "forbidden";
		await expect(check()).rejects.toThrow();
		response = "malformed";
		await expect(check()).rejects.toThrow();
		response = "absent";
		paths.length = 0;
		await expect(check()).resolves.toBe(false);
		expect(paths).toEqual(["/apis"]);
	} finally {
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
	}
});
