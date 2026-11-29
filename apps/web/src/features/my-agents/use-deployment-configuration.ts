import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useReducer, useRef } from "react";

import { retainContent } from "../background-read.js";
import {
	type DeploymentConfigurationState,
	isRetryableDeploymentConfigurationError,
	loadDeploymentConfiguration,
} from "./deployment-configuration.js";

/**
 * 部署配置的派生读取（Owner 配置的模型目录与环境变量名、模板显示名、申请表单的端点与模型显示名）按
 * 后台重读规则取结果（#3387、#3418，docs/development/web-ui.md「组件与调用方」）：读到过 ready 结果后，
 * 回到标签页、窗口重新聚焦或失效重取遇到可重试的失败（503、网络中断）继续用上一次结果；没有结果、
 * 失败不可重试（登录失效、无权、响应无效）时为当前结果。
 *
 * 读取函数把 503 写成 `{ kind: "unavailable" }` 结果（缓存里的上一次结果被替换），网络中断则抛出，
 * 两种都按 retainContent 保留。同一契约版本共用查询，查询被移除后不带到新查询。
 * 申请表单的部署状态说明仍按当前读取结果（N12-01），不使用这里的结果。
 */
export function useShownDeploymentConfiguration(version: 2 | 3 = 2) {
	const queryClient = useQueryClient();
	const queryKey = ["deployment-configuration", version] as const;
	const query = useQuery({
		queryKey,
		queryFn: () => loadDeploymentConfiguration(undefined, version),
		retry: false,
	});
	const owner = queryClient.getQueryCache().find({ queryKey, exact: true });
	const current: DeploymentConfigurationState | undefined = query.isError
		? {
				kind: "unavailable",
				retryable: isRetryableDeploymentConfigurationError(query.error),
			}
		: query.data;
	const shown = owner
		? retainContent(owner, current, {
				isContent: (state) => state?.kind === "ready",
				isRetryableFailure: (state) =>
					state?.kind === "unavailable" && state.retryable,
				updatedAt: query.isError ? query.errorUpdatedAt : query.dataUpdatedAt,
			})
		: current;
	const refreshAt =
		current?.kind === "ready" ? current.browserRefreshAt : undefined;
	const nextRefresh = useRef(0);
	const [, renderAtExpiry] = useReducer((value: number) => value + 1, 0);
	const { refetch } = query;
	useEffect(() => {
		if (refreshAt === undefined) return;
		let timer: number;
		function refreshWhenDue() {
			const delay = Math.max(0, nextRefresh.current - Date.now());
			if (delay > 0) {
				timer = window.setTimeout(refreshWhenDue, delay);
				return;
			}
			// A short or already elapsed lifetime must not cause a refetch loop.
			nextRefresh.current = Date.now() + 5_000;
			void refetch({ cancelRefetch: false });
		}
		function expire(deadline: number) {
			const remaining = deadline - Date.now();
			if (remaining > 0) {
				timer = window.setTimeout(
					() => expire(deadline),
					Math.min(remaining, 2_147_483_647),
				);
				return;
			}
			renderAtExpiry();
			refreshWhenDue();
		}
		expire(refreshAt);
		return () => window.clearTimeout(timer);
	}, [refreshAt, refetch]);

	return { query, shown, current };
}
