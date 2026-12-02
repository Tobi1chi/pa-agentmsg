import type { MessageFormat } from "./types.ts";

export const formatName = (s: string) => s.trim().toLowerCase();
export const internalTypes = new Set(["user", "system", "event", "raise"]);
const sendParams = new Set(["topic", "to", "type", "body", "refs", "reply_to", "status", "deadline", "urgent", "options"]);

function merge<T extends object>(defaults: Record<string, T>, overrides: Record<string, T | null> = {}) {
  const result = new Map(Object.entries(defaults));
  for (const [key, entry] of Object.entries(overrides)) {
    const name = formatName(key);
    if (entry === null) result.delete(name);
    else result.set(name, { ...result.get(name), ...entry });
  }
  return result;
}

export function messageFormat(config: MessageFormat) {
  const reserved = Object.keys(config.kinds ?? {}).find(key => internalTypes.has(formatName(key)));
  if (reserved) throw new Error(`消息类型「${reserved}」是系统保留名称。`);
  const fields = new Map([
    ["reason", "主动通知的理由"], ["channel", "建议的告知方式"],
    ...Object.entries(config.fields ?? {}).map(([key, hint]): [string, string] => [formatName(key), hint]),
  ]);
  const conflict = [...fields.keys()].find(key => sendParams.has(key));
  if (conflict) throw new Error(`消息字段「${conflict}」与 send 参数冲突。`);
  return {
    kinds: merge<NonNullable<NonNullable<MessageFormat["kinds"]>[string]>>({
      request: { wake: true, expectReply: true, hint: "请对方办事" },
      reply: { wake: true, hint: "答复" },
      inform: { wake: false, hint: "说一声，不用回" },
      propose: { wakeOwner: true, hint: "给负责人提建议" },
    }, config.kinds),
    statuses: merge<NonNullable<NonNullable<MessageFormat["statuses"]>[string]>>({
      accepted: { wake: false }, done: { ends: true }, failed: { ends: true }, rejected: { ends: true },
    }, config.statuses),
    fields,
  };
}
