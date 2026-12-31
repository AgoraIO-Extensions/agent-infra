// Install only the synthetic filesystem mount and executable location. Run
// the unchanged management CLI as main, with its real argv and exit handling.
import { runMain } from "node:module";
import { fileURLToPath } from "node:url";
import { attach } from "./pilot-control-boundary.mjs";

attach({ native: process.env.PILOT_TEST_KUBECTL });
const entry =
	process.argv[2] === "prepare"
		? "pilot-initial.ts"
		: "pilot-initial-install.ts";
process.argv[1] = fileURLToPath(
	new URL(`../../deploy/ack/runners/${entry}`, import.meta.url),
);
runMain(process.argv[1]);
