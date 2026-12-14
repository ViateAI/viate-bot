import { auditRepository } from "../db/audit.js";
import type { AppDatabase } from "../db/index.js";
import { settingsRepository } from "../db/settings.js";
import { ulid } from "../id.js";
import { AUDIT_ACTIONS } from "../m2/events.js";
import { readBotSettings } from "../m2/risk.js";
import { adminScope } from "../scope.js";
import {
  grantScopeMatches,
  type GrantScope,
} from "./consequence.js";

export const TASK_APPROVAL_GRANTS_KEY = "task_approval_grants";

const ACTIVE_TASK: Record<string, true> = { running: true, waiting_approval: true };

export interface TaskGrantRow {
  id: string;
  taskId: string;
  userId: string;
  botId: string;
  sourceApprovalId: string | null;
  tool: string;
  category: string;
  consequence: string;
  scopeJson: string;
  scopeSummary: string;
  expiresAt: string;
  revokedAt: string | null;
  revokeReason: string | null;
  hitCount: number;
  lastHitAt: string | null;
  createdAt: string;
}

export function taskApprovalGloballyEnabled(db: AppDatabase): boolean {
  try {
    const value = settingsRepository(db).getJson(TASK_APPROVAL_GRANTS_KEY);
    if (value === undefined || value === null) return true;
    if (typeof value === "object" && !Array.isArray(value) && "enabled" in value) {
      return value.enabled !== false;
    }
    return false;
  } catch {
    return false;
  }
}

export function setTaskApprovalGloballyEnabled(db: AppDatabase, enabled: boolean): void {
  settingsRepository(db).setJson(TASK_APPROVAL_GRANTS_KEY, { enabled });
}

export function taskGrantsEnabled(db: AppDatabase, settingsJson: string): boolean {
  return taskApprovalGloballyEnabled(db) && readBotSettings(settingsJson).taskApprovalEnabled !== false;
}

export function insertTaskGrant(
  db: AppDatabase,
  draft: {
    taskId: string;
    userId: string;
    botId: string;
    sourceApprovalId: string;
    tool: string;
    category: string;
    scope: GrantScope;
    scopeSummary: string;
    ttlSec: number;
    now: Date;
  },
): string {
  const id = ulid();
  const expires = new Date(draft.now.getTime() + draft.ttlSec * 1000).toISOString();
  db.$client.prepare(`insert into task_approval_grants
    (id,task_id,user_id,bot_id,source_approval_id,tool,category,consequence,scope_json,scope_summary,expires_at,hit_count,created_at)
    values (?,?,?,?,?,?,?,'reversible_write',?,?,?,0,?)`)
    .run(id, draft.taskId, draft.userId, draft.botId, draft.sourceApprovalId, draft.tool, draft.category, JSON.stringify(draft.scope), draft.scopeSummary, expires, draft.now.toISOString());
  return id;
}

export function matchingTaskGrant(
  db: AppDatabase,
  input: { taskId: string; tool: string; args: unknown; risky?: ReadonlySet<string>; browserUrl?: string; now: Date },
): TaskGrantRow | undefined {
  const task = db.$client.prepare("select state from tasks where id=?").get(input.taskId) as { state: string } | undefined;
  if (!task || ACTIVE_TASK[task.state] !== true) return undefined;
  const rows = db.$client.prepare(`select id, task_id as taskId, user_id as userId, bot_id as botId,
    source_approval_id as sourceApprovalId, tool, category, consequence, scope_json as scopeJson, scope_summary as scopeSummary,
    expires_at as expiresAt, revoked_at as revokedAt, revoke_reason as revokeReason, hit_count as hitCount,
    last_hit_at as lastHitAt, created_at as createdAt
    from task_approval_grants
    where task_id=? and revoked_at is null and expires_at > ?
    order by created_at desc`).all(input.taskId, input.now.toISOString()) as TaskGrantRow[];
  for (const row of rows) {
    const scope = parseScope(row.scopeJson);
    if (!scope) continue;
    if (grantScopeMatches(scope, input)) return row;
  }
  return undefined;
}

export function recordTaskGrantHit(db: AppDatabase, id: string, now: Date): void {
  db.$client.prepare("update task_approval_grants set hit_count=hit_count+1, last_hit_at=? where id=? and revoked_at is null")
    .run(now.toISOString(), id);
}

export function listTaskGrants(db: AppDatabase, userId: string, taskId: string): TaskGrantRow[] | undefined {
  const owned = db.$client.prepare(`select t.state from tasks t join bots b on b.id=t.bot_id
    where t.id=? and b.user_id=? and b.deleted_at is null`).get(taskId, userId) as { state: string } | undefined;
  if (!owned) return undefined;
  return db.$client.prepare(`select id, task_id as taskId, user_id as userId, bot_id as botId,
    source_approval_id as sourceApprovalId, tool, category, consequence, scope_json as scopeJson, scope_summary as scopeSummary,
    expires_at as expiresAt, revoked_at as revokedAt, revoke_reason as revokeReason, hit_count as hitCount,
    last_hit_at as lastHitAt, created_at as createdAt
    from task_approval_grants where task_id=? order by created_at desc`).all(taskId) as TaskGrantRow[];
}

export function grantIsActive(row: TaskGrantRow, taskState: string, now: Date): boolean {
  return row.revokedAt === null && row.expiresAt > now.toISOString() && ACTIVE_TASK[taskState] === true;
}

export function revokeTaskGrants(db: AppDatabase, taskId: string, reason: string, now: Date): number {
  return db.$client.prepare("update task_approval_grants set revoked_at=?, revoke_reason=? where task_id=? and revoked_at is null")
    .run(now.toISOString(), reason, taskId).changes;
}

export function revokeTaskGrant(db: AppDatabase, userId: string, taskId: string, grantId: string | undefined, now: Date): number | undefined {
  const owned = db.$client.prepare(`select 1 as n from tasks t join bots b on b.id=t.bot_id
    where t.id=? and b.user_id=? and b.deleted_at is null`).get(taskId, userId) as { n: number } | undefined;
  if (!owned) return undefined;
  const reason = "user_revoked";
  if (!grantId) {
    const changes = revokeTaskGrants(db, taskId, reason, now);
    auditRepository(db).write(adminScope(userId), AUDIT_ACTIONS.approvalGrantRevoked, taskId, { taskId, reason, count: changes });
    return changes;
  }
  const changes = db.$client.prepare(`update task_approval_grants set revoked_at=?, revoke_reason=?
    where id=? and task_id=? and user_id=? and revoked_at is null`).run(now.toISOString(), reason, grantId, taskId, userId).changes;
  if (changes) auditRepository(db).write(adminScope(userId), AUDIT_ACTIONS.approvalGrantRevoked, grantId, { taskId, grantId, reason });
  return changes;
}

function parseScope(json: string): GrantScope | undefined {
  try {
    const value = JSON.parse(json) as GrantScope;
    if (!value || typeof value !== "object" || typeof value.kind !== "string") return undefined;
    return value;
  } catch {
    return undefined;
  }
}


