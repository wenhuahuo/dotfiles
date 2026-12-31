import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";

const CUSTOM_TYPE = "retry";

type PendingOmission = {
	/** Session entry IDs to omit permanently once the retry run settles. */
	targetIds: string[];
	/** Timestamps of failed assistant messages hidden from this run's LLM requests. */
	timestamps: Set<number>;
};

export default function (pi: ExtensionAPI) {
	let pending: PendingOmission | undefined;

	pi.registerCommand("retry", {
		description: "网络连接错误后不注入额外上下文直接重试",
		handler: async (_args, ctx) => {
			if (!ctx.isIdle()) {
				ctx.ui.notify("当前仍在运行或自动重试中，请等待结束后再执行 /retry。", "warning");
				return;
			}

			// 找到分支末尾仍对模型可见的错误助手消息（跳过 context_edit 等无消息条目，
			// 以及自动重试过程中已经被 Pi 省略的早期失败尝试）。
			const { entries } = ctx.sessionManager.buildSessionProjection();
			const failedIds: string[] = [];
			const failedTimestamps = new Set<number>();

			for (let i = entries.length - 1; i >= 0; i--) {
				const projected = entries[i];
				if (projected.messages.length === 0) continue;
				const [message, ...rest] = projected.messages;
				if (
					rest.length === 0 &&
					projected.sourceEntry.type === "message" &&
					message.role === "assistant" &&
					message.stopReason === "error" &&
					(isRetryableAssistantError(message) || message.errorMessage?.includes("Request blocked."))
				) {
					failedIds.unshift(projected.sourceEntry.id);
					failedTimestamps.add(message.timestamp);
					continue;
				}
				break;
			}

			if (failedIds.length === 0) {
				ctx.ui.notify("当前分支末尾没有可重试的网络/连接错误。", "warning");
				return;
			}

			pending = { targetIds: failedIds, timestamps: failedTimestamps };
			ctx.ui.notify("正在从上次中断的位置重试（不注入额外上下文）…", "info");
			// 触发一次正常 agent 运行；触发消息与失败响应会在 context 钩子中剔除。
			pi.sendMessage({ customType: CUSTOM_TYPE, content: "", display: false }, { triggerTurn: true });
		},
	});

	pi.on("context", (event) => {
		const filtered = event.messages.filter((message) => {
			if (message.role === "custom" && message.customType === CUSTOM_TYPE) return false;
			if (
				pending &&
				message.role === "assistant" &&
				message.stopReason === "error" &&
				pending.timestamps.has(message.timestamp)
			) {
				return false;
			}
			return true;
		});
		return filtered.length === event.messages.length ? undefined : { messages: filtered };
	});

	pi.on("agent_before_settle", (event, ctx) => {
		if (!pending) return;

		// 运行结束时用原生 context_edit 持久省略错误响应和触发消息，
		// 后续轮次以及恢复会话时都不会把它们带进模型上下文。
		const targetIds = new Set(pending.targetIds);
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry.type === "custom_message" && entry.customType === CUSTOM_TYPE) {
				targetIds.add(entry.id);
				break;
			}
		}

		pending = undefined;
		return {
			entries: [
				...event.entries,
				...[...targetIds].map((targetId) => ({ type: "context_edit" as const, targetId, replacement: null })),
			],
		};
	});

	pi.on("agent_settled", () => {
		pending = undefined;
	});

	pi.on("session_shutdown", () => {
		pending = undefined;
	});
}
