import { knownToolLabel, redactMessages, redactStep, userShowsProcess } from "../agent/process-detail.js";
import { summarizeTool } from "../agent/tool-summary.js";
import { messageView, stepView, type TaskView } from "../agent/view.js";
import { chatRepository, type MessageRecord } from "../db/chat.js";
import type { AppDatabase } from "../db/index.js";
import type { PendingApprovalView } from "../approvals/gate.js";
import { remoteRetryBlocked } from "../agent/remote-uncertain.js";
import { userScope } from "../scope.js";
import { reportedElapsedMs, type ActiveRun } from "../task-limits.js";
import { decodeCursor, sliceByCursor } from "./cursor.js";
import { FeedError } from "./errors.js";
import { readFeedMode, type FeedMode } from "./preferences.js";

export type FeedKind = "all" | "running" | "pending" | "succeeded" | "failed" | "anomaly" | "digest";
export type FeedScope = "all" | "followed";
export type CardKind = "running" | "pending" | "needs_user" | "succeeded" | "failed" | "anomaly" | "digest" | "proposal";
export type FeedAction = "decide" | "retry" | "follow_up" | "open" | "accept_remote_risk" | "run_routine";

export interface FeedApproval {
  id: string;
  tool: string;
  summary: string;
  args: unknown;
  headline: { action: string; target?: string };
  consequence: string;
  consequenceLabel: string;
  consequenceNote: string;
  allowTaskGrant: boolean;
  fromBot: boolean;
}

export interface DigestItem {
  runId: string;
  routineId: string;
  taskId: string | null;
  botId: string;
  botName: string;
  state: string;
  error: string | null;
  at: string;
  tokens: number;
  elapsedMs: number | null;
}

export interface FeedCard {
  id: string;
  kind: CardKind;
  at: string;
  botId: string;
  botName: string;
  title: string;
  summary: string;
  elapsedMs: number | null;
  totalTokens: number | null;
  tokenBudget: number | null;
  costUsd: string | null;
  actions: FeedAction[];
  warning?: boolean;
  taskId?: string;
  conversationId?: string | null;
  routineId?: string;
  state?: string;
  error?: string | null;
  currentStep?: string | null;
  needsUser?: "input" | "takeover";
  approval?: FeedApproval;
  digest?: {
    window: "morning" | "evening";
    day: string;
    succeeded: number;
    failed: number;
    missed: number;
    skipped: number;
    totalTokens: number;
    elapsedMs: number;
    items: DigestItem[];
  };
  proposal?: FeedProposal;
}

export interface FeedProposalExecution {
  taskId: string;
  state: string;
  error: string | null;
  elapsedMs: number | null;
  totalTokens: number | null;
  tokenBudget: number | null;
  costUsd: string | null;
  resultSummary: string;
}

export interface FeedProposal {
  id: string;
  goalId: string;
  goalTitle: string;
  triggerKind: string;
  headline: string;
  whyNow: string;
  prepSummary: string;
  actionPrompt: string;
  status: string;
  userDirection: string | null;
  executeTaskId: string | null;
  decidedAt: string | null;
  createdAt: string;
  execution?: FeedProposalExecution;
}

export interface FeedBot {
  id: string;
  name: string;
  mode: FeedMode;
}

export interface FeedPage {
  active: FeedCard[];
  attention: FeedCard[];
  items: FeedCard[];
  nextCursor: string | null;
  bots: FeedBot[];
}

export interface FeedEvidenceStep {
  id: string;
  seq: number;
  kind: string;
  status: string;
  label: string;
  action?: string;
  outcome?: string;
}

export interface FeedDetail {
  taskId: string;
  botId: string;
  conversationId: string | null;
  resultSummary: string;
  attachments: Array<{ id: string; name: string; size: number; mime: string }>;
  evidence: FeedEvidenceStep[];
  rawAllowed: boolean;
  raw?: Array<{ id: string; seq: number; kind: string; status: string; request: unknown; response: unknown }>;
}

export interface FeedQuery {
  userId: string;
  botId?: string;
  kind: FeedKind;
  scope: FeedScope;
  cursor?: string;
  limit: number;
}

interface BotRow {
  id: string;
  name: string;
  settingsJson: string;
  mode: FeedMode;
}

interface TaskRow {
  id: string;
  botId: string;
  botName: string;
  settingsJson: string;
  conversationId: string | null;
  state: string;
  trigger: string;
  usageJson: string | null;
  error: string | null;
  startedAt: string | null;
  endedAt: string | null;
  routineRunId: string | null;
}

interface RunRow {
  runId: string;
  routineId: string;
  taskId: string | null;
  scheduledAt: string;
  state: string;
  error: string | null;
  durationMs: number | null;
  tokensUsed: number | null;
  botId: string;
  botName: string;
  settingsJson: string;
  conversationId: string | null;
}

interface ProposalRow {
  id: string;
  botId: string;
  botName: string;
  settingsJson: string;
  goalId: string;
  goalTitle: string;
  triggerKind: string;
  headline: string;
  whyNow: string;
  prepSummary: string;
  actionPrompt: string;
  status: string;
  userDirection: string | null;
  executeTaskId: string | null;
  decidedAt: string | null;
  createdAt: string;
}

interface Usage {
  totalTokens: number | null;
  tokenBudget: number | null;
  activeMs: number | null;
  costUsd: string | null;
}

const TERMINAL: Record<string, true> = { succeeded: true, failed: true, interrupted: true, cancelled: true };
const LIVE: Record<string, true> = { queued: true, running: true };

export async function listFeed(
  deps: {
    db: AppDatabase;
    now: () => Date;
    listPending: (userId: string) => Promise<PendingApprovalView[]>;
    liveRun?: (taskId: string) => ActiveRun | undefined;
  },
  query: FeedQuery,
): Promise<FeedPage> {
  const bots = loadBots(deps.db, query.userId);
  if (query.botId && !bots.some((bot) => bot.id === query.botId)) throw new FeedError("找不到 bot", 404);
  const decoded = query.cursor ? decodeCursor(query.cursor) : undefined;
  if (query.cursor && !decoded) throw new FeedError("无效的游标", 400);
  const detail = userShowsProcess(deps.db, userScope(query.userId));
  const tasks = loadTasks(deps.db, query.userId);
  const since = new Date(deps.now().getTime() - 14 * 24 * 60 * 60 * 1000).toISOString();
  const runs = loadRuns(deps.db, query.userId, since);
  const proposals = loadProposals(deps.db, query.userId);
  const pending = await deps.listPending(query.userId);
  const zone = userZone(deps.db, query.userId);
  const folded = new Set(runs.map((run) => run.taskId).filter((id): id is string => Boolean(id)));
  const tasksById = new Map(tasks.map((task) => [task.id, task]));
  const proposalsByExecuteTask = new Set(proposals.map((row) => row.executeTaskId).filter((id): id is string => Boolean(id)));
  const modes = new Map(bots.map((bot) => [bot.id, bot.mode]));
  const names = new Map(bots.map((bot) => [bot.id, bot.name]));
  const active: FeedCard[] = [];
  const attention: FeedCard[] = [];
  const stream: FeedCard[] = [];
  const failedRuns: FeedCard[] = [];
  const seenAttention = new Set<string>();

  for (const item of pending) {
    const mode = modes.get(item.botId);
    if (mode === undefined || !selected(item.botId, query.botId) || !passes(mode, query.scope, true, false)) continue;
    const task = tasks.find((row) => row.id === item.taskId);
    attention.push(approvalCard(item, task));
    seenAttention.add(item.taskId);
  }

  for (const row of proposals) {
    const mode = modes.get(row.botId) ?? "normal";
    if (!selected(row.botId, query.botId)) continue;
    const task = row.executeTaskId ? tasksById.get(row.executeTaskId) : undefined;
    const card = proposalCard(deps, row, task, deps.now().getTime());
    if (row.status === "pending") {
      if (!passes(mode, query.scope, true, false)) continue;
      attention.push(card);
      continue;
    }
    const success = !card.proposal?.execution || card.proposal.execution.state === "succeeded";
    if (!passes(mode, query.scope, false, success)) continue;
    stream.push(card);
  }

  for (const task of tasks) {
    if (task.trigger === "goal_inspect") continue;
    if (task.trigger === "goal_execute" && proposalsByExecuteTask.has(task.id)) continue;
    const mode = modes.get(task.botId) ?? "normal";
    if (!selected(task.botId, query.botId)) continue;
    if (seenAttention.has(task.id)) continue;
    if (folded.has(task.id) && TERMINAL[task.state]) continue;
    const usage = usageOf(task.usageJson);
    const elapsed = reportedElapsedMs(task.usageJson, deps.liveRun?.(task.id), deps.now().getTime());
    const warning = overBudget(usage) || budgetError(task.error);
    if (LIVE[task.state]) {
      if (!passes(mode, query.scope, false, false)) continue;
      active.push(runningCard(deps.db, task, usage, elapsed, detail, warning));
      continue;
    }
    if (task.state === "waiting_input" || task.state === "waiting_takeover") {
      if (!passes(mode, query.scope, true, false)) continue;
      attention.push(needsCard(task, elapsed, usage));
      continue;
    }
    if (task.state === "waiting_approval") {
      if (!passes(mode, query.scope, true, false)) continue;
      attention.push(needsCard(task, elapsed, usage));
      continue;
    }
    if (!TERMINAL[task.state] || task.state === "cancelled") continue;
    const success = task.state === "succeeded" && !warning;
    if (!passes(mode, query.scope, false, success)) continue;
    stream.push(terminalCard(deps.db, query.userId, task, usage, elapsed, warning));
  }

  for (const card of digestCards(runs, modes, query, zone)) stream.push(card);

  for (const run of runs) {
    if (run.state !== "failed" && run.state !== "missed") continue;
    const mode = modes.get(run.botId) ?? "normal";
    if (!selected(run.botId, query.botId) || !passes(mode, query.scope, false, false)) continue;
    failedRuns.push(runCard(run, names.get(run.botId) ?? run.botName));
  }

  const filtered = applyKind(query.kind, active, attention, stream, failedRuns);
  const page = sliceByCursor(filtered.items, decoded, query.limit);
  return {
    active: filtered.active,
    attention: filtered.attention,
    items: page.items,
    nextCursor: page.nextCursor,
    bots: bots.map((bot) => ({ id: bot.id, name: bot.name, mode: bot.mode })),
  };
}

export function feedTaskDetail(db: AppDatabase, userId: string, taskId: string): FeedDetail | undefined {
  const scope = userScope(userId);
  const task = chatRepository(db).findTask(scope, taskId);
  if (!task) return undefined;
  const bot = db.$client.prepare("select id from bots where id=? and user_id=? and deleted_at is null").get(task.botId, userId);
  if (!bot) return undefined;
  const rawAllowed = userShowsProcess(db, scope);
  const rows = chatRepository(db).listSteps(scope, taskId) ?? [];
  const evidence = rows.map((row) => {
    const view = redactStep(stepView(row), false);
    const request = recordOf(view.request);
    const name = typeof request?.name === "string" ? request.name : "";
    const label = typeof request?.label === "string" ? request.label : knownToolLabel(name) ?? "步骤";
    const step: FeedEvidenceStep = { id: view.id, seq: view.seq, kind: view.kind, status: view.status, label };
    if (view.summary?.action) step.action = view.summary.action;
    if (view.summary?.outcome) step.outcome = view.summary.outcome;
    return step;
  });
  const detail: FeedDetail = {
    taskId: task.id,
    botId: task.botId,
    conversationId: task.conversationId,
    resultSummary: resultSummary(db, task),
    attachments: attachmentsOf(db, taskId),
    evidence,
    rawAllowed,
  };
  if (rawAllowed) {
    detail.raw = rows.map((row) => {
      const view = stepView(row);
      return { id: view.id, seq: view.seq, kind: view.kind, status: view.status, request: view.request, response: view.response };
    });
  }
  return detail;
}

function applyKind(kind: FeedKind, active: FeedCard[], attention: FeedCard[], stream: FeedCard[], failedRuns: FeedCard[]): { active: FeedCard[]; attention: FeedCard[]; items: FeedCard[] } {
  if (kind === "running") return { active, attention: [], items: [] };
  if (kind === "pending") return { active: [], attention, items: [] };
  if (kind === "succeeded") return { active: [], attention: [], items: stream.filter((card) => card.kind === "succeeded") };
  if (kind === "digest") return { active: [], attention: [], items: stream.filter((card) => card.kind === "digest") };
  if (kind === "anomaly") return { active: active.filter((card) => card.warning), attention: [], items: stream.filter((card) => card.kind === "anomaly") };
  if (kind === "failed") {
    const digests = stream.filter((card) => card.kind === "digest" && ((card.digest?.failed ?? 0) > 0 || (card.digest?.missed ?? 0) > 0));
    const covered = new Set(digests.flatMap((card) => card.digest?.items.map((item) => item.runId) ?? []));
    const items = [
      ...stream.filter((card) => card.kind === "failed" || (card.kind === "anomaly" && (card.state === "failed" || card.state === "interrupted"))),
      ...digests,
      ...failedRuns.filter((card) => !covered.has(card.id.slice("run:".length))),
    ];
    return { active: [], attention: [], items };
  }
  return { active, attention, items: stream };
}

function selected(botId: string, filter: string | undefined): boolean {
  return !filter || botId === filter;
}

function passes(mode: FeedMode, scope: FeedScope, attention: boolean, success: boolean): boolean {
  if (scope === "followed" && mode !== "followed") return false;
  if (mode === "muted" && success && !attention) return false;
  return true;
}

function approvalCard(item: PendingApprovalView, task: TaskRow | undefined): FeedCard {
  const usage = usageOf(task?.usageJson ?? null);
  return {
    id: `approval:${item.id}`,
    kind: "pending",
    at: item.createdAt ?? task?.startedAt ?? new Date(0).toISOString(),
    botId: item.botId,
    botName: item.botName,
    title: item.summary || item.tool,
    summary: `${item.consequenceLabel}${item.consequenceNote ? ` · ${item.consequenceNote}` : ""}`,
    elapsedMs: null,
    totalTokens: usage.totalTokens,
    tokenBudget: usage.tokenBudget,
    costUsd: usage.costUsd,
    actions: ["decide", "open"],
    taskId: item.taskId,
    conversationId: task?.conversationId ?? null,
    state: "waiting_approval",
    approval: {
      id: item.id,
      tool: item.tool,
      summary: item.summary,
      args: item.args,
      headline: item.headline,
      consequence: item.consequence,
      consequenceLabel: item.consequenceLabel,
      consequenceNote: item.consequenceNote,
      allowTaskGrant: item.allowTaskGrant,
      fromBot: item.fromBot,
    },
  };
}

function needsCard(task: TaskRow, elapsed: number, usage: Usage): FeedCard {
  const takeover = task.state === "waiting_takeover";
  const approval = task.state === "waiting_approval";
  return base(task, approval ? "等待你批准" : takeover ? "等待你接管" : "等待你输入", approval ? "批准" : takeover ? "接管" : "输入", {
    kind: "needs_user",
    at: task.startedAt ?? new Date(0).toISOString(),
    elapsedMs: elapsed,
    totalTokens: usage.totalTokens,
    tokenBudget: usage.tokenBudget,
    costUsd: usage.costUsd,
    actions: ["open"],
    ...(approval ? {} : { needsUser: takeover ? ("takeover" as const) : ("input" as const) }),
    state: task.state,
  });
}

function runningCard(db: AppDatabase, task: TaskRow, usage: Usage, elapsed: number, detail: boolean, warning: boolean): FeedCard {
  const step = currentStep(db, task.id, detail);
  return base(task, step ?? (task.state === "queued" ? "排队中" : "正在运行"), step ?? "还没有步骤", {
    kind: "running",
    at: task.startedAt ?? new Date(0).toISOString(),
    elapsedMs: elapsed,
    totalTokens: usage.totalTokens,
    tokenBudget: usage.tokenBudget,
    costUsd: usage.costUsd,
    actions: ["open"],
    warning,
    currentStep: step,
    state: task.state,
  });
}

function terminalCard(db: AppDatabase, userId: string, task: TaskRow, usage: Usage, elapsed: number, warning: boolean): FeedCard {
  const failed = task.state === "failed" || task.state === "interrupted";
  const anomaly = warning;
  const text = resultSummary(db, task);
  const blocked = failed && remoteRetryBlocked(db, userId, task.id, task.error);
  const actions: FeedAction[] = [];
  if (failed && task.trigger !== "bot_message") {
    if (blocked) actions.push("accept_remote_risk");
    else actions.push("retry");
  }
  if (!failed) actions.push("follow_up");
  if (task.conversationId) actions.push("open");
  const title = anomaly ? "预算或限额异常" : failed ? (task.state === "interrupted" ? "任务中断" : "任务失败") : "任务完成";
  const summary = anomaly && task.error ? clip(task.error) : text || (failed ? clip(task.error ?? "没有更多说明") : "已完成");
  return base(task, title, summary, {
    kind: anomaly ? "anomaly" : failed ? "failed" : "succeeded",
    at: task.endedAt ?? task.startedAt ?? new Date(0).toISOString(),
    elapsedMs: elapsed,
    totalTokens: usage.totalTokens,
    tokenBudget: usage.tokenBudget,
    costUsd: usage.costUsd,
    actions,
    warning: anomaly,
    state: task.state,
    error: task.error,
  });
}

function runCard(run: RunRow, botName: string): FeedCard {
  const missed = run.state === "missed";
  const actions: FeedAction[] = [];
  if (run.taskId) actions.push("retry", "open");
  else actions.push("run_routine");
  return {
    id: `run:${run.runId}`,
    kind: "failed",
    at: run.scheduledAt,
    botId: run.botId,
    botName,
    title: missed ? "例行任务未跑" : "例行任务失败",
    summary: clip(run.error ?? (missed ? "到点没有跑成" : "失败")),
    elapsedMs: run.durationMs,
    totalTokens: run.tokensUsed,
    tokenBudget: null,
    costUsd: null,
    actions,
    ...(run.taskId ? { taskId: run.taskId } : {}),
    conversationId: run.conversationId,
    routineId: run.routineId,
    state: run.state,
    error: run.error,
  };
}

function proposalCard(
  deps: { db: AppDatabase; liveRun?: (taskId: string) => ActiveRun | undefined },
  row: ProposalRow,
  task: TaskRow | undefined,
  nowMs: number,
): FeedCard {
  const usage = usageOf(task?.usageJson ?? null);
  const elapsed = task ? reportedElapsedMs(task.usageJson, deps.liveRun?.(task.id), nowMs) : null;
  const warning = task ? overBudget(usage) || budgetError(task.error) : false;
  const execution = task
    ? {
        taskId: task.id,
        state: task.state,
        error: task.error,
        elapsedMs: elapsed,
        totalTokens: usage.totalTokens,
        tokenBudget: usage.tokenBudget,
        costUsd: usage.costUsd,
        resultSummary: task.conversationId ? resultSummary(deps.db, task) : "",
      }
    : undefined;
  const pending = row.status === "pending";
  const executionFailed = task ? task.state === "failed" || task.state === "interrupted" : false;
  const kind: CardKind = pending ? "pending" : executionFailed ? "failed" : warning ? "anomaly" : "proposal";
  const actions: FeedAction[] = task?.conversationId ? ["open"] : [];
  return {
    id: `proposal:${row.id}`,
    kind,
    at: pending ? row.createdAt : task?.endedAt ?? task?.startedAt ?? row.decidedAt ?? row.createdAt,
    botId: row.botId,
    botName: row.botName,
    title: pending ? `下一步提案 · ${row.goalTitle}` : `目标提案 · ${row.goalTitle}`,
    summary: row.headline,
    elapsedMs: elapsed,
    totalTokens: usage.totalTokens,
    tokenBudget: usage.tokenBudget,
    costUsd: usage.costUsd,
    actions,
    ...(warning ? { warning: true } : {}),
    ...(task?.conversationId ? { conversationId: task.conversationId } : {}),
    ...(task ? { taskId: task.id, state: task.state, error: task.error } : {}),
    proposal: {
      id: row.id,
      goalId: row.goalId,
      goalTitle: row.goalTitle,
      triggerKind: row.triggerKind,
      headline: row.headline,
      whyNow: row.whyNow,
      prepSummary: row.prepSummary,
      actionPrompt: row.actionPrompt,
      status: row.status,
      userDirection: row.userDirection,
      executeTaskId: row.executeTaskId,
      decidedAt: row.decidedAt,
      createdAt: row.createdAt,
      ...(execution ? { execution } : {}),
    },
  };
}

function digestCards(runs: RunRow[], modes: Map<string, FeedMode>, query: FeedQuery, zone: string): FeedCard[] {
  const groups = new Map<string, { day: string; half: "morning" | "evening"; items: DigestItem[] }>();
  for (const run of runs) {
    const mode = modes.get(run.botId) ?? "normal";
    if (!selected(run.botId, query.botId)) continue;
    const success = run.state === "succeeded" || run.state === "skipped";
    if (!passes(mode, query.scope, false, success)) continue;
    const window = zonedWindow(run.scheduledAt, zone);
    if (!window) continue;
    const key = `${window.day}:${window.half}`;
    const group = groups.get(key) ?? { day: window.day, half: window.half, items: [] };
    group.items.push({
      runId: run.runId,
      routineId: run.routineId,
      taskId: run.taskId,
      botId: run.botId,
      botName: run.botName,
      state: run.state,
      error: run.error ? clip(run.error) : null,
      at: run.scheduledAt,
      tokens: run.tokensUsed ?? 0,
      elapsedMs: run.durationMs,
    });
    groups.set(key, group);
  }
  const cards: FeedCard[] = [];
  for (const [key, group] of groups) {
    if (group.items.length === 0) continue;
    const succeeded = group.items.filter((item) => item.state === "succeeded").length;
    const failed = group.items.filter((item) => item.state === "failed").length;
    const missed = group.items.filter((item) => item.state === "missed").length;
    const skipped = group.items.filter((item) => item.state === "skipped").length;
    const totalTokens = group.items.reduce((sum, item) => sum + item.tokens, 0);
    const elapsedMs = group.items.reduce((sum, item) => sum + (item.elapsedMs ?? 0), 0);
    const at = group.items.map((item) => item.at).sort().at(-1) ?? group.day;
    const lead = group.items[0];
    cards.push({
      id: `digest:${key}`,
      kind: "digest",
      at,
      botId: lead?.botId ?? "",
      botName: new Set(group.items.map((item) => item.botName)).size === 1 ? lead?.botName ?? "" : "多个伙伴",
      title: `${group.day} ${group.half === "morning" ? "晨刊" : "晚刊"}`,
      summary: `成功 ${succeeded}，失败 ${failed}，未跑 ${missed}，跳过 ${skipped}，${totalTokens} token`,
      elapsedMs,
      totalTokens,
      tokenBudget: null,
      costUsd: null,
      actions: [],
      digest: { window: group.half, day: group.day, succeeded, failed, missed, skipped, totalTokens, elapsedMs, items: group.items.sort((a, b) => (a.at < b.at ? 1 : -1)) },
    });
  }
  return cards;
}

function base(task: TaskRow, title: string, summary: string, extra: Omit<FeedCard, "id" | "botId" | "botName" | "title" | "summary" | "taskId" | "conversationId"> & { kind: CardKind }): FeedCard {
  return {
    id: `task:${task.id}`,
    botId: task.botId,
    botName: task.botName,
    title,
    summary,
    taskId: task.id,
    conversationId: task.conversationId,
    ...extra,
  };
}

function currentStep(db: AppDatabase, taskId: string, detail: boolean): string | null {
  const row = db.$client
    .prepare("select kind, request_json as requestJson, status from task_steps where task_id=? order by seq desc limit 1")
    .get(taskId) as { kind: string; requestJson: string; status: string } | undefined;
  if (!row) return null;
  const request = recordOf(parseJson(row.requestJson));
  const name = typeof request?.name === "string" ? request.name : "";
  if (!detail) {
    if (row.kind === "model") return "正在回复";
    return knownToolLabel(name) ?? "正在处理";
  }
  if (row.kind === "tool") {
    const summary = summarizeTool({ name, args: request?.args, status: row.status });
    return summary.target ? `${summary.action} · ${summary.target}` : summary.action;
  }
  return knownToolLabel(name) ?? (row.kind === "model" ? "正在回复" : "正在处理");
}

function resultSummary(db: AppDatabase, task: { id: string; botId: string; conversationId: string | null; state: string; error: string | null }): string {
  if (!TERMINAL[task.state]) return "";
  const rows = db.$client
    .prepare(
      `select id, conversation_id as conversationId, role, content_json as contentJson, task_id as taskId, created_at as createdAt
       from messages where task_id=? order by created_at asc, id asc`,
    )
    .all(task.id) as MessageRecord[];
  const view: TaskView = {
    id: task.id,
    botId: task.botId,
    conversationId: task.conversationId,
    state: task.state,
    error: task.error,
    stepCount: 0,
    startedAt: null,
    endedAt: null,
  };
  const kept = redactMessages(rows.map((row) => messageView(row)), [view], false);
  for (let index = kept.length - 1; index >= 0; index -= 1) {
    const message = kept[index];
    if (message?.role === "assistant" && message.taskId === task.id) return message.text.trim() ? clip(message.text) : "";
  }
  return "";
}

function attachmentsOf(db: AppDatabase, taskId: string): FeedDetail["attachments"] {
  return db.$client
    .prepare(
      `select u.id as id, u.name as name, u.size as size, u.mime as mime
       from uploads u join messages m on m.id = u.message_id
       where m.task_id=?`,
    )
    .all(taskId) as FeedDetail["attachments"];
}

function loadBots(db: AppDatabase, userId: string): BotRow[] {
  const rows = db.$client
    .prepare("select id, name, settings_json as settingsJson from bots where user_id=? and deleted_at is null order by name, id")
    .all(userId) as Array<{ id: string; name: string; settingsJson: string }>;
  return rows.map((row) => ({ ...row, mode: readFeedMode(row.settingsJson) }));
}

function loadTasks(db: AppDatabase, userId: string): TaskRow[] {
  return db.$client
    .prepare(
      `select t.id, t.bot_id as botId, b.name as botName, b.settings_json as settingsJson,
              t.conversation_id as conversationId, t.state, t.trigger, t.usage_json as usageJson,
              t.error, t.started_at as startedAt, t.ended_at as endedAt, t.routine_run_id as routineRunId
       from tasks t join bots b on b.id = t.bot_id
       where b.user_id=? and b.deleted_at is null
         and (
           t.state in ('queued','running','waiting_approval','waiting_input','waiting_takeover')
           or t.id in (
             select t2.id from tasks t2 join bots b2 on b2.id = t2.bot_id
             where b2.user_id=? and b2.deleted_at is null
               and t2.state not in ('queued','running','waiting_approval','waiting_input','waiting_takeover')
             order by coalesce(t2.ended_at, t2.started_at) desc, t2.id desc
             limit 400
           )
         )`,
    )
    .all(userId, userId) as TaskRow[];
}

function loadRuns(db: AppDatabase, userId: string, since: string): RunRow[] {
  return db.$client
    .prepare(
      `select rr.id as runId, rr.routine_id as routineId, rr.task_id as taskId, rr.scheduled_at as scheduledAt,
              rr.state, rr.error, rr.duration_ms as durationMs, rr.tokens_used as tokensUsed,
              r.bot_id as botId, b.name as botName, b.settings_json as settingsJson,
              t.conversation_id as conversationId
       from routine_runs rr
       join routines r on r.id = rr.routine_id
       join bots b on b.id = r.bot_id
       left join tasks t on t.id = rr.task_id
       where b.user_id=? and b.deleted_at is null
         and rr.scheduled_at>=?
         and rr.state in ('succeeded','failed','missed','skipped')`,
    )
    .all(userId, since) as RunRow[];
}

function loadProposals(db: AppDatabase, userId: string): ProposalRow[] {
  return db.$client
    .prepare(
      `select p.id as id, p.bot_id as botId, b.name as botName, b.settings_json as settingsJson,
              p.goal_id as goalId, g.title as goalTitle, p.trigger_kind as triggerKind,
              p.headline as headline, p.why_now as whyNow, p.prep_summary as prepSummary,
              p.action_prompt as actionPrompt, p.status as status, p.user_direction as userDirection,
              p.execute_task_id as executeTaskId, p.decided_at as decidedAt, p.created_at as createdAt
       from goal_proposals p
       join goals g on g.id = p.goal_id
       join bots b on b.id = p.bot_id
       where p.user_id=? and b.deleted_at is null
       order by p.created_at desc, p.id desc limit 100`,
    )
    .all(userId) as ProposalRow[];
}

function userZone(db: AppDatabase, userId: string): string {
  const row = db.$client
    .prepare("select morning_digest_timezone as timezone from routine_alert_settings where user_id=?")
    .get(userId) as { timezone: string } | undefined;
  return row?.timezone || "UTC";
}

function usageOf(json: string | null): Usage {
  const empty: Usage = { totalTokens: null, tokenBudget: null, activeMs: null, costUsd: null };
  const parsed = recordOf(parseJson(json));
  if (!parsed) return empty;
  return {
    totalTokens: numberOrNull(parsed.totalTokens),
    tokenBudget: numberOrNull(parsed.tokenBudget),
    activeMs: numberOrNull(parsed.activeMs),
    costUsd: costOrNull(parsed.costUsd),
  };
}

function overBudget(usage: Usage): boolean {
  return usage.tokenBudget !== null && usage.tokenBudget > 0 && usage.totalTokens !== null && usage.totalTokens / usage.tokenBudget >= 0.8;
}

function budgetError(error: string | null): boolean {
  if (!error) return false;
  return error.includes("达到单任务 token 预算") || error.includes("达到时长上限") || error.includes("达到步数上限");
}

function zonedWindow(iso: string, timeZone: string): { day: string; half: "morning" | "evening" } | undefined {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  const zone = timeZone || "UTC";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
    }).formatToParts(date);
    const pick = (type: string) => parts.find((part) => part.type === type)?.value;
    const year = pick("year");
    const month = pick("month");
    const day = pick("day");
    const hourText = pick("hour");
    if (!year || !month || !day || hourText === undefined) return undefined;
    const hour = Number(hourText);
    const normalized = hour === 24 ? 0 : hour;
    return { day: `${year}-${month}-${day}`, half: normalized < 12 ? "morning" : "evening" };
  } catch {
    if (timeZone === "UTC") return undefined;
    return zonedWindow(iso, "UTC");
  }
}

function clip(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1)}…`;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function costOrNull(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return value.trim();
  return null;
}

function parseJson(json: string | null): unknown {
  if (!json) return undefined;
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return undefined;
  }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) record[key] = item;
  return record;
}
