import type { AppDatabase } from "../db/index.js";
import { ulid } from "../id.js";
import { M2_EVENTS } from "../m2/events.js";
import { emitOps, opsMinutes } from "../ops/rollup.js";
import { resolveTaskTokenBudget } from "../task-budget.js";

export const GOAL_STATUSES = ["draft", "active", "paused", "completed", "archived"] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

export const PROPOSAL_STATUSES = ["pending", "approved", "redirected", "rejected", "auto_executed", "expired"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export const PROPOSAL_TRIGGERS = ["stalled", "deadline", "new_activity", "opportunity", "manual"] as const;
export type ProposalTrigger = (typeof PROPOSAL_TRIGGERS)[number];

export const POLICY_MODES = ["auto", "ask", "never"] as const;
export type PolicyMode = (typeof POLICY_MODES)[number];

export const INSPECTION_SOURCES = ["manual", "schedule", "idle"] as const;
export type InspectionSource = (typeof INSPECTION_SOURCES)[number];

export class GoalError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
    this.name = "GoalError";
  }
}

export interface GoalRecord {
  id: string;
  userId: string;
  botId: string;
  title: string;
  description: string;
  status: GoalStatus;
  proactiveEnabled: boolean;
  dueAt: string | null;
  lastProgressSummary: string;
  lastProgressAt: string | null;
  nextCandidatesJson: string;
  sourceTaskId: string | null;
  lastInspectedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GoalProposalRecord {
  id: string;
  userId: string;
  botId: string;
  goalId: string;
  goalTitle: string;
  inspectionId: string | null;
  triggerKind: ProposalTrigger;
  headline: string;
  whyNow: string;
  prepSummary: string;
  actionPrompt: string;
  topicFingerprint: string;
  status: ProposalStatus;
  userDirection: string | null;
  executeTaskId: string | null;
  decidedAt: string | null;
  createdAt: string;
}

export interface GoalInspectionRecord {
  id: string;
  userId: string;
  botId: string;
  triggerSource: InspectionSource;
  taskId: string | null;
  state: "skipped" | "running" | "proposed" | "noop" | "failed" | "budget_stopped";
  skipReason: string | null;
  proposalId: string | null;
  startedAt: string;
  endedAt: string | null;
  tokensUsed?: number;
  taskState?: string | null;
}

export interface GoalPolicyRecord {
  id: string;
  userId: string;
  botId: string;
  goalId: string | null;
  mode: PolicyMode;
  scopeLabel: string;
  matchJson: string;
  revokedAt: string | null;
  createdAt: string;
}

export interface GoalSettingsRecord {
  botId: string;
  userId: string;
  proactiveGoalsEnabled: boolean;
  dailyInspectionLimit: number;
  minIntervalMinutes: number;
  quietMinutes: number;
  inspectTokenBudget: number;
  dailyProposalLimit: number;
  dndStart: string;
  dndEnd: string;
  timezone: string;
  stallHours: number;
  dueSoonHours: number;
  updatedAt: string;
}

export interface GoalSettingsPatch {
  proactiveGoalsEnabled?: boolean;
  dailyInspectionLimit?: number;
  minIntervalMinutes?: number;
  quietMinutes?: number;
  inspectTokenBudget?: number;
  dailyProposalLimit?: number;
  dndStart?: string;
  dndEnd?: string;
  timezone?: string;
  stallHours?: number;
  dueSoonHours?: number;
}

export const DEFAULT_GOAL_SETTINGS: Omit<GoalSettingsRecord, "botId" | "userId" | "updatedAt"> = {
  proactiveGoalsEnabled: false,
  dailyInspectionLimit: 12,
  minIntervalMinutes: 60,
  quietMinutes: 120,
  inspectTokenBudget: 12000,
  dailyProposalLimit: 3,
  dndStart: "",
  dndEnd: "",
  timezone: "UTC",
  stallHours: 72,
  dueSoonHours: 72,
};

export interface InspectionWork {
  userId: string;
  botId: string;
  triggerSource: "schedule" | "idle";
  triggerKind: ProposalTrigger;
  goals: GoalRecord[];
  reasons: Record<string, ProposalTrigger[]>;
}

export interface ProposalSubmission {
  goalId: string;
  triggerKind: ProposalTrigger;
  headline: string;
  whyNow: string;
  prepSummary: string;
  actionPrompt: string;
  topicFingerprint?: string;
}

export type ProposalSubmitResult =
  | { ok: true; proposal: GoalProposalRecord; auto: boolean; policyMode: PolicyMode }
  | { ok: false; reason: "not_found" | "goal_inactive" | "policy_never" | "duplicate" | "rejected_duplicate" | "daily_limit" | "dnd" | "invalid"; message: string };

// ---------- clock / timezone helpers ----------

function zoneParts(date: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const pick = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? "NaN");
  const hour = pick("hour");
  return { year: pick("year"), month: pick("month"), day: pick("day"), hour: hour === 24 ? 0 : hour, minute: pick("minute"), second: pick("second") };
}

export function isValidTimezone(value: string): boolean {
  if (value.length === 0 || value.length > 80) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export function parseHm(value: string): number | undefined {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return undefined;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function zonedDayRange(now: Date, timeZone: string): { start: string; end: string } {
  const zone = isValidTimezone(timeZone) ? timeZone : "UTC";
  const parts = zoneParts(now, zone);
  const guess = Date.UTC(parts.year, parts.month - 1, parts.day);
  const offsetAt = (ms: number) => {
    const instant = new Date(Math.floor(ms / 1000) * 1000);
    const local = zoneParts(instant, zone);
    return Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second) - instant.getTime();
  };
  const start = guess - offsetAt(guess);
  const nextGuess = Date.UTC(parts.year, parts.month - 1, parts.day + 1);
  const end = nextGuess - offsetAt(nextGuess);
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}

export function isInDndWindow(start: string, end: string, now: Date, timeZone: string): boolean {
  if (!start || !end) return false;
  const from = parseHm(start);
  const to = parseHm(end);
  if (from === undefined || to === undefined || from === to) return false;
  const zone = isValidTimezone(timeZone) ? timeZone : "UTC";
  const local = zoneParts(now, zone);
  const minutes = local.hour * 60 + local.minute;
  if (from < to) return minutes >= from && minutes < to;
  return minutes >= from || minutes < to;
}

// ---------- topic normalization ----------

export function normalizeTopicText(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function bigrams(value: string): Set<string> {
  const chars = [...value];
  const grams = new Set<string>();
  if (chars.length < 2) return grams;
  for (let index = 0; index < chars.length - 1; index += 1) grams.add(`${chars[index]}${chars[index + 1]}`);
  return grams;
}

export function similarTopic(left: string, right: string): boolean {
  const a = normalizeTopicText(left);
  const b = normalizeTopicText(right);
  if (!a || !b) return false;
  if (a === b) return true;
  if (Math.min(a.length, b.length) >= 2 && (a.includes(b) || b.includes(a))) return true;
  const ga = bigrams(a);
  const gb = bigrams(b);
  if (ga.size === 0 || gb.size === 0) return false;
  let overlap = 0;
  for (const gram of ga) if (gb.has(gram)) overlap += 1;
  const union = ga.size + gb.size - overlap;
  return union > 0 && overlap / union >= 0.75;
}

export function topicFingerprintOf(text: string): string {
  const normalized = normalizeTopicText(text);
  if (normalized.length === 0) return "untitled";
  return [...normalized].slice(0, 120).join("");
}

// ---------- row mapping ----------

interface GoalRow {
  id: string; userId: string; botId: string; title: string; description: string; status: string;
  proactiveEnabled: number; dueAt: string | null; lastProgressSummary: string; lastProgressAt: string | null;
  nextCandidatesJson: string; sourceTaskId: string | null; lastInspectedAt: string | null; createdAt: string; updatedAt: string;
}

function goalFrom(row: GoalRow): GoalRecord {
  return {
    ...row,
    status: row.status as GoalStatus,
    proactiveEnabled: Boolean(row.proactiveEnabled),
  };
}

const GOAL_SELECT = `select id, user_id as userId, bot_id as botId, title, description, status,
  proactive_enabled as proactiveEnabled, due_at as dueAt, last_progress_summary as lastProgressSummary,
  last_progress_at as lastProgressAt, next_candidates_json as nextCandidatesJson,
  source_task_id as sourceTaskId, last_inspected_at as lastInspectedAt, created_at as createdAt, updated_at as updatedAt
  from goals`;

interface ProposalRow {
  id: string; userId: string; botId: string; goalId: string; goalTitle: string; inspectionId: string | null;
  triggerKind: string; headline: string; whyNow: string; prepSummary: string; actionPrompt: string;
  topicFingerprint: string; status: string; userDirection: string | null; executeTaskId: string | null;
  decidedAt: string | null; createdAt: string;
}

function proposalFrom(row: ProposalRow): GoalProposalRecord {
  return {
    ...row,
    triggerKind: row.triggerKind as ProposalTrigger,
    status: row.status as ProposalStatus,
  };
}

const PROPOSAL_SELECT = `select p.id, p.user_id as userId, p.bot_id as botId, p.goal_id as goalId, g.title as goalTitle,
  p.inspection_id as inspectionId, p.trigger_kind as triggerKind, p.headline, p.why_now as whyNow,
  p.prep_summary as prepSummary, p.action_prompt as actionPrompt, p.topic_fingerprint as topicFingerprint,
  p.status, p.user_direction as userDirection, p.execute_task_id as executeTaskId, p.decided_at as decidedAt,
  p.created_at as createdAt
  from goal_proposals p join goals g on g.id = p.goal_id`;

function policyFrom(row: GoalPolicyRecord): GoalPolicyRecord {
  return { ...row, mode: row.mode as PolicyMode };
}

function settingsFrom(row: GoalSettingsRecord): GoalSettingsRecord {
  return { ...row, proactiveGoalsEnabled: Boolean(row.proactiveGoalsEnabled) };
}

function parseTopics(matchJson: string): string[] {
  try {
    const parsed = JSON.parse(matchJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const topics = (parsed as { topics?: unknown }).topics;
    if (!Array.isArray(topics)) return [];
    return topics.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
  } catch {
    return [];
  }
}

function lastAssistantText(db: AppDatabase, taskId: string): string {
  const rows = db.$client
    .prepare("select content_json as contentJson from messages where task_id=? and role='assistant' order by created_at desc, id desc limit 10")
    .all(taskId) as Array<{ contentJson: string }>;
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.contentJson) as { text?: unknown };
      if (typeof parsed.text === "string" && parsed.text.trim().length > 0) return parsed.text.trim();
    } catch {
      continue;
    }
  }
  return "";
}

function clip(text: string, max = 500): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1)}…`;
}

function parseUsageTokens(usageJson: string | null | undefined): number {
  if (!usageJson) return 0;
  try {
    const parsed = JSON.parse(usageJson) as { totalTokens?: unknown };
    return typeof parsed.totalTokens === "number" && Number.isFinite(parsed.totalTokens) ? parsed.totalTokens : 0;
  } catch {
    return 0;
  }
}

function parseIso(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function validateDueAt(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new GoalError("截止时间格式无效");
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new GoalError("截止时间格式无效");
  return new Date(ms).toISOString();
}

function validateTitle(value: unknown): string {
  if (typeof value !== "string") throw new GoalError("需要目标标题");
  const title = value.trim();
  if (title.length === 0 || title.length > 200) throw new GoalError("目标标题需为 1 到 200 个字符");
  return title;
}

function validateDescription(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new GoalError("目标说明格式无效");
  if (value.length > 4000) throw new GoalError("目标说明不能超过 4000 个字符");
  return value;
}

export function minNonZeroBudget(left: number, right: number): number {
  const a = left > 0 ? left : 0;
  const b = right > 0 ? right : 0;
  if (a === 0) return b;
  if (b === 0) return a;
  return Math.min(a, b);
}

export interface GoalServiceApi {
  getSettings(userId: string, botId: string): GoalSettingsRecord | undefined;
  saveSettings(userId: string, botId: string, patch: GoalSettingsPatch, now?: Date): GoalSettingsRecord;
  listGoals(userId: string, botId?: string, now?: Date): GoalRecord[] | undefined;
  getGoal(userId: string, id: string): GoalRecord | undefined;
  createGoal(userId: string, botId: string, input: { title?: unknown; description?: unknown; dueAt?: unknown; proactiveEnabled?: unknown }, now?: Date): GoalRecord;
  proposeGoalFromBot(userId: string, botId: string, taskId: string, input: { title?: unknown; description?: unknown; dueAt?: unknown }, now?: Date): GoalRecord;
  updateGoal(
    userId: string,
    id: string,
    patch: { title?: unknown; description?: unknown; dueAt?: unknown; status?: unknown; proactiveEnabled?: unknown; lastProgressSummary?: unknown; nextCandidatesJson?: unknown },
    now?: Date,
  ): GoalRecord;
  confirmGoal(userId: string, id: string, now?: Date): GoalRecord;
  deleteGoal(userId: string, id: string): boolean;
  listPolicies(userId: string, botId: string, includeRevoked?: boolean): GoalPolicyRecord[] | undefined;
  createPolicy(
    userId: string,
    botId: string,
    input: { goalId?: unknown; mode?: unknown; scopeLabel?: unknown; matchJson?: unknown; topics?: unknown },
    now?: Date,
  ): GoalPolicyRecord;
  revokePolicy(userId: string, id: string, now?: Date): boolean;
  evaluatePolicy(input: { userId: string; botId: string; goalId: string; text: string; fingerprint: string }): { mode: PolicyMode; policyId?: string; label?: string };
  listProposals(userId: string, filter?: { botId?: string; goalId?: string; limit?: number }): GoalProposalRecord[];
  getProposal(userId: string, id: string): GoalProposalRecord | undefined;
  submitProposal(input: {
    userId: string;
    botId: string;
    taskId: string;
    inspectionId: string;
    submission: ProposalSubmission;
    now?: Date;
  }): ProposalSubmitResult;
  updateInspection(id: string, patch: { state?: GoalInspectionRecord["state"]; skipReason?: string | null; proposalId?: string | null; endedAt?: string | null }): void;
  finishInspection(input: { userId: string; inspectionId: string; taskId: string; state: "noop" | "failed"; skipReason?: string | null; now?: Date }): boolean;
  createInspection(userId: string, botId: string, triggerSource: InspectionSource, now?: Date): GoalInspectionRecord;
  attachInspectionTask(inspectionId: string, taskId: string): void;
  touchGoalsInspected(userId: string, goalIds: string[], now?: Date): void;
  finalizeInspectionForTask(taskId: string, terminal: { taskState: string; error: string | null; endedAt: string; usageJson?: string | null }): void;
  applyExecutionResult(taskId: string, terminal: { taskState: string; error: string | null; endedAt: string; usageJson?: string | null }): void;
  claimProposal(
    userId: string,
    id: string,
    decision: "approve" | "reject",
    direction?: string,
    now?: Date,
  ): { kind: "ok"; proposal: GoalProposalRecord; status: ProposalStatus } | { kind: "idempotent"; proposal: GoalProposalRecord } | { kind: "conflict"; proposal: GoalProposalRecord } | { kind: "not_found" };
  attachExecuteTask(userId: string, proposalId: string, taskId: string): void;
  revertProposalDecision(userId: string, proposalId: string): void;
  markAutoExecutedFailedToPending(userId: string, proposalId: string): void;
  listInspections(userId: string, botId?: string, limit?: number): GoalInspectionRecord[];
  manualInspectGoals(userId: string, botId: string): GoalRecord[];
  findDueWork(now: Date): InspectionWork[];
  inspectionBudget(userId: string, botId: string, envTaskTokenBudget: number): number;
  rejectedTopics(goalId: string, limit?: number): string[];
  policySummaryForPrompt(userId: string, botId: string, goalId: string): Array<{ mode: PolicyMode; label: string; topics: string[] }>;
  readProposalExecution(taskId: string | null): { state: string; resultSummary: string; error: string | null } | undefined;
  ownsBot(userId: string, botId: string): boolean;
  botBusy(botId: string): boolean;
}

export function goalService(db: AppDatabase): GoalServiceApi {
  const sql = db.$client;

  function ownsBot(userId: string, botId: string): boolean {
    return Boolean(sql.prepare("select 1 as n from bots where id=? and user_id=? and deleted_at is null").get(botId, userId));
  }

  function botBusy(botId: string): boolean {
    return Boolean(
      sql.prepare("select 1 as n from tasks where bot_id=? and state in ('waiting_approval','waiting_input','waiting_takeover','running','queued') limit 1").get(botId),
    );
  }

  function getSettings(userId: string, botId: string): GoalSettingsRecord | undefined {
    if (!ownsBot(userId, botId)) return undefined;
    const row = sql
      .prepare(
        `select bot_id as botId, user_id as userId, proactive_goals_enabled as proactiveGoalsEnabled,
         daily_inspection_limit as dailyInspectionLimit, min_interval_minutes as minIntervalMinutes,
         quiet_minutes as quietMinutes, inspect_token_budget as inspectTokenBudget,
         daily_proposal_limit as dailyProposalLimit, dnd_start as dndStart, dnd_end as dndEnd,
         timezone, stall_hours as stallHours, due_soon_hours as dueSoonHours, updated_at as updatedAt
         from goal_settings where bot_id=? and user_id=?`,
      )
      .get(botId, userId) as GoalSettingsRecord | undefined;
    if (row) return settingsFrom(row);
    return { ...DEFAULT_GOAL_SETTINGS, botId, userId, updatedAt: new Date(0).toISOString() };
  }

  function saveSettings(userId: string, botId: string, patch: GoalSettingsPatch, now = new Date()): GoalSettingsRecord {
    const current = getSettings(userId, botId);
    if (!current) throw new GoalError("找不到 bot", 404);
    const merged: GoalSettingsRecord = { ...current };
    if (patch.proactiveGoalsEnabled !== undefined) {
      if (typeof patch.proactiveGoalsEnabled !== "boolean") throw new GoalError("开关必须是布尔值");
      merged.proactiveGoalsEnabled = patch.proactiveGoalsEnabled;
    }
    const intField = (key: keyof GoalSettingsPatch, min: number, max: number, label: string) => {
      const value = patch[key];
      if (value === undefined) return;
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        throw new GoalError(`${label}需为 ${min} 到 ${max} 的整数`);
      }
      (merged as unknown as Record<string, unknown>)[key] = value;
    };
    intField("dailyInspectionLimit", 1, 100, "每日巡检上限");
    intField("minIntervalMinutes", 0, 1440, "最小巡检间隔");
    intField("quietMinutes", 0, 10080, "静默阈值");
    intField("inspectTokenBudget", 0, 10_000_000, "巡检 token 预算");
    intField("dailyProposalLimit", 0, 50, "每日主动提案上限");
    intField("stallHours", 1, 8760, "停滞阈值");
    intField("dueSoonHours", 1, 8760, "临近节点窗口");
    if (patch.dndStart !== undefined) {
      if (typeof patch.dndStart !== "string") throw new GoalError("免打扰开始时间格式无效");
      const value = patch.dndStart.trim();
      if (value !== "" && parseHm(value) === undefined) throw new GoalError("免打扰开始时间格式应为 HH:mm");
      merged.dndStart = value;
    }
    if (patch.dndEnd !== undefined) {
      if (typeof patch.dndEnd !== "string") throw new GoalError("免打扰结束时间格式无效");
      const value = patch.dndEnd.trim();
      if (value !== "" && parseHm(value) === undefined) throw new GoalError("免打扰结束时间格式应为 HH:mm");
      merged.dndEnd = value;
    }
    if ((merged.dndStart === "") !== (merged.dndEnd === "")) throw new GoalError("免打扰起止时间需要同时填写");
    if (patch.timezone !== undefined) {
      if (typeof patch.timezone !== "string" || !isValidTimezone(patch.timezone.trim())) throw new GoalError("时区无效");
      merged.timezone = patch.timezone.trim();
    }
    const nowIso = now.toISOString();
    sql
      .prepare(
        `insert into goal_settings (bot_id, user_id, proactive_goals_enabled, daily_inspection_limit,
           min_interval_minutes, quiet_minutes, inspect_token_budget, daily_proposal_limit,
           dnd_start, dnd_end, timezone, stall_hours, due_soon_hours, created_at, updated_at)
         values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         on conflict(bot_id) do update set
           user_id=excluded.user_id,
           proactive_goals_enabled=excluded.proactive_goals_enabled,
           daily_inspection_limit=excluded.daily_inspection_limit,
           min_interval_minutes=excluded.min_interval_minutes,
           quiet_minutes=excluded.quiet_minutes,
           inspect_token_budget=excluded.inspect_token_budget,
           daily_proposal_limit=excluded.daily_proposal_limit,
           dnd_start=excluded.dnd_start,
           dnd_end=excluded.dnd_end,
           timezone=excluded.timezone,
           stall_hours=excluded.stall_hours,
           due_soon_hours=excluded.due_soon_hours,
           updated_at=excluded.updated_at`,
      )
      .run(
        botId,
        userId,
        merged.proactiveGoalsEnabled ? 1 : 0,
        merged.dailyInspectionLimit,
        merged.minIntervalMinutes,
        merged.quietMinutes,
        merged.inspectTokenBudget,
        merged.dailyProposalLimit,
        merged.dndStart,
        merged.dndEnd,
        merged.timezone,
        merged.stallHours,
        merged.dueSoonHours,
        nowIso,
        nowIso,
      );
    return { ...merged, updatedAt: nowIso };
  }

  function listGoals(userId: string, botId?: string, now = new Date()): GoalRecord[] | undefined {
    if (botId && !ownsBot(userId, botId)) return undefined;
    const rows = (botId
      ? sql.prepare(`${GOAL_SELECT} where user_id=? and bot_id=? order by case status when 'draft' then 0 when 'active' then 1 when 'paused' then 2 when 'completed' then 3 else 4 end, updated_at desc, id desc`).all(userId, botId)
      : sql.prepare(`${GOAL_SELECT} where user_id=? order by case status when 'draft' then 0 when 'active' then 1 when 'paused' then 2 when 'completed' then 3 else 4 end, updated_at desc, id desc`).all(userId)) as GoalRow[];
    void now;
    return rows.map(goalFrom);
  }

  function getGoal(userId: string, id: string): GoalRecord | undefined {
    const row = sql.prepare(`${GOAL_SELECT} where user_id=? and id=?`).get(userId, id) as GoalRow | undefined;
    return row ? goalFrom(row) : undefined;
  }

  function createGoal(userId: string, botId: string, input: { title?: unknown; description?: unknown; dueAt?: unknown; proactiveEnabled?: unknown }, now = new Date()): GoalRecord {
    if (!ownsBot(userId, botId)) throw new GoalError("找不到 bot", 404);
    const title = validateTitle(input.title);
    const description = validateDescription(input.description);
    const dueAt = validateDueAt(input.dueAt);
    const proactiveEnabled = input.proactiveEnabled === undefined ? true : input.proactiveEnabled === true;
    if (input.proactiveEnabled !== undefined && typeof input.proactiveEnabled !== "boolean") throw new GoalError("主动推动开关必须是布尔值");
    const count = sql.prepare("select count(*) as n from goals where user_id=? and bot_id=? and status in ('draft','active','paused')").get(userId, botId) as { n: number };
    if (Number(count.n) >= 50) throw new GoalError("目标数量已达到上限", 409);
    const id = ulid();
    const nowIso = now.toISOString();
    sql
      .prepare(
        `insert into goals (id,user_id,bot_id,title,description,status,proactive_enabled,due_at,last_progress_summary,last_progress_at,next_candidates_json,source_task_id,last_inspected_at,created_at,updated_at)
         values (?,?,?,?,?,'active',?,?,'',null,'[]',null,null,?,?)`,
      )
      .run(id, userId, botId, title, description, proactiveEnabled ? 1 : 0, dueAt, nowIso, nowIso);
    return getGoal(userId, id)!;
  }

  function proposeGoalFromBot(userId: string, botId: string, taskId: string, input: { title?: unknown; description?: unknown; dueAt?: unknown }, now = new Date()): GoalRecord {
    if (!ownsBot(userId, botId)) throw new GoalError("找不到 bot", 404);
    const title = validateTitle(input.title);
    const description = validateDescription(input.description);
    const dueAt = validateDueAt(input.dueAt);
    const count = sql.prepare("select count(*) as n from goals where user_id=? and bot_id=? and status in ('draft','active','paused')").get(userId, botId) as { n: number };
    if (Number(count.n) >= 50) throw new GoalError("目标数量已达到上限", 409);
    const existing = sql
      .prepare("select id from goals where user_id=? and bot_id=? and status='draft' and lower(title)=lower(?) limit 1")
      .get(userId, botId, title) as { id: string } | undefined;
    if (existing) return getGoal(userId, existing.id)!;
    const id = ulid();
    const nowIso = now.toISOString();
    sql
      .prepare(
        `insert into goals (id,user_id,bot_id,title,description,status,proactive_enabled,due_at,last_progress_summary,last_progress_at,next_candidates_json,source_task_id,last_inspected_at,created_at,updated_at)
         values (?,?,?,?,?,'draft',0,?,'',null,'[]',?,null,?,?)`,
      )
      .run(id, userId, botId, title, description, dueAt, taskId, nowIso, nowIso);
    return getGoal(userId, id)!;
  }

  function updateGoal(
    userId: string,
    id: string,
    patch: { title?: unknown; description?: unknown; dueAt?: unknown; status?: unknown; proactiveEnabled?: unknown; lastProgressSummary?: unknown; nextCandidatesJson?: unknown },
    now = new Date(),
  ): GoalRecord {
    const current = getGoal(userId, id);
    if (!current) throw new GoalError("找不到目标", 404);
    const sets: string[] = [];
    const args: Array<string | number | null> = [];
    if (patch.title !== undefined) {
      sets.push("title=?");
      args.push(validateTitle(patch.title));
    }
    if (patch.description !== undefined) {
      sets.push("description=?");
      args.push(validateDescription(patch.description));
    }
    if (patch.dueAt !== undefined) {
      sets.push("due_at=?");
      args.push(validateDueAt(patch.dueAt));
    }
    if (patch.status !== undefined) {
      if (typeof patch.status !== "string" || !GOAL_STATUSES.includes(patch.status as GoalStatus)) throw new GoalError("无效的目标状态");
      if (patch.status === "active" && current.status === "draft" && current.proactiveEnabled !== true) {
        // 用户主动激活目标时同时打开主动推动，等价于确认。
        sets.push("proactive_enabled=?");
        args.push(1);
      }
      sets.push("status=?");
      args.push(patch.status);
    }
    if (patch.proactiveEnabled !== undefined) {
      if (typeof patch.proactiveEnabled !== "boolean") throw new GoalError("主动推动开关必须是布尔值");
      sets.push("proactive_enabled=?");
      args.push(patch.proactiveEnabled ? 1 : 0);
    }
    if (patch.lastProgressSummary !== undefined) {
      if (typeof patch.lastProgressSummary !== "string") throw new GoalError("进展摘要格式无效");
      sets.push("last_progress_summary=?");
      args.push(clip(patch.lastProgressSummary, 2000));
    }
    if (patch.nextCandidatesJson !== undefined) {
      if (typeof patch.nextCandidatesJson !== "string") throw new GoalError("下一步候选格式无效");
      sets.push("next_candidates_json=?");
      args.push(patch.nextCandidatesJson);
    }
    if (sets.length === 0) return current;
    sets.push("updated_at=?");
    args.push(now.toISOString());
    args.push(userId, id);
    sql.prepare(`update goals set ${sets.join(", ")} where user_id=? and id=?`).run(...args);
    return getGoal(userId, id)!;
  }

  function confirmGoal(userId: string, id: string, now = new Date()): GoalRecord {
    const current = getGoal(userId, id);
    if (!current) throw new GoalError("找不到目标", 404);
    if (current.status !== "draft") throw new GoalError("只有待确认的目标可以确认", 409);
    sql.prepare("update goals set status='active', proactive_enabled=1, updated_at=? where user_id=? and id=?").run(now.toISOString(), userId, id);
    return getGoal(userId, id)!;
  }

  function deleteGoal(userId: string, id: string): boolean {
    const current = getGoal(userId, id);
    if (!current) return false;
    const tx = sql.transaction(() => {
      sql.prepare("delete from goal_policies where user_id=? and goal_id=?").run(userId, id);
      sql.prepare("delete from goals where user_id=? and id=?").run(userId, id);
    });
    tx();
    return true;
  }

  function listPolicies(userId: string, botId: string, includeRevoked = false): GoalPolicyRecord[] | undefined {
    if (!ownsBot(userId, botId)) return undefined;
    const rows = sql
      .prepare(
        `select id, user_id as userId, bot_id as botId, goal_id as goalId, mode, scope_label as scopeLabel,
         match_json as matchJson, revoked_at as revokedAt, created_at as createdAt
         from goal_policies where user_id=? and bot_id=? ${includeRevoked ? "" : "and revoked_at is null"} order by created_at desc, id desc`,
      )
      .all(userId, botId) as GoalPolicyRecord[];
    return rows.map(policyFrom);
  }

  function createPolicy(
    userId: string,
    botId: string,
    input: { goalId?: unknown; mode?: unknown; scopeLabel?: unknown; matchJson?: unknown; topics?: unknown },
    now = new Date(),
  ): GoalPolicyRecord {
    if (!ownsBot(userId, botId)) throw new GoalError("找不到 bot", 404);
    if (typeof input.mode !== "string" || !POLICY_MODES.includes(input.mode as PolicyMode)) throw new GoalError("规则类型只能是 auto、ask 或 never");
    let goalId: string | null = null;
    if (input.goalId !== undefined && input.goalId !== null && input.goalId !== "") {
      if (typeof input.goalId !== "string") throw new GoalError("目标无效");
      const goal = getGoal(userId, input.goalId);
      if (!goal || goal.botId !== botId) throw new GoalError("找不到目标", 404);
      goalId = input.goalId;
    }
    let topics: string[] = [];
    if (Array.isArray(input.topics)) {
      topics = input.topics.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter((item) => item.length > 0);
    } else if (input.matchJson !== undefined) {
      if (typeof input.matchJson === "string") {
        topics = parseTopics(input.matchJson);
      } else if (input.matchJson && typeof input.matchJson === "object" && !Array.isArray(input.matchJson)) {
        const raw = (input.matchJson as { topics?: unknown }).topics;
        if (Array.isArray(raw)) topics = raw.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter((item) => item.length > 0);
      }
    }
    if (topics.length > 20 || topics.some((topic) => topic.length > 100)) throw new GoalError("话题关键词过多或过长");
    const scopeLabel = typeof input.scopeLabel === "string" && input.scopeLabel.trim().length > 0
      ? input.scopeLabel.trim().slice(0, 200)
      : topics.length > 0 ? topics.join("、") : input.mode === "auto" ? "全部话题可直接执行" : input.mode === "ask" ? "全部话题先询问" : "全部话题永不主动提";
    const id = ulid();
    const nowIso = now.toISOString();
    sql
      .prepare("insert into goal_policies (id,user_id,bot_id,goal_id,mode,scope_label,match_json,revoked_at,created_at) values (?,?,?,?,?,?,?,null,?)")
      .run(id, userId, botId, goalId, input.mode, scopeLabel, JSON.stringify({ topics }), nowIso);
    const row = sql
      .prepare(
        `select id, user_id as userId, bot_id as botId, goal_id as goalId, mode, scope_label as scopeLabel,
         match_json as matchJson, revoked_at as revokedAt, created_at as createdAt from goal_policies where id=?`,
      )
      .get(id) as GoalPolicyRecord;
    return policyFrom(row);
  }

  function revokePolicy(userId: string, id: string, now = new Date()): boolean {
    const row = sql.prepare("select id from goal_policies where id=? and user_id=?").get(id, userId);
    if (!row) return false;
    sql.prepare("update goal_policies set revoked_at=? where id=? and user_id=? and revoked_at is null").run(now.toISOString(), id, userId);
    return true;
  }

  function evaluatePolicy(input: { userId: string; botId: string; goalId: string; text: string; fingerprint: string }): { mode: PolicyMode; policyId?: string; label?: string } {
    const rows = listPolicies(input.userId, input.botId) ?? [];
    const haystack = normalizeTopicText(`${input.text} ${input.fingerprint}`);
    const matched = rows.filter((row) => {
      if (row.goalId && row.goalId !== input.goalId) return false;
      const topics = parseTopics(row.matchJson);
      if (topics.length === 0) return true;
      return topics.some((topic) => {
        const needle = normalizeTopicText(topic);
        return needle.length > 0 && (haystack.includes(needle) || similarTopic(topic, input.fingerprint));
      });
    });
    for (const mode of ["never", "ask", "auto"] as const) {
      const hit = matched.find((row) => row.mode === mode);
      if (hit) return { mode, policyId: hit.id, label: hit.scopeLabel };
    }
    return { mode: "ask" };
  }

  function listProposals(userId: string, filter: { botId?: string; goalId?: string; limit?: number } = {}): GoalProposalRecord[] {
    const clauses = ["p.user_id=?"];
    const args: Array<string | number> = [userId];
    if (filter.botId) {
      clauses.push("p.bot_id=?");
      args.push(filter.botId);
    }
    if (filter.goalId) {
      clauses.push("p.goal_id=?");
      args.push(filter.goalId);
    }
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 200));
    args.push(limit);
    const rows = sql
      .prepare(`${PROPOSAL_SELECT} where ${clauses.join(" and ")} order by p.created_at desc, p.id desc limit ?`)
      .all(...args) as ProposalRow[];
    return rows.map(proposalFrom);
  }

  function getProposal(userId: string, id: string): GoalProposalRecord | undefined {
    const row = sql.prepare(`${PROPOSAL_SELECT} where p.user_id=? and p.id=?`).get(userId, id) as ProposalRow | undefined;
    return row ? proposalFrom(row) : undefined;
  }

  function dailyProposalCount(userId: string, botId: string, settings: GoalSettingsRecord, now: Date): number {
    const range = zonedDayRange(now, settings.timezone);
    const row = sql
      .prepare(
        `select count(*) as n from goal_proposals
         where user_id=? and bot_id=? and status != 'expired' and created_at>=? and created_at<?`,
      )
      .get(userId, botId, range.start, range.end) as { n: number };
    return Number(row.n);
  }

  function submitProposal(input: {
    userId: string;
    botId: string;
    taskId: string;
    inspectionId: string;
    submission: ProposalSubmission;
    now?: Date;
  }): ProposalSubmitResult {
    const now = input.now ?? new Date();
    const inspection = sql
      .prepare("select id, trigger_source as triggerSource, task_id as taskId, state from goal_inspections where id=? and user_id=? and bot_id=?")
      .get(input.inspectionId, input.userId, input.botId) as { id: string; triggerSource: InspectionSource; taskId: string | null; state: string } | undefined;
    if (!inspection || inspection.taskId !== input.taskId || (inspection.state !== "running" && inspection.state !== "proposed")) {
      return { ok: false, reason: "not_found", message: "找不到进行中的巡检" };
    }
    const sub = input.submission;
    if (typeof sub.goalId !== "string" || typeof sub.headline !== "string" || typeof sub.whyNow !== "string" || typeof sub.prepSummary !== "string" || typeof sub.actionPrompt !== "string") {
      return { ok: false, reason: "invalid", message: "提案字段不完整" };
    }
    if (!PROPOSAL_TRIGGERS.includes(sub.triggerKind)) return { ok: false, reason: "invalid", message: "无效的触发类型" };
    const headline = sub.headline.trim();
    const whyNow = sub.whyNow.trim();
    const prepSummary = sub.prepSummary.trim();
    const actionPrompt = sub.actionPrompt.trim();
    if (!headline || !whyNow || !prepSummary || !actionPrompt) return { ok: false, reason: "invalid", message: "提案需要推什么、为什么现在推、准备摘要和批准后动作" };
    if (headline.length > 300 || whyNow.length > 1000 || prepSummary.length > 8000 || actionPrompt.length > 8000) {
      return { ok: false, reason: "invalid", message: "提案内容过长" };
    }
    const goal = getGoal(input.userId, sub.goalId);
    if (!goal || goal.botId !== input.botId) return { ok: false, reason: "not_found", message: "找不到目标" };
    if (goal.status !== "active" || !goal.proactiveEnabled) return { ok: false, reason: "goal_inactive", message: "目标当前不参与主动推动" };
    const fingerprint = topicFingerprintOf(sub.topicFingerprint && sub.topicFingerprint.trim().length > 0 ? sub.topicFingerprint : headline);
    const policy = evaluatePolicy({
      userId: input.userId,
      botId: input.botId,
      goalId: goal.id,
      text: `${headline} ${whyNow} ${prepSummary} ${actionPrompt}`,
      fingerprint,
    });
    if (policy.mode === "never") return { ok: false, reason: "policy_never", message: "这个主题命中「永不主动提」规则，已抑制提案" };
    const settings = getSettings(input.userId, input.botId) ?? { ...DEFAULT_GOAL_SETTINGS, botId: input.botId, userId: input.userId, updatedAt: now.toISOString() };
    if (inspection.triggerSource !== "manual") {
      if (isInDndWindow(settings.dndStart, settings.dndEnd, now, settings.timezone)) {
        return { ok: false, reason: "dnd", message: "当前在免打扰时段，不推送新提案" };
      }
      if (dailyProposalCount(input.userId, input.botId, settings, now) >= settings.dailyProposalLimit) {
        return { ok: false, reason: "daily_limit", message: "今日主动提案已达上限" };
      }
    }
    const existing = sql
      .prepare("select id, status, topic_fingerprint as fingerprint from goal_proposals where user_id=? and goal_id=? and status in ('pending','approved','redirected','auto_executed','rejected')")
      .all(input.userId, goal.id) as Array<{ id: string; status: string; fingerprint: string }>;
    for (const row of existing) {
      if (row.status === "rejected" && similarTopic(row.fingerprint, fingerprint)) {
        return { ok: false, reason: "rejected_duplicate", message: "同类提案已被拒绝，不再重复推送" };
      }
      if (row.status === "pending" && (similarTopic(row.fingerprint, fingerprint))) {
        return { ok: false, reason: "duplicate", message: "这个目标已有同类待处理提案" };
      }
    }
    const id = ulid();
    const nowIso = now.toISOString();
    const auto = policy.mode === "auto";
    const status: ProposalStatus = auto ? "auto_executed" : "pending";
    sql
      .prepare(
        `insert into goal_proposals (id,user_id,bot_id,goal_id,inspection_id,trigger_kind,headline,why_now,prep_summary,action_prompt,topic_fingerprint,status,user_direction,execute_task_id,decided_at,created_at)
         values (?,?,?,?,?,?,?,?,?,?,?,?,null,null,?,?)`,
      )
      .run(id, input.userId, input.botId, goal.id, input.inspectionId, sub.triggerKind, headline, whyNow, prepSummary, actionPrompt, fingerprint, status, auto ? nowIso : null, nowIso);
    sql
      .prepare("update goal_inspections set state='proposed', proposal_id=coalesce(proposal_id, ?) where id=? and state in ('running','proposed')")
      .run(id, input.inspectionId);
    emitOps(db, opsMinutes, {
      id: ulid(),
      ts: nowIso,
      userId: input.userId,
      botId: input.botId,
      type: M2_EVENTS.goalProposed,
      attrs: { goalId: goal.id, proposalId: id, triggerKind: sub.triggerKind, policyMode: policy.mode, status },
    });
    return { ok: true, proposal: getProposal(input.userId, id)!, auto, policyMode: policy.mode };
  }

  function updateInspection(id: string, patch: { state?: GoalInspectionRecord["state"]; skipReason?: string | null; proposalId?: string | null; endedAt?: string | null }): void {
    const sets: string[] = [];
    const args: Array<string | null> = [];
    if (patch.state !== undefined) {
      sets.push("state=?");
      args.push(patch.state);
    }
    if (patch.skipReason !== undefined) {
      sets.push("skip_reason=?");
      args.push(patch.skipReason);
    }
    if (patch.proposalId !== undefined) {
      sets.push("proposal_id=?");
      args.push(patch.proposalId);
    }
    if (patch.endedAt !== undefined) {
      sets.push("ended_at=?");
      args.push(patch.endedAt);
    }
    if (sets.length === 0) return;
    args.push(id);
    sql.prepare(`update goal_inspections set ${sets.join(", ")} where id=?`).run(...args);
  }

  function finishInspection(input: { userId: string; inspectionId: string; taskId: string; state: "noop" | "failed"; skipReason?: string | null; now?: Date }): boolean {
    const now = input.now ?? new Date();
    const row = sql
      .prepare("select id from goal_inspections where id=? and user_id=? and task_id=? and state='running'")
      .get(input.inspectionId, input.userId, input.taskId) as { id: string } | undefined;
    if (!row) return false;
    updateInspection(input.inspectionId, {
      state: input.state,
      ...(input.skipReason !== undefined ? { skipReason: input.skipReason } : {}),
      endedAt: now.toISOString(),
    });
    return true;
  }

  function createInspection(userId: string, botId: string, triggerSource: InspectionSource, now = new Date()): GoalInspectionRecord {
    const id = ulid();
    const nowIso = now.toISOString();
    sql
      .prepare("insert into goal_inspections (id,user_id,bot_id,trigger_source,task_id,state,skip_reason,proposal_id,started_at,ended_at) values (?,?,?,?,null,'running',null,null,?,null)")
      .run(id, userId, botId, triggerSource, nowIso);
    return {
      id,
      userId,
      botId,
      triggerSource,
      taskId: null,
      state: "running",
      skipReason: null,
      proposalId: null,
      startedAt: nowIso,
      endedAt: null,
    };
  }

  function attachInspectionTask(inspectionId: string, taskId: string): void {
    sql.prepare("update goal_inspections set task_id=? where id=?").run(taskId, inspectionId);
  }

  function touchGoalsInspected(userId: string, goalIds: string[], now = new Date()): void {
    const nowIso = now.toISOString();
    const stmt = sql.prepare("update goals set last_inspected_at=? where user_id=? and id=?");
    for (const goalId of goalIds) stmt.run(nowIso, userId, goalId);
  }

  function finalizeInspectionForTask(
    taskId: string,
    terminal: { taskState: string; error: string | null; endedAt: string; usageJson?: string | null },
  ): void {
    const row = sql
      .prepare("select id, user_id as userId, bot_id as botId, trigger_source as triggerSource, state, ended_at as endedAt from goal_inspections where task_id=?")
      .get(taskId) as { id: string; userId: string; botId: string; triggerSource: InspectionSource; state: string; endedAt: string | null } | undefined;
    if (!row) return;
    let state = row.state;
    let skipReason: string | null | undefined;
    if (row.state === "running") {
      const failed = terminal.taskState !== "succeeded";
      const budget = failed && typeof terminal.error === "string" && terminal.error.includes("token 预算");
      state = failed ? (budget ? "budget_stopped" : "failed") : "noop";
      if (!failed) skipReason = "no_proposal";
      else if (budget) skipReason = "budget_exhausted";
      else skipReason = "task_failed";
    }
    if (!row.endedAt) updateInspection(row.id, { state: state as GoalInspectionRecord["state"], ...(skipReason !== undefined ? { skipReason } : {}), endedAt: terminal.endedAt });
    const tokensUsed = parseUsageTokens(terminal.usageJson);
    emitOps(db, opsMinutes, {
      id: ulid(),
      ts: terminal.endedAt,
      userId: row.userId,
      botId: row.botId,
      type: M2_EVENTS.goalInspected,
      attrs: { inspectionId: row.id, triggerSource: row.triggerSource, state, tokensUsed },
    });
  }

  function applyExecutionResult(taskId: string, terminal: { taskState: string; error: string | null; endedAt: string; usageJson?: string | null }): void {
    const row = sql
      .prepare(
        `select p.id as proposalId, p.goal_id as goalId, p.headline, p.user_id as userId, p.bot_id as botId
         from goal_proposals p where p.execute_task_id=? order by p.created_at desc limit 1`,
      )
      .get(taskId) as { proposalId: string; goalId: string; headline: string; userId: string; botId: string } | undefined;
    if (!row) return;
    const assistant = lastAssistantText(db, taskId);
    const failed = terminal.taskState !== "succeeded";
    let progress: string;
    if (!failed) progress = assistant ? clip(assistant) : `已执行：${row.headline}`;
    else if (terminal.taskState === "cancelled") progress = `已停止：${row.headline}`;
    else progress = `执行未完成：${clip(terminal.error ?? row.headline, 200)}`;
    sql
      .prepare("update goals set last_progress_summary=?, last_progress_at=?, updated_at=? where id=? and user_id=?")
      .run(progress, terminal.endedAt, terminal.endedAt, row.goalId, row.userId);
    const tokensUsed = parseUsageTokens(terminal.usageJson);
    emitOps(db, opsMinutes, {
      id: ulid(),
      ts: terminal.endedAt,
      userId: row.userId,
      botId: row.botId,
      type: M2_EVENTS.goalExecuted,
      attrs: { goalId: row.goalId, proposalId: row.proposalId, state: failed ? "failed" : "succeeded", tokensUsed },
    });
  }

  function claimProposal(
    userId: string,
    id: string,
    decision: "approve" | "reject",
    direction?: string,
    now = new Date(),
  ): { kind: "ok"; proposal: GoalProposalRecord; status: ProposalStatus } | { kind: "idempotent"; proposal: GoalProposalRecord } | { kind: "conflict"; proposal: GoalProposalRecord } | { kind: "not_found" } {
    const current = getProposal(userId, id);
    if (!current) return { kind: "not_found" };
    const nowIso = now.toISOString();
    if (decision === "reject") {
      if (current.status === "rejected") return { kind: "idempotent", proposal: current };
      if (current.status !== "pending") return { kind: "conflict", proposal: current };
      const changed = sql
        .prepare("update goal_proposals set status='rejected', decided_at=? where user_id=? and id=? and status='pending'")
        .run(nowIso, userId, id).changes;
      if (!changed) return { kind: "conflict", proposal: getProposal(userId, id)! };
      const proposal = getProposal(userId, id)!;
      emitDecision(proposal, "rejected", nowIso);
      return { kind: "ok", proposal, status: "rejected" };
    }
    const cleaned = typeof direction === "string" ? direction.trim() : "";
    if (cleaned.length > 4000) throw new GoalError("改方向说明不能超过 4000 个字符");
    if (current.status === "approved" || current.status === "redirected") return { kind: "idempotent", proposal: current };
    if (current.status !== "pending") return { kind: "conflict", proposal: current };
    const status = cleaned.length > 0 ? "redirected" : "approved";
    const changed = sql
      .prepare("update goal_proposals set status=?, user_direction=?, decided_at=? where user_id=? and id=? and status='pending'")
      .run(status, cleaned.length > 0 ? cleaned : null, nowIso, userId, id).changes;
    if (!changed) return { kind: "conflict", proposal: getProposal(userId, id)! };
    const proposal = getProposal(userId, id)!;
    emitDecision(proposal, status, nowIso);
    return { kind: "ok", proposal, status };
  }

  function emitDecision(proposal: GoalProposalRecord, decision: string, ts: string): void {
    emitOps(db, opsMinutes, {
      id: ulid(),
      ts,
      userId: proposal.userId,
      botId: proposal.botId,
      type: M2_EVENTS.goalProposalDecided,
      attrs: { goalId: proposal.goalId, proposalId: proposal.id, decision },
    });
  }

  function attachExecuteTask(userId: string, proposalId: string, taskId: string): void {
    sql.prepare("update goal_proposals set execute_task_id=? where user_id=? and id=?").run(taskId, userId, proposalId);
  }

  function revertProposalDecision(userId: string, proposalId: string): void {
    sql
      .prepare("update goal_proposals set status='pending', user_direction=null, decided_at=null where user_id=? and id=? and execute_task_id is null and status in ('approved','redirected')")
      .run(userId, proposalId);
  }

  function markAutoExecutedFailedToPending(userId: string, proposalId: string): void {
    sql
      .prepare("update goal_proposals set status='pending', decided_at=null where user_id=? and id=? and execute_task_id is null and status='auto_executed'")
      .run(userId, proposalId);
  }

  function listInspections(userId: string, botId?: string, limit = 30): GoalInspectionRecord[] {
    const rows = (botId
      ? sql
          .prepare(
            `select i.id, i.user_id as userId, i.bot_id as botId, i.trigger_source as triggerSource, i.task_id as taskId,
             i.state, i.skip_reason as skipReason, i.proposal_id as proposalId, i.started_at as startedAt, i.ended_at as endedAt,
             t.usage_json as usageJson, t.state as taskState
             from goal_inspections i left join tasks t on t.id=i.task_id
             where i.user_id=? and i.bot_id=? order by i.started_at desc, i.id desc limit ?`,
          )
          .all(userId, botId, limit)
      : sql
          .prepare(
            `select i.id, i.user_id as userId, i.bot_id as botId, i.trigger_source as triggerSource, i.task_id as taskId,
             i.state, i.skip_reason as skipReason, i.proposal_id as proposalId, i.started_at as startedAt, i.ended_at as endedAt,
             t.usage_json as usageJson, t.state as taskState
             from goal_inspections i left join tasks t on t.id=i.task_id
             where i.user_id=? order by i.started_at desc, i.id desc limit ?`,
          )
          .all(userId, limit)) as Array<GoalInspectionRecord & { usageJson: string | null; taskState: string | null }>;
    return rows.map((row) => ({
      ...row,
      state: row.state,
      tokensUsed: parseUsageTokens(row.usageJson),
      taskState: row.taskState,
    })) as GoalInspectionRecord[];
  }

  function manualInspectGoals(userId: string, botId: string): GoalRecord[] {
    if (!ownsBot(userId, botId)) throw new GoalError("找不到 bot", 404);
    const settings = getSettings(userId, botId)!;
    if (!settings.proactiveGoalsEnabled) throw new GoalError("主动推动功能尚未开启", 409);
    const goals = (sql
      .prepare(`${GOAL_SELECT} where user_id=? and bot_id=? and status='active' and proactive_enabled=1 order by created_at asc, id asc`)
      .all(userId, botId) as GoalRow[]).map(goalFrom);
    if (goals.length === 0) throw new GoalError("没有可回看的活跃目标", 409);
    if (botBusy(botId)) throw new GoalError("这个 bot 还有未完成的任务", 409);
    return goals;
  }

  function findDueWork(now: Date): InspectionWork[] {
    const rows = sql
      .prepare(
        `select s.bot_id as botId, s.user_id as userId, b.deleted_at as deletedAt
         from goal_settings s join bots b on b.id = s.bot_id
         where s.proactive_goals_enabled=1 and b.deleted_at is null`,
      )
      .all() as Array<{ botId: string; userId: string; deletedAt: string | null }>;
    const work: InspectionWork[] = [];
    for (const row of rows) {
      const settings = getSettings(row.userId, row.botId);
      if (!settings || !settings.proactiveGoalsEnabled) continue;
      if (isInDndWindow(settings.dndStart, settings.dndEnd, now, settings.timezone)) continue;
      if (botBusy(row.botId)) continue;
      const range = zonedDayRange(now, settings.timezone);
      const proposalsToday = sql
        .prepare("select count(*) as n from goal_proposals where user_id=? and bot_id=? and status!='expired' and created_at>=? and created_at<?")
        .get(row.userId, row.botId, range.start, range.end) as { n: number };
      if (Number(proposalsToday.n) >= settings.dailyProposalLimit) continue;
      const inspectionsToday = sql
        .prepare("select count(*) as n from goal_inspections where user_id=? and bot_id=? and trigger_source in ('schedule','idle') and started_at>=? and started_at<?")
        .get(row.userId, row.botId, range.start, range.end) as { n: number };
      if (Number(inspectionsToday.n) >= settings.dailyInspectionLimit) continue;
      const lastInspection = sql
        .prepare("select max(started_at) as startedAt from goal_inspections where user_id=? and bot_id=? and trigger_source in ('schedule','idle')")
        .get(row.userId, row.botId) as { startedAt: string | null };
      const lastInspectedMs = parseIso(lastInspection.startedAt);
      const intervalElapsed = lastInspectedMs === undefined || now.getTime() - lastInspectedMs >= settings.minIntervalMinutes * 60_000;
      if (!intervalElapsed) continue;
      const activeGoals = (sql
        .prepare(`${GOAL_SELECT} where user_id=? and bot_id=? and status='active' and proactive_enabled=1 order by created_at asc, id asc`)
        .all(row.userId, row.botId) as GoalRow[]).map(goalFrom);
      if (activeGoals.length === 0) continue;
      const pending = new Set(
        (sql.prepare("select distinct goal_id as goalId from goal_proposals where user_id=? and bot_id=? and status='pending'").all(row.userId, row.botId) as Array<{ goalId: string }>).map((item) => item.goalId),
      );
      const latestUser = sql
        .prepare(
          `select max(m.created_at) as at from messages m
           join conversations c on c.id=m.conversation_id
           left join tasks t on t.id=m.task_id
           where c.bot_id=? and m.role='user' and (t.trigger is null or t.trigger='user')`,
        )
        .get(row.botId) as { at: string | null } | undefined;
      const latestDone = sql
        .prepare("select max(coalesce(ended_at, started_at)) as at from tasks where bot_id=? and state='succeeded' and trigger!='goal_inspect'")
        .get(row.botId) as { at: string | null } | undefined;
      const latestUserMs = parseIso(latestUser?.at);
      const latestActivityMs = Math.max(parseIso(latestDone?.at) ?? 0, latestUserMs ?? 0);
      const quietElapsed = latestUserMs === undefined || now.getTime() - latestUserMs >= settings.quietMinutes * 60_000;
      const goals: GoalRecord[] = [];
      const reasons: Record<string, ProposalTrigger[]> = {};
      for (const goal of activeGoals) {
        if (pending.has(goal.id)) continue;
        const hits: ProposalTrigger[] = [];
        const dueMs = parseIso(goal.dueAt);
        if (dueMs !== undefined && dueMs - now.getTime() <= settings.dueSoonHours * 3600_000) hits.push("deadline");
        const progressMs = parseIso(goal.lastProgressAt) ?? parseIso(goal.createdAt) ?? now.getTime();
        if (now.getTime() - progressMs >= settings.stallHours * 3600_000) hits.push("stalled");
        const baselineMs = parseIso(goal.lastInspectedAt) ?? parseIso(goal.createdAt) ?? 0;
        if (latestActivityMs > baselineMs) hits.push("new_activity");
        if (quietElapsed) hits.push("opportunity");
        if (hits.length === 0) continue;
        goals.push(goal);
        reasons[goal.id] = hits;
      }
      if (goals.length === 0) continue;
      const allHits = Object.values(reasons).flat();
      const triggerKind: ProposalTrigger = allHits.includes("deadline")
        ? "deadline"
        : allHits.includes("stalled")
          ? "stalled"
          : allHits.includes("new_activity")
            ? "new_activity"
            : "opportunity";
      const triggerSource: "schedule" | "idle" = allHits.some((kind) => kind !== "opportunity") ? "schedule" : "idle";
      work.push({ userId: row.userId, botId: row.botId, triggerSource, triggerKind, goals, reasons });
    }
    return work;
  }

  function inspectionBudget(userId: string, botId: string, envTaskTokenBudget: number): number {
    const settings = getSettings(userId, botId);
    const taskBudget = resolveTaskTokenBudget(db, userId, envTaskTokenBudget);
    return minNonZeroBudget(settings?.inspectTokenBudget ?? DEFAULT_GOAL_SETTINGS.inspectTokenBudget, taskBudget);
  }

  function rejectedTopics(goalId: string, limit = 10): string[] {
    const rows = sql
      .prepare("select headline, topic_fingerprint as fingerprint from goal_proposals where goal_id=? and status='rejected' order by decided_at desc, id desc limit ?")
      .all(goalId, limit) as Array<{ headline: string; fingerprint: string }>;
    return rows.map((row) => row.headline);
  }

  function policySummaryForPrompt(userId: string, botId: string, goalId: string): Array<{ mode: PolicyMode; label: string; topics: string[] }> {
    const rows = (listPolicies(userId, botId) ?? []).filter((row) => !row.goalId || row.goalId === goalId);
    return rows.map((row) => ({ mode: row.mode, label: row.scopeLabel, topics: parseTopics(row.matchJson) }));
  }

  function readProposalExecution(taskId: string | null): { state: string; resultSummary: string; error: string | null } | undefined {
    if (!taskId) return undefined;
    const row = sql.prepare("select state, error from tasks where id=?").get(taskId) as { state: string; error: string | null } | undefined;
    if (!row) return undefined;
    return { state: row.state, resultSummary: lastAssistantText(db, taskId), error: row.error };
  }

  return {
    getSettings,
    saveSettings,
    listGoals,
    getGoal,
    createGoal,
    proposeGoalFromBot,
    updateGoal,
    confirmGoal,
    deleteGoal,
    listPolicies,
    createPolicy,
    revokePolicy,
    evaluatePolicy,
    listProposals,
    getProposal,
    submitProposal,
    updateInspection,
    finishInspection,
    createInspection,
    attachInspectionTask,
    touchGoalsInspected,
    finalizeInspectionForTask,
    applyExecutionResult,
    claimProposal,
    attachExecuteTask,
    revertProposalDecision,
    markAutoExecutedFailedToPending,
    listInspections,
    manualInspectGoals,
    findDueWork,
    inspectionBudget,
    rejectedTopics,
    policySummaryForPrompt,
    readProposalExecution,
    ownsBot,
    botBusy,
  };
}