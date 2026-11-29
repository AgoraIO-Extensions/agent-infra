import {
	PersonalRelayAuthorizationSelection,
	PersonalRelayAuthorizationServices,
} from "@agent-infra/contracts/pilot";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
	NativeSelect,
	NativeSelectOption,
} from "@/components/ui/native-select";
import {
	getMyRelayAuthorizationSelectionV2,
	listMyRelayAuthorizationServicesV2,
	setMyRelayAuthorizationSelectionV2,
} from "../../pilot/generated-v2/sdk.gen.js";

type SettingsScope = {
	userId: string;
	manualKeyVersion?: number | null;
	onSessionExpired?: () => Promise<unknown> | unknown;
};

function requireResponse(response?: Response) {
	if (!response?.ok) throw new Error(String(response?.status ?? "unavailable"));
}

function ReadFailure({
	subject,
	error,
	retry,
	onSessionExpired,
}: {
	subject: string;
	error: Error;
	retry: () => unknown;
	onSessionExpired?: SettingsScope["onSessionExpired"];
}) {
	const expired = error.message === "401";
	return (
		<Alert role="alert" tone="danger">
			<AlertDescription>
				{expired
					? "登录状态已失效，请重新登录后再试。"
					: `无法读取${subject}。`}
			</AlertDescription>
			<Button
				variant="outline"
				onClick={async () => {
					if (
						!expired ||
						!onSessionExpired ||
						(await onSessionExpired()) === true
					)
						void retry();
				}}
			>
				{expired && onSessionExpired ? "重新登录" : `重新读取${subject}`}
			</Button>
		</Alert>
	);
}

export function PersonalRelayAuthorizationSection({
	userId,
	manualKeyVersion,
	onSessionExpired,
}: SettingsScope) {
	const [chosen, setChosen] = useState("");
	const services = useQuery({
		queryKey: ["personal-relay-services", userId],
		queryFn: async ({ signal }) => {
			const response = await listMyRelayAuthorizationServicesV2({
				signal,
				throwOnError: false,
			});
			requireResponse(response.response);
			return PersonalRelayAuthorizationServices.parse(response.data).services;
		},
		retry: false,
	});
	const service =
		services.data?.find((item) => item.id === chosen) ?? services.data?.[0];
	return (
		<section className="settings-surface grid gap-3" aria-label="供应方授权">
			<h2>供应方授权</h2>
			{services.isError ? (
				<ReadFailure
					subject="服务"
					error={services.error}
					retry={services.refetch}
					onSessionExpired={onSessionExpired}
				/>
			) : services.isPending ? (
				<p role="status">正在读取 Relay 服务…</p>
			) : !service ? (
				<p>当前没有提供授权的 Relay 服务，可在下方录入个人 Key。</p>
			) : (
				<>
					<Label htmlFor="personal-relay-service">Relay 服务</Label>
					<NativeSelect
						id="personal-relay-service"
						value={service.id}
						onChange={(event) => setChosen(event.target.value)}
					>
						{services.data.map((item) => (
							<NativeSelectOption key={item.id} value={item.id}>
								{item.id}（{item.modelEndpointId}）
							</NativeSelectOption>
						))}
					</NativeSelect>
					<ServiceSelection
						key={service.id}
						userId={userId}
						manualKeyVersion={manualKeyVersion}
						onSessionExpired={onSessionExpired}
						serviceId={service.id}
					/>
				</>
			)}
		</section>
	);
}

function ServiceSelection({
	userId,
	serviceId,
	manualKeyVersion,
	onSessionExpired,
}: SettingsScope & { serviceId: string }) {
	const client = useQueryClient();
	const key = [
		"personal-relay-authorization",
		userId,
		serviceId,
		manualKeyVersion,
	];
	const [draft, setDraft] = useState<{ ref: string; revision: number }>();
	const read = useQuery({
		queryKey: key,
		queryFn: async ({ signal }) => {
			const response = await getMyRelayAuthorizationSelectionV2({
				path: { serviceId },
				signal,
				throwOnError: false,
			});
			requireResponse(response.response);
			return PersonalRelayAuthorizationSelection.parse(response.data);
		},
		retry: false,
	});
	const save = useMutation({
		mutationFn: async (body: {
			expectedRevision: number;
			ref: string | null;
		}) => {
			const response = await setMyRelayAuthorizationSelectionV2({
				path: { serviceId },
				body,
				throwOnError: false,
			});
			requireResponse(response.response);
			return PersonalRelayAuthorizationSelection.parse(response.data);
		},
		onSuccess: (data) => {
			client.setQueryData(key, data);
			setDraft(undefined);
		},
		onError: (error) => {
			setDraft(undefined);
			if (error.message !== "401") void read.refetch();
		},
	});
	const failure =
		read.error ?? (save.error?.message === "401" ? save.error : null);
	if (failure)
		return (
			<ReadFailure
				subject="授权"
				error={failure}
				onSessionExpired={onSessionExpired}
				retry={() => {
					save.reset();
					void read.refetch();
				}}
			/>
		);
	if (!read.data) return <p role="status">正在读取本人授权…</p>;
	const { items, overrideRef, effectiveRef, selection, revision } = read.data;
	const effective = items.find((item) => item.ref === effectiveRef);
	const unavailable =
		overrideRef !== null && !items.some((item) => item.ref === overrideRef);
	const saved =
		selection === "manual" ? "manual" : overrideRef ? `ref:${overrideRef}` : "";
	const currentDraft =
		draft?.revision === revision &&
		(draft.ref === "" || items.some((item) => `ref:${item.ref}` === draft.ref))
			? draft
			: undefined;
	const value = currentDraft?.ref ?? saved;
	const reconfirm =
		selection === "unavailable" && !unavailable && overrideRef !== null;

	let status: string;
	if (selection === "manual") status = "当前使用手动录入的个人 Key。";
	else if (!effective || selection === "unavailable") {
		if (reconfirm) status = "服务已更新，请重新确认本人授权。";
		else if (overrideRef)
			status = "已选授权已失效。请选择其他授权，或恢复自动选择。";
		else status = "当前没有可用授权，请向供应方申请或在下方录入个人 Key。";
	} else
		status =
			selection === "auto"
				? `自动使用${effective.displayName}`
				: `已选择${effective.displayName}`;

	return (
		<>
			<p role="status">{status}</p>
			<Label htmlFor="personal-relay-authorization">本人授权</Label>
			<NativeSelect
				id="personal-relay-authorization"
				value={value}
				disabled={save.isPending}
				onChange={(event) => {
					setDraft({ ref: event.target.value, revision });
					save.reset();
				}}
			>
				{selection === "manual" && (
					<NativeSelectOption value="manual" disabled>
						使用手动 Key
					</NativeSelectOption>
				)}
				<NativeSelectOption value="">自动选择第一项可用授权</NativeSelectOption>
				{unavailable && (
					<NativeSelectOption value={saved} disabled>
						原授权已失效
					</NativeSelectOption>
				)}
				{items.map((item) => (
					<NativeSelectOption key={item.ref} value={`ref:${item.ref}`}>
						{item.displayName}
					</NativeSelectOption>
				))}
			</NativeSelect>
			<Button
				variant="outline"
				disabled={
					save.isPending || read.isFetching || (value === saved && !reconfirm)
				}
				onClick={() =>
					save.mutate({
						expectedRevision: revision,
						ref: value ? value.slice(4) : null,
					})
				}
			>
				保存授权选择
			</Button>
			{save.isError && (
				<Alert role="alert" tone="danger">
					<AlertDescription>
						保存未完成，请核对当前授权后再试。
					</AlertDescription>
				</Alert>
			)}
		</>
	);
}
