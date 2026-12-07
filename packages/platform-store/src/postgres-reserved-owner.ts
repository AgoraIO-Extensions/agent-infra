import type postgres from "./observed-postgres.js";

type DriverSlot = {
	reserved?: (() => unknown) & { release?: true };
	terminate?: () => void;
};

/** postgres.js 3.4.9 gives onexecute the actual slot used by this SQL.
 * reserve sets a unique callback on the slot. Disconnect clears it before any
 * reuse, and the next reserve or transaction installs a different callback.
 */
export function postgresReservedOwnerProbeV1<
	T extends Record<string, unknown>[],
>(
	sql: postgres.ReservedSql,
	query: string,
	capture: (owner: { owns(): boolean; terminate(): void }) => void,
) {
	const options = {
		prepare: false,
		onexecute(raw: unknown) {
			if (!raw || typeof raw !== "object") return true;
			const slot = raw as DriverSlot;
			const reservation = slot.reserved;
			const terminate = slot.terminate;
			if (
				typeof reservation !== "function" ||
				reservation.release !== true ||
				typeof terminate !== "function"
			)
				return true;
			const owns = () => slot.reserved === reservation;
			capture({
				owns,
				terminate() {
					if (owns()) terminate.call(slot);
				},
			});
			return true;
		},
	};
	return sql.unsafe<T>(query, [], options);
}
