import { orcaWake } from "../../scripts/dev-agents/orca-wake.mjs";
import { notifyOwner } from "../../scripts/dev-agents/state.mjs";

const [bin, database, rolloutPath, dir, now, timeout] = process.argv.slice(2);
notifyOwner(4666, "interrupted", {
	from: "sess_kiro-notify",
	dir,
	now: new Date(now),
	orca: orcaWake({ bin, database, timeout: Number(timeout) }),
	rollout: () => rolloutPath,
	status: () => "idle",
	inTurn: () => false,
});
