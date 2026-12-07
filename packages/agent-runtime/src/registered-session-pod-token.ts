import { createHmac } from "node:crypto";

/** A registered Session operation uses a bearer accepted only by its receiving Pod. */
export function registeredSessionPodToken(key: string, uid: string) {
	return createHmac("sha256", key)
		.update(JSON.stringify(["registered-session-pod-v1", uid]))
		.digest("base64url");
}
