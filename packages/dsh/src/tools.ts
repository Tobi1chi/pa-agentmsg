import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { defineTool, type ParameterSchemaSpec, type InferArgs, type ToolDefinition } from "@deepseek-ai/dsh-tools";
import { AgentmsgError, cardHeading, localTimeFormatter, messageFormat, messageText, morningTopicPrefix, type Core } from "@pa-agentmsg/core";

const string = (description: string) => ({ type: "string", description } as const);
const required = (description: string) => ({ ...string(description), required: true } as const);
const strings = (description: string) => ({ type: "array", description, items: { type: "string" } } as const);
const boolean = (description: string) => ({ type: "boolean", description } as const);
const choices = (entries: ReadonlyMap<string, { hint?: string }>) =>
  [...entries].map(([name, entry]) => entry.hint ? `${name}（${entry.hint}）` : name).join("、");

export function registerTools(ctx: Context, core: Core, identify: (agent: Agent) => string | undefined, timeZone: string,
  format = messageFormat({})) {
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
        const cleaned = Object.fromEntries(Object.entries(args).filter(([key, value]) =>
          parameters[key]?.required || !(typeof value === "string" && !value.trim() || Array.isArray(value) && !value.length),
        )) as InferArgs<P>;
        try { return call(agent, cleaned); }
        catch (error) { if (error instanceof AgentmsgError) return error.message; throw error; }
      },
    }), { when: ({ agent }) => identify(agent) !== undefined });
  }
  return [
    register("send", "在话题里发消息。答复可以带上原消息编号。", {
      topic: required("话题编号"), to: string("助理编号、名字或 can:能力，留空发给话题"),
      type: string(`消息用途，可留空。已设置：${choices(format.kinds)}`),
      body: required("正文"), refs: strings("相关资料编号"), reply_to: string("原消息编号"),
      status: string(`答复状态，可留空。已设置：${choices(format.statuses)}`),
      deadline: string("截止时间，例如 +30m"), urgent: boolean("要不要马上叫醒对方"), options: strings("给对方的选项"),
      ...Object.fromEntries([...format.fields].map(([key, hint]) => [key, string(hint)])),
    }, (agent, args) => {
      const sent = core.send(agent, args);
      return sent.note ?? (sent.duplicate ? `${sent.id} 已经发过了。` : `已发 ${sent.id}（${sent.topic}）。`);
    }),
    register("raise", "卡住时说明原因和需要什么，交给上一位处理。", {
      kind: string("情况类型，自由填写"), reason: required("卡在哪里"), need: string("需要什么"),
      done: string("已经做了什么"), refs: strings("相关资料编号"),
      request: string("对应的消息编号，例如 m-5"),
    }, (agent, args) => {
      const raised = core.raise(agent, args);
      return raised.note ?? `已 raise ${raised.id}。`;
    }),
    register("open_topic", "新开一个话题，或加入已有的同一话题。", {
      goal: required("要办的事"), with: strings("一起办的助理"), owner: string("负责人"),
      key: string("固定编号"), known: string("已经知道的事"), next: string("下一步"),
      waiting: string("在等什么"), deadline: string("截止时间，例如 +2h"), force: boolean("另开一个话题"),
      commitment: boolean("是否为用户自己的承诺、截止或约定，由 info 负责"),
      cause: string("触发这次处理的收件箱消息编号"),
    }, (agent, args) => {
      const opened = core.openTopic(agent, args);
      const hint = opened.unnotified ? "还没通知任何人；要对方动手就用 send 发 request。" : "";
      return `${opened.existing ? "已加入" : "已开"} ${opened.topic}（现状卡 v${opened.card.version}）。${hint}`;
    }),
    register("read_topic", "查看话题的现状卡和消息，或列出自己还在跟的话题。", {
      topic: string("话题编号"), after: string("从这条消息之后开始看"),
      limit: { type: "integer", description: "最多看几条" },
    }, (agent, args) => {
      const view = core.readTopic(agent, args);
      const now = Date.now();
      const clock = (at: number) => display(at, now);
      return "topics" in view ? view.topics.map(c => `${cardHeading(c)} · v${c.version} ${c.status}`).join("\n") || "手上没有未结束的话题。"
        : [
          `${cardHeading(view.card)} · 现状卡 v${view.card.version} · ${view.card.status}`,
          `负责人 ${view.card.owner}｜已知 ${view.card.known || "—"}｜下一步 ${view.card.next || "—"}｜在等 ${view.card.waiting || "—"}｜截止 ${view.card.deadline ? clock(Date.parse(view.card.deadline)) : "—"}`,
          ...view.messages.map(m => messageText(m, agent, id => id, clock, now)),
        ].join("\n");
    }),
    register("update_card", "更新话题进展。先读一下当前版本。", {
      topic: required("话题编号"), version: { type: "integer", required: true, description: "当前版本" },
      goal: string("目标"), status: string("进度"), owner: string("负责人"), known: string("已经知道的事；写「无」可清除"),
      next: string("下一步；写「无」可清除"), waiting: string("在等什么；写「无」可清除"),
      deadline: string("截止时间，例如 +1d；写「无」可清除"),
      reviewAt: string("承诺卡的下次复查时间，例如 +7d，原截止时间保留"),
      commitment: boolean("info 接手用户自己的承诺、截止或约定时标上"),
      close: boolean("结案"),
      cause: string("触发这次处理的收件箱消息编号"),
    }, (agent, args) => {
      const c = core.updateCard(agent, {
        ...args,
        known: args.known?.trim() === "无" ? "" : args.known,
        next: args.next?.trim() === "无" ? "" : args.next,
        waiting: args.waiting?.trim() === "无" ? "" : args.waiting,
        deadline: args.deadline?.trim() === "无" ? null : args.deadline,
      });
      return `${c.id} ${c.closed ? "已结束" : "已更新"}（现状卡 v${c.version}）。`;
    }),
    register("watch", "订阅事件或话题变化，设定时提醒，或取消提醒。", {
      event: string("事件规则，例如 sense.*"), topic: string("话题编号"), at: string("提醒时间，例如 +30m"),
      note: string("提醒时说什么"), cancel: string("要取消的提醒编号"),
      cause: string("触发这次处理的收件箱消息编号"),
    }, (agent, args) => {
      const w = core.watch(agent, args);
      if (w.watches) return w.watches.map(r => `${r.id} ${[r.event, r.topic, r.at, r.note].filter(Boolean).join(" ")}`).join("\n") || "没有订阅或提醒。";
      if (args.cancel) return w.cancelled ? `已取消 ${w.id}。` : "找不到这条提醒。";
      return `已记下 ${w.id}。`;
    }),
  ];
}

export function registerInfoMessenger(ctx: Context, agent: Agent, core: Core, main: string, timeZone: string) {
  const subagentMessage = ctx.tools.get("send_message");
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short" });
  return agent.ctx.tools.register(defineTool({
    name: "send_message",
    description: "向 info 请求待看或请它办事。也能按名称继续和已启动的子助理说话。",
    parameters: { agent: required("info 或子助理名称"), message: required("消息正文") },
    output: { schema: { type: "json" }, render(args, value) {
      if (args.agent !== "info" && subagentMessage) return subagentMessage.output.render(args, value);
      return [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }];
    } },
    async execute(args, exec) {
      if (args.agent !== "info") {
        if (!subagentMessage) return "找不到这个子助理。";
        return await subagentMessage.execute(args, exec) as Parameters<ToolDefinition["output"]["render"]>[1];
      }
      const morning = args.message.includes("晨报");
      const topic = core.openTopic(main, {
        goal: morning ? `${day.format(Date.now())} 晨报待看` : args.message.slice(0, 100),
        ...(morning ? { key: `${morningTopicPrefix}${day.format(Date.now())}` } : {}),
        with: ["info"],
      });
      const sent = core.send(main, { topic: topic.topic, to: "info", type: "request", body: args.message });
      return `已向 info 请求（${sent.id}，${sent.topic}）。收到答复会叫醒你。`;
    },
  }));
}
