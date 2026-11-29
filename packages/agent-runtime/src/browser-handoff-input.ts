import type { CDPSession, Frame, Page } from "playwright-core";

const world = "agent-infra-handoff-input";
const report = "reportHandoffEdits";

// These listeners run in a Chromium isolated world. Only this gesture's CDP session
// receives the values, including when pagehide destroys the original document.
const startObserver = String.raw`(() => {
	const abort = new AbortController();
	const options = {capture: true, signal: abort.signal};
	const selector = "input,textarea,select,[contenteditable]:not([contenteditable=false])";
	const controls = new Map();
	const fileSelections = new Map();
	const edits = new Set();
	let unknown = false;

	function read(field, changed = false) {
		if (field.type === "file") return null;
		let values;
		if (field.tagName === "SELECT") {
			if (field.selectedOptions.length > 64) return null;
			values = Array.from(field.selectedOptions).flatMap(option => [option.value, option.label]);
		} else if (field.type === "checkbox" || field.type === "radio") {
			if (!field.checked && !changed) return [];
			if (field.labels.length > 64) return null;
			values = [field.value, field.getAttribute("aria-label") ?? ""];
			for (const label of field.labels) values.push(label.innerText.trim());
			const ids = (field.getAttribute("aria-labelledby") ?? "").trim().split(/\s+/).filter(Boolean);
			if (ids.length > 64) return null;
			for (const id of ids) {
				const label = field.getRootNode().getElementById?.(id);
				if (label) values.push((label.innerText ?? label.textContent).trim());
			}
		} else {
			values = [typeof field.value === "string" ? field.value : field.innerText];
		}
		return values;
	}

	function remember(values) {
		if (!values) { unknown = true; return; }
		for (const value of values) {
			if (typeof value !== "string" || value.length > 4096) { unknown = true; return; }
			if (!value || edits.has(value)) continue;
			if (edits.size >= 128) { unknown = true; return; }
			edits.add(value);
		}
	}

	function track(field) {
		if (!field?.matches?.(selector) || controls.has(field) || fileSelections.has(field)) return;
		if (controls.size + fileSelections.size >= 128) { unknown = true; return; }
		// A native FileList is the same object until its selection changes.
		if (field.type === "file") fileSelections.set(field, field.files);
		else controls.set(field, read(field));
	}

	if (document.hasFocus()) track(document.activeElement);
	function observe(event) {
		if (!event.isTrusted) return;
		const field = event.composedPath().find(node => node.matches?.(selector));
		if (event.type === "input" || event.type === "change") {
			if (!field || field.type === "file" || fileSelections.has(field)) { unknown = true; return; }
			if (controls.has(field)) remember(controls.get(field));
			remember(read(field, true));
		} else {
			track(field);
		}
	}
	for (const type of ["focusin","pointerdown","keydown","beforeinput","input","change"])
		window.addEventListener(type, observe, options);

	function publish() {
		for (const [field, before] of fileSelections) {
			if (field.files !== before) unknown = true;
		}
		for (const [field, before] of controls) {
			const after = read(field);
			if (!before || !after) { unknown = true; continue; }
			if (before.length !== after.length || before.some((value, i) => value !== after[i])) {
				remember(before);
				remember(after);
			}
		}
		reportHandoffEdits(JSON.stringify(unknown ? null : [...edits]));
	}
	function finish() {
		if (abort.signal.aborted) return;
		abort.abort();
		publish();
	}
	window.addEventListener("beforeunload", publish, options);
	window.addEventListener("pagehide", finish, options);
	return finish;
})()`;

type EditResult = string[] | null;
type FrameTree = { frame: { id: string }; childFrames?: FrameTree[] };

/** A Chromium target includes same-process subframes. A site-isolated frame has its own target. */
export async function watchHandoffEdits(page: Page) {
	const covered = new Set<string>();
	const sessions: CDPSession[] = [];
	const checks: (() => Promise<EditResult>)[] = [];
	const initialFrames = page.frames();
	const observeTarget = async (target: Page | Frame) => {
		const session = await page.context().newCDPSession(target);
		sessions.push(session);
		const { frameTree } = await session.send("Page.getFrameTree");
		if (covered.has(frameTree.frame.id)) return;
		const results = new Map<number, EditResult>();
		session.on(
			"Runtime.bindingCalled",
			({ name, executionContextId, payload }) => {
				if (name === report)
					results.set(executionContextId, JSON.parse(payload));
			},
		);
		await session.send("Runtime.enable");
		await session.send("Runtime.addBinding", {
			name: report,
			executionContextName: world,
		});
		const frames: FrameTree[] = [frameTree];
		for (const { frame, childFrames } of frames) {
			frames.push(...(childFrames ?? []));
			if (covered.has(frame.id)) continue;
			const { executionContextId } = await session.send(
				"Page.createIsolatedWorld",
				{ frameId: frame.id, worldName: world },
			);
			const { result } = await session.send("Runtime.evaluate", {
				contextId: executionContextId,
				expression: startObserver,
			});
			if (result.type !== "function" || !result.objectId) continue;
			const objectId = result.objectId;
			covered.add(frame.id);
			checks.push(async () => {
				await session
					.send("Runtime.callFunctionOn", {
						objectId,
						functionDeclaration: "function() { this(); }",
					})
					.catch(() => undefined);
				return results.get(executionContextId) ?? null;
			});
		}
	};
	await observeTarget(page).catch(() => undefined);
	if (covered.size < initialFrames.length) {
		for (const frame of initialFrames)
			if (frame.parentFrame())
				await observeTarget(frame).catch(() => undefined);
	}
	return async () => {
		try {
			const values = await Promise.all(checks.map((check) => check()));
			if (
				covered.size !== initialFrames.length ||
				page.frames().some((frame) => !initialFrames.includes(frame))
			)
				values.push(null);
			return values;
		} finally {
			await Promise.all(
				sessions.map((session) => session.detach().catch(() => undefined)),
			);
		}
	};
}
