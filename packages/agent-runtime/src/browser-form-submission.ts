import type { Locator, Page, Request } from "playwright-core";

export type BrowserFormReceipt = Readonly<{ location: string; etag: string }>;
/** Read only the resource identified by the observed 201, in Chromium's original network and cookie context. */
export async function verifyFormReceipt(
	context: import("playwright-core").BrowserContext,
	receipt: BrowserFormReceipt,
	signal: AbortSignal,
	timeout: number,
): Promise<boolean> {
	signal.throwIfAborted();
	// A navigation intercept sets If-Match and blocks redirects before credentials can leave the original URL.
	const existing = context.pages()[0];
	const page = existing ?? (await context.newPage());
	if (
		existing &&
		new URL(existing.url()).origin === new URL(receipt.location).origin
	) {
		const client = await context.newCDPSession(page);
		const abort = () => {
			void client.detach().catch(() => {});
		};
		signal.addEventListener("abort", abort, { once: true });
		try {
			const { frameTree } = await client.send("Page.getFrameTree");
			const { executionContextId } = await client.send(
				"Page.createIsolatedWorld",
				{ frameId: frameTree.frame.id, worldName: "verify-browser-submission" },
			);
			const result = await client.send("Runtime.callFunctionOn", {
				executionContextId,
				awaitPromise: true,
				returnByValue: true,
				functionDeclaration: `async function(url,etag,timeout) {const response=await fetch(url,{method:"GET",mode:"same-origin",credentials:"same-origin",redirect:"error",cache:"no-store",headers:{"If-Match":etag},signal:AbortSignal.timeout(timeout)});return response.status===200 && response.url===url && response.headers.get("ETag")===etag;}`,
				arguments: [
					{ value: receipt.location },
					{ value: receipt.etag },
					{ value: timeout },
				],
			});
			return (
				!signal.aborted &&
				!result.exceptionDetails &&
				result.result.value === true
			);
		} catch {
			return false;
		} finally {
			signal.removeEventListener("abort", abort);
			await client.detach().catch(() => {});
		}
	}
	if (existing && existing.url() !== "about:blank") return false;
	const close = () => {
		void page.close().catch(() => {});
	};
	signal.addEventListener("abort", close, { once: true });
	try {
		await page.route("**/*", async (route) => {
			const request = route.request();
			if (
				request.method() !== "GET" ||
				request.url() !== receipt.location ||
				request.redirectedFrom() ||
				!request.isNavigationRequest() ||
				request.frame() !== page.mainFrame()
			)
				return route.abort("blockedbyclient");
			await route.continue({
				headers: {
					...request.headers(),
					"if-match": receipt.etag,
					"cache-control": "no-cache",
				},
			});
		});
		const client = await context.newCDPSession(page);
		const checked = Promise.withResolvers<boolean>();
		client.on("Fetch.requestPaused", (event) => {
			void (async () => {
				const matches =
					event.request.url === receipt.location &&
					event.request.method === "GET" &&
					event.responseStatusCode === 200 &&
					event.responseHeaders?.find(
						(header) => header.name.toLowerCase() === "etag",
					)?.value === receipt.etag;
				// Never load an active document or follow the receipt endpoint's redirects.
				await client.send("Fetch.fulfillRequest", {
					requestId: event.requestId,
					responseCode: 200,
					responseHeaders: [{ name: "content-type", value: "text/plain" }],
					body: "",
				});
				checked.resolve(!!matches);
			})().catch(() => checked.resolve(false));
		});
		await client.send("Fetch.enable", {
			patterns: [{ urlPattern: "*", requestStage: "Response" }],
		});
		signal.throwIfAborted();
		const result = await page.goto(receipt.location, {
			waitUntil: "commit",
			timeout,
		});
		return !!result && (await checked.promise);
	} catch {
		return false;
	} finally {
		signal.removeEventListener("abort", close);
		if (!existing) await page.close().catch(() => {});
	}
}
type Element = Awaited<ReturnType<Locator["elementHandle"]>>;

export async function formPostTarget(
	target: Element,
	origin: string,
): Promise<string | undefined> {
	const value = await target.evaluate((node) => {
		if (!node.matches("input,button") || !("form" in node) || !node.form)
			return null;
		const form = node.form;
		const method = node.hasAttribute("formmethod")
			? node.formMethod
			: form.method;
		const target = node.hasAttribute("formtarget")
			? node.formTarget
			: form.target;
		if (
			method.toLowerCase() !== "post" ||
			(target && target.toLowerCase() !== "_self")
		)
			return null;
		return node.hasAttribute("formaction") ? node.formAction : form.action;
	});
	if (!value) return undefined;
	const url = new URL(value);
	return url.origin === origin && !url.username && !url.password && !url.hash
		? url.href
		: undefined;
}

export function creationReceipt(
	submission: string,
	status: number,
	location?: string,
	etag?: string,
): BrowserFormReceipt | undefined {
	if (
		status !== 201 ||
		!location ||
		location.length > 2048 ||
		!etag ||
		!/^"[!#-~]{1,200}"$/.test(etag)
	)
		return;
	try {
		const url = new URL(location, submission);
		if (
			url.origin === new URL(submission).origin &&
			!url.username &&
			!url.password &&
			!url.hash
		)
			return { location: url.href, etag };
	} catch {}
}

/** Chromium restricts the one approved POST across its redirect boundary. */
export function browserFormSubmissions() {
	let permit:
		| { page: Page; url: string; revalidate?: () => void; consumed: boolean }
		| undefined;
	return {
		consume(request: Request) {
			if (
				!permit ||
				permit.consumed ||
				request.method() !== "POST" ||
				request.url() !== permit.url ||
				!request.isNavigationRequest() ||
				request.frame() !== permit.page.mainFrame()
			)
				return false;
			permit.revalidate?.();
			permit.consumed = true;
			return true;
		},
		async submit(
			page: Page,
			target: Element,
			url: string,
			activate: () => Promise<void>,
			timeout: number,
			revalidate?: () => void,
			observed?: (receipt: BrowserFormReceipt) => Promise<void>,
			selectedFile?: () => Promise<boolean>,
		) {
			if (
				permit ||
				(await formPostTarget(target, new URL(page.url()).origin)) !== url
			)
				throw new Error("BROWSER_FORM_TARGET_STALE");
			const session = await page.context().newCDPSession(page);
			const response = Promise.withResolvers<BrowserFormReceipt | undefined>();
			const current = { page, url, revalidate, consumed: false };
			let timer: ReturnType<typeof setTimeout> | undefined;
			let interceptionEnded = false;
			let postRequested = false;
			try {
				if (selectedFile) {
					await session.send("Page.enable");
					const { frameTree } = await session.send("Page.getFrameTree");
					session.on("Page.frameRequestedNavigation", (event) => {
						if (
							event.frameId === frameTree.frame.id &&
							event.reason === "formSubmissionPost" &&
							event.url === url
						)
							postRequested = true;
					});
				}
				// Stop redirects in Chromium before they can forward a POST, including same-origin 307/308.
				session.on("Fetch.requestPaused", (event) => {
					void (async () => {
						if (
							event.request.method !== "POST" ||
							event.request.url !== url ||
							!current.consumed
						) {
							await session.send("Fetch.continueResponse", {
								requestId: event.requestId,
							});
							return;
						}
						const header = (name: string) =>
							event.responseHeaders?.find((h) => h.name.toLowerCase() === name)
								?.value;
						const receipt = creationReceipt(
							url,
							event.responseStatusCode ?? 0,
							header("location"),
							header("etag"),
						);
						// Chromium has observed the original server response. Return an empty document to suppress a follow-up navigation.
						await session.send("Fetch.fulfillRequest", {
							requestId: event.requestId,
							responseCode: 204,
							body: "",
						});
						interceptionEnded = true;
						if (receipt) await observed?.(receipt);
						response.resolve(receipt);
					})().catch(() => response.resolve(undefined));
				});
				await session.send("Fetch.enable", {
					patterns: [{ urlPattern: "*", requestStage: "Response" }],
				});
				revalidate?.();
				if (permit) throw new Error("BROWSER_ACTION_CONCURRENCY_LIMIT");
				permit = current;
				timer = setTimeout(() => response.resolve(undefined), timeout);
				await activate();
				if (selectedFile && !current.consumed && !postRequested) {
					const selected = await selectedFile();
					// Close the one POST permit at the selection boundary. A later submission needs its own confirmation.
					if (selected && !current.consumed && !postRequested) {
						permit = undefined;
						return "file_selected" as const;
					}
				}
				return await response.promise;
			} finally {
				if (permit === current) permit = undefined;
				clearTimeout(timer);
				// Detaching from a live navigation could let Chromium forward an unobserved 307.
				if (current.consumed && !interceptionEnded)
					await page.close().catch(() => {});
				await session.detach().catch(() => {});
			}
		},
	};
}
