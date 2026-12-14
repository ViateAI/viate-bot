import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { MessageRecord, StepRecord, TaskRecord } from "../db/chat.js";
import type { AttachmentRef } from "../uploads/store.js";
import { summarizeTool, type ToolSummary } from "./tool-summary.js";
import type { ApprovalMeta } from "../approvals/consequence.js";

export interface MessageView {
  id: string;
  role: string;
  text: string;
  taskId: string | null;
  createdAt: string;
  attachments?: AttachmentRef[];
  toolCalls?: Array<{ id: string; name: string; arguments: unknown }>;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  toolSummary?: ToolSummary;
  notice?: { kind: string; noticeId: string; peerBotId?: string; peerName?: string; peerConversationId?: string; peerOwnerName?: string; crossUser?: boolean; shown?: boolean };
}

export interface TaskView {
  id: string;
  botId: string;
  conversationId: string | null;
  state: string;
  error: string | null;
  stepCount: number;
  startedAt: string | null;
  endedAt: string | null;
}

export interface StepView {
  id: string;
  taskId: string;
  seq: number;
  kind: string;
  status: string;
  request: unknown;
  response: unknown;
  summary?: ToolSummary;
  approvalMeta?: ApprovalMeta;
  startedAt: string;
  endedAt: string | null;
}

export function messageView(row: MessageRecord): MessageView {
  return renderMessage(row);
}

/** The latest preceding call in the same task owns the result, even when call IDs are reused. */
export function processMessageViews(rows: MessageRecord[], priorCalls: (result: MessageRecord) => Iterable<{ contentJson: string }> | undefined): MessageView[] {
  const seen = new Map<string, unknown>();
  return rows.map((row) => {
    const view = renderMessage(row, (id, name) => {
      const key = JSON.stringify([row.taskId, id, name]);
      if (seen.has(key)) return seen.get(key);
      // Single-message reads and the first visible results of a paged transcript may lack the call.
      for (const prior of priorCalls(row) ?? []) {
        const pi = parseContent(prior.contentJson).pi;
        if (pi?.role !== "assistant") continue;
        for (const call of pi.content) {
          if (call.type === "toolCall" && call.id === id && call.name === name) return call.arguments;
        }
      }
      return undefined;
    });
    for (const call of view.toolCalls ?? []) seen.set(JSON.stringify([row.taskId, call.id, call.name]), call.arguments);
    return view;
  });
}

function renderMessage(row: MessageRecord, toolArgs?: (id: string, name: string) => unknown): MessageView {
  const parsed = parseContent(row.contentJson);
  const view: MessageView = {
    id: row.id,
    role: row.role,
    text: parsed.text,
    taskId: row.taskId,
    createdAt: row.createdAt,
  };
  if (parsed.attachments) view.attachments = parsed.attachments;
  if (parsed.notice) view.notice = parsed.notice;
  const pi = parsed.pi;
  if (pi?.role === "assistant") {
    const toolCalls = pi.content
      .filter((block) => block.type === "toolCall")
      .map((block) => ({ id: block.id, name: block.name, arguments: block.arguments }));
    if (toolCalls.length > 0) view.toolCalls = toolCalls;
  } else if (pi?.role === "toolResult") {
    view.toolCallId = pi.toolCallId;
    view.toolName = pi.toolName;
    view.isError = pi.isError;
    if (toolArgs && typeof pi.toolName === "string") {
      view.toolSummary = summarizeTool({
        name: pi.toolName,
        args: toolArgs(pi.toolCallId, pi.toolName),
        result: { text: view.text, isError: pi.isError, details: pi.details },
      });
    }
  }
  return view;
}

export function taskView(row: TaskRecord): TaskView {
  return {
    id: row.id,
    botId: row.botId,
    conversationId: row.conversationId,
    state: row.state,
    error: row.error,
    stepCount: row.stepCount,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
  };
}

export function stepView(row: StepRecord): StepView {
  const view: StepView = {
    id: row.id,
    taskId: row.taskId,
    seq: row.seq,
    kind: row.kind,
    status: row.status,
    request: parseJson(row.requestJson),
    response: row.responseJson ? parseJson(row.responseJson) : null,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
  };
  if (row.approvalMetaJson) {
    try {
      const meta = approvalMetaFrom(JSON.parse(row.approvalMetaJson) as unknown);
      if (meta) view.approvalMeta = meta;
    } catch {
      // 坏掉的放行记录不展示，也不挡住步骤本身。
    }
  }
  if (row.kind === "tool") {
    const request = view.request as { name?: unknown; args?: unknown } | null;
    const response = view.response as { text?: unknown; isError?: unknown; details?: unknown } | null;
    const result = typeof response?.text === "string" && typeof response.isError === "boolean"
      ? { text: response.text, isError: response.isError, details: response.details }
      : undefined;
    view.summary = summarizeTool({ name: typeof request?.name === "string" ? request.name : "", args: request?.args, status: row.status, ...(result ? { result } : {}) });
    if (response && typeof response === "object" && Object.hasOwn(response, "details")) {
      const { details: _details, ...raw } = response;
      view.response = raw;
    }
  }
  return view;
}

function approvalMetaFrom(value: unknown): ApprovalMeta | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (!("source" in value) || !("label" in value)) return undefined;
  const source = value.source;
  const label = value.label;
  if (source !== "manual" && source !== "task_grant" && source !== "auto_rule" && source !== "skip_all") return undefined;
  if (typeof label !== "string" || label.length === 0) return undefined;
  const meta: ApprovalMeta = { source, label };
  if ("grantId" in value && typeof value.grantId === "string") meta.grantId = value.grantId;
  if ("ruleId" in value && typeof value.ruleId === "string") meta.ruleId = value.ruleId;
  if ("scopeSummary" in value && typeof value.scopeSummary === "string") meta.scopeSummary = value.scopeSummary;
  if ("consequence" in value && typeof value.consequence === "string") {
    if (value.consequence === "read_only" || value.consequence === "reversible_write" || value.consequence === "external_send" || value.consequence === "destructive" || value.consequence === "financial_or_privileged") {
      meta.consequence = value.consequence;
    }
  }
  return meta;
}

export function loadTranscript(rows: MessageRecord[]): AgentMessage[] {
  return loadTranscriptEntries(rows).map((entry) => entry.message);
}

export function loadTranscriptEntries(rows: MessageRecord[]): Array<{ id: string; message: AgentMessage; attachments: AttachmentRef[]; notice?: { kind: string; noticeId: string } }> {
  const entries: Array<{ id: string; message: AgentMessage; attachments: AttachmentRef[]; notice?: { kind: string; noticeId: string } }> = [];
  let toolResultsAt = 0;
  const pendingCalls = new Set<string>();
  for (const row of rows) {
    const parsed = parseContent(row.contentJson);
    const pi = parsed.pi;
    if (!pi) continue;
    const entry = {
      id: row.id,
      message: pi,
      attachments: parsed.attachments ?? [],
      ...(parsed.notice ? { notice: parsed.notice } : {}),
    };
    if (pi.role === "toolResult" && pendingCalls.delete(pi.toolCallId)) {
      // 用户可能在工具运行时先入库；模型要求结果紧跟调用，用户指令留在整组之后。
      entries.splice(toolResultsAt, 0, entry);
      toolResultsAt += 1;
    } else {
      entries.push(entry);
      if (pi.role === "assistant") {
        pendingCalls.clear();
        for (const block of pi.content) {
          if (block.type === "toolCall") pendingCalls.add(block.id);
        }
        toolResultsAt = entries.length;
      }
    }
  }
  return entries;
}

export function withoutImages(message: ToolResultMessage): ToolResultMessage {
  return { ...message, content: message.content.filter((block) => block.type !== "image") };
}

export function storedContent(
  message: UserMessage | AssistantMessage | ToolResultMessage,
  text: string,
  attachments: AttachmentRef[] = [],
  notice?: { kind: string; noticeId: string },
): string {
  const payload: {
    pi: UserMessage | AssistantMessage | ToolResultMessage;
    text: string;
    attachments?: AttachmentRef[];
    notice?: { kind: string; noticeId: string };
  } = {
    pi: message,
    text,
  };
  if (attachments.length > 0) payload.attachments = attachments;
  if (notice) payload.notice = notice;
  return JSON.stringify(payload);
}

export function assistantText(message: AssistantMessage): string {
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function parseContent(json: string): {
  pi?: UserMessage | AssistantMessage | ToolResultMessage;
  text: string;
  attachments?: AttachmentRef[];
  notice?: { kind: string; noticeId: string };
} {
  try {
    const value = JSON.parse(json) as {
      pi?: UserMessage | AssistantMessage | ToolResultMessage;
      text?: string;
      attachments?: unknown;
      notice?: unknown;
      delivery?: unknown;
    };
    const attachments = attachmentRefs(value.attachments);
    const notice = noticeMark(value.notice);
    if (value.pi && (value.pi.role === "user" || value.pi.role === "assistant" || value.pi.role === "toolResult")) {
      return {
        pi: value.pi,
        text: value.text ?? textOf(value.pi),
        ...(attachments ? { attachments } : {}),
        ...(notice ? { notice } : {}),
      };
    }
    if (value.delivery === "file") {
      return {
        text: typeof value.text === "string" ? value.text : "",
        ...(attachments ? { attachments } : {}),
        ...(notice ? { notice } : {}),
      };
    }
  } catch {
    return { text: json };
  }
  return { text: json };
}

function noticeMark(value: unknown): { kind: string; noticeId: string } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.kind !== "string" || typeof record.noticeId !== "string") return undefined;
  if (record.kind.length === 0 || record.noticeId.length === 0) return undefined;
  return { kind: record.kind, noticeId: record.noticeId };
}

function attachmentRefs(value: unknown): AttachmentRef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const refs: AttachmentRef[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || typeof record.name !== "string" || typeof record.size !== "number") continue;
    if (typeof record.mime !== "string") continue;
    refs.push({
      id: record.id,
      name: record.name,
      size: record.size,
      mime: record.mime,
      kind: record.kind === "image" ? "image" : "file",
      ...(typeof record.place === "string" && record.place.length > 0 ? { place: record.place } : {}),
    });
  }
  return refs.length > 0 ? refs : undefined;
}

function textOf(message: UserMessage | AssistantMessage | ToolResultMessage): string {
  if (message.role === "assistant") return assistantText(message);
  if (typeof message.content === "string") return message.content;
  return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function parseJson(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return json;
  }
}
