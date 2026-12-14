import type { AppDatabase } from "../db/index.js";

/** 控制面没有心跳时补记的错过。 */
export const MISSED_DOWNTIME = "控制面停机，到期未跑";
/** 同一次调度里被合并掉的更早槽位。 */
export const MISSED_SLOT = "该时刻已过，未执行";
export const MISSED_STALL = "调度停摆，到期未跑";
export const MISSED_BUSY = "bot 正忙，错过了这次运行";
export const MISSED_MACHINE = "机器无法启动";
export const MISSED_OVERDUE = "到期未跑";
export const MISSED_UNSTARTED = "到期未开始";
export const STOPPED_ERROR = "任务已停止/中断";

export type RoutineTerminal = "succeeded" | "failed" | "cancelled" | "interrupted";

interface UsageSnapshot {
  tokensUsed: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  tokenBudget: number | null;
  activeMs: number | null;
}

interface RunPointer {
  id: string;
  startedAt: string | null;
}

/** 预算口径与 task-budget 一致：未命中缓存的输入 + 输出。缓存读写真的只作明细。 */
export function parseUsageSnapshot(json: string | null | undefined): UsageSnapshot {
  let value: Record<string, unknown> = {};
  if (json) {
    try {
      const parsed = JSON.parse(json) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) value = parsed as Record<string, unknown>;
    } catch {
      value = {};
    }
  }
  const input = num(value.inputTokens);
  const output = num(value.outputTokens);
  const cacheRead = num(value.cacheReadTokens);
  const cacheWrite = num(value.cacheWriteTokens);
  const stored = num(value.totalTokens);
  const derived = input !== null && output !== null
    ? Math.max(0, input + output - (cacheRead ?? 0) - (cacheWrite ?? 0))
    : null;
  return {
    tokensUsed: stored ?? derived,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    tokenBudget: num(value.tokenBudget),
    activeMs: num(value.activeMs),
  };
}

export function ledgerErrorText(state: RoutineTerminal, error: string | null): string | null {
  if (state === "succeeded") return null;
  if (state === "cancelled" || state === "interrupted") return STOPPED_ERROR;
  const text = (error ?? "").replace(/\u0000/g, "").trim();
  if (!text) return "失败";
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

export function isMachineFailure(error: string | null): boolean {
  const text = error ?? "";
  return text.includes("机器") || text.includes("90 秒") || text.includes("协议");
}

/** 任务真正开始时回写。已有开始时间的不覆盖，恢复运行仍算第一次开始。 */
export function noteRoutineStarted(db: AppDatabase, taskId: string, startedAt: string): void {
  db.$client.prepare(
    `update routine_runs set started_at=coalesce(started_at, ?)
     where state in ('claimed','missed')
       and (task_id=? or id=(select routine_run_id from tasks where id=?))`,
  ).run(startedAt, taskId, taskId);
}

/** 结算快照写在运行行上。之后删除对话清空 task_id，耗时、token 和原因仍在。 */
export function noteRoutineSettled(
  db: AppDatabase,
  taskId: string,
  input: { state: RoutineTerminal; error: string | null; endedAt: string; usageJson?: string | null },
): void {
  const task = db.$client.prepare(
    "select started_at as startedAt, usage_json as usageJson from tasks where id=?",
  ).get(taskId) as { startedAt: string | null; usageJson: string | null } | undefined;
  const run = db.$client.prepare(
    `select id, started_at as startedAt from routine_runs
     where state in ('claimed','missed')
       and (task_id=? or id=(select routine_run_id from tasks where id=?))
     limit 1`,
  ).get(taskId, taskId) as RunPointer | undefined;
  if (!run) return;
  const usage = parseUsageSnapshot(input.usageJson ?? task?.usageJson);
  const startedAt = run.startedAt ?? task?.startedAt ?? null;
  const duration = durationMs(usage.activeMs, startedAt, input.endedAt);
  const runState = input.state === "succeeded" ? "succeeded" : "failed";
  db.$client.prepare(
    `update routine_runs set
       state=?, error=?, task_id=coalesce(task_id, ?),
       started_at=coalesce(started_at, ?), ended_at=?, duration_ms=?,
       tokens_used=?, input_tokens=?, output_tokens=?,
       cache_read_tokens=?, cache_write_tokens=?, token_budget=?
     where id=?`,
  ).run(
    runState,
    ledgerErrorText(input.state, input.error),
    taskId,
    startedAt,
    input.endedAt,
    duration,
    usage.tokensUsed,
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheReadTokens,
    usage.cacheWriteTokens,
    usage.tokenBudget,
    run.id,
  );
}

function durationMs(activeMs: number | null, startedAt: string | null, endedAt: string): number | null {
  if (activeMs !== null && activeMs > 0) return activeMs;
  if (!startedAt) return null;
  const delta = Date.parse(endedAt) - Date.parse(startedAt);
  return Number.isFinite(delta) ? Math.max(0, delta) : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : null;
}
