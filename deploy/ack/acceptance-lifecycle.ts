export function acceptanceCancellation() {
	const controller = new AbortController();
	const { signal } = controller;
	const pendingWrites = new Set<Promise<unknown>>();

	async function untilCancelled<Result>(operation: () => Promise<Result>): Promise<Result> {
		signal.throwIfAborted();
		const interrupted = Promise.withResolvers<never>();
		const onAbort = () => interrupted.reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			return await Promise.race([operation(), interrupted.promise]);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	async function request<Result>(method: string, operation: () => Promise<Result>): Promise<Result> {
		signal.throwIfAborted();
		const response = operation();
		if (method === "GET" || method === "HEAD") return response;
		pendingWrites.add(response);
		try {
			return await response;
		} finally {
			pendingWrites.delete(response);
		}
	}

	return {
		signal,
		cancel: () => controller.abort(new Error("ACCEPTANCE_CANCELLED")),
		untilCancelled,
		request,
		settleWrites: () => Promise.allSettled(pendingWrites),
	};
}

export type AcceptanceCancellation = ReturnType<typeof acceptanceCancellation>;

/** An issue request already sent must settle before its credential can be released. */
export async function withAcceptanceCredential<Credential>({
	cancellation, issue, exercise, release,
}: {
	cancellation: AcceptanceCancellation;
	issue(): Promise<Credential>;
	exercise(credential: Credential): Promise<void>;
	release(credential: Credential): Promise<void>;
}) {
	const credential = await issue();
	try {
		await cancellation.untilCancelled(() => exercise(credential));
	} finally {
		await cancellation.settleWrites();
		await release(credential);
	}
}

type Closeable = { close(): Promise<unknown> };

export async function closeAcceptanceBrowsers(
	browsers: readonly Closeable[],
	desktop: Closeable | undefined,
	receipt: { error?: string; desktopCleanupFailed?: boolean },
) {
	await Promise.allSettled(browsers.map(async browser => browser.close()));
	try {
		await desktop?.close();
	} catch {
		receipt.error ??= "ACCEPTANCE_DESKTOP_CLEANUP_FAILED";
		receipt.desktopCleanupFailed = true;
	}
}

type StoppedAgent = { agent: string; status: number } | { agent: string; pending: string };

/** Preserve the original release order and omit private Agent IDs from the receipt. */
export async function releaseAcceptanceResources({
	revoke, stop, receipt,
}: {
	revoke(): Promise<boolean>;
	stop?: () => Promise<StoppedAgent[]>;
	receipt: {
		apiCredentialRevoked?: boolean; stoppedAgents?: StoppedAgent[]; error?: string;
		templates: Record<string, { agentId?: string }>;
	};
}) {
	try {
		receipt.apiCredentialRevoked = await revoke();
		if (!receipt.apiCredentialRevoked) throw new Error("ACCEPTANCE_CREDENTIAL_REVOCATION_FAILED");
	} finally {
		try {
			if (stop) receipt.stoppedAgents = await stop();
			if (receipt.stoppedAgents?.some(entry => !("status" in entry) || entry.status !== 202))
				receipt.error ??= "ACCEPTANCE_AGENT_CLEANUP_PENDING";
		} finally {
			for (const result of Object.values(receipt.templates)) delete result.agentId;
		}
	}
}
