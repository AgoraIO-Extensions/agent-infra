import { randomUUID } from "node:crypto";
import { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { preparePaseoStdioPeer } from "./peer.mjs";
import {
	paseoStdioRelayCommand,
	paseoStdioRelayPath,
} from "./verify.mjs";

type PeerLaunch = Parameters<typeof preparePaseoStdioPeer>[0];
type NativeLaunch = Pick<
	PeerLaunch,
	"harness" | "relay" | "harnessInputWriter" | "harnessOutputReader" | "startGate"
>;
type Launch = Omit<PeerLaunch, keyof NativeLaunch | "onPeer"> & {
	takeNativeLaunch: () => NativeLaunch;
	onPeer: (peer: Readonly<{ instance: string; stream: Duplex }>) => void | Promise<void>;
};

const usedPermits = new WeakSet<AbortSignal>();

export function paseoStdioDeclaration() {
	return {
		"agent-infra-connection": {
			type: "stdio" as const,
			command: paseoStdioRelayCommand,
			args: ["--disable-sigusr1", paseoStdioRelayPath],
			env: {},
		},
	};
}

/**
 * Only the trusted companion may provide takeNativeLaunch. It transfers the
 * original pidfds and write end of the startup gate while the native parent
 * still has tool execution withheld. Activate after protecting that parent.
 * The declaration alone carries no launch proof.
 */
export async function preparePaseoStdioLaunch({
	takeNativeLaunch,
	onPeer,
	...permit
}: Launch) {
	const { originalPermit, originalControl } = permit;
	if (
		!(originalPermit instanceof AbortSignal) ||
		originalPermit.aborted ||
		usedPermits.has(originalPermit) ||
		!(originalControl instanceof Socket) ||
		originalControl.pending ||
		originalControl.readyState !== "open" ||
		typeof takeNativeLaunch !== "function" ||
		typeof onPeer !== "function"
	) {
		throw new Error("RUNTIME_PASEO_STDIO_LAUNCH_UNAVAILABLE");
	}

	usedPermits.add(originalPermit);
	const {
		harness,
		relay,
		harnessInputWriter,
		harnessOutputReader,
		startGate,
	} = takeNativeLaunch();
	return preparePaseoStdioPeer({
		...permit,
		harness,
		relay,
		harnessInputWriter,
		harnessOutputReader,
		startGate,
		onPeer: (stream) => onPeer(Object.freeze({ instance: randomUUID(), stream })),
	});
}
