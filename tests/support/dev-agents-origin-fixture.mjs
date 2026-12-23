// Separate, already-authorized read side for synthetic origin records. No
// native thread IDs or verdicts are accepted from the binding/claim fixtures.
import assert from "node:assert/strict";
import { publishOrigins } from "../../scripts/dev-agents/coordinate-check.mjs";

export const coordinator = "交付协调";
export function startRecord(
	row,
	host = "local",
	botName = "other",
	dispatchId = null,
) {
	const { agent, orcaSessionId, hostId, createdAt, worktreeId } = row;
	return {
		agent,
		orcaSessionId,
		hostId,
		createdAt,
		worktreeId,
		host,
		botName,
		dispatchId,
		complete: true,
	};
}
export function receipt(row, id = "D0") {
	const processIncarnation = `structured:${row.orcaSessionId}`;
	return {
		observation: { exactWorker: true },
		dispatch: { id, processIncarnation },
		worker: { dispatchId: id, worktreeId: row.worktreeId },
		terminalResource: {
			originDispatchId: id,
			endpointIncarnation: processIncarnation,
			endpointWorktreeId: row.worktreeId,
		},
	};
}
export function publish(f, starts, options = {}) {
	const calls = [];
	const failures = [];
	const source = {
		readStarts: () => starts,
		readProjected(host, args, fields) {
			calls.push([host, ...args]);
			try {
				assert.ok(
					fields.length &&
						fields.every(
							(field) =>
								!/(?:title|summary|message|body|description|command)/i.test(
									field,
								),
						),
				);
				if (args[0] === "orchestration") {
					const id = args[3];
					assert.deepEqual(args, [
						"orchestration",
						"worker-show",
						"--dispatch",
						id,
						"--full",
						"--json",
					]);
					assert.ok(
						starts.some(
							(s) =>
								s.host === host &&
								(s.dispatchId === id || s.followUps?.includes(id)),
						),
					);
					assert.ok(Object.hasOwn(options.receipts, id));
					if (options.receipts[id] instanceof Error) throw options.receipts[id];
					return { ok: true, result: options.receipts[id] };
				}
				assert.equal(host, "local");
				if (args[0] === "worktree") {
					assert.deepEqual(args, [
						"worktree",
						"ps",
						"--environment",
						"local",
						"--json",
					]);
					if (options.worktrees instanceof Error) return { ok: false };
					return {
						ok: true,
						result: {
							worktrees: options.worktrees,
							truncated: options.truncated,
						},
					};
				}
				if (args[1] === "chats") {
					assert.deepEqual(args, [
						"bot",
						"chats",
						"--bot",
						coordinator,
						"--environment",
						"local",
						"--json",
					]);
					return { ok: true, result: { chats: options.chats } };
				}
				assert.deepEqual(args, [
					"bot",
					"work",
					"list",
					"--bot",
					coordinator,
					"--environment",
					"local",
					"--json",
				]);
				return {
					ok: true,
					result: { botName: coordinator, items: options.items },
				};
			} catch (error) {
				if (error !== options.receipts?.[args[3]]) failures.push(error);
				throw error;
			}
		},
	};
	assert.equal(
		publishOrigins({
			dir: f.dir,
			home: f.home ?? f.dir,
			now: f.now - 1,
			source,
		}),
		true,
	);
	assert.deepEqual(failures, []);
	return calls;
}
