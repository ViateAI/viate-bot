import type { FastifyInstance } from "fastify";
import { chatRepository } from "../db/chat.js";
import type { AppDatabase } from "../db/index.js";
import { messageView, type MessageView } from "../agent/view.js";
import { ulid } from "../id.js";
import { userScope } from "../scope.js";
import { claimAlertDelivery, notifyRoutine, postAlertWebhook, readAlertSettings } from "./alerts.js";
import { deliverMorningDigests, type DigestDelivery } from "./digest.js";
import { isMachineFailure, MISSED_BUSY, MISSED_MACHINE, MISSED_OVERDUE, MISSED_STALL, MISSED_UNSTARTED } from "./ledger.js";
import { ROUTINE_LOOP_SEEN_KEY, ROUTINE_ON_TIME_MS } from "./punctuality.js";
import { nextCron } from "./cron.js";
import { dueSlots } from "./service.js";
import { settingsRepository } from "../db/settings.js";
import type { SocketHub } from "../ws.js";

const STALL_MS = 3 * 60 * 1000;

export interface WatchdogDeps {
  busy?: (botId: string) => boolean;
  fetch?: typeof fetch;
  resolve?: (host: string) => Promise<string[]>;
  allowPrivate?: boolean;
  key?: Buffer;
  publish?: (delivery: DigestDelivery & { message: MessageView }) => void;
}

export interface WatchdogReport {
  missed: number;
  alerts: number;
  digests: number;
}

interface RoutineRow {
  routineId: string;
  botId: string;
  userId: string;
  cron: string;
  timezone: string;
  nextRunAt: string;
  machineState: string | null;
}

/** 不调用 claimDue，因此不会刷新 routine_loop_seen_at。告警关闭时仍补记账本，但不写通知、不外发。 */
export async function evaluateRoutineWatchdog(db: AppDatabase, now: Date, deps: WatchdogDeps = {}): Promise<WatchdogReport> {
  const busy = deps.busy ?? ((botId: string) => chatRepository(db).systemBotBusy(botId));
  const seenAt = readSeen(db);
  const stalled = seenAt === null || now.getTime() - seenAt > STALL_MS;
  const cutoff = new Date(now.getTime() - ROUTINE_ON_TIME_MS).toISOString();
  let missed = 0;
  // 调度还活着时不改 next_run_at。bot 忙只是推迟，claimDue 稍后仍会执行；只有心跳停摆才把到期槽记成错过。
  if (stalled) {
    missed += closeOverdue(db, now, cutoff, stalled, busy);
    missed += closeUnstarted(db, cutoff, stalled, busy);
  }
  const alerts = await deliverAlerts(db, now, stalled, deps);
  const digests = deliverMorningDigests(db, now);
  for (const delivery of digests) {
    const row = chatRepository(db).findMessage(userScope(delivery.userId), delivery.messageId);
    if (row) deps.publish?.({ ...delivery, message: messageView(row) });
  }
  return { missed, alerts, digests: digests.length };
}

const hubs = new WeakMap<FastifyInstance, SocketHub>();

export function bindRoutineHub(app: FastifyInstance, hub: SocketHub): void {
  hubs.set(app, hub);
}

export function startRoutineWatchdogLoop(app: FastifyInstance, ctx: { db: AppDatabase; key: Buffer }, intervalMs = 60_000): () => void {
  const hub = hubs.get(app);
  const timer = setInterval(() => {
    void evaluateRoutineWatchdog(ctx.db, new Date(), {
      key: ctx.key,
      ...(hub ? { publish: (delivery: DigestDelivery & { message: MessageView }) => hub.publish(delivery.conversationId, { type: "message", conversationId: delivery.conversationId, message: delivery.message }) } : {}),
    }).catch((error: unknown) => {
      console.error("例行看门狗失败", error instanceof Error ? error.message : "unknown");
    });
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function closeOverdue(db: AppDatabase, now: Date, cutoff: string, stalled: boolean, busy: (botId: string) => boolean): number {
  const rows = db.$client.prepare(
    `select r.id as routineId, r.bot_id as botId, b.user_id as userId, r.cron, r.timezone, r.next_run_at as nextRunAt,
            (select m.state from machines m where m.user_id=b.user_id and m.state!='deleted' order by m.created_at desc limit 1) as machineState
     from routines r join bots b on b.id=r.bot_id
     where r.state='active' and r.enabled=1 and b.deleted_at is null and r.next_run_at is not null and r.next_run_at<=?`,
  ).all(cutoff) as RoutineRow[];
  let written = 0;
  const insert = db.$client.prepare(
    "insert into routine_runs (id,routine_id,scheduled_at,state,error,source) values (?,?,?,'missed',?,'schedule') on conflict(routine_id,scheduled_at) do nothing",
  );
  const advance = db.$client.prepare("update routines set next_run_at=? where id=? and state='active' and enabled=1 and next_run_at=?");
  for (const row of rows) {
    const slots = dueSlots(row.cron, row.timezone, row.nextRunAt, new Date(cutoff));
    if (slots.length === 0) continue;
    const reason = missReason(row, stalled, busy(row.botId));
    const latest = slots[slots.length - 1]!;
    let next: string;
    try { next = nextCron(row.cron, row.timezone, new Date(latest)).toISOString(); }
    catch { continue; }
    const saved = db.$client.transaction(() => {
      if (advance.run(next, row.routineId, row.nextRunAt).changes !== 1) return 0;
      let count = 0;
      for (const slot of slots) if (insert.run(ulid(), row.routineId, slot, reason).changes === 1) count += 1;
      return count;
    })();
    written += saved;
  }
  return written;
}

function closeUnstarted(db: AppDatabase, cutoff: string, stalled: boolean, busy: (botId: string) => boolean): number {
  const rows = db.$client.prepare(
    `select rr.id as id, r.bot_id as botId,
            (select m.state from machines m where m.user_id=b.user_id and m.state!='deleted' order by m.created_at desc limit 1) as machineState
     from routine_runs rr
     join routines r on r.id=rr.routine_id
     join bots b on b.id=r.bot_id
     left join tasks t on t.id=rr.task_id
     where rr.state='claimed' and rr.scheduled_at<=? and b.deleted_at is null and t.id is null`,
  ).all(cutoff) as Array<{ id: string; botId: string; machineState: string | null }>;
  const update = db.$client.prepare("update routine_runs set state='missed', error=? where id=? and state='claimed'");
  let written = 0;
  for (const row of rows) {
    const reason = row.machineState === "error" ? MISSED_MACHINE : stalled ? MISSED_STALL : busy(row.botId) ? MISSED_BUSY : MISSED_UNSTARTED;
    written += update.run(reason, row.id).changes;
  }
  return written;
}

async function deliverAlerts(db: AppDatabase, now: Date, stalled: boolean, deps: WatchdogDeps): Promise<number> {
  const users = db.$client.prepare(
    `select distinct b.user_id as userId from routines r join bots b on b.id=r.bot_id
     where r.state='active' and r.enabled=1 and b.deleted_at is null`,
  ).all() as Array<{ userId: string }>;
  let alerts = 0;
  for (const { userId } of users) {
    const settings = readAlertSettings(db, userId);
    if (!settings.enabled) continue;
    const cooldown = settings.cooldownMinutes * 60 * 1000;
    const findings = findingsFor(db, userId, now, stalled, settings.consecutiveFailureThreshold, settings.stuckMinutes);
    for (const finding of findings) {
      if (!claimAlertDelivery(db, userId, finding.dedupeKey, finding.kind, finding.routineId, now, cooldown)) continue;
      notifyRoutine(db, { userId, botId: finding.botId, routineId: finding.routineId, runId: finding.runId, kind: finding.kind, summary: finding.summary, at: now.toISOString() });
      alerts += 1;
      if (settings.webhookEnabled && deps.key) {
        const outbound: { fetch?: typeof fetch; resolve?: (host: string) => Promise<string[]>; allowPrivate?: boolean } = {};
        if (deps.fetch) outbound.fetch = deps.fetch;
        if (deps.resolve) outbound.resolve = deps.resolve;
        if (deps.allowPrivate !== undefined) outbound.allowPrivate = deps.allowPrivate;
        await postAlertWebhook(db, deps.key, userId, {
          kind: finding.kind,
          routineId: finding.routineId,
          runId: finding.runId,
          summary: finding.summary,
          at: now.toISOString(),
        }, outbound);
      }
    }
  }
  return alerts;
}

interface Finding {
  dedupeKey: string;
  kind: "routine_missed" | "routine_failed" | "routine_stuck" | "routine_watchdog";
  routineId: string | null;
  runId: string | null;
  botId: string | null;
  summary: string;
}

function findingsFor(db: AppDatabase, userId: string, now: Date, stalled: boolean, failureThreshold: number, stuckMinutes: number): Finding[] {
  const found: Finding[] = [];
  if (stalled) found.push({ dedupeKey: "scheduler", kind: "routine_watchdog", routineId: null, runId: null, botId: null, summary: "例行调度已停摆" });
  const missed = db.$client.prepare(
    `select rr.id as runId, rr.routine_id as routineId, rr.error as error, r.bot_id as botId
     from routine_runs rr join routines r on r.id=rr.routine_id join bots b on b.id=r.bot_id
     where b.user_id=? and b.deleted_at is null and rr.state='missed' and rr.scheduled_at>=?
     order by rr.scheduled_at desc limit 20`,
  ).all(userId, new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString()) as Array<{ runId: string; routineId: string; error: string | null; botId: string }>;
  const seenRoutine = new Set<string>();
  for (const row of missed) {
    if (seenRoutine.has(row.routineId)) continue;
    seenRoutine.add(row.routineId);
    found.push({ dedupeKey: `missed:${row.runId}`, kind: "routine_missed", routineId: row.routineId, runId: row.runId, botId: row.botId, summary: row.error || MISSED_OVERDUE });
  }
  const failed = db.$client.prepare(
    `select rr.id as runId, rr.routine_id as routineId, rr.state as state, rr.error as error, r.bot_id as botId
     from routine_runs rr join routines r on r.id=rr.routine_id join bots b on b.id=r.bot_id
     where b.user_id=? and b.deleted_at is null and rr.source='schedule'
     order by rr.scheduled_at desc limit 200`,
  ).all(userId) as Array<{ runId: string; routineId: string; state: string; error: string | null; botId: string }>;
  const byRoutine = new Map<string, Array<{ runId: string; state: string; error: string | null; botId: string }>>();
  for (const row of failed) {
    const list = byRoutine.get(row.routineId) ?? [];
    list.push(row);
    byRoutine.set(row.routineId, list);
  }
  for (const [routineId, rows] of byRoutine) {
    let streak = 0;
    let latest: { runId: string; error: string | null; botId: string } | undefined;
    for (const row of rows) {
      if (row.state !== "failed") break;
      streak += 1;
      latest ??= row;
    }
    if (!latest) continue;
    if (isMachineFailure(latest.error)) {
      found.push({ dedupeKey: `machine:${latest.runId}`, kind: "routine_failed", routineId, runId: latest.runId, botId: latest.botId, summary: latest.error || MISSED_MACHINE });
      continue;
    }
    if (streak >= failureThreshold) {
      found.push({ dedupeKey: `consecutive:${routineId}:${latest.runId}`, kind: "routine_failed", routineId, runId: latest.runId, botId: latest.botId, summary: `连续失败 ${streak} 次` });
    }
  }
  const stuckCutoff = now.getTime() - stuckMinutes * 60 * 1000;
  const stuck = db.$client.prepare(
    `select t.id as taskId, t.started_at as startedAt, t.bot_id as botId, rr.id as runId, rr.routine_id as routineId, rr.scheduled_at as scheduledAt,
            (select max(coalesce(s.ended_at, s.started_at)) from task_steps s where s.task_id=t.id) as stepAt
     from tasks t
     join bots b on b.id=t.bot_id
     join routine_runs rr on rr.id=coalesce((select id from routine_runs where task_id=t.id limit 1), t.routine_run_id)
     where b.user_id=? and b.deleted_at is null and t.trigger='routine'
       and t.state in ('queued','running','waiting_approval','waiting_input','waiting_takeover')`,
  ).all(userId) as Array<{ taskId: string; startedAt: string | null; botId: string; runId: string; routineId: string; scheduledAt: string; stepAt: string | null }>;
  for (const row of stuck) {
    const activity = Date.parse(row.stepAt ?? row.startedAt ?? row.scheduledAt);
    if (!Number.isFinite(activity) || activity > stuckCutoff) continue;
    found.push({ dedupeKey: `stuck:${row.taskId}`, kind: "routine_stuck", routineId: row.routineId, runId: row.runId, botId: row.botId, summary: "例行任务长时间没有进展" });
  }
  return found;
}

function missReason(row: RoutineRow, stalled: boolean, busy: boolean): string {
  if (stalled) return MISSED_STALL;
  if (row.machineState === "error") return MISSED_MACHINE;
  if (busy) return MISSED_BUSY;
  return MISSED_OVERDUE;
}

function readSeen(db: AppDatabase): number | null {
  const value = settingsRepository(db).getJson(ROUTINE_LOOP_SEEN_KEY);
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}
