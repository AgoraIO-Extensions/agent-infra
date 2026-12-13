import { type Ref, useId } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Timestamp } from "@/components/ui/timestamp";
import type { TimestampStyle } from "@/lib/format-time";
import { personalApiCredentialScopeLabels } from "../api-credentials/api-credentials.js";
import { type DirectoryNames, DirectoryNameText } from "../directory-names.js";
import {
	type DeliveryMetadata,
	deliveryLabels,
} from "./application-credential-delivery.js";

function dateLabel(
	value: string | null,
	empty: string,
	style?: TimestampStyle,
) {
	return value ? <Timestamp value={value} style={style} /> : empty;
}

export function ApplicationCredentialResult({
	headingRef,
	result,
	names,
	onPrepareRotation,
	onRead,
	readState,
	onNewIntent,
}: {
	/** 签发或轮换成功后的焦点目标（G4-26）。 */
	headingRef?: Ref<HTMLHeadingElement>;
	result: DeliveryMetadata;
	onRead: () => void;
	readState: "idle" | "busy" | "failed";
	onNewIntent: () => void;
	/** 页面级目录读取结果，用于把接收用户显示为姓名。 */
	names: DirectoryNames;
	onPrepareRotation?: () => void;
}) {
	const headingId = useId();
	const { recipient } = result;
	return (
		<section
			aria-labelledby={headingId}
			className="space-y-4 rounded-[12px] border bg-card p-5"
		>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<h3
					id={headingId}
					ref={headingRef}
					tabIndex={-1}
					className="font-semibold text-base"
				>
					应用凭证结果
				</h3>
				<Badge
					tone={
						result.status === "accepted"
							? "green"
							: result.status === "failed"
								? "red"
								: "gray"
					}
				>
					{deliveryLabels[result.status]}
				</Badge>
			</div>
			<p role="status" className="text-muted-foreground text-sm">
				{result.replayed ? "当前展示原交付记录。" : "已读取交付记录。"} 请将应用
				ID 和交付记录 ID 提供给接收者。
			</p>
			{result.status === "unknown" ||
			result.status === "failed" ||
			readState === "failed" ? (
				<Alert tone="warn" role="alert">
					<AlertDescription>
						请读取原交付记录和凭证列表核实结果。页面不会自动重发。
					</AlertDescription>
				</Alert>
			) : null}
			<dl className="grid gap-4 text-sm sm:grid-cols-2 [&_dd]:mt-1 [&_dd]:[overflow-wrap:anywhere] [&_dt]:text-muted-foreground">
				<div>
					<dt>凭证 ID</dt>
					<dd>
						<code>{result.credentialId}</code>
					</dd>
				</div>
				<div>
					<dt>所属应用 ID</dt>
					<dd>
						<code>{result.applicationId}</code>
					</dd>
				</div>
				<div>
					<dt>权限范围</dt>
					<dd>
						{result.scopes
							.map((scope) => personalApiCredentialScopeLabels[scope])
							.join("、")}
					</dd>
				</div>
				<div>
					<dt>凭证到期时间</dt>
					<dd>
						{dateLabel(result.credentialExpiresAt, "无到期时间", "absolute")}
					</dd>
				</div>
				<div>
					<dt>交付截止</dt>
					<dd>
						<Timestamp value={result.expiresAt} style="absolute" />
					</dd>
				</div>
				<div>
					<dt>接收者</dt>
					<dd>
						{recipient.principalType === "user" ? (
							<>
								用户 ·{" "}
								<DirectoryNameText
									name={names.resolve(recipient.principalId)}
									status={names.status}
								/>
							</>
						) : (
							<>
								应用 · <code>{recipient.principalId}</code>
							</>
						)}
					</dd>
				</div>
				<div>
					<dt>投递记录 ID</dt>
					<dd>
						<code>{result.attemptId}</code>
					</dd>
				</div>
				<div>
					<dt>材料授权版本</dt>
					<dd>
						<code>{result.grantRevision}</code>
					</dd>
				</div>
			</dl>
			<div className="flex flex-wrap gap-2">
				<Button
					type="button"
					variant="outline"
					onClick={onRead}
					focusableWhenDisabled={readState === "busy"}
					disabled={readState === "busy"}
				>
					{readState === "busy" ? "正在核对…" : "核对原交付状态"}
				</Button>
				{onPrepareRotation ? (
					<Button
						type="button"
						variant="outline"
						onClick={onPrepareRotation}
						disabled={readState === "busy"}
					>
						使用此凭证 ID 轮换
					</Button>
				) : null}
				<Button
					type="button"
					variant="outline"
					onClick={onNewIntent}
					disabled={readState === "busy"}
				>
					开始新交付意图
				</Button>
			</div>
		</section>
	);
}
