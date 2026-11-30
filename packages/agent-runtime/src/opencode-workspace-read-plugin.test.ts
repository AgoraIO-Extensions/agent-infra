import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { preparedOpenCodeWorkspaceRead } from "./opencode-workspace-read-path.js";
import workspaceReadPlugin from "./opencode-workspace-read-plugin.js";

test("native Read keeps the authorized file across an ordinary save, scopes each call and releases the descriptor", async () => {
	const base = await realpath(await mkdtemp(join(tmpdir(), "opencode-read-")));
	const workspace = join(base, "workspace");
	const other = join(base, "other");
	const root = join(base, "private");
	const name = "report.txt";
	const path = join(workspace, name);
	const call = { tool: "read", callID: "first" };
	try {
		await Promise.all([workspace, other, root].map((p) => mkdir(p)));
		await Promise.all([
			writeFile(path, "first version"),
			writeFile(join(other, name), "other workspace"),
		]);
		vi.stubEnv("AGENT_INFRA_OPENCODE_WORKSPACE", workspace);
		vi.stubEnv("AGENT_INFRA_OPENCODE_READ_ROOT", root);
		const plugin = await workspaceReadPlugin();
		const arguments_ = { args: { filePath: name } };
		await plugin["tool.execute.before"](call, arguments_);
		const view = arguments_.args.filePath;
		expect(view).not.toBe(path);
		expect(
			await preparedOpenCodeWorkspaceRead(root, workspace, call.callID, path),
		).toBe(true);
		expect(
			await preparedOpenCodeWorkspaceRead(root, workspace, call.callID, view),
		).toBe(false);
		expect(
			await preparedOpenCodeWorkspaceRead(
				root,
				workspace,
				"different-call",
				path,
			),
		).toBe(false);
		expect(
			await preparedOpenCodeWorkspaceRead(
				root,
				other,
				call.callID,
				join(other, name),
			),
		).toBe(false);
		await writeFile(join(workspace, "saved.txt"), "second version");
		await rename(join(workspace, "saved.txt"), path);
		expect(await readFile(view, "utf8")).toBe("first version");
		const report = {
			title: view,
			output: `<path>${view}</path>\nfirst version`,
			metadata: { display: { path: view } },
		};
		await plugin["tool.execute.after"](call, report);
		expect(report).toEqual({
			title: name,
			output: `<path>${path}</path>\nfirst version`,
			metadata: { display: { path } },
		});
		expect(
			await preparedOpenCodeWorkspaceRead(root, workspace, call.callID, path),
		).toBe(false);
		const next = { args: { filePath: path } };
		await plugin["tool.execute.before"]({ ...call, callID: "second" }, next);
		expect(await readFile(next.args.filePath, "utf8")).toBe("second version");
		await plugin.event({
			event: {
				type: "message.part.updated",
				properties: {
					part: { type: "tool", callID: "second", state: { status: "error" } },
				},
			},
		});
		expect(
			await preparedOpenCodeWorkspaceRead(root, workspace, "second", path),
		).toBe(false);
	} finally {
		vi.unstubAllEnvs();
		await rm(base, { recursive: true, force: true });
	}
});

test("native Read lists only the requested directory's immediate names without opening their targets", async () => {
	const base = await realpath(
		await mkdtemp(join(tmpdir(), "opencode-directory-")),
	);
	const workspace = join(base, "workspace");
	const other = join(base, "other");
	const root = join(base, "private");
	const folder = join(workspace, "notes");
	try {
		await Promise.all([workspace, other, root].map((path) => mkdir(path)));
		await mkdir(folder);
		await writeFile(join(folder, "a b.txt"), "private file contents");
		await writeFile(join(other, "other.txt"), "another user's file");
		await symlink(other, join(workspace, "shortcut"));
		vi.stubEnv("AGENT_INFRA_OPENCODE_WORKSPACE", workspace);
		vi.stubEnv("AGENT_INFRA_OPENCODE_READ_ROOT", root);
		const plugin = await workspaceReadPlugin();
		for (const path of [workspace, folder]) {
			const call = { tool: "read", callID: path };
			const requested = path === workspace ? "." : `${path}/`;
			const args = { filePath: requested };
			await plugin["tool.execute.before"](call, { args });
			expect(args.filePath).not.toBe(requested);
			expect(
				await preparedOpenCodeWorkspaceRead(
					root,
					workspace,
					call.callID,
					requested,
				),
			).toBe(true);
			expect(
				await preparedOpenCodeWorkspaceRead(root, other, call.callID, other),
			).toBe(false);
			const entries = await readdir(args.filePath, { withFileTypes: true });
			expect(
				entries.map((e) => e.name + (e.isDirectory() ? "/" : "")).sort(),
			).toEqual(path === workspace ? ["notes/", "shortcut"] : ["a b.txt"]);
			if (path === folder)
				expect(await readFile(join(args.filePath, "a b.txt"), "utf8")).toBe("");
			else expect(await readdir(join(args.filePath, "notes"))).toEqual([]);
			const report = {
				title: args.filePath,
				output: `<path>${args.filePath}</path>\n<type>directory</type>`,
				metadata: { display: { path: args.filePath } },
			};
			await plugin["tool.execute.after"](call, report);
			expect(report.metadata.display.path).toBe(path);
			expect(report.output).toBe(
				`<path>${path}</path>\n<type>directory</type>`,
			);
			expect(
				await preparedOpenCodeWorkspaceRead(root, workspace, call.callID, path),
			).toBe(false);
		}
		const cancelled = { tool: "read", callID: "cancelled" };
		const preparation = plugin["tool.execute.before"](cancelled, {
			args: { filePath: workspace },
		});
		await plugin.event({
			event: {
				type: "message.part.updated",
				properties: {
					part: {
						type: "tool",
						callID: cancelled.callID,
						state: { status: "error" },
					},
				},
			},
		});
		await expect(preparation).rejects.toThrow(
			"RUNTIME_WORKSPACE_ACCESS_DENIED",
		);
		expect(await readdir(root)).toEqual([]);
		await expect(
			plugin["tool.execute.before"](
				{ tool: "read", callID: "shortcut" },
				{ args: { filePath: join(workspace, "shortcut") } },
			),
		).rejects.toThrow();
	} finally {
		vi.unstubAllEnvs();
		await rm(base, { recursive: true, force: true });
	}
});
