import type {
	BrowserHandoffPageInputV1,
	BrowserHandoffPageResponseV1,
	BrowserHandoffPageViewV1,
} from "@agent-infra/contracts/runtime";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { operateBrowserHandoffPage } from "../../pilot/generated/sdk.gen.js";

const keys = [
	"Tab",
	"Shift+Tab",
	"Enter",
	"Backspace",
	"Escape",
	"ArrowDown",
	"ArrowUp",
	"PageUp",
	"PageDown",
	"Space",
] as const;
type PageKey = (typeof keys)[number];

async function sealText(value: string, frame: BrowserHandoffPageViewV1) {
	const bytes = new TextEncoder().encode(value);
	if (!bytes.length || bytes.length > 190)
		throw new Error("每次最多输入 190 字节。");
	try {
		const publicKey = await crypto.subtle.importKey(
			"spki",
			Uint8Array.from(atob(frame.inputKey), (c) => c.charCodeAt(0)),
			{ name: "RSA-OAEP", hash: "SHA-256" },
			false,
			["encrypt"],
		);
		const encrypted = await crypto.subtle.encrypt(
			{ name: "RSA-OAEP", label: new TextEncoder().encode(frame.frameId) },
			publicKey,
			bytes,
		);
		return btoa(String.fromCharCode(...new Uint8Array(encrypted)));
	} finally {
		bytes.fill(0);
	}
}

export function BrowserHandoffPanel({
	conversationId,
	executionId,
	handoffId,
	onState,
}: {
	conversationId: string;
	executionId: string;
	handoffId: string;
	onState?: (
		value: BrowserHandoffPageResponseV1["record"]["status"] | "unavailable",
	) => void;
}) {
	const [view, setView] = useState<BrowserHandoffPageViewV1>();
	const [notice, setNotice] = useState("正在读取原页面…");
	const [busy, setBusy] = useState(false);
	const textField = useRef<HTMLInputElement>(null);
	const operate = useRef<
		((command: BrowserHandoffPageInputV1) => Promise<void>) | undefined
	>(undefined);
	useEffect(() => {
		const lifetime = new AbortController();
		let pending = false;
		let live = true;
		let timer: ReturnType<typeof setTimeout>;
		const schedule = () => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				if (!document.hidden) void run({ kind: "view" });
				else schedule();
			}, 2000);
		};
		async function run(command: BrowserHandoffPageInputV1) {
			if (pending || lifetime.signal.aborted || !live) return;
			pending = true;
			clearTimeout(timer);
			setBusy(true);
			try {
				const response = await operateBrowserHandoffPage({
					path: { conversationId, executionId, handoffId },
					body: command,
					signal: lifetime.signal,
					cache: "no-store",
				});
				if (lifetime.signal.aborted) return;
				if (!response.data || response.data.record.handoffId !== handoffId)
					throw new Error();
				onState?.(response.data.record.status);
				setView(response.data.view);
				if (
					response.data.record.status !== "active" &&
					response.data.record.status !== "requested"
				) {
					live = false;
					setNotice("当前接管已结束。");
					return;
				}
				setNotice("");
			} catch {
				if (lifetime.signal.aborted) return;
				onState?.("unavailable");
				setView(undefined);
				setNotice(
					command.kind === "view"
						? "当前浏览器画面不可用。"
						: "操作结果待核对，正在重新读取原页面。",
				);
			} finally {
				pending = false;
				if (!lifetime.signal.aborted) {
					setBusy(false);
					if (live) schedule();
				}
			}
		}
		const reconnect = () => {
			if (!document.hidden) void run({ kind: "view" });
		};
		operate.current = run;
		void run({ kind: "view" });
		window.addEventListener("online", reconnect);
		document.addEventListener("visibilitychange", reconnect);
		return () => {
			clearTimeout(timer);
			lifetime.abort();
			operate.current = undefined;
			window.removeEventListener("online", reconnect);
			document.removeEventListener("visibilitychange", reconnect);
		};
	}, [conversationId, executionId, handoffId, onState]);

	const key = (name: PageKey) => {
		if (view)
			void operate.current?.({ kind: "key", frameId: view.frameId, key: name });
	};
	if (!view && !notice) return null;
	return (
		<section className="grid gap-2" aria-label="原会话浏览器">
			{view && (
				<>
					<Button
						type="button"
						variant="outline"
						className="h-auto w-fit max-w-full overflow-hidden p-0"
						aria-label="操作浏览器画面"
						disabled={busy}
						onClick={(event) => {
							if (event.detail === 0) return;
							const rect = event.currentTarget
								.querySelector("img")
								?.getBoundingClientRect();
							if (!rect || !rect.width || !rect.height) return;
							void operate.current?.({
								kind: "click",
								frameId: view.frameId,
								x: Math.min(
									view.width - 1,
									Math.max(
										0,
										Math.floor(
											((event.clientX - rect.left) * view.width) / rect.width,
										),
									),
								),
								y: Math.min(
									view.height - 1,
									Math.max(
										0,
										Math.floor(
											((event.clientY - rect.top) * view.height) / rect.height,
										),
									),
								),
							});
						}}
						onKeyDown={(event) => {
							const pressed = event.key === " " ? "Space" : event.key;
							if (pressed === "Tab" || !keys.some((item) => item === pressed))
								return;
							event.preventDefault();
							key(pressed as PageKey);
						}}
					>
						<img
							src={`data:image/jpeg;base64,${view.jpeg}`}
							width={view.width}
							height={view.height}
							alt="当前浏览器页面"
							className="block h-auto max-w-full"
						/>
					</Button>
					<div className="flex flex-wrap items-center gap-2">
						<Button
							type="button"
							variant="outline"
							disabled={busy}
							onClick={() => key("Tab")}
						>
							下一个控件
						</Button>
						<Button
							type="button"
							variant="outline"
							disabled={busy}
							onClick={() => key("Enter")}
						>
							按 Enter
						</Button>
						<Button
							type="button"
							variant="ghost"
							disabled={busy}
							onClick={() => void operate.current?.({ kind: "view" })}
						>
							刷新画面
						</Button>
					</div>
					<form
						className="flex flex-wrap items-center gap-2"
						onSubmit={async (event) => {
							event.preventDefault();
							const field = textField.current;
							if (!field || !field.value || busy) return;
							try {
								const sealedText = await sealText(field.value, view);
								field.value = "";
								await operate.current?.({
									kind: "input",
									frameId: view.frameId,
									sealedText,
								});
							} catch {
								setNotice(
									"无法发送输入，请使用安全连接并将输入限制在 190 字节内。",
								);
							}
						}}
					>
						<Label className="grid gap-1">
							向当前选中的控件输入
							<Input
								ref={textField}
								type="password"
								autoComplete="off"
								className="rounded border px-2 py-1"
							/>
						</Label>
						<Button type="submit" variant="outline" disabled={busy}>
							输入到原页面
						</Button>
					</form>
				</>
			)}
			{notice && <p role="status">{notice}</p>}
		</section>
	);
}
