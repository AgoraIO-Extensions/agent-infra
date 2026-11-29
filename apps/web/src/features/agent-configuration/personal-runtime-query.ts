import { PersonalRuntimeBindingView } from "@agent-infra/contracts/pilot";
import { queryOptions } from "@tanstack/react-query";
import { getAgentPersonalRuntimeV2 } from "../../pilot/generated-v2";

export function personalRuntimeBindingQuery(
	userId: string | undefined,
	agentId: string,
) {
	return queryOptions({
		queryKey: ["personal-runtime", userId, agentId],
		enabled: userId !== undefined,
		retry: false,
		queryFn: async ({ signal }) => {
			const { data, response } = await getAgentPersonalRuntimeV2({
				path: { agentId },
				signal,
			});
			if (!response?.ok) throw Error("无法读取个人 Runtime 绑定。");
			return PersonalRuntimeBindingView.parse(data);
		},
	});
}
