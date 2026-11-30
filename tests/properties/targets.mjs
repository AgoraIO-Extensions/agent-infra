import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fc from "fast-check";

const queuePath = "packages/platform-core/src/conversation-queue.ts";
const ssePath = "apps/platform-api/src/sse-resource-tracker.ts";
// A historical release may predate one of these two features.
const load = async (path) => {
	const url = new URL("../../" + path, import.meta.url);
	return existsSync(url) ? import(url.href) : {};
};
const {
	conversationQueueDeadlineLimitV1,
	conversationQueueDeadlineV1,
	conversationQueuePositionV1,
} = await load(queuePath);
const { SseResourceTracker } = await load(ssePath);

export const targets = {
	queue: {
		source: queuePath,
		paths:
			/^(packages\/(platform-core|platform-store)|apps\/(platform-api|platform-worker))\//,
		input: fc.record({
			accepted: fc.integer({ min: 0, max: 2_000_000_000 }),
			offset: fc.oneof(
				fc.constantFrom(0, 1, 599_999, 600_000, 600_001),
				fc.integer({ min: -60_000, max: 1_200_000 }),
			),
			own: fc.integer({ min: -1, max: 10 }),
			orders: fc.array(fc.integer({ min: 1, max: 10 }), { maxLength: 30 }),
		}),
		check({ accepted, offset, own, orders }) {
			const start = new Date(accepted);
			const expiry = new Date(accepted + offset + 30_000).toISOString();
			const limit = conversationQueueDeadlineLimitV1(expiry);
			assert.equal(Date.parse(limit), accepted + offset);
			assert.equal(
				conversationQueueDeadlineV1(start)?.getTime(),
				accepted + 600_000,
			);
			const deadline = conversationQueueDeadlineV1(start, limit);
			assert.equal(
				deadline?.getTime() ?? null,
				offset <= 0 ? null : accepted + Math.min(offset, 600_000),
			);
			if (own < 1) {
				assert.throws(
					() => conversationQueuePositionV1(own, orders),
					TypeError,
				);
			} else {
				assert.equal(
					conversationQueuePositionV1(own, orders),
					orders.length - orders.filter((order) => order > own).length,
				);
			}
			assert.throws(
				() => conversationQueueDeadlineLimitV1("invalid"),
				TypeError,
			);
		},
	},
	sse: {
		source: ssePath,
		paths: /^(apps\/(web|platform-api)|packages\/(contracts|observability))\//,
		input: fc.array(
			fc.tuple(fc.constantFrom("open", "pending", "close"), fc.nat(11)),
			{ minLength: 1, maxLength: 80 },
		),
		check(operations) {
			const tracker = new SseResourceTracker();
			const handles = [];
			const active = new Map();
			for (const [operation, index] of operations) {
				if (operation === "close") {
					const id = index % handles.length;
					if (handles[id]) {
						handles[id].close();
						active.delete(id);
					}
				} else {
					active.set(handles.length, operation);
					handles.push(
						operation === "open" ? tracker.open() : tracker.beginPending(),
					);
				}
				const connections = [...active.values()].filter(
					(kind) => kind === "open",
				).length;
				assert.deepEqual(tracker.snapshot(), {
					connections,
					pendingEvents: active.size - connections,
				});
			}
		},
	},
};
