import { OpaqueIdV1Schema } from "@agent-infra/contracts";
import {
	type FormEvent,
	useCallback,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Timestamp } from "@/components/ui/timestamp";
import {
	confirmCredentialDelivery,
	type DeliveryMetadata,
	type DeliveryWindow,
	deliveryDeadline,
	deliveryLabels,
	readCredentialDelivery,
	receiveCredentialDelivery,
} from "./application-credential-delivery.js";

type Operation = {
	controller: AbortController;
	material?: string;
	copying?: boolean;
	timer?: ReturnType<typeof setTimeout>;
};

const readOnly = "请只读核对原交付记录及凭证状态。";
const expired = `交付期限已到，材料已清除。${readOnly}`;

export function ApplicationCredentialReceiver({
	userId,
	selectedApplicationId,
}: {
	userId: string;
	selectedApplicationId?: string;
}) {
	const id = useId();
	const [applicationId, setApplicationId] = useState("");
	const [attemptId, setAttemptId] = useState("");
	const [metadata, setMetadata] = useState<DeliveryMetadata>();
	const [deliveryWindow, setDeliveryWindow] = useState<DeliveryWindow>();
	const [busy, setBusy] = useState(false);
	const [ready, setReady] = useState(false);
	const [feedback, setFeedback] = useState<{
		message: string;
		error?: boolean;
	}>();
	const work = useRef<Operation | undefined>(undefined);
	const attempted = useRef(new Set<string>());
	const path = {
		applicationId: applicationId.trim(),
		attemptId: attemptId.trim(),
	};
	const valid = Object.values(path).every(
		(value) => OpaqueIdV1Schema.safeParse(value).success,
	);
	const key = JSON.stringify([path.applicationId, path.attemptId]);
	function remainingTime(reference: DeliveryMetadata, window = deliveryWindow) {
		if (!window) return 0;
		const now = Date.now();
		return Math.min(
			deliveryDeadline(reference) - now,
			window.localDeadline - now,
			window.monotonicDeadline - performance.now(),
		);
	}
	const canReceive =
		metadata?.status === "delivery_pending" &&
		metadata.phase === "pending" &&
		metadata.fence === null &&
		metadata.recipient.principalType === "user" &&
		metadata.recipient.principalId === userId &&
		remainingTime(metadata) > 0 &&
		!attempted.current.has(key) &&
		!busy;

	const clearOperation = useCallback(() => {
		const operation = work.current;
		if (!operation) return;
		work.current = undefined;
		operation.material = undefined;
		clearTimeout(operation.timer);
		operation.controller.abort();
	}, []);

	useLayoutEffect(() => {
		function onPageHide() {
			clearOperation();
			setBusy(false);
			setReady(false);
		}
		window.addEventListener("pagehide", onPageHide);
		return () => {
			window.removeEventListener("pagehide", onPageHide);
			clearOperation();
		};
	}, [clearOperation]);

	useLayoutEffect(() => {
		clearOperation();
		setApplicationId(selectedApplicationId ?? "");
		setAttemptId("");
		setBusy(false);
		setReady(false);
		setMetadata(undefined);
		setDeliveryWindow(undefined);
		setFeedback(undefined);
	}, [selectedApplicationId, clearOperation]);

	function edit(value: string, setter: (value: string) => void) {
		clearOperation();
		setBusy(false);
		setReady(false);
		setMetadata(undefined);
		setDeliveryWindow(undefined);
		setFeedback(undefined);
		setter(value);
	}

	function begin() {
		const operation = { controller: new AbortController() };
		work.current = operation;
		setBusy(true);
		setFeedback(undefined);
		return operation;
	}

	function end(message?: string, error?: boolean) {
		clearOperation();
		setBusy(false);
		setReady(false);
		setFeedback(message ? { message, error } : undefined);
	}

	async function read(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!valid || work.current) return;
		const operation = begin();
		const signal = operation.controller.signal;
		try {
			const { metadata: result, window } = await readCredentialDelivery(
				path,
				signal,
			);
			if (signal.aborted) return;
			setMetadata(result);
			setDeliveryWindow(window);
			if (remainingTime(result, window) <= 0) end(expired, true);
			else if (
				result.recipient.principalType !== "user" ||
				result.recipient.principalId !== userId
			)
				end("请由交付记录指定的接收者登录后接收。", true);
			else if (attempted.current.has(key)) end(readOnly);
			else end();
		} catch {
			if (signal.aborted) return;
			setMetadata(undefined);
			setDeliveryWindow(undefined);
			end(
				"无法读取交付记录。请核对登录状态、应用 ID、交付记录 ID 和材料授权。",
				true,
			);
		}
	}

	async function receive() {
		if (!canReceive || !metadata || work.current) return;
		if (
			!window.isSecureContext ||
			!navigator.clipboard?.write ||
			typeof ClipboardItem === "undefined"
		) {
			setFeedback({
				message: "请使用支持安全剪贴板的浏览器接收材料。",
				error: true,
			});
			return;
		}
		const remaining = remainingTime(metadata);
		if (remaining <= 0) {
			attempted.current.add(key);
			end(expired, true);
			return;
		}
		attempted.current.add(key);
		const operation: Operation = begin();
		const signal = operation.controller.signal;
		operation.timer = setTimeout(() => end(expired, true), remaining);
		try {
			const result = await receiveCredentialDelivery(metadata, signal);
			if (signal.aborted) return;
			if (remainingTime(metadata) <= 0) {
				end(expired, true);
				return;
			}
			setMetadata(result.delivery);
			if (result.kind === "metadata") {
				end(`本次只返回元数据。${readOnly}`, true);
				return;
			}
			operation.material = result.material;
			setBusy(false);
			setReady(true);
		} catch {
			if (!signal.aborted) end(`无法核实材料接收。${readOnly}`, true);
		}
	}

	async function copy() {
		const operation = work.current;
		if (
			!operation?.material ||
			operation.copying ||
			!metadata ||
			!ready ||
			busy
		)
			return;
		const hasTime = () => remainingTime(metadata) > 0;
		if (!hasTime()) {
			end(expired, true);
			return;
		}
		operation.copying = true;
		setBusy(true);
		setReady(false);
		const signal = operation.controller.signal;

		// Start the clipboard operation during the click. Supply its bytes only once the
		// server has checked the current grant, confirmed the fence and returned accepted.
		const blob = async () => {
			const readback = await confirmCredentialDelivery(
				metadata,
				signal,
				hasTime,
			);
			if (signal.aborted || !hasTime() || !operation.material)
				throw new Error();
			setMetadata(readback);
			const value = new Blob([operation.material], { type: "text/plain" });
			operation.material = undefined;
			return value;
		};
		let payload: Promise<Blob> | undefined;
		try {
			payload = blob();
			await navigator.clipboard.write([
				new ClipboardItem({ "text/plain": payload }),
			]);
			if (!signal.aborted)
				end("已确认接收并复制。请将材料存入已批准的保管位置。");
		} catch {
			// A browser may reject the write before consuming the promised clipboard payload.
			void payload?.catch(() => undefined);
			if (!signal.aborted) end(`未能复制材料。${readOnly}`, true);
		}
	}

	return (
		<section
			aria-labelledby={`${id}-title`}
			className="space-y-4 rounded-[12px] border bg-card p-5"
		>
			<h2 id={`${id}-title`} className="application-section-title">
				接收应用凭证材料
			</h2>
			<p className="text-muted-foreground text-sm">
				请向管理者取得应用 ID 和交付记录 ID。接收与复制须在原交付期限内完成。
			</p>
			<form className="space-y-4" onSubmit={read} autoComplete="off">
				<div className="grid gap-4 sm:grid-cols-2">
					<div className="space-y-2">
						<Label htmlFor={`${id}-application`}>接收应用 ID</Label>
						<Input
							id={`${id}-application`}
							required
							value={applicationId}
							onChange={(event) => edit(event.target.value, setApplicationId)}
						/>
					</div>
					<div className="space-y-2">
						<Label htmlFor={`${id}-attempt`}>交付记录 ID</Label>
						<Input
							id={`${id}-attempt`}
							required
							value={attemptId}
							onChange={(event) => edit(event.target.value, setAttemptId)}
						/>
					</div>
				</div>
				<div className="flex flex-wrap gap-2">
					<Button
						type="submit"
						variant="outline"
						disabled={!valid || busy || ready}
					>
						读取交付记录
					</Button>
					<Button
						type="button"
						disabled={!canReceive}
						onClick={() => void receive()}
					>
						接收一次
					</Button>
					<Button
						type="button"
						disabled={!ready || busy}
						onClick={() => void copy()}
					>
						确认并复制材料
					</Button>
					{ready || busy ? (
						<Button
							type="button"
							variant="outline"
							onClick={() => end(`已结束本次操作。${readOnly}`)}
						>
							结束本次操作
						</Button>
					) : null}
				</div>
			</form>
			<div role="status" className="space-y-1 text-sm">
				{metadata ? (
					<p className="wrap-anywhere">
						{deliveryLabels[metadata.status]} · 凭证 ID {metadata.credentialId}{" "}
						· 交付截止 <Timestamp value={metadata.expiresAt} style="absolute" />
					</p>
				) : null}
				{busy ? <p>正在处理原交付记录…</p> : null}
				{ready ? <p>已收到材料，请在期限内确认并复制。</p> : null}
				{feedback && !feedback.error ? <p>{feedback.message}</p> : null}
			</div>
			{feedback?.error ? (
				<Alert tone="warn" role="alert">
					<AlertDescription>{feedback.message}</AlertDescription>
				</Alert>
			) : null}
		</section>
	);
}
