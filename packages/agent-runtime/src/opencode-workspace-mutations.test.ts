import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openCodeMutationHooks } from "./opencode-workspace-mutation-plugin.js";
import { openCodeWorkspaceMutations } from "./opencode-workspace-mutations.js";

test("the original tool and its single grant control a native workspace mutation", async () => {
	const base = await realpath(await mkdtemp(join(tmpdir(), "opencode-write-")));
	const workspace = join(base, "workspace");
	const root = join(base, "sockets");
	const scratch = join(base, "scratch");
	const file = join(workspace, "reports", "weekly.txt");
	try {
		await Promise.all([workspace, root, scratch].map((path) => mkdir(path)));
		const actions = openCodeWorkspaceMutations(workspace, () => root);
		let permitted = true;
		const permissions: string[] = [];
		const hooks = openCodeMutationHooks(
			workspace,
			root,
			scratch,
			async (id, bytes) => {
				await actions.commit(id, bytes, (_id, tool) => {
					permissions.push(tool);
					if (!permitted) throw new Error("expired");
				});
			},
		);
		const first = await hooks.prepare("write", "create", file);
		expect(
			await actions.identify("create", file, first + ".different"),
		).toBeUndefined();
		expect(
			await actions.identify("different-call", file, first),
		).toBeUndefined();
		expect(await actions.identify("create", file, first)).toBe("Write");
		await writeFile(first, "initial");
		await hooks.finish("create");
		expect(await readFile(file, "utf8")).toBe("initial");
		expect(new Set(permissions)).toEqual(new Set(["Write"]));
		await expect(
			actions.commit("create", Buffer.from("duplicate"), () => {}),
		).rejects.toThrow();
		const edit = await hooks.prepare("edit", "change", file);
		expect(await actions.identify("change", file, edit)).toBe("Edit");
		await writeFile(edit, "agent change");
		await writeFile(file, "new user save");
		await expect(hooks.finish("change")).rejects.toThrow();
		expect(await readFile(file, "utf8")).toBe("new user save");
		// Hold one write inside its input stream. A second call against the same
		// original must not pass its stale-content check and overwrite the first.
		const paused = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		for (const id of ["streaming", "overlap"]) {
			const path = await hooks.prepare("edit", id, file);
			expect(await actions.identify(id, file, path)).toBe("Edit");
		}
		async function* stream() {
			yield Buffer.from("partial");
			paused.resolve();
			await resume.promise;
			yield Buffer.from(" finish");
		}
		const started = actions.commit("streaming", stream(), () => {
			if (!permitted) throw new Error("expired");
		});
		await paused.promise;
		await expect(
			actions.commit("overlap", Buffer.from("other"), () => {}),
		).rejects.toThrow();
		permitted = false;
		resume.resolve();
		await expect(started).rejects.toThrow("expired");
		expect(await readFile(file, "utf8")).toBe("new user save");
		await Promise.all([hooks.release("streaming"), hooks.release("overlap")]);
		const revoked = await hooks.prepare("write", "revoked", file);
		expect(await actions.identify("revoked", file, revoked)).toBe("Write");
		await writeFile(revoked, "after expiration");
		permitted = false;
		await expect(hooks.finish("revoked")).rejects.toThrow();
		expect(await readFile(file, "utf8")).toBe("new user save");
		await expect(
			hooks.prepare("edit", "foreign", join(base, "other-agent", "file")),
		).rejects.toThrow();
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});
