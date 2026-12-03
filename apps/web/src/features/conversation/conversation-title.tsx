import { ConversationTitleV1Schema } from "@agent-infra/contracts/pilot";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { renameConversation } from "../../pilot/generated/sdk.gen.js";
import { conversationDisplayTitle } from "./conversation-display-title.js";

export function ConversationTitle({
	conversationId,
	title,
	onSaved,
}: {
	conversationId: string;
	title: string | null;
	onSaved: () => Promise<void>;
}) {
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useState("");
	const [error, setError] = useState("");
	const [saving, setSaving] = useState(false);
	const request = useRef<AbortController | null>(null);
	const attempt = useRef<{ title: string; key: string }>(null);
	const input = useRef<HTMLInputElement>(null);
	const inputId = useId();
	useEffect(() => () => request.current?.abort(), []);

	async function save(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (request.current) return;
		const body = ConversationTitleV1Schema.safeParse({
			schemaVersion: 1,
			title: draft,
		});
		if (!body.success) {
			setError("标题须为 1 至 60 字。");
			input.current?.focus();
			return;
		}
		if (attempt.current?.title !== body.data.title) {
			attempt.current = { title: body.data.title, key: crypto.randomUUID() };
		}
		const controller = new AbortController();
		request.current = controller;
		setSaving(true);
		setError("");
		try {
			const result = await renameConversation({
				path: { conversationId },
				body: body.data,
				headers: { "Idempotency-Key": attempt.current.key },
				signal: controller.signal,
				responseStyle: "fields",
				throwOnError: false,
			});
			if (result.response?.status !== 200) throw new Error("Rename rejected");
			if (controller.signal.aborted) return;
			attempt.current = null;
			setOpen(false);
			setDraft("");
			void onSaved();
		} catch {
			if (!controller.signal.aborted) setError("暂时无法重命名会话，请重试。");
		} finally {
			request.current = null;
			if (!controller.signal.aborted) setSaving(false);
		}
	}

	return (
		<div className="conversation-title flex min-w-0 items-center justify-between gap-2">
			<h2 className="min-w-0 truncate font-medium">
				{conversationDisplayTitle(title)}
			</h2>
			<Dialog
				open={open}
				onOpenChange={(next) => {
					if (saving) return;
					setOpen(next);
					setDraft(next ? (title ?? "") : "");
					setError("");
				}}
			>
				<DialogTrigger render={<Button variant="ghost" />}>
					重命名会话
				</DialogTrigger>
				<DialogContent initialFocus={input}>
					<DialogHeader>
						<DialogTitle>重命名会话</DialogTitle>
					</DialogHeader>
					<form onSubmit={save}>
						<DialogBody>
							<Label htmlFor={inputId}>会话标题</Label>
							<Input
								id={inputId}
								ref={input}
								value={draft}
								readOnly={saving}
								onChange={(event) => setDraft(event.currentTarget.value)}
							/>
							{error && (
								<Alert tone="danger" role="alert">
									<AlertDescription>{error}</AlertDescription>
								</Alert>
							)}
						</DialogBody>
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								disabled={saving}
								onClick={() => {
									setOpen(false);
									setDraft("");
									setError("");
								}}
							>
								取消
							</Button>
							<Button type="submit" disabled={saving} focusableWhenDisabled>
								{saving ? "正在保存…" : "保存"}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
		</div>
	);
}
