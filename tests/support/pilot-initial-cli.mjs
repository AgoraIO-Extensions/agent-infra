// Install only the synthetic filesystem mount and executable location. Run
// the unchanged management CLI as main, with its real argv and exit handling.
import { runMain } from "node:module";
import { fileURLToPath } from "node:url";
import { attach } from "./pilot-control-boundary.mjs";

attach({ native: process.env.PILOT_TEST_KUBECTL });
process.argv[1] = fileURLToPath(
	new URL("../../deploy/ack/runners/pilot-initial-install.ts", import.meta.url),
);
runMain(process.argv[1]);
