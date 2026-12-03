import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import type { Client } from "../../pilot/generated-v2/client/index.js";
import type { CollectionReadUnavailable } from "../collection-read-failure.js";
import {
	invalidRecentPage,
	loadRecentPersonalConversationsPage,
	RecentPersonalConversationsError,
} from "./recent-personal-conversations.js";
import type { WorkbenchRecentState } from "./workbench-screen.js";

function unavailableAgents(
	pages: readonly { readonly unavailableAgentIds?: readonly string[] }[],
): { unavailableAgentIds?: readonly string[] } {
	const ids = [
		...new Set(pages.flatMap((page) => page.unavailableAgentIds ?? [])),
	];
	return ids.length > 0 ? { unavailableAgentIds: ids } : {};
}

export function useRecentPersonalConversations({
	includeReadOnly = false,
	identityKey,
	client,
	limit,
}: {
	includeReadOnly?: boolean;
	identityKey: string;
	client?: Client;
	/** 每页条数，默认沿用共享读取的 50 条；工作台只读取首页的前几条。 */
	limit?: number;
}) {
	const queryClient = useQueryClient();
	const scope = useMemo(
		() => ({
			queryKey: [
				"personal-recent",
				identityKey,
				includeReadOnly,
				crypto.randomUUID(),
			],
			active: false,
			pending: false,
			client,
			limit,
			queryClient,
			blocked: null as CollectionReadUnavailable | null,
		}),
		[identityKey, client, limit, queryClient, includeReadOnly],
	);
	const [, render] = useState(0);
	const clear = useCallback(() => {
		void queryClient.cancelQueries({ queryKey: scope.queryKey, exact: true });
		queryClient.removeQueries({ queryKey: scope.queryKey, exact: true });
	}, [queryClient, scope]);
	const block = useCallback(
		(state: CollectionReadUnavailable) => {
			if (!scope.active || scope.blocked) return;
			scope.blocked = state;
			clear();
			render((revision) => revision + 1);
		},
		[scope, clear],
	);
	useLayoutEffect(() => {
		scope.active = true;
		return () => {
			scope.active = false;
			clear();
		};
	}, [scope, clear]);

	const query = useInfiniteQuery({
		queryKey: scope.queryKey,
		enabled: Boolean(identityKey) && !scope.blocked,
		initialPageParam: null as string | null,
		queryFn: async ({ pageParam, signal }) => {
			try {
				return await loadRecentPersonalConversationsPage({
					cursor: pageParam,
					signal,
					client: scope.client,
					includeReadOnly,
					limit: scope.limit,
				});
			} catch (error) {
				if (
					!signal.aborted &&
					error instanceof RecentPersonalConversationsError &&
					!error.state.retryable
				)
					block(error.state);
				throw error;
			}
		},
		getNextPageParam: (page, _pages, _pageParam, pageParams) => {
			if (page.nextCursor !== null && pageParams.includes(page.nextCursor)) {
				queueMicrotask(() => block(invalidRecentPage().state));
				return null;
			}
			return page.nextCursor;
		},
		retry: false,
		networkMode: "always",
		gcTime: 0,
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnMount: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
	});
	const failure =
		scope.blocked ??
		(query.error instanceof RecentPersonalConversationsError
			? query.error.state
			: query.isError
				? { kind: "unavailable" as const, retryable: true }
				: null);
	const seen = new Set<string>();
	const pages = query.data?.pages ?? [];
	const state: WorkbenchRecentState = !identityKey
		? { kind: "unavailable", retryable: false }
		: (failure ??
			(query.isPending
				? { kind: "loading" }
				: {
						kind: "ready",
						// Live pages can overlap after updates; keep first occurrence in
						// received order, without sorting or scanning per-Agent history.
						conversations: pages.flatMap((page) =>
							page.items.filter((item) => {
								// Conversation IDs are only opaque within an Agent. Keep
								// the producer order while retaining same-ID records from
								// different Agents.
								const key = `${item.agentId}\u0000${item.conversationId}`;
								if (seen.has(key)) return false;
								seen.add(key);
								return true;
							}),
						),
						nextCursor: pages.at(-1)?.nextCursor ?? null,
						// 各页省略的 Agent 取并集，按首次出现的顺序；没有时不带该字段（#3379）。
						...unavailableAgents(pages),
					}));

	async function read(next: boolean) {
		const current = queryClient.getQueryState(scope.queryKey);
		if (
			!scope.active ||
			!identityKey ||
			scope.blocked ||
			scope.pending ||
			current?.fetchStatus === "fetching" ||
			(next && (current?.status !== "success" || !query.hasNextPage))
		)
			return;
		scope.pending = true;
		try {
			if (next) await query.fetchNextPage({ cancelRefetch: false });
			// Refresh/retry starts a current first page, discarding old cursors.
			else
				await queryClient.resetQueries({
					queryKey: scope.queryKey,
					exact: true,
				});
		} finally {
			scope.pending = false;
		}
	}
	return {
		state,
		isFetching: Boolean(identityKey) && !scope.blocked && query.isFetching,
		refresh: () => read(false),
		loadMore: () => read(true),
		/**
		 * 用户明确要求重读（例如「重新登录」后会话仍有效）：解除不可重试失败的锁定，
		 * 用新的首页重读一次；未锁定时等同 refresh。
		 */
		reload: async () => {
			if (!scope.active || !identityKey) return;
			if (!scope.blocked) return read(false);
			scope.blocked = null;
			render((revision) => revision + 1);
		},
	};
}
