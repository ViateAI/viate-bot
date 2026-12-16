import type { BeforeToolCallContext } from "@earendil-works/pi-agent-core";
import type { ToolHooks } from "../agent/hooks.js";
import { auditRepository } from "../db/audit.js";
import { approvalRuleRepository } from "../db/approval-rules.js";
import { emitOps, opsMinutes } from "../ops/rollup.js";
import type { AppDatabase } from "../db/index.js";
import { ulid } from "../id.js";
import { AUDIT_ACTIONS, M2_EVENTS } from "../m2/events.js";
import { argsHash, canonicalJson, classifyTool, GOAL_INSPECT_TOOLS, READ_ONLY_TOOLS, readBotSettings, skipsApproval } from "../m2/risk.js";
import { adminScope, userScope } from "../scope.js";
import { profileForbidden, profileNeedsApproval } from "../agent/profile-tool.js";
import { proposalError } from "./propose-tool.js";
import { ruleMatches } from "./rules.js";
import { toolHeadline, type ToolSummary } from "../agent/tool-summary.js";
import {
  approvalMetaLabel,
  classifyConsequence,
  DEFAULT_GRANT_TTL_SEC,
  deriveGrantScope,
  MAX_GRANT_TTL_SEC,
  needsManualApproval,
  type ApprovalMeta,
  type GrantScope,
} from "./consequence.js";
import {
  insertTaskGrant,
  matchingTaskGrant,
  recordTaskGrantHit,
  taskGrantsEnabled,
} from "./task-grants.js";

interface ApprovalRow {
  id: string; task_id: string; tool: string; summary: string; args_json: string; args_hash: string;
  state: string; user_id: string; bot_id: string;
}

export interface ApprovalGateOptions {
  db: AppDatabase;
  waitMs: number;
  riskyToolNames?: ReadonlySet<string> | ((botId: string) => ReadonlySet<string>);
  onRearm?: (taskId: string, approvalId: string) => void;
  onWaiting?: (taskId: string) => void;
  onHold?: (taskId: string) => void;
  onRelease?: (taskId: string) => void;
  /** 审批卡片用。不能改执行参数，也不能写入配置值。 */
  summarize?: (taskId: string, tool: string, args: unknown) => string;
  browserUrl?: (taskId: string, tool: string, args: unknown) => Promise<string | undefined>;
  mcpApp?: (taskId: string, tool: string) => string | undefined;
  remindMs?: number;
  now?: () => Date;
  onApprovalMeta?: (taskId: string, meta: ApprovalMeta, tool: string) => void;
  onOverdue?: (info: { approvalId: string; taskId: string; userId: string; botId: string; conversationId: string | null }) => void;
}

export interface ApprovalGate {
  bind(taskId: string): ToolHooks;
  arm(): Array<{ id: string; task_id: string }>;
  decide(userId: string, id: string, decision: "allow" | "deny", choice?: DecideChoice): DecideResult;
  listPending(userId: string): Promise<PendingApprovalView[]>;
  currentPage(taskId: string, tool: string, args: unknown): Promise<string | undefined>;
  allowsBatch(botId: string, tool: string, args: unknown, fromBot: boolean): boolean;
}

export interface DecideChoice {
  scope?: "once" | "task";
  ttlSec?: number;
  browserUrl?: string;
}

export type DecideResult = "ok" | "not_found" | "decided" | "forbidden" | "bad_request";

export interface PendingApprovalView {
  id: string;
  taskId: string;
  tool: string;
  summary: string;
  args: unknown;
  headline: Pick<ToolSummary, "action" | "target">;
  category: string | null;
  consequence: string;
  consequenceLabel: string;
  consequenceNote: string;
  allowTaskGrant: boolean;
  allowBatch: boolean;
  grantPreview: { summary: string; ttlSec: number } | null;
  createdAt: string | null;
  expiresAt: string | null;
  overdue: boolean;
  botId: string;
  botName: string;
  fromBot: boolean;
}

export function createApprovalGate(options: ApprovalGateOptions): ApprovalGate {
  const db = options.db.$client;
  const waiters = new Map<string, (state: string) => void>();
  const armed = new Map<string, string>();
  const timers = new Map<string, NodeJS.Timeout>();
  const reminds = new Map<string, NodeJS.Timeout>();
  const find = db.prepare(`select a.*, b.user_id, b.id as bot_id from approvals a
    join tasks t on t.id=a.task_id join bots b on b.id=t.bot_id where a.id=?`);

  function clock(): Date { return options.now?.() ?? new Date(); }
  function riskyFor(botId: string): ReadonlySet<string> | undefined {
    return typeof options.riskyToolNames === "function" ? options.riskyToolNames(botId) : options.riskyToolNames;
  }
  function consequenceFor(botId: string, tool: string, args: unknown, fromBot: boolean, browserUrl?: string) {
    const risky = riskyFor(botId);
    return classifyConsequence({
      tool,
      args,
      fromBot,
      ...(risky ? { risky } : {}),
      ...(browserUrl ? { browserUrl } : {}),
    });
  }
  function remindWindow(): number {
    const raw = options.remindMs ?? 0;
    if (raw <= 0) return 0;
    if (raw >= options.waitMs) return Math.max(0, options.waitMs - 1);
    return raw;
  }
  function emitMeta(taskId: string, tool: string, meta: ApprovalMeta) {
    options.onApprovalMeta?.(taskId, meta, tool);
  }
  function row(id: string): ApprovalRow | undefined { return find.get(id) as ApprovalRow | undefined; }
  function finish(id: string, state: string) {
    clearTimeout(timers.get(id));
    timers.delete(id);
    clearTimeout(reminds.get(id));
    reminds.delete(id);
    waiters.get(id)?.(state);
    waiters.delete(id);
  }
  function expire(id: string, state: string) {
    const changed = db.prepare("update approvals set state=?, decided_at=? where id=? and state='pending'")
      .run(state, clock().toISOString(), id).changes;
    if (changed) finish(id, state);
  }
  function startTimer(id: string) {
    if (!timers.has(id)) timers.set(id, setTimeout(() => expire(id, "timeout"), options.waitMs));
  }
  function startRemind(id: string) {
    if (reminds.has(id) || remindWindow() <= 0) return;
    const item = db.prepare("select created_at as createdAt, reminded_at as remindedAt, state from approvals where id=?")
      .get(id) as { createdAt: string | null; remindedAt: string | null; state: string } | undefined;
    if (!item || item.state !== "pending" || item.remindedAt) return;
    const created = item.createdAt ? Date.parse(item.createdAt) : clock().getTime();
    const elapsed = Number.isFinite(created) ? clock().getTime() - created : 0;
    const delay = Math.max(0, remindWindow() - Math.max(0, elapsed));
    reminds.set(id, setTimeout(() => fireRemind(id), delay));
  }
  function fireRemind(id: string) {
    reminds.delete(id);
    const nowIso = clock().toISOString();
    const changed = db.prepare("update approvals set reminded_at=? where id=? and state='pending' and reminded_at is null")
      .run(nowIso, id).changes;
    if (!changed) return;
    const info = db.prepare(`select a.task_id as taskId, t.conversation_id as conversationId, t.bot_id as botId, b.user_id as userId
      from approvals a join tasks t on t.id=a.task_id join bots b on b.id=t.bot_id where a.id=?`)
      .get(id) as { taskId: string; conversationId: string | null; botId: string; userId: string } | undefined;
    if (!info) return;
    db.prepare("insert into notifications (id,user_id,bot_id,task_id,kind,created_at) values (?,?,?,?,?,?)")
      .run(ulid(), info.userId, info.botId, info.taskId, "approval_overdue", nowIso);
    options.onOverdue?.({ approvalId: id, ...info });
  }
  function arm() {
    const rows = db.prepare(`select a.id, a.task_id, a.state from approvals a join tasks t on t.id=a.task_id
      where a.consumed_at is null and a.state in ('pending','allowed','denied') and t.state='waiting_approval'`).all() as Array<{ id: string; task_id: string; state: string }>;
    for (const item of rows) {
      if (armed.has(item.task_id)) continue;
      armed.set(item.task_id, item.id);
      if (item.state === "pending") {
        startTimer(item.id);
        startRemind(item.id);
      }
      options.onRearm?.(item.task_id, item.id);
    }
    return rows;
  }
  function decide(userId: string, id: string, decision: "allow" | "deny", choice?: DecideChoice): DecideResult {
    const item = row(id);
    if (!item || item.user_id !== userId) return "not_found";
    const scope = choice?.scope ?? "once";
    if (scope !== "once" && scope !== "task") return "bad_request";
    if (scope === "task" && decision !== "allow") return "bad_request";
    let ttl = DEFAULT_GRANT_TTL_SEC;
    let grantPlan: { category: string; scope: GrantScope; summary: string } | undefined;
    if (scope === "task") {
      if (choice?.ttlSec !== undefined) {
        if (!Number.isInteger(choice.ttlSec) || choice.ttlSec < 1) return "bad_request";
        ttl = Math.min(choice.ttlSec, MAX_GRANT_TTL_SEC);
      }
      const task = db.prepare(`select t.trigger as trigger, b.settings_json as settingsJson
        from tasks t join bots b on b.id=t.bot_id where t.id=?`).get(item.task_id) as { trigger: string; settingsJson: string } | undefined;
      if (!task) return "not_found";
      if (task.trigger === "bot_message" || !taskGrantsEnabled(options.db, task.settingsJson)) return "forbidden";
      let parsed: unknown;
      try { parsed = JSON.parse(item.args_json) as unknown; } catch { return "bad_request"; }
      const risky = riskyFor(item.bot_id);
      const classified = consequenceFor(item.bot_id, item.tool, parsed, false, choice?.browserUrl);
      const derived = deriveGrantScope({
        tool: item.tool,
        args: parsed,
        ...(risky ? { risky } : {}),
        ...(choice?.browserUrl ? { browserUrl: choice.browserUrl } : {}),
      });
      const category = classifyTool(item.tool, parsed, risky);
      if (!classified.allowTaskGrant || !derived || !category) return "forbidden";
      grantPlan = { category, scope: derived.scope, summary: derived.summary };
    }
    const state = decision === "allow" ? "allowed" : "denied";
    const now = clock();
    const changed = db.prepare("update approvals set state=?, decided_by=?, decided_at=? where id=? and state='pending'")
      .run(state, userId, now.toISOString(), id).changes;
    if (!changed) return "decided";
    if (grantPlan) {
      insertTaskGrant(options.db, {
        taskId: item.task_id,
        userId,
        botId: item.bot_id,
        sourceApprovalId: id,
        tool: item.tool,
        category: grantPlan.category,
        scope: grantPlan.scope,
        scopeSummary: grantPlan.summary,
        ttlSec: ttl,
        now,
      });
    }
    const attrs = { approvalId: id, taskId: item.task_id, tool: item.tool, state };
    auditRepository(options.db).write(adminScope(userId), AUDIT_ACTIONS.approvalDecided, id, attrs);
    emitOps(options.db, opsMinutes, { id: ulid(), ts: now.toISOString(), userId, botId: item.bot_id, type: M2_EVENTS.approvalDecided, attrs });
    finish(id, state);
    return "ok";
  }
  function bind(taskId: string): ToolHooks {
    return { beforeToolCall: async (context: BeforeToolCallContext, signal?: AbortSignal) => {
      const bot = db.prepare("select b.id, b.user_id, b.settings_json, t.trigger from tasks t join bots b on b.id=t.bot_id where t.id=? and b.deleted_at is null")
        .get(taskId) as { id: string; user_id: string; settings_json: string; trigger: string } | undefined;
      if (!bot) return { block: true, reason: "找不到任务" };
      const untrusted = bot.trigger === "bot_message" || bot.trigger === "webhook";
      const name = context.toolCall.name;
      if (bot.trigger === "goal_inspect" && !GOAL_INSPECT_TOOLS[name]) {
        return { block: true, reason: "主动巡检只允许只读准备和提案工具，已拒绝其他工具" };
      }
      const settings = readBotSettings(bot.settings_json);
      const risky = typeof options.riskyToolNames === "function" ? options.riskyToolNames(bot.id) : options.riskyToolNames;
      const category = classifyTool(name, context.args, risky);
      // goal_execute 可以跳过提案确认，但高后果/受控写操作仍必须用户本人审批，无视免审批设置和自动规则。
      const forceApproval = bot.trigger === "goal_execute" && category !== undefined
        && needsManualApproval(consequenceFor(bot.id, name, context.args, untrusted).consequence);
      if (name === "mcp_call" && (!stringField(context.args, "app") || !stringField(context.args, "tool"))) {
        return { block: true, reason: "mcp_call 需要 app 和 tool" };
      }
      const takeover = db.prepare("select 1 as n from takeover_leases where bot_id=? and state='active'").get(bot.id) as { n: number } | undefined;
      const task = db.prepare("select state from tasks where id=?").get(taskId) as { state: string } | undefined;
      if (!READ_ONLY_TOOLS[name] && (takeover || task?.state === "waiting_takeover")) {
        return { block: true, reason: "用户正在接管，已拒绝执行" };
      }
      if (name === "update_bot_profile") {
        const forbidden = profileForbidden(context.args);
        if (forbidden) return { block: true, reason: forbidden };
      }
      if (name === "propose_approval_rule") {
        const problem = proposalError(context.args);
        if (problem) return { block: true, reason: problem };
      } else if (!untrusted && settings.approveNone && !forceApproval && name !== "request_app_publish") {
        const gated = name === "update_bot_profile" ? profileNeedsApproval(context.args) : Boolean(category);
        if (gated) {
          auditRepository(options.db).write(adminScope(bot.user_id), "approval.skip_all", bot.id, { note: "全部免审批", taskId, tool: name });
          emitMeta(taskId, name, { source: "skip_all", label: approvalMetaLabel("skip_all") });
        }
        return undefined;
      }
      if (name === "update_bot_profile" && !profileNeedsApproval(context.args) && !forceApproval) return undefined;
      if (!forceApproval && (!category || (!untrusted && skipsApproval(category, settings)))) return undefined;
      if (!forceApproval && !untrusted && autoRule(taskId, bot.id, bot.user_id, name, context.args, category)) return undefined;
      if (!forceApproval && !untrusted && category === "browser" && name !== "browser_open") {
        const rules = approvalRuleRepository(options.db).active(userScope(bot.user_id), bot.id);
        if (rules.some((rule) => rule.category === "browser")) {
          const page = await options.browserUrl?.(taskId, name, context.args);
          if (hitRule(bot.user_id, taskId, name, context.args, rules, page, undefined)) return undefined;
        }
      }
      const input = context.args as Record<string, unknown>;
      const args = name === "shell_exec" ? { cmd: input.cmd, cwd: input.cwd, env: input.env } : context.args;
      const json = canonicalJson(args);
      const hash = argsHash(name, args);
      let id = armed.get(taskId);
      const previous = id ? row(id) : undefined;
      if (previous && (previous.tool !== name || previous.args_hash !== hash)) {
        return { block: true, reason: "待审批的参数与当前调用不一致" };
      }
      if (!previous) {
        const stored = db.prepare(`select id from approvals where task_id=? and consumed_at is null and state in ('pending','allowed','denied') order by rowid desc limit 1`).get(taskId) as { id: string } | undefined;
        const found = stored ? row(stored.id) : undefined;
        if (found && found.tool === name && found.args_hash === hash) {
          id = found.id;
        } else if (found?.state === "pending") {
          return { block: true, reason: "待审批的参数与当前调用不一致" };
        }
      }
      if (!id) {
        if (!forceApproval && !untrusted && taskGrantsEnabled(options.db, bot.settings_json)) {
          const storedGrant = db.prepare("select 1 as n from task_approval_grants where task_id=? and revoked_at is null limit 1").get(taskId);
          if (storedGrant) {
            const page = name === "browser_open"
              ? stringField(args, "url")
              : name.startsWith("browser_")
                ? await options.browserUrl?.(taskId, name, args)
                : undefined;
            const hit = matchingTaskGrant(options.db, {
              taskId,
              tool: name,
              args,
              now: clock(),
              ...(risky ? { risky } : {}),
              ...(page ? { browserUrl: page } : {}),
            });
            if (hit) {
              recordTaskGrantHit(options.db, hit.id, clock());
              auditRepository(options.db).write(adminScope(bot.user_id), "approval.task_grant_hit", hit.id, { grantId: hit.id, taskId, tool: name });
              emitMeta(taskId, name, {
                source: "task_grant",
                grantId: hit.id,
                scopeSummary: hit.scopeSummary,
                consequence: "reversible_write",
                label: approvalMetaLabel("task_grant"),
              });
              return undefined;
            }
          }
        }
        id = ulid();
        const created = db.transaction(() => {
          const changed = db.prepare("update tasks set state='waiting_approval' where id=? and state='running'").run(taskId).changes;
          if (!changed) return false;
          let summary = name;
          try {
            const described = options.summarize?.(taskId, name, args);
            if (described && described.length > 0) summary = described;
          } catch {
            summary = name;
          }
          db.prepare("insert into approvals (id,task_id,tool,summary,args_json,state,args_hash,created_at) values (?,?,?,?,?,'pending',?,?)")
            .run(id, taskId, name, summary, json, hash, clock().toISOString());
          return true;
        })();
        if (!created) return { block: true, reason: "任务不在运行中" };
        options.onWaiting?.(taskId);
      }
      const approvalId = id!;
      armed.delete(taskId);
      if (row(approvalId)?.state === "pending") {
        startTimer(approvalId);
        startRemind(approvalId);
      }
      const abort = () => expire(approvalId, "stopped");
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      const current = row(approvalId);
      let state = current?.state;
      if (state === "pending") {
        db.prepare("update tasks set state='waiting_approval' where id=? and state='running'").run(taskId);
        options.onHold?.(taskId);
        const pending = Promise.withResolvers<string>();
        waiters.set(approvalId, pending.resolve);
        try {
          state = await pending.promise;
        } finally {
          options.onRelease?.(taskId);
        }
      }
      signal?.removeEventListener("abort", abort);
      db.prepare("update tasks set state='running' where id=? and state='waiting_approval'").run(taskId);
      const currentArgs = name === "shell_exec" ? { cmd: input.cmd, cwd: input.cwd, env: input.env } : context.args;
      if (argsHash(name, currentArgs) !== hash) {
        return { block: true, reason: "批准后的参数已改变，不能复用这次审批" };
      }
      if (!READ_ONLY_TOOLS[name] && db.prepare("select 1 from takeover_leases where bot_id=? and state='active'").get(bot.id)) {
        return { block: true, reason: "用户正在接管，已拒绝执行" };
      }
      if (state === "allowed" && !signal?.aborted) {
        if (name === "request_app_publish" && options.summarize) {
          try {
            if (options.summarize(taskId, name, currentArgs) !== row(approvalId)?.summary) {
              return { block: true, reason: "批准后的应用包已改变，请重新申请" };
            }
          } catch {
            return { block: true, reason: "无法校验批准的应用包，请重新申请" };
          }
        }
        const consumed = db.prepare("update approvals set consumed_at=? where id=? and state='allowed' and consumed_at is null and args_hash=?")
          .run(clock().toISOString(), approvalId, hash).changes;
        if (consumed) {
          emitMeta(taskId, name, {
            source: "manual",
            label: approvalMetaLabel("manual"),
            consequence: consequenceFor(bot.id, name, currentArgs, untrusted).consequence,
          });
          return undefined;
        }
      }
      const denied = state === "denied";
      const reason = denied && name === "install_mcp" ? "用户拒绝安装" : denied ? "用户拒绝了审批" : "审批未完成或已失效";
      return { block: true, reason };
    } };
  }
  function autoRule(taskId: string, botId: string, userId: string, tool: string, args: unknown, category: ReturnType<typeof classifyTool>): boolean {
    if (tool === "install_mcp" || tool === "request_app_publish" || tool === "update_bot_profile" || tool === "bulk_delete_action" || tool === "propose_approval_rule" || tool === "mcp_inspect") return false;
    if (category !== "browser" && category !== "shell" && category !== "fs_write" && category !== "mcp") return false;
    if (category === "browser" && tool !== "browser_open") return false;
    const rules = approvalRuleRepository(options.db).active(userScope(userId), botId);
    const browserUrl = tool === "browser_open" && args && typeof args === "object" ? (args as { url?: unknown }).url : undefined;
    const mcpApp = tool === "mcp_call"
      ? stringField(args, "app")
      : category === "mcp" ? options.mcpApp?.(taskId, tool) ?? undefined : undefined;
    return hitRule(userId, taskId, tool, args, rules, typeof browserUrl === "string" ? browserUrl : undefined, mcpApp);
  }
  function hitRule(userId: string, taskId: string, tool: string, args: unknown, rules: ReturnType<ReturnType<typeof approvalRuleRepository>["active"]>, browserUrl: string | undefined, mcpApp: string | undefined): boolean {
    const now = Date.now();
    const scope = userScope(userId);
    for (const rule of rules) {
      if (!ruleMatches(rule, { now, tool, args, browserUrl, mcpApp })) continue;
      approvalRuleRepository(options.db).recordHit(scope, rule.id, new Date(now));
      auditRepository(options.db).write(adminScope(userId), "approval.rule_hit", rule.id, { ruleId: rule.id, taskId, tool });
      emitMeta(taskId, tool, { source: "auto_rule", ruleId: rule.id, label: approvalMetaLabel("auto_rule") });
      return true;
    }
    return false;
  }
  async function currentPage(taskId: string, tool: string, args: unknown): Promise<string | undefined> {
    if (tool === "browser_open") return stringField(args, "url");
    if (!tool.startsWith("browser_")) return undefined;
    return options.browserUrl?.(taskId, tool, args);
  }
  function allowsBatch(botId: string, tool: string, args: unknown, fromBot: boolean): boolean {
    return consequenceFor(botId, tool, args, fromBot).allowBatch;
  }
  async function listPending(userId: string): Promise<PendingApprovalView[]> {
    const rows = db.prepare(`select a.id, a.task_id as taskId, a.tool, a.summary, a.args_json as argsJson,
      a.created_at as createdAt, a.reminded_at as remindedAt, t.trigger as trigger, t.bot_id as botId,
      b.name as botName, b.settings_json as settingsJson
      from approvals a join tasks t on t.id=a.task_id join bots b on b.id=t.bot_id
      where b.user_id=? and a.state='pending'`).all(userId) as Array<{
      id: string; taskId: string; tool: string; summary: string; argsJson: string;
      createdAt: string | null; remindedAt: string | null; trigger: string; botId: string; botName: string; settingsJson: string;
    }>;
    const views: PendingApprovalView[] = [];
    for (const item of rows) {
      let args: unknown = {};
      try { args = JSON.parse(item.argsJson) as unknown; } catch { args = {}; }
      const fromBot = item.trigger === "bot_message" || item.trigger === "webhook";
      const risky = riskyFor(item.botId);
      const page = await currentPage(item.taskId, item.tool, args);
      const classified = consequenceFor(item.botId, item.tool, args, fromBot, page);
      const enabled = taskGrantsEnabled(options.db, item.settingsJson);
      const derived = enabled && classified.allowTaskGrant ? deriveGrantScope({
        tool: item.tool,
        args,
        ...(risky ? { risky } : {}),
        ...(page ? { browserUrl: page } : {}),
      }) : undefined;
      const createdMs = item.createdAt ? Date.parse(item.createdAt) : Number.NaN;
      const windowMs = remindWindow();
      views.push({
        id: item.id,
        taskId: item.taskId,
        tool: item.tool,
        summary: item.summary,
        args,
        headline: toolHeadline(item.tool, args),
        category: classifyTool(item.tool, args, risky) ?? null,
        consequence: classified.consequence,
        consequenceLabel: classified.label,
        consequenceNote: classified.note,
        allowTaskGrant: Boolean(derived),
        allowBatch: enabled && classified.allowBatch,
        grantPreview: derived ? { summary: derived.summary, ttlSec: DEFAULT_GRANT_TTL_SEC } : null,
        createdAt: item.createdAt,
        expiresAt: Number.isFinite(createdMs) ? new Date(createdMs + options.waitMs).toISOString() : null,
        overdue: windowMs > 0 && (item.remindedAt !== null || (Number.isFinite(createdMs) && clock().getTime() - createdMs >= windowMs)),
        botId: item.botId,
        botName: item.botName,
        fromBot,
      });
    }
    return views;
  }
  return { bind, arm, decide, listPending, currentPage, allowsBatch };
}

function stringField(args: unknown, key: string): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
