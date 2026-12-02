import { createUserMessage, type ContentBlock, type ImageBlock, type MessageSource, type TextBlock, type UserMessage } from "@deepseek-ai/dsh-llm";
import type { Agent, PreStepDecision } from "@deepseek-ai/dsh-agent";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import type { Attachment, Core, WakeMode } from "@pa-agentmsg/core";

interface PaSource {
  readonly kind: "pa-agentmsg";
  readonly token?: boolean;
  readonly batch?: boolean;
  readonly messageIds?: string[];
  readonly weeklyReports?: string[];
  readonly replyTo?: string;
}
declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap { "pa-agentmsg": PaSource }
}

type AttachmentPart = TextBlock | ImageBlock;
export interface PaImGateway {
  toContentParts?(attachments: Attachment[]): Promise<AttachmentPart[]>;
}
interface OwnerSource { id: string; channel: string; conversation: string; attachmentParts?: true }
function ownerSource(source: MessageSource) {
  return (source as { paMessage?: Partial<OwnerSource> }).paMessage;
}
export function ownerId(source: MessageSource): string | undefined {
  const id = ownerSource(source)?.id;
  return typeof id === "string" ? id : undefined;
}
export function ownerMessage(text: string, source: OwnerSource, parts: AttachmentPart[] = []): UserMessage {
  const userSource = { kind: "user" as const, paMessage: parts.length ? { ...source, attachmentParts: true as const } : source };
  return createUserMessage({ content: [{ type: "text", text }, ...parts], source: userSource });
}
export function steerOwner(agent: Agent, text: string, source: OwnerSource, parts?: AttachmentPart[]) {
  if (text.trim()) agent.steer(ownerMessage(text, source, parts));
}

export async function steerWithAttachments(agent: Agent, text: string, source: OwnerSource, attachments: Attachment[],
  convert: NonNullable<PaImGateway["toContentParts"]>, signal: AbortSignal, canSteer: () => boolean, timeoutMs = 5000) {
  if (signal.aborted || !canSteer()) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  let parts: AttachmentPart[] | undefined;
  try {
    parts = await Promise.race([
      convert(attachments),
      new Promise<undefined>(resolve => {
        stop = () => resolve(undefined);
        if (signal.aborted) stop();
        else {
          signal.addEventListener("abort", stop, { once: true });
          timer = setTimeout(stop, timeoutMs);
        }
      }),
    ]);
  } catch {
    // The pre-step hook still supplies paths and transcripts on the text-only path.
  } finally {
    clearTimeout(timer);
    if (stop) signal.removeEventListener("abort", stop);
  }
  if (!signal.aborted && canSteer()) steerOwner(agent, text, source, parts);
}
export const isToken = (m: UserMessage) => m.source.kind === "pa-agentmsg" && m.source.token === true;
export const isOurs = (m: UserMessage) => m.source.kind === "pa-agentmsg" || "paMessage" in m.source;
export const textOf = (blocks: readonly ContentBlock[]) => blocks.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");

export function unansweredToolStep(newestFirst: Iterable<SessionEvent>, turn: number, main: boolean): number | undefined {
  for (const e of newestFirst) {
    if (e.type === "turn/start" || (e.type === "turn/end" && e.data.turn !== turn)) break;
    if (main && e.type === "assistant/message" && e.data.turn === turn && textOf(e.data.message.content).trim()) break;
    if (e.type === "tool/result" && e.data.turn === turn && !e.data.message.isError) return e.data.step;
  }
}

export function delegatedTool(newestFirst: Iterable<SessionEvent>, result: SessionEvent<"tool/result">, names: ReadonlySet<string>) {
  if (result.data.message.isError) return false;
  for (const e of newestFirst) {
    if (e.type === "turn/start") break;
    if (e.type === "tool/call" && e.data.turn === result.data.turn && e.data.callId === result.data.message.toolCallId) {
      return names.has(e.data.name);
    }
  }
  return false;
}

const imTools = new Set(["im_send"]);
export function answeredByImSend(newestFirst: Iterable<SessionEvent>, turn: number): number | undefined {
  for (const e of newestFirst) {
    if (e.type === "turn/start" || (e.type === "turn/end" && e.data.turn !== turn)) return;
    if (e.type === "user/message" && e.data.source.kind === "user") return;
    if (e.type === "tool/result" && e.data.turn === turn && !e.data.message.isError) {
      if (delegatedTool(newestFirst, e, imTools)) return e.data.step;
      return;
    }
  }
}

export function wake(agent: Agent, mode: WakeMode) {
  agent[mode](createUserMessage({ content: [{ type: "text", text: "(收件箱)" }], source: { kind: "pa-agentmsg", token: true } }));
}

interface PreStepPayload {
  agent: Agent;
  messages: UserMessage[];
  turn: number;
  step: number;
  signal: AbortSignal;
}

export function stripWakeTokens(empty: (agent: Agent) => void) {
  return async (payload: PreStepPayload, next: () => Promise<PreStepDecision>): Promise<PreStepDecision> => {
    const tokenIds = new Set(payload.messages.filter(isToken).map(m => m.id));
    const token = (m: UserMessage) => isToken(m) || tokenIds.has(m.id);
    const decision = await next();
    // The claimed array is shared with wrappers which rebuild from it after
    // next() returns. Strip markers there too, once inbox processing is done.
    for (let i = payload.messages.length - 1; i >= 0; i--) {
      if (token(payload.messages[i])) payload.messages.splice(i, 1);
    }
    if (decision.kind !== "enter") return decision;
    const messages = decision.messages.filter(m => !token(m));
    if (!messages.length && payload.step === 1 && (tokenIds.size || decision.messages.length)) empty(payload.agent);
    return { ...decision, messages };
  };
}

export function turnSettlements() {
  const pending = new Set<Promise<void>>();
  let open = true;
  return {
    enqueue(previous: Promise<void> | undefined, flush: () => Promise<void>, settle: () => void, warn: (error: unknown) => void) {
      const job = Promise.resolve(previous).then(async () => {
        await flush();
        if (open) settle();
      }).catch(warn).finally(() => { pending.delete(job); });
      pending.add(job);
      return job;
    },
    async drain(timeoutMs = 2000) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(pending),
        new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); }),
      ]);
      open = false;
      clearTimeout(timer);
    },
  };
}

export function preStep(options: {
  core: Pick<Core, "take" | "userDiscarded">;
  acknowledgeWeekly?: true;
  identify(agent: Agent): string | undefined;
  cancelled(agent: string, id: string): boolean;
  settled(agent: Agent): Promise<void> | undefined;
  empty(agent: Agent): void;
  warn(): void;
}): (payload: PreStepPayload, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision> {
  return async (payload, next) => {
    const decision = await next();
    const id = options.identify(payload.agent);
    if (!id) return decision;
    const token = payload.messages.some(isToken);
    const userIds = payload.messages.map(m => ownerId(m.source)).filter((id): id is string => id !== undefined);
    let fallback = decision;
    try {
      await options.settled(payload.agent);
      if (decision.kind !== "enter" || payload.signal.aborted) {
        const cause = payload.signal.aborted && payload.signal.reason?.kind !== "disposed" ? "cancelled" : "lost";
        for (const userId of userIds) options.core.userDiscarded(id, userId, cause);
        return decision;
      }
      const messages = decision.messages.filter(m => !isToken(m) && !(ownerId(m.source) && options.cancelled(id, ownerId(m.source)!)));
      fallback = { ...decision, messages };
      const attachmentPartIds = messages.flatMap(m => {
        const source = ownerSource(m.source);
        return source?.attachmentParts && source.id ? [source.id] : [];
      });
      const hasUser = payload.messages.some(m => m.source.kind === "user");
      const batch = options.core.take(id, { turn: payload.turn, step: payload.step, token, userIds, ...(hasUser ? { hasUser } : {}),
        ...(options.acknowledgeWeekly ? { acknowledgeWeekly: true } : {}),
        ...(attachmentPartIds.length ? { attachmentPartIds } : {}) });
      if (batch?.text) {
        messages.push(createUserMessage({ content: [{ type: "text", text: batch.text }],
          source: { kind: "pa-agentmsg", messageIds: batch.messageIds, batch: true,
            ...(batch.weeklyReports ? { weeklyReports: batch.weeklyReports } : {}),
            ...(batch.replyTo ? { replyTo: batch.replyTo } : {}) } }));
      }
      if (payload.step === 1 && !messages.length && (token || userIds.length)) options.empty(payload.agent);
      return fallback;
    } catch {
      options.warn();
      // An adapter failure must never leak a wake marker into model history.
      return fallback.kind === "enter" ? { ...fallback, messages: fallback.messages.filter(m => !isToken(m)) } : fallback;
    }
  };
}
