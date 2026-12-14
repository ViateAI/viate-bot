import type { FastifyInstance } from "fastify";
import { authenticated } from "../auth.js";
import { approvalRuleRepository, ruleExpiry } from "../db/approval-rules.js";
import type { AppDatabase } from "../db/index.js";
import { readBotSettings } from "../m2/risk.js";
import { userScope } from "../scope.js";
import type { ApprovalGate } from "./gate.js";
import { parseRuleMatch, ruleFromApproval } from "./rules.js";
import { grantIsActive, listTaskGrants, revokeTaskGrant, taskApprovalGloballyEnabled, taskGrantsEnabled } from "./task-grants.js";

export function registerApprovalRoutes(app: FastifyInstance, deps: { db: AppDatabase; gate: ApprovalGate }) {
  app.get("/api/approvals", async (request, reply) => {
    const auth = authenticated.get(request);
    if (!auth) return reply.code(401).send({ error: "未登录" });
    return { approvals: await deps.gate.listPending(auth.user.id) };
  });
  app.post("/api/approvals/batch-decide", async (request, reply) => {
    const auth = authenticated.get(request);
    if (!auth) return reply.code(401).send({ error: "未登录" });
    const body = request.body as { ids?: unknown; decision?: unknown } | null;
    const decision = body?.decision;
    if (decision !== "allow" && decision !== "deny") return reply.code(400).send({ error: "无效的决定" });
    if (!Array.isArray(body?.ids) || body.ids.length === 0 || body.ids.length > 50 || body.ids.some((id) => typeof id !== "string" || id.length === 0)) {
      return reply.code(400).send({ error: "一次最多处理 50 条审批" });
    }
    const ids = body.ids.filter((id): id is string => typeof id === "string" && id.length > 0);
    if (decision === "allow" && !taskApprovalGloballyEnabled(deps.db)) {
      return reply.code(403).send({ error: "任务级审批已关闭" });
    }
    const results: Array<{ id: string; ok: boolean; error?: string }> = [];
    for (const id of ids) {
      const row = deps.db.$client.prepare(`select a.tool, a.args_json as argsJson, a.state, t.trigger, b.settings_json as settingsJson, b.id as botId
        from approvals a join tasks t on t.id=a.task_id join bots b on b.id=t.bot_id
        where a.id=? and b.user_id=?`).get(id, auth.user.id) as { tool: string; argsJson: string; state: string; trigger: string; settingsJson: string; botId: string } | undefined;
      if (!row) {
        results.push({ id, ok: false, error: "找不到审批" });
        continue;
      }
      if (row.state !== "pending") {
        results.push({ id, ok: false, error: "审批已结束" });
        continue;
      }
      if (decision === "allow") {
        let args: unknown = {};
        try { args = JSON.parse(row.argsJson) as unknown; } catch { args = {}; }
        if (row.trigger === "bot_message") {
          results.push({ id, ok: false, error: "bot 消息触发的操作必须逐次确认" });
          continue;
        }
        if (!taskGrantsEnabled(deps.db, row.settingsJson)) {
          results.push({ id, ok: false, error: "这个 bot 已关闭批量放行" });
          continue;
        }
        if (!deps.gate.allowsBatch(row.botId, row.tool, args, false)) {
          results.push({ id, ok: false, error: "高后果操作必须逐次确认" });
          continue;
        }
      }
      const result = deps.gate.decide(auth.user.id, id, decision);
      if (result === "ok") results.push({ id, ok: true });
      else if (result === "not_found") results.push({ id, ok: false, error: "找不到审批" });
      else if (result === "decided") results.push({ id, ok: false, error: "审批已结束" });
      else results.push({ id, ok: false, error: "不能批量放行" });
    }
    return { results };
  });
  app.post<{ Params: { id: string } }>("/api/approvals/:id/decide", async (request, reply) => {
    const auth = authenticated.get(request);
    if (!auth) return reply.code(401).send({ error: "未登录" });
    const body = request.body as { decision?: unknown; scope?: unknown; ttlSec?: unknown } | null;
    const decision = body?.decision;
    if (decision !== "allow" && decision !== "deny") return reply.code(400).send({ error: "无效的决定" });
    if (body?.scope !== undefined && body.scope !== "once" && body.scope !== "task") return reply.code(400).send({ error: "无效的授权范围" });
    let browserUrl: string | undefined;
    if (body?.scope === "task") {
      const row = deps.db.$client.prepare(`select a.tool, a.args_json as argsJson, a.task_id as taskId
        from approvals a join tasks t on t.id=a.task_id join bots b on b.id=t.bot_id
        where a.id=? and b.user_id=?`).get(request.params.id, auth.user.id) as { tool: string; argsJson: string; taskId: string } | undefined;
      if (row) {
        let args: unknown = {};
        try { args = JSON.parse(row.argsJson) as unknown; } catch { args = {}; }
        browserUrl = await deps.gate.currentPage(row.taskId, row.tool, args);
      }
    }
    const result = deps.gate.decide(auth.user.id, request.params.id, decision, {
      scope: body?.scope === "task" ? "task" : "once",
      ...(typeof body?.ttlSec === "number" ? { ttlSec: body.ttlSec } : {}),
      ...(browserUrl ? { browserUrl } : {}),
    });
    if (result === "not_found") return reply.code(404).send({ error: "找不到审批" });
    if (result === "decided") return reply.code(409).send({ error: "审批已结束" });
    if (result === "bad_request") return reply.code(400).send({ error: "无效的授权范围" });
    if (result === "forbidden") return reply.code(403).send({ error: "这项不能在本任务内放行" });
    return { ok: true };
  });
  app.get<{ Params: { id: string } }>("/api/tasks/:id/approval-grants", async (request, reply) => {
    const auth = authenticated.get(request);
    if (!auth) return reply.code(401).send({ error: "未登录" });
    const rows = listTaskGrants(deps.db, auth.user.id, request.params.id);
    if (!rows) return reply.code(404).send({ error: "找不到任务" });
    const task = deps.db.$client.prepare("select state from tasks where id=?").get(request.params.id) as { state: string };
    const now = new Date();
    return { grants: rows.map((row) => ({
      id: row.id,
      tool: row.tool,
      consequence: row.consequence,
      scopeSummary: row.scopeSummary,
      expiresAt: row.expiresAt,
      revokedAt: row.revokedAt,
      revokeReason: row.revokeReason,
      hitCount: row.hitCount,
      lastHitAt: row.lastHitAt,
      createdAt: row.createdAt,
      active: grantIsActive(row, task.state, now),
    })) };
  });
  app.delete<{ Params: { id: string } }>("/api/tasks/:id/approval-grants", async (request, reply) => {
    const auth = authenticated.get(request);
    if (!auth) return reply.code(401).send({ error: "未登录" });
    const changes = revokeTaskGrant(deps.db, auth.user.id, request.params.id, undefined, new Date());
    if (changes === undefined) return reply.code(404).send({ error: "找不到任务" });
    return { ok: true, revoked: changes };
  });
  app.delete<{ Params: { id: string; grantId: string } }>("/api/tasks/:id/approval-grants/:grantId", async (request, reply) => {
    const auth = authenticated.get(request);
    if (!auth) return reply.code(401).send({ error: "未登录" });
    const changes = revokeTaskGrant(deps.db, auth.user.id, request.params.id, request.params.grantId, new Date());
    if (changes === undefined) return reply.code(404).send({ error: "找不到任务" });
    if (!changes) return reply.code(404).send({ error: "找不到授权" });
    return { ok: true };
  });
  app.get<{ Params: { id: string } }>("/api/bots/:id/approval-settings", async (request, reply) => {
    const auth = authenticated.get(request);
    if (!auth) return reply.code(401).send({ error: "未登录" });
    const bot = deps.db.$client.prepare("select settings_json from bots where id=? and user_id=? and deleted_at is null")
      .get(request.params.id, auth.user.id) as { settings_json: string } | undefined;
    if (!bot) return reply.code(404).send({ error: "找不到 bot" });
    return readBotSettings(bot.settings_json);
  });
  app.put<{ Params: { id: string } }>("/api/bots/:id/approval-settings", async (request, reply) => {
    const auth = authenticated.get(request);
    if (!auth) return reply.code(401).send({ error: "未登录" });
    const bot = deps.db.$client.prepare("select settings_json from bots where id=? and user_id=? and deleted_at is null")
      .get(request.params.id, auth.user.id) as { settings_json: string } | undefined;
    if (!bot) return reply.code(404).send({ error: "找不到 bot" });
    const body = request.body as { alwaysAllow?: unknown; approveNone?: unknown; taskApprovalEnabled?: unknown } | null;
    const allowed: Record<string, true> = {
      bulk_delete: true,
      shell: true,
      browser: true,
      desktop: true,
      fs_write: true,
      mcp: true,
      risky_tool: true,
    };
    const allowList = Array.isArray(body?.alwaysAllow) ? body.alwaysAllow : undefined;
    const hasNone = typeof body?.approveNone === "boolean";
    const hasTask = typeof body?.taskApprovalEnabled === "boolean";
    if (!allowList && !hasNone && !hasTask) return reply.code(400).send({ error: "无效的审批设置" });
    if (allowList?.some((item: unknown) => typeof item !== "string" || allowed[item] !== true)) {
      return reply.code(400).send({ error: "无效的审批设置" });
    }
    let settings: Record<string, unknown> = {};
    try { const parsed: unknown = JSON.parse(bot.settings_json); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) settings = parsed as Record<string, unknown>; } catch { settings = {}; }
    if (allowList) settings.alwaysAllow = [...new Set(allowList.filter((item): item is string => typeof item === "string"))];
    if (hasNone) settings.approveNone = body?.approveNone === true;
    if (hasTask) settings.taskApprovalEnabled = body?.taskApprovalEnabled === true;
    delete settings.approveShell;
    deps.db.$client.prepare("update bots set settings_json=?, updated_at=? where id=? and user_id=?")
      .run(JSON.stringify(settings), new Date().toISOString(), request.params.id, auth.user.id);
    return readBotSettings(JSON.stringify(settings));
  });
  app.get<{ Params: { id: string } }>("/api/bots/:id/approval-rules", async (request, reply) => {
    const auth = authenticated.get(request);
    if (!auth) return reply.code(401).send({ error: "未登录" });
    const rules = approvalRuleRepository(deps.db).list(userScope(auth.user.id), request.params.id);
    if (!rules) return reply.code(404).send({ error: "找不到 bot" });
    return { rules };
  });
  app.post<{ Params: { id: string } }>("/api/bots/:id/approval-rules", async (request, reply) => {
    const auth = authenticated.get(request);
    if (!auth) return reply.code(401).send({ error: "未登录" });
    const body = request.body as { category?: unknown; match?: unknown; permanent?: unknown; expiresAt?: unknown } | null;
    try {
      const parsed = parseRuleMatch(typeof body?.category === "string" ? body.category : "", body?.match);
      if ("error" in parsed) return reply.code(400).send({ error: parsed.error });
      const expiresAt = ruleExpiry(new Date(), typeof body?.expiresAt === "string" ? { expiresAt: body.expiresAt } : {});
      const rule = approvalRuleRepository(deps.db).create(userScope(auth.user.id), request.params.id, parsed.category, parsed.match, expiresAt, new Date());
      if (!rule) return reply.code(404).send({ error: "找不到 bot" });
      return reply.code(201).send({ rule });
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "规则无效" });
    }
  });
  app.delete<{ Params: { id: string; ruleId: string } }>("/api/bots/:id/approval-rules/:ruleId", async (request, reply) => {
    const auth = authenticated.get(request);
    if (!auth) return reply.code(401).send({ error: "未登录" });
    const removed = approvalRuleRepository(deps.db).remove(userScope(auth.user.id), request.params.id, request.params.ruleId);
    if (!removed) return reply.code(404).send({ error: "找不到规则" });
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>("/api/approvals/:id/rule", async (request, reply) => {
    const auth = authenticated.get(request);
    if (!auth) return reply.code(401).send({ error: "未登录" });
    const row = deps.db.$client.prepare(`select a.tool, a.args_json as argsJson, t.bot_id as botId, b.user_id as userId
      from approvals a join tasks t on t.id=a.task_id join bots b on b.id=t.bot_id
      where a.id=? and a.state='pending'`).get(request.params.id) as { tool: string; argsJson: string; botId: string; userId: string } | undefined;
    if (!row || row.userId !== auth.user.id) return reply.code(404).send({ error: "找不到审批" });
    const body = request.body as { expiresAt?: unknown } | null;
    let args: unknown;
    try { args = JSON.parse(row.argsJson) as unknown; } catch { return reply.code(400).send({ error: "审批参数无效" }); }
    const derived = ruleFromApproval(row.tool, args, undefined);
    if ("error" in derived) return reply.code(400).send({ error: derived.error });
    try {
      const expiresAt = ruleExpiry(new Date(), typeof body?.expiresAt === "string" ? { expiresAt: body.expiresAt } : {});
      const rule = approvalRuleRepository(deps.db).create(userScope(auth.user.id), row.botId, derived.category, derived.match, expiresAt, new Date());
      if (!rule) return reply.code(404).send({ error: "找不到 bot" });
      return reply.code(201).send({ rule });
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "规则无效" });
    }
  });
}
