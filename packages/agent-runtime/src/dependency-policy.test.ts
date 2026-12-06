import { readdir, readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

const forbiddenImports = [
	"platform-core",
	"platform-store",
	"identity",
	"connection",
	"kubernetes",
	"model-catalog",
	"apps/",
];

describe("agent-runtime dependency direction", () => {
	it("depends only on approved Runtime protocol, browser and Checkpoint packages at runtime", async () => {
		const packageJson = JSON.parse(
			await readFile(new URL("../package.json", import.meta.url), "utf8"),
		) as { dependencies?: Record<string, string> };

		expect(Object.keys(packageJson.dependencies ?? {})).toEqual([
			"@agent-infra/contracts",
			// #3226：与 ObjectStorage Adapter 共用按实际字节识别媒体类型的唯一实现。
			"@agent-infra/file-content",
			"@agentclientprotocol/sdk",
			"@anthropic-ai/claude-agent-sdk",
			"@earendil-works/pi-ai",
			"@earendil-works/pi-coding-agent",
			"@getpaseo/client",
			"@modelcontextprotocol/sdk",
			"@streamparser/json",
			"ajv",
			"eventsource-parser",
			// #3226：按 CommonMark 解析最终回答中的 sandbox: 引用，与 Web 渲染同一版本。
			"mdast-util-from-markdown",
			"playwright-core",
			// #4983：Runtime Host 和存量 PVC 归档 Pod 共用固定格式的检查点打包器。
			"tar-stream",
			// #4614：读取部署 SKILL.md 的 YAML 元数据并拒绝解析错误和警告。
			"yaml",
			"zod",
		]);
		expect(packageJson.dependencies?.["@streamparser/json"]).toBe("0.0.26");
		expect(packageJson.dependencies?.["@earendil-works/pi-ai"]).toBe("0.99.2");
		expect(packageJson.dependencies?.["@getpaseo/client"]).toBe("0.17.4");
		expect(packageJson.dependencies?.["@modelcontextprotocol/sdk"]).toBe(
			"1.30.0",
		);
		expect(packageJson.dependencies?.["mdast-util-from-markdown"]).toBe(
			"2.0.3",
		);
		expect(packageJson.dependencies?.["tar-stream"]).toBe("3.2.1");
		expect(packageJson.dependencies?.yaml).toBe("2.8.3");
	});

	it("keeps Platform, identity, Connection, and deployment modules out of production imports", async () => {
		const sourceDirectory = new URL("./", import.meta.url);
		const productionSources = (await readdir(sourceDirectory))
			.filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
			.sort();
		const source = (
			await Promise.all(
				productionSources.map((name) =>
					readFile(new URL(name, sourceDirectory), "utf8"),
				),
			)
		).join("\n");
		const imports = [
			...source.matchAll(/(?:from\s+|import\s*\()["']([^"']+)/g),
		].map((match) => match[1] ?? "");

		for (const forbidden of forbiddenImports) {
			expect(
				imports.some((specifier) =>
					// The canonical shared Consumer type is a contracts subpath, not
					// a Connection domain/adapter import (Spec §13.5.4 and HLD §12.1).
					// The installation TLS transport belongs to this package.
					forbidden === "connection" &&
					[
						"@agent-infra/contracts/connection-consumer-profile",
						"./connection-install-tls.js",
					].includes(specifier)
						? false
						: forbidden === "connection"
							? /(?:^|\/)connection(?:[-/]|$)/.test(specifier)
							: specifier.includes(forbidden),
				),
				`forbidden runtime import: ${forbidden}`,
			).toBe(false);
		}
	});
});
