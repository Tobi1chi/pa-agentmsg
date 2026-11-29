import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { defineTool, type ParameterSchemaSpec, type InferArgs } from "@deepseek-ai/dsh-tools";
import { AgentmsgError, localTimeFormatter, messageText, type Core } from "@pa-agentmsg/core";

const string = (description: string) => ({ type: "string", description } as const);
const required = (description: string) => ({ ...string(description), required: true } as const);
const strings = (description: string) => ({ type: "array", description, items: { type: "string" } } as const);
const boolean = (description: string) => ({ type: "boolean", description } as const);
const options = <const T extends readonly string[]>(description: string, values: T) =>
  ({ type: "string", description, enum: values } as const);

export function registerTools(ctx: Context, core: Core, identify: (agent: Agent) => string | undefined, timeZone: string) {
  const display = localTimeFormatter(timeZone);
  function register<const P extends ParameterSchemaSpec>(
    name: string, description: string, parameters: P, call: (agent: string, args: InferArgs<P>) => string,
  ) {
    return ctx.tools.register(defineTool({
      name, description, parameters,
      output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },
      async execute(args, exec) {
        const agent = exec.agent && identify(exec.agent);
        if (!agent) return "这个会话没有加入 PA。";
        try { return call(agent, args); }
        catch (error) { if (error instanceof AgentmsgError) return error.message; throw error; }
      },
    }), { when: ({ agent }) => identify(agent) !== undefined });
  }
  return [
    register("send", "在话题里发消息。请别人办事用 request，答复用 reply 和原消息编号。", {
      topic: required("话题编号"), to: string("助理编号、名字、can:能力或 user；留空发给话题"),
      type: { ...options("消息用途", ["request", "reply", "inform", "propose", "done"]), required: true },
      body: required("正文"), refs: strings("相关资料编号"), reply_to: string("原消息编号"),
      status: options("答复状态", ["accepted", "rejected", "done", "failed"]),
      deadline: string("截止时间，例如 +30m"), urgent: boolean("要不要马上叫醒对方"), options: strings("发给用户的选项"),
    }, (agent, args) => {
      const sent = core.send(agent, args);
      return sent.note ?? (sent.duplicate ? `${sent.id} 已经发过了。` : `已发 ${sent.id}（${sent.topic}）。`);
    }),
    register("open_topic", "新开一个话题，或加入已有的同一话题。", {
      goal: required("要办的事"), with: strings("一起办的助理"), owner: string("负责人"),
      key: string("固定编号"), known: string("已经知道的事"), next: string("下一步"),
      waiting: string("在等什么"), deadline: string("截止时间，例如 +2h"), force: boolean("另开一个话题"),
    }, (agent, args) => {
      const opened = core.openTopic(agent, args);
      return `${opened.existing ? "已加入" : "已开"} ${opened.topic}（现状卡 v${opened.card.version}）。`;
    }),
    register("read_topic", "查看话题的现状卡和消息，或列出自己还在跟的话题。", {
      topic: string("话题编号"), after: string("从这条消息之后开始看"),
      limit: { type: "integer", description: "最多看几条" },
    }, (agent, args) => {
      const view = core.readTopic(agent, args);
      const now = Date.now();
      const clock = (at: number) => display(at, now);
      return "topics" in view ? view.topics.map(c => `${c.id} ${c.goal} · v${c.version} ${c.status}`).join("\n") || "手上没有未结束的话题。"
        : [
          `${view.card.id} ${view.card.goal} · 现状卡 v${view.card.version} · ${view.card.status}`,
          `负责人 ${view.card.owner}｜已知 ${view.card.known || "—"}｜下一步 ${view.card.next || "—"}｜在等 ${view.card.waiting || "—"}｜截止 ${view.card.deadline ? clock(Date.parse(view.card.deadline)) : "—"}`,
          ...view.messages.map(m => messageText(m, agent, id => id, clock, now)),
        ].join("\n");
    }),
    register("update_card", "负责人更新话题进展。先读一下当前版本。", {
      topic: required("话题编号"), version: { type: "integer", required: true, description: "当前版本" },
      goal: string("目标"), status: string("进度"), owner: string("负责人"), known: string("已经知道的事"),
      next: string("下一步"), waiting: string("在等什么"), deadline: string("截止时间，例如 +1d；留空字符串可清除"),
      close: boolean("结案"),
    }, (agent, args) => {
      const c = core.updateCard(agent, { ...args, deadline: args.deadline === "" ? null : args.deadline });
      return `${c.id} ${c.closed ? "已结束" : "已更新"}（现状卡 v${c.version}）。`;
    }),
    register("watch", "订阅事件或话题变化，设定时提醒，或取消提醒。", {
      event: string("事件规则，例如 mail.*"), topic: string("话题编号"), at: string("提醒时间，例如 +30m"),
      note: string("提醒时说什么"), cancel: string("要取消的提醒编号"),
    }, (agent, args) => {
      const w = core.watch(agent, args);
      if (w.watches) return w.watches.map(r => `${r.id} ${[r.event, r.topic, r.at, r.note].filter(Boolean).join(" ")}`).join("\n") || "没有订阅或提醒。";
      if (args.cancel) return w.cancelled ? `已取消 ${w.id}。` : "找不到这条提醒。";
      return `已记下 ${w.id}。`;
    }),
  ];
}
