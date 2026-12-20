import { lstatSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, relative, sep } from "node:path";
import type { readAcceptanceInputs } from "./acceptance-inputs.ts";
import { createAcceptanceHttpTransport } from "./acceptance-http.ts";
import { closeAcceptanceBrowsers, type AcceptanceCancellation } from "./acceptance-lifecycle.ts";
import { createAcceptanceOwner } from "./acceptance-owner.ts";
import type { hostedDesktop } from "./hosted-acceptance.ts";
import type { signInEmployee } from "./oidc-acceptance.ts";

type Input = Pick<Awaited<ReturnType<typeof readAcceptanceInputs>>, "selection" | "identity" | "login" | "host" | "worktree">;
type OidcOptions = Parameters<typeof signInEmployee>[0];
type Browser = OidcOptions["browsers"][number];
type Chromium = OidcOptions["chromium"];
type SelectedChromium = Chromium & { connect?(endpoint: string, options: { timeout: number }): Promise<Browser> };
type Employee = Awaited<ReturnType<typeof signInEmployee>>;
type OwnerAccess = ReturnType<typeof createAcceptanceOwner>;
type Cleanup = Parameters<typeof closeAcceptanceBrowsers>[2];
type Desktop = ReturnType<typeof hostedDesktop<Browser>>;
type Closeable = { close(): Promise<unknown> };
type Target = {
	environment: string;
	origin: string;
	deploymentRoot: string;
	/** Worktree already verified by the protected caller independently of input selection. */
	appWorktree?: string;
};
type LoginResult = Extract<Awaited<ReturnType<OwnerAccess["loginOwner"]>>, { user: unknown }>;
type Bound = Omit<OwnerAccess, "loginOwner"> & {
	loginOwner(cancellation: AcceptanceCancellation): Promise<LoginResult>;
	state: "bound";
	boundOwnerId: string;
	loginBrowsers: readonly Closeable[];
	desktop?: Pick<Desktop, "close" | "recordRecovery">;
};
type Pending = {
	state: "pending-bind";
	previousOwnerId?: string;
	verifyOwner(): Promise<Employee>;
};
type Options = {
	target: Target;
	input: Input;
	cancellation: AcceptanceCancellation;
	cleanup: Cleanup;
};

const invalidTarget = "ACCEPTANCE_TARGET_INVALID";
const invalidIdentity = "ACCEPTANCE_IDENTITY_INPUT_INVALID";
const invalidPackage = "ACCEPTANCE_BROWSER_PACKAGE_INVALID";
const cancelled = "ACCEPTANCE_CANCELLED";
const ownerId = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;

function fail(code: string): never {
	throw new Error(code);
}

function requireActive(cancellation: AcceptanceCancellation) {
	if (cancellation.signal.aborted) fail(cancelled);
}

function validId(value: unknown): value is string {
	return typeof value === "string" && ownerId.test(value);
}

function worktreeOf(chosen: string | undefined, verified: string | undefined) {
	try {
		if (!chosen || !verified || !isAbsolute(chosen) || !isAbsolute(verified) || realpathSync(verified) !== chosen ||
			realpathSync(chosen) !== chosen || !lstatSync(chosen).isDirectory()) throw new Error();
		return chosen;
	} catch { return fail(invalidTarget); }
}

function loadChromium(worktree: string): SelectedChromium {
	try {
		const web = join(worktree, "apps", "web", "package.json");
		if (realpathSync(web) !== web || !lstatSync(web).isFile()) throw new Error();
		const require = createRequire(web);
		const entry = realpathSync(require.resolve("@playwright/test"));
		const fromWorktree = relative(worktree, entry);
		if (isAbsolute(fromWorktree) || fromWorktree === ".." || fromWorktree.startsWith(".." + sep)) throw new Error();
		const { chromium } = require(entry) as { chromium?: SelectedChromium };
		if (typeof chromium?.launch !== "function") throw new Error();
		return chromium;
	} catch { return fail(invalidPackage); }
}

async function protectedDesktop(options: Extract<Input["login"], { desktop: "hosted" }>["hosted"], {
	target, input, cancellation,
}: Options, source: string): Promise<Desktop> {
	let root: string;
	try {
		if (!isAbsolute(target.deploymentRoot)) throw new Error();
		root = realpathSync(target.deploymentRoot);
	} catch { return fail(invalidTarget); }
	if (target.environment !== "prod" || options.env !== target.environment || options.host !== input.host ||
		options.root !== root || options.source !== source || !isAbsolute(options.kubeconfig) ||
		!/^[1-9]\d{0,19}$/u.test(options.runId) || !/^[1-9]\d{0,4}$/u.test(options.attempt))
		return fail(invalidTarget);
	const { hostedDesktop } = await import("./hosted-acceptance.ts");
	requireActive(cancellation);
	return hostedDesktop<Browser>({ ...options, root, source, signal: cancellation.signal });
}

/** Hold the admitted browser launch until it settles, including cancellation before it returns. */
function browserLifetime(cancellation: AcceptanceCancellation) {
	let started: Promise<Browser> | undefined;
	let closing: Promise<unknown> | undefined;
	function launch(operation: () => Promise<Browser>) {
		requireActive(cancellation);
		if (closing || started) return fail("ACCEPTANCE_BROWSER_LOGIN_ALREADY_STARTED");
		started = operation().then(browser => {
			let browserClose: Promise<unknown> | undefined;
			return {
				newContext: (options: Parameters<Browser["newContext"]>[0]) => browser.newContext(options),
				close: () => browserClose ??= Promise.resolve().then(() => browser.close()),
			};
		});
		return started;
	}
	function close() {
		return closing ??= started?.then(browser => browser.close(), () => undefined) ?? Promise.resolve();
	}
	return { launch, close };
}

/** Assemble login for one protected selection, keeping pending binding separate from acceptance access. */
export async function withAcceptanceLogin<Result>(options: Options, use: (login: Bound | Pending) => Promise<Result>): Promise<Result> {
	const { target, input, cancellation, cleanup } = options;
	const { selection, identity, login } = input;
	const { origin } = target;
	requireActive(cancellation);
	const destination = URL.parse(origin);
	if (!destination || destination.protocol !== "https:" || destination.origin !== origin ||
		selection.origin !== origin || selection.env !== target.environment || input.host !== destination.hostname) return fail(invalidTarget);
	const http = createAcceptanceHttpTransport(origin, { cancellation });
	function bound(access: OwnerAccess, boundOwnerId: string, loginBrowsers: readonly Closeable[], desktop?: Bound["desktop"]): Bound {
		return { ...access, state: "bound", boundOwnerId, loginBrowsers, desktop,
			loginOwner: async active => {
				if (active !== cancellation) return fail(invalidTarget);
				const checked = await access.loginOwner(cancellation);
				if (checked.mode !== "oidc" && checked.mode !== "compatibility") return fail(invalidIdentity);
				return checked;
			},
		};
	}
	if (identity.state === "bound" && !validId(identity.boundOwnerId)) return fail(invalidIdentity);
	if (login.mode === "compatibility") {
		if (identity.state !== "bound") return fail("ACCEPTANCE_OWNER_UNVERIFIED");
		const { boundOwnerId } = identity;
		return use(bound(createAcceptanceOwner({ origin, mode: login.mode, account: login.account, boundOwnerId, http }), boundOwnerId, []));
	}
	if (login.mode !== "oidc" || !validId(login.expectedUserId)) return fail(invalidIdentity);
	if (identity.state === "bound" ? login.expectedUserId !== identity.boundOwnerId :
		(identity.state !== "pending-bind" || selection.bindIdentities !== true || selection.stopAgents ||
			(identity.previousOwnerId !== undefined && (!validId(identity.previousOwnerId) || identity.previousOwnerId === login.expectedUserId))))
		return fail(invalidIdentity);

	const worktree = worktreeOf(input.worktree, target.appWorktree);
	const desktop = login.desktop === "hosted" ? await protectedDesktop(login.hosted, options, worktree) : undefined;
	if (login.desktop !== "local" && !desktop) return fail(invalidTarget);
	const chromium = loadChromium(worktree);
	const lifetime = browserLifetime(cancellation);
	const browserLauncher: Chromium = { launch: request => lifetime.launch(() => chromium.launch(request)) };
	let desktopClose: Promise<void> | undefined;
	const desktopResources = desktop && { recordRecovery: desktop.recordRecovery,
		close: () => desktopClose ??= Promise.resolve().then(() => desktop.close()) };
	const loginBrowsers = [{ close: lifetime.close }];
	const access = createAcceptanceOwner({
		origin, mode: login.mode, boundOwnerId: login.expectedUserId, resolveHost: http.resolveHost,
		chromium: browserLauncher, browsers: [],
		desktop: desktop && {
			launch: ({ name, address }) => desktop.launch({ name, address, chromium: {
				connect: (endpoint: string, options: { timeout: number }) => lifetime.launch(() => {
					if (!chromium.connect) return fail(invalidPackage);
					return chromium.connect(endpoint, options);
				}),
			} }),
			signedIn: desktop.signedIn,
		},
	});
	const onSignal = () => cancellation.cancel();
	if (desktop) {
		process.on("SIGINT", onSignal);
		process.on("SIGTERM", onSignal);
	}
	try {
		if (identity.state === "bound") return await use(bound(access, identity.boundOwnerId, loginBrowsers, desktopResources));
		return await use({
			state: "pending-bind",
			previousOwnerId: identity.previousOwnerId,
			verifyOwner: async () => {
				const checked = await access.loginOwner(cancellation);
				if (checked.mode !== "oidc") return fail(invalidIdentity);
				return checked.user;
			},
		});
	} finally {
		try { await closeAcceptanceBrowsers(loginBrowsers, desktopResources, cleanup); }
		finally {
			if (desktop) {
				process.off("SIGINT", onSignal);
				process.off("SIGTERM", onSignal);
			}
		}
	}
}
