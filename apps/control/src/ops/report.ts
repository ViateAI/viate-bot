import { timingSafeEqual } from "node:crypto";
import { and, eq, gte, sql } from "drizzle-orm";
import type { AppDatabase } from "../db/index.js";
import { routineRunRepository, type RoutinePunctuality } from "../db/routines.js";
import { events, machines, quotas, tasks, usageHourly, users } from "../db/schema.js";
import { M2_EVENTS } from "../m2/events.js";
import { readGlobalTaskTokenBudget } from "../task-budget.js";
import { schedulerScope, type AdminScope } from "../scope.js";

export function authorizeMetrics(header: string | undefined, token: string): boolean {
  if (token.length === 0 || header === undefined) return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(header);
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

export function renderMetrics(snapshot: {
  machinesRunning: number;
  tasksSucceeded: number;
  tasksFailed: number;
  approvalsPending: number;
  routineLoopAgeSeconds: number;
  routineOverdue: number;
  routineAlertsUnread: number;
}): string {
  return [
    "# HELP viate_bot_machines_running Machines whose desired state is running.",
    "# TYPE viate_bot_machines_running gauge",
    `viate_bot_machines_running ${snapshot.machinesRunning}`,
    "# HELP viate_bot_tasks_succeeded Tasks that succeeded in the collected window.",
    "# TYPE viate_bot_tasks_succeeded gauge",
    `viate_bot_tasks_succeeded ${snapshot.tasksSucceeded}`,
    "# HELP viate_bot_tasks_failed Tasks that failed in the collected window.",
    "# TYPE viate_bot_tasks_failed gauge",
    `viate_bot_tasks_failed ${snapshot.tasksFailed}`,
    "# HELP viate_bot_approvals_pending Approvals still waiting.",
    "# TYPE viate_bot_approvals_pending gauge",
    `viate_bot_approvals_pending ${snapshot.approvalsPending}`,
    "# HELP viate_bot_routine_loop_age_seconds Seconds since the routine scheduler last finished a pass. -1 means it has not run.",
    "# TYPE viate_bot_routine_loop_age_seconds gauge",
    `viate_bot_routine_loop_age_seconds ${snapshot.routineLoopAgeSeconds}`,
    "# HELP viate_bot_routine_overdue Enabled routines still due past the on-time window.",
    "# TYPE viate_bot_routine_overdue gauge",
    `viate_bot_routine_overdue ${snapshot.routineOverdue}`,
    "# HELP viate_bot_routine_alerts_unread Unread routine alert notifications.",
    "# TYPE viate_bot_routine_alerts_unread gauge",
    `viate_bot_routine_alerts_unread ${snapshot.routineAlertsUnread}`,
    "",
  ].join("\n");
}

export interface Overview {
  provisionedUsers: number;
  activeUsers1d: number;
  machinesRunning: number;
  tasksToday: number;
  tasksSucceededToday: number;
  costUsdToday: number;
  anomalies: Array<{ machineId: string; kind: "heartbeat" | "disk" | "error" }>;
  failureClasses: Array<{ errorClass: string; count: number }>;
  activeTrend: Array<{ day: string; count: number }>;
  alerts: Array<{ kind: "machine" | "routine"; target: string }>;
  routinePunctuality7d: RoutinePunctuality;
  goalsGovernance: {
    today: GoalGovernanceAggregate;
    last7d: GoalGovernanceAggregate;
  };
}

/** 主动推动目标的运维聚合口径。只含计数、token 与可选外源费用，绝不包含任何目标或提案正文。 */
export interface GoalGovernanceAggregate {
  inspections: number;
  proposals: number;
  adopted: number;
  rejected: number;
  adoptionRate: number | null;
  inspectionTokens: number;
  executionTokens: number;
  totalTokens: number;
  costUsd: number | null;
}

export function adminOverview(db: AppDatabase, now: Date, scope: AdminScope = schedulerScope): Overview {
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const provisioned = db.select({ n: sql<number>`count(*)` }).from(quotas).get();
  const active = db
    .select({ n: sql<number>`count(distinct ${events.userId})` })
    .from(events)
    .where(and(gte(events.ts, dayAgo), sql`${events.userId} is not null`))
    .get();
  const running = db.select({ n: sql<number>`count(*)` }).from(machines).where(eq(machines.state, "running")).get();
  const taskRows = db
    .select({ state: tasks.state, n: sql<number>`count(*)` })
    .from(tasks)
    .where(gte(tasks.startedAt, dayStart))
    .groupBy(tasks.state)
    .all();
  let tasksToday = 0;
  let tasksSucceededToday = 0;
  for (const row of taskRows) {
    tasksToday += Number(row.n);
    if (row.state === "succeeded") tasksSucceededToday += Number(row.n);
  }
  const cost = db
    .select({ n: sql<number>`coalesce(sum(cast(${usageHourly.costUsd} as real)), 0)` })
    .from(usageHourly)
    .where(gte(usageHourly.hour, dayStart.slice(0, 13)))
    .get();
  const anomalies = machineAnomalies(db, now);
  return {
    provisionedUsers: Number(provisioned?.n ?? 0),
    activeUsers1d: Number(active?.n ?? 0),
    machinesRunning: Number(running?.n ?? 0),
    tasksToday,
    tasksSucceededToday,
    costUsdToday: Number(cost?.n ?? 0),
    anomalies,
    failureClasses: failureClasses(db, dayAgo),
    activeTrend: activeTrend(db, now),
    alerts: [
      ...anomalies.map((item) => ({ kind: "machine" as const, target: item.machineId })),
      ...routineAlerts(db, dayAgo),
    ],
    routinePunctuality7d: routineRunRepository(db).punctuality(scope, now),
    goalsGovernance: {
      today: goalGovernanceAggregate(db, dayStart),
      last7d: goalGovernanceAggregate(db, new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString()),
    },
  };
}

function goalGovernanceAggregate(db: AppDatabase, since: string): GoalGovernanceAggregate {
  const inspections = db.$client
    .prepare(
      `select i.state as state, t.usage_json as usageJson
       from goal_inspections i left join tasks t on t.id = i.task_id
       where i.started_at >= ?`,
    )
    .all(since) as Array<{ state: string; usageJson: string | null }>;
  const proposals = db.$client
    .prepare(
      `select p.status as status, t.usage_json as usageJson
       from goal_proposals p left join tasks t on t.id = p.execute_task_id
       where p.created_at >= ?`,
    )
    .all(since) as Array<{ status: string; usageJson: string | null }>;
  let inspectionTokens = 0;
  let executionTokens = 0;
  let costSum = 0;
  let costCount = 0;
  for (const row of inspections) {
    const usage = parseUsage(row.usageJson);
    inspectionTokens += usage.tokens;
    if (usage.cost !== undefined) {
      costSum += usage.cost;
      costCount += 1;
    }
  }
  let adopted = 0;
  let rejected = 0;
  for (const row of proposals) {
    const usage = parseUsage(row.usageJson);
    executionTokens += usage.tokens;
    if (usage.cost !== undefined) {
      costSum += usage.cost;
      costCount += 1;
    }
    if (row.status === "approved" || row.status === "redirected" || row.status === "auto_executed") adopted += 1;
    if (row.status === "rejected") rejected += 1;
  }
  const decided = adopted + rejected;
  return {
    inspections: inspections.length,
    proposals: proposals.length,
    adopted,
    rejected,
    adoptionRate: decided === 0 ? null : adopted / decided,
    inspectionTokens,
    executionTokens,
    totalTokens: inspectionTokens + executionTokens,
    costUsd: costCount === 0 ? null : costSum,
  };
}

function parseUsage(json: string | null): { tokens: number; cost?: number } {
  if (!json) return { tokens: 0 };
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { tokens: 0 };
    const record = parsed as Record<string, unknown>;
    const tokens = typeof record.totalTokens === "number" && Number.isFinite(record.totalTokens) ? record.totalTokens : 0;
    const rawCost = record.costUsd;
    const cost = typeof rawCost === "number" && Number.isFinite(rawCost)
      ? rawCost
      : typeof rawCost === "string" && rawCost.trim() !== "" && Number.isFinite(Number(rawCost)) ? Number(rawCost) : undefined;
    return cost === undefined ? { tokens } : { tokens, cost };
  } catch {
    return { tokens: 0 };
  }
}

export type ClusterWindow = "24h" | "7d";

export interface ClusterMember {
  userId: string;
  email: string;
  name: string;
  machineId: string | null;
  machineState: string | null;
  machineAnomalies: Array<"heartbeat" | "disk" | "error">;
  lastHeartbeatAt: string | null;
  botCount: number;
  activity: "waiting_approval" | "waiting_input" | "waiting_takeover" | "running" | "queued" | "idle";
  waitingApprovalCount: number;
  waitingInputCount: number;
  waitingTakeoverCount: number;
  runningCount: number;
  queuedCount: number;
  failedTasks: number;
  budgetExceededCount: number;
  stuck: boolean;
  stuckReasons: string[];
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number | null;
  taskTokenBudget: number | null;
}

const ACTIVITY_PRIORITY = ["waiting_approval", "waiting_input", "waiting_takeover", "running", "queued"] as const;

export function clusterMembers(db: AppDatabase, now: Date, window: ClusterWindow, envTaskTokenBudget?: number): ClusterMember[] {
  const start = new Date(now.getTime() - (window === "7d" ? 7 : 1) * 24 * 60 * 60 * 1000);
  const startIso = start.toISOString();
  const hour = startIso.slice(0, 13);
  const globalBudget = readGlobalTaskTokenBudget(db);
  const people = db
    .select({
      userId: users.id,
      email: users.email,
      name: users.name,
      taskTokenBudget: quotas.taskTokenBudget,
      machineId: machines.id,
      machineState: machines.state,
      lastHeartbeatAt: machines.lastHeartbeatAt,
    })
    .from(quotas)
    .innerJoin(users, eq(users.id, quotas.userId))
    .leftJoin(machines, eq(machines.userId, users.id))
    .all();
  const botCounts = countBy(db, "select user_id as id, count(*) as n from bots where deleted_at is null group by user_id");
  const active = db.$client
    .prepare(
      `select b.user_id as id, t.state as state, count(*) as n
       from tasks t join bots b on b.id = t.bot_id
       where b.deleted_at is null and t.state in ('waiting_approval','waiting_input','waiting_takeover','running','queued')
       group by b.user_id, t.state`,
    )
    .all() as Array<{ id: string; state: string; n: number }>;
  const activeByUser = new Map<string, Map<string, number>>();
  for (const row of active) {
    const bucket = activeByUser.get(row.id) ?? new Map<string, number>();
    bucket.set(row.state, Number(row.n));
    activeByUser.set(row.id, bucket);
}
  const failed = countBy(
    db,
    `select b.user_id as id, count(*) as n
     from tasks t join bots b on b.id = t.bot_id
     where b.deleted_at is null and t.state = 'failed' and coalesce(t.ended_at, t.started_at) >= ?
     group by b.user_id`,
    startIso,
  );
  const budgetHits = countBy(
    db,
    `select b.user_id as id, count(*) as n
     from tasks t join bots b on b.id = t.bot_id
     where b.deleted_at is null and t.state = 'failed' and coalesce(t.ended_at, t.started_at) >= ?
       and t.error like '已达到单任务 token 预算%'
     group by b.user_id`,
    startIso,
  );
  const usage = new Map<string, UsageSum>();
  const usageRows = db.$client
    .prepare(
      `select user_id as id,
         sum(requests) as requests,
         sum(input_tokens) as inputTokens,
         sum(output_tokens) as outputTokens,
         sum(cache_read_tokens) as cacheReadTokens,
         sum(cache_write_tokens) as cacheWriteTokens,
         sum(case when cost_usd is null then 0 else cast(cost_usd as real) end) as costSum,
         sum(case when cost_usd is null then 0 else 1 end) as costCount
       from usage_hourly where hour >= ? group by user_id`,
    )
    .all(hour) as UsageSum[];
  for (const row of usageRows) usage.set(row.id, row);
  const anomalyByMachine = machineAnomalyIndex(db, now);
  return people
    .map((person) => {
      const counts = activeByUser.get(person.userId) ?? new Map<string, number>();
      const waitingApprovalCount = counts.get("waiting_approval") ?? 0;
      const waitingInputCount = counts.get("waiting_input") ?? 0;
      const waitingTakeoverCount = counts.get("waiting_takeover") ?? 0;
      const runningCount = counts.get("running") ?? 0;
      const queuedCount = counts.get("queued") ?? 0;
      let activity: ClusterMember["activity"] = "idle";
      for (const state of ACTIVITY_PRIORITY) {
        if ((counts.get(state) ?? 0) > 0) {
          activity = state;
          break;
        }
      }
      const machineState = person.machineState && person.machineState !== "deleted" ? person.machineState : person.machineState === "deleted" ? "deleted" : null;
      const machineAnomalies = person.machineId && machineState !== "deleted" && machineState !== null ? anomalyByMachine.get(person.machineId) ?? [] : [];
      const failedTasks = failed.get(person.userId) ?? 0;
      const budgetExceededCount = budgetHits.get(person.userId) ?? 0;
      const stuckReasons = [
        ...machineAnomalies,
        ...(waitingApprovalCount > 0 ? ["waiting_approval"] : []),
        ...(waitingInputCount > 0 ? ["waiting_input"] : []),
        ...(waitingTakeoverCount > 0 ? ["waiting_takeover"] : []),
        ...(failedTasks > 0 ? ["failed"] : []),
        ...(budgetExceededCount > 0 ? ["budget"] : []),
      ];
      const spent = usage.get(person.userId);
      const inputTokens = Number(spent?.inputTokens ?? 0);
      const outputTokens = Number(spent?.outputTokens ?? 0);
      const cacheReadTokens = Number(spent?.cacheReadTokens ?? 0);
      const cacheWriteTokens = Number(spent?.cacheWriteTokens ?? 0);
      return {
        userId: person.userId,
        email: person.email,
        name: person.name,
        machineId: machineState === null ? null : person.machineId,
        machineState,
        machineAnomalies,
        lastHeartbeatAt: person.lastHeartbeatAt,
        botCount: botCounts.get(person.userId) ?? 0,
        activity,
        waitingApprovalCount,
        waitingInputCount,
        waitingTakeoverCount,
        runningCount,
        queuedCount,
        failedTasks,
        budgetExceededCount,
        stuck: stuckReasons.length > 0,
        stuckReasons,
        requests: Number(spent?.requests ?? 0),
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
        costUsd: spent && Number(spent.costCount) > 0 ? Number(spent.costSum) : null,
        taskTokenBudget: person.taskTokenBudget !== null ? person.taskTokenBudget : globalBudget ?? envTaskTokenBudget ?? null,
  };
    })
    .sort((left, right) => left.email.localeCompare(right.email));
}

interface UsageSum {
  id: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costSum: number;
  costCount: number;
}

function countBy(db: AppDatabase, sqlText: string, arg?: string): Map<string, number> {
  const rows = (arg === undefined ? db.$client.prepare(sqlText).all() : db.$client.prepare(sqlText).all(arg)) as Array<{ id: string; n: number }>;
  return new Map(rows.map((row) => [row.id, Number(row.n)]));
}

function machineAnomalyIndex(db: AppDatabase, now: Date): Map<string, Array<"heartbeat" | "disk" | "error">> {
  const found = new Map<string, Array<"heartbeat" | "disk" | "error">>();
  const push = (machineId: string, kind: "heartbeat" | "disk" | "error") => {
    const list = found.get(machineId) ?? [];
    list.push(kind);
    found.set(machineId, list);
  };
  for (const machine of db.select().from(machines).all()) {
    if (machine.state === "error") push(machine.id, "error");
    if (machine.state === "running") {
      const beat = machine.lastHeartbeatAt ? Date.parse(machine.lastHeartbeatAt) : Number.NaN;
      if (!Number.isFinite(beat) || now.getTime() - beat > 3 * 60 * 1000) push(machine.id, "heartbeat");
    }
  }
  const latest = db.$client
    .prepare(
      `select s.machine_id as machineId, s.disk_mb as diskMb, m.spec_json as specJson
       from machine_samples s
       join machines m on m.id = s.machine_id
       where s.ts = (select max(ts) from machine_samples where machine_id = s.machine_id)`,
    )
    .all() as Array<{ machineId: string; diskMb: number; specJson: string }>;
  for (const row of latest) {
    const spec = parseSpec(row.specJson);
    if (spec && row.diskMb > spec.diskGb * 1024 * 0.9) push(row.machineId, "disk");
  }
  return found;
}

export function metricsSnapshot(db: AppDatabase, now: Date): {
  machinesRunning: number;
  tasksSucceeded: number;
  tasksFailed: number;
  approvalsPending: number;
  routineLoopAgeSeconds: number;
  routineOverdue: number;
  routineAlertsUnread: number;
} {
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  const running = db.select({ n: sql<number>`count(*)` }).from(machines).where(eq(machines.state, "running")).get();
  const succeeded = db
    .select({ n: sql<number>`count(*)` })
    .from(tasks)
    .where(and(gte(tasks.startedAt, dayStart), eq(tasks.state, "succeeded")))
    .get();
  const failed = db
    .select({ n: sql<number>`count(*)` })
    .from(tasks)
    .where(and(gte(tasks.startedAt, dayStart), eq(tasks.state, "failed")))
    .get();
  const pending = db.$client.prepare("select count(*) as n from approvals where state = 'pending'").get() as { n: number } | undefined;
  const seen = db.$client.prepare("select value_json as value from settings where key='routine_loop_seen_at'").get() as { value: string } | undefined;
  let routineLoopAgeSeconds = -1;
  if (seen) {
    try {
      const parsed = JSON.parse(seen.value) as unknown;
      const at = typeof parsed === "string" ? Date.parse(parsed) : Number.NaN;
      if (Number.isFinite(at)) routineLoopAgeSeconds = Math.max(0, Math.floor((now.getTime() - at) / 1000));
    } catch { /* missing heartbeat stays -1 */ }
  }
  const cutoff = new Date(now.getTime() - 2 * 60 * 1000).toISOString();
  const overdue = db.$client.prepare("select count(*) as n from routines where state='active' and enabled=1 and next_run_at is not null and next_run_at<?").get(cutoff) as { n: number };
  const unread = db.$client.prepare("select count(*) as n from notifications where read_at is null and kind in ('routine_missed','routine_failed','routine_stuck','routine_watchdog')").get() as { n: number };
  return {
    machinesRunning: Number(running?.n ?? 0),
    tasksSucceeded: Number(succeeded?.n ?? 0),
    tasksFailed: Number(failed?.n ?? 0),
    approvalsPending: Number(pending?.n ?? 0),
    routineLoopAgeSeconds,
    routineOverdue: Number(overdue?.n ?? 0),
    routineAlertsUnread: Number(unread?.n ?? 0),
  };
}

function machineAnomalies(db: AppDatabase, now: Date): Overview["anomalies"] {
  const found: Overview["anomalies"] = [];
  for (const machine of db.select().from(machines).all()) {
    if (machine.state === "error") found.push({ machineId: machine.id, kind: "error" });
    if (machine.state === "running") {
      const beat = machine.lastHeartbeatAt ? Date.parse(machine.lastHeartbeatAt) : Number.NaN;
      if (!Number.isFinite(beat) || now.getTime() - beat > 3 * 60 * 1000) {
        found.push({ machineId: machine.id, kind: "heartbeat" });
      }
    }
  }
  const latest = db.$client
    .prepare(
      `select s.machine_id as machineId, s.disk_mb as diskMb, m.spec_json as specJson
       from machine_samples s
       join machines m on m.id = s.machine_id
       where s.ts = (select max(ts) from machine_samples where machine_id = s.machine_id)`,
    )
    .all() as Array<{ machineId: string; diskMb: number; specJson: string }>;
  for (const row of latest) {
    const spec = parseSpec(row.specJson);
    if (spec && row.diskMb > spec.diskGb * 1024 * 0.9) found.push({ machineId: row.machineId, kind: "disk" });
  }
  return found;
}

function routineAlerts(db: AppDatabase, since: string): Array<{ kind: "routine"; target: string }> {
  const rows = db.$client.prepare(
    `select type, attrs_json as attrsJson from events
     where ts>=? and type in ('routine.failed','task.finished')
     order by ts, rowid`,
  ).all(since) as Array<{ type: string; attrsJson: string }>;
  const routineOfTask = db.$client.prepare(
    `select r.routine_id as routineId from routine_runs r where r.task_id=? limit 1`,
  );
  const counts = new Map<string, number>();
  for (const row of rows) {
    const attrs = parseObject(row.attrsJson);
    const routineId = typeof attrs.routineId === "string"
      ? attrs.routineId
      : typeof attrs.taskId === "string"
        ? (routineOfTask.get(attrs.taskId) as { routineId: string } | undefined)?.routineId
        : undefined;
    if (!routineId) continue;
    if (row.type === M2_EVENTS.taskFinished) {
      counts.set(routineId, 0);
      continue;
    }
    counts.set(routineId, (counts.get(routineId) ?? 0) + 1);
  }
  return [...counts.entries()].filter(([, count]) => count >= 3).map(([target]) => ({ kind: "routine", target }));
}

function failureClasses(db: AppDatabase, since: string): Array<{ errorClass: string; count: number }> {
  const rows = db
    .select({ attrsJson: events.attrsJson })
    .from(events)
    .where(and(eq(events.type, M2_EVENTS.taskFailed), gte(events.ts, since)))
    .all();
  const counts = new Map<string, number>();
  for (const row of rows) {
    const attrs = parseObject(row.attrsJson);
    const name = typeof attrs.errorClass === "string" ? attrs.errorClass : "unknown";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([errorClass, count]) => ({ errorClass, count }))
    .sort((a, b) => b.count - a.count);
}

function activeTrend(db: AppDatabase, now: Date): Array<{ day: string; count: number }> {
  const start = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000).toISOString();
  const rows = db.$client
    .prepare(
      `select substr(ts, 1, 10) as day, count(distinct user_id) as count
       from events
       where ts >= ? and user_id is not null
       group by substr(ts, 1, 10)
       order by day`,
    )
    .all(start) as Array<{ day: string; count: number }>;
  return rows.map((row) => ({ day: row.day, count: Number(row.count) }));
}

function parseSpec(json: string): { diskGb: number } | undefined {
  try {
    const value = JSON.parse(json) as { diskGb?: unknown };
    if (typeof value.diskGb !== "number") return undefined;
    return { diskGb: value.diskGb };
  } catch {
    return undefined;
  }
}

function parseObject(json: string): Record<string, unknown> {
  try {
    const value = JSON.parse(json) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return value as Record<string, unknown>;
  } catch {
    return {};
  }
}
