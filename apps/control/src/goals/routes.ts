import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ChatError, type ChatService } from "../agent/service.js";
import { authenticated } from "../auth.js";
import type { AppDatabase } from "../db/index.js";
import { enqueueGoalInspection } from "./engine.js";
import { GoalError, goalService, type GoalSettingsPatch } from "./service.js";

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export function registerGoalRoutes(
  app: FastifyInstance,
  deps: { db: AppDatabase; chat: Pick<ChatService, "enqueueGoalInspect" | "enqueueGoalExecute">; now: () => Date },
): void {
  const svc = goalService(deps.db);
  const user = (request: FastifyRequest, reply: FastifyReply): string | undefined => {
    const auth = authenticated.get(request);
    if (!auth) {
      reply.code(401).send({ error: "未登录" });
      return undefined;
    }
    return auth.user.id;
  };
  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof GoalError) return reply.code(error.statusCode).send({ error: error.message });
    if (error instanceof ChatError) return reply.code(error.statusCode).send({ error: error.message });
    throw error;
  };

  app.get<{ Querystring: { botId?: string } }>("/api/goals", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId) return;
    const botId = request.query.botId;
    if (botId && !svc.ownsBot(userId, botId)) return reply.code(404).send({ error: "找不到 bot" });
    const now = deps.now();
    const goals = svc.listGoals(userId, botId, now);
    if (!goals) return reply.code(404).send({ error: "找不到 bot" });
    const proposals = svc.listProposals(userId, botId ? { botId, limit: 100 } : { limit: 100 }).map((proposal) => ({
      ...proposal,
      execution: executionView(deps.db, proposal.executeTaskId),
    }));
    return {
      goals,
      proposals,
      policies: botId ? svc.listPolicies(userId, botId, true) ?? [] : [],
      inspections: svc.listInspections(userId, botId, 30),
      settings: botId ? svc.getSettings(userId, botId) : undefined,
    };
  });

  app.post("/api/goals", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId) return;
    const body = record(request.body);
    const botId = typeof body.botId === "string" ? body.botId : "";
    if (!botId) return reply.code(400).send({ error: "需要 botId" });
    try {
      const goal = svc.createGoal(userId, botId, {
        title: body.title,
        description: body.description,
        dueAt: body.dueAt,
        proactiveEnabled: body.proactiveEnabled,
      }, deps.now());
      return reply.code(201).send({ goal });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch<{ Params: { id: string } }>("/api/goals/:id", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId) return;
    const body = record(request.body);
    try {
      const goal = svc.updateGoal(userId, request.params.id, {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.dueAt !== undefined ? { dueAt: body.dueAt } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.proactiveEnabled !== undefined ? { proactiveEnabled: body.proactiveEnabled } : {}),
        ...(body.lastProgressSummary !== undefined ? { lastProgressSummary: body.lastProgressSummary } : {}),
        ...(body.nextCandidatesJson !== undefined ? { nextCandidatesJson: body.nextCandidatesJson } : {}),
      }, deps.now());
      return { goal };
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/api/goals/:id/confirm", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId) return;
    try {
      return { goal: svc.confirmGoal(userId, request.params.id, deps.now()) };
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>("/api/goals/:id", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId) return;
    if (!svc.deleteGoal(userId, request.params.id)) return reply.code(404).send({ error: "找不到目标" });
    return { ok: true };
  });

  app.get<{ Params: { botId: string } }>("/api/bots/:botId/goal-settings", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId) return;
    const settings = svc.getSettings(userId, request.params.botId);
    if (!settings) return reply.code(404).send({ error: "找不到 bot" });
    return { settings };
  });

  app.put<{ Params: { botId: string } }>("/api/bots/:botId/goal-settings", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId) return;
    const body = record(request.body);
    const patch: GoalSettingsPatch = {};
    if ("proactiveGoalsEnabled" in body) patch.proactiveGoalsEnabled = body.proactiveGoalsEnabled as boolean;
    if ("dailyInspectionLimit" in body) patch.dailyInspectionLimit = body.dailyInspectionLimit as number;
    if ("minIntervalMinutes" in body) patch.minIntervalMinutes = body.minIntervalMinutes as number;
    if ("quietMinutes" in body) patch.quietMinutes = body.quietMinutes as number;
    if ("inspectTokenBudget" in body) patch.inspectTokenBudget = body.inspectTokenBudget as number;
    if ("dailyProposalLimit" in body) patch.dailyProposalLimit = body.dailyProposalLimit as number;
    if ("dndStart" in body) patch.dndStart = body.dndStart as string;
    if ("dndEnd" in body) patch.dndEnd = body.dndEnd as string;
    if ("timezone" in body) patch.timezone = body.timezone as string;
    if ("stallHours" in body) patch.stallHours = body.stallHours as number;
    if ("dueSoonHours" in body) patch.dueSoonHours = body.dueSoonHours as number;
    try {
      return { settings: svc.saveSettings(userId, request.params.botId, patch, deps.now()) };
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get<{ Params: { botId: string }; Querystring: { includeRevoked?: string } }>("/api/bots/:botId/goal-policies", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId) return;
    const policies = svc.listPolicies(userId, request.params.botId, request.query.includeRevoked === "1");
    if (!policies) return reply.code(404).send({ error: "找不到 bot" });
    return { policies };
  });

  app.post<{ Params: { botId: string } }>("/api/bots/:botId/goal-policies", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId) return;
    const body = record(request.body);
    try {
      const policy = svc.createPolicy(userId, request.params.botId, {
        goalId: body.goalId,
        mode: body.mode,
        scopeLabel: body.scopeLabel,
        topics: body.topics,
        matchJson: body.matchJson,
      }, deps.now());
      return reply.code(201).send({ policy });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>("/api/goal-policies/:id", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId) return;
    if (!svc.revokePolicy(userId, request.params.id, deps.now())) return reply.code(404).send({ error: "找不到规则" });
    return { ok: true };
  });

  app.post<{ Params: { botId: string } }>("/api/bots/:botId/goals/inspect", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId) return;
    try {
      const now = deps.now();
      const goals = svc.manualInspectGoals(userId, request.params.botId);
      const reasons: Record<string, ["manual"]> = {};
      for (const goal of goals) reasons[goal.id] = ["manual"];
      const result = enqueueGoalInspection(deps, {
        userId,
        botId: request.params.botId,
        triggerSource: "manual",
        triggerKind: "manual",
        goals,
        reasons,
        now,
      });
      return reply.code(202).send(result);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/api/goal-proposals/:id/approve", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId) return;
    const body = record(request.body);
    const direction = typeof body.direction === "string" ? body.direction : undefined;
    try {
      const result = svc.claimProposal(userId, request.params.id, "approve", direction, deps.now());
      if (result.kind === "not_found") return reply.code(404).send({ error: "找不到提案" });
      if (result.kind === "conflict") return reply.code(409).send({ error: "提案已结束，不能再批准" });
      if (result.kind === "idempotent" && result.proposal.executeTaskId) {
        return { proposalId: result.proposal.id, status: result.proposal.status, taskId: result.proposal.executeTaskId, alreadyDecided: true };
      }
      try {
        const taskId = deps.chat.enqueueGoalExecute({
          userId,
          botId: result.proposal.botId,
          proposalId: result.proposal.id,
        });
        svc.attachExecuteTask(userId, result.proposal.id, taskId);
        return {
          proposalId: result.proposal.id,
          status: result.proposal.status,
          taskId,
          ...(result.kind === "idempotent" ? { alreadyDecided: true } : {}),
        };
      } catch (error) {
        if (result.kind === "ok") svc.revertProposalDecision(userId, result.proposal.id);
        throw error;
      }
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/api/goal-proposals/:id/reject", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId) return;
    try {
      const result = svc.claimProposal(userId, request.params.id, "reject", undefined, deps.now());
      if (result.kind === "not_found") return reply.code(404).send({ error: "找不到提案" });
      if (result.kind === "conflict") return reply.code(409).send({ error: "提案已结束，不能再不用" });
      return {
        proposalId: result.proposal.id,
        status: "rejected",
        ...(result.kind === "idempotent" ? { alreadyDecided: true } : {}),
      };
    } catch (error) {
      return fail(reply, error);
    }
  });
}

function executionView(db: AppDatabase, taskId: string | null): {
  taskId: string;
  state: string;
  error: string | null;
  elapsedMs: number | null;
  totalTokens: number | null;
  tokenBudget: number | null;
  costUsd: string | null;
  resultSummary: string;
} | undefined {
  if (!taskId) return undefined;
  const row = db.$client
    .prepare("select id, state, error, started_at as startedAt, ended_at as endedAt, usage_json as usageJson from tasks where id=?")
    .get(taskId) as { id: string; state: string; error: string | null; startedAt: string | null; endedAt: string | null; usageJson: string | null } | undefined;
  if (!row) return undefined;
  let usage: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.usageJson ?? "{}") as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) usage = parsed as Record<string, unknown>;
  } catch {
    usage = {};
  }
  const totalTokens = typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens) ? usage.totalTokens : null;
  const tokenBudget = typeof usage.tokenBudget === "number" && Number.isFinite(usage.tokenBudget) ? usage.tokenBudget : null;
  const activeMs = typeof usage.activeMs === "number" && Number.isFinite(usage.activeMs) ? usage.activeMs : null;
  const elapsedMs = activeMs ?? (row.startedAt && row.endedAt ? Math.max(0, Date.parse(row.endedAt) - Date.parse(row.startedAt)) : null);
  const costUsd = typeof usage.costUsd === "string" || typeof usage.costUsd === "number" ? String(usage.costUsd) : null;
  const msg = db.$client
    .prepare("select content_json as contentJson from messages where task_id=? and role='assistant' order by created_at desc, id desc limit 5")
    .all(taskId) as Array<{ contentJson: string }>;
  let resultSummary = "";
  for (const item of msg) {
    try {
      const parsed = JSON.parse(item.contentJson) as { text?: unknown };
      if (typeof parsed.text === "string" && parsed.text.trim()) {
        resultSummary = parsed.text.trim().slice(0, 500);
        break;
      }
    } catch {
      continue;
    }
  }
  return {
    taskId: row.id,
    state: row.state,
    error: row.error,
    elapsedMs,
    totalTokens,
    tokenBudget,
    costUsd,
    resultSummary,
  };
}