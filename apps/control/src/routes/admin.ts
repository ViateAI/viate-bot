import type { FastifyInstance } from "fastify";
import {
  actorScope,
  createTemplate,
  deleteMachine,
  deleteTemplate,
  listAdminUsers,
  listMachines,
  machineStats,
  provisionUser,
  selfServeProvision,
  rebuildMachine,
  restartMachine,
  startMachine,
  stopMachine,
  updateQuota,
  updateSettings,
  updateTemplate,
  AdminRejected,
  type MachineControl,
  type ProvisionDeps,
} from "../admin/service.js";
import { auditRepository } from "../db/audit.js";
import { ConfinePathError, settingsRepository } from "../db/settings.js";
import { crossUserBotMessagingEnabled, setCrossUserBotMessaging } from "../agent/bot-peer-policy.js";
import { setTaskApprovalGloballyEnabled, taskApprovalGloballyEnabled } from "../approvals/task-grants.js";
import { assertModelLimit, ModelLimitRejected, readModelLimits, saveModelLimit } from "../model-limits.js";
import { ModelRateRejected, readModelRate, saveModelRate } from "../model-rate.js";
import { readGlobalTaskTokenBudget, saveGlobalTaskTokenBudget, TaskBudgetRejected } from "../task-budget.js";
import { readGlobalTaskMaxDurationSec, readGlobalTaskMaxSteps, saveGlobalTaskMaxDurationSec, saveGlobalTaskMaxSteps, TaskLimitRejected } from "../task-limits.js";
import { adminRepository } from "../db/admin.js";
import { users } from "../db/schema.js";
import { eq } from "drizzle-orm";
import { authenticated } from "../auth.js";
import { BotRejected } from "../bot-service.js";
import type { MachineSpec } from "../machines/policy.js";

export function registerAdminRoutes(app: FastifyInstance, deps: ProvisionDeps & { machineControl: MachineControl }): void {
  app.addHook("preHandler", async (request, reply) => {
    const path = request.routeOptions.url ?? "";
    if (!path.startsWith("/api/admin")) return;
    const resolved = authenticated.get(request);
    if (!resolved?.user.isAdmin) return reply.code(404).send({ error: "找不到" });
  });

  app.post("/api/me/provision", async (request, reply) => {
    const resolved = authenticated.get(request);
    if (!resolved) return reply.code(401).send({ error: "未登录" });
    try {
      const result = await selfServeProvision(deps, resolved.user.id);
      return reply.code(201).send(result);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get<{ Querystring: { limit?: string } }>("/api/admin/users", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    try {
      return await listAdminUsers(deps, scope, limitOf(request.query.limit));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/admin/users/provision", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    const body = record(request.body);
    const spec = readSpec(body.spec);
    try {
      const result = await provisionUser(deps, scope, {
        ...(typeof body.userId === "string" ? { userId: body.userId } : {}),
        ...(typeof body.subject === "string" ? { subject: body.subject } : {}),
        ...(typeof body.email === "string" ? { email: body.email } : {}),
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        templateId: typeof body.templateId === "string" ? body.templateId : "",
        ...(typeof body.channelId === "string" ? { channelId: body.channelId } : {}),
        ...(typeof body.model === "string" ? { model: body.model } : {}),
        ...(spec ? { spec } : {}),
        ...(typeof body.maxBots === "number" ? { maxBots: body.maxBots } : {}),
        ...(typeof body.maxConcurrentTasks === "number" ? { maxConcurrentTasks: body.maxConcurrentTasks } : {}),
        ...(typeof body.maxRoutines === "number" ? { maxRoutines: body.maxRoutines } : {}),
        ...("taskTokenBudget" in body && body.taskTokenBudget !== null ? { taskTokenBudget: body.taskTokenBudget as number } : {}),
        ...("taskMaxSteps" in body && body.taskMaxSteps !== null ? { taskMaxSteps: body.taskMaxSteps as number } : {}),
        ...("taskMaxDurationSec" in body && body.taskMaxDurationSec !== null ? { taskMaxDurationSec: body.taskMaxDurationSec as number } : {}),
      });
      return reply.code(201).send(result);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.patch<{ Params: { id: string } }>("/api/admin/users/:id/quota", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    const body = record(request.body);
    const spec = readSpec(body.spec);
    try {
      const budget = body.taskTokenBudget;
      if ("taskTokenBudget" in body && budget !== null && (typeof budget !== "number" || !Number.isInteger(budget) || budget < 0)) {
        return reply.code(400).send({ error: "token 预算必须是非负整数" });
      }
      const steps = body.taskMaxSteps;
      if ("taskMaxSteps" in body && steps !== null && (typeof steps !== "number" || !Number.isInteger(steps) || steps < 0)) {
        return reply.code(400).send({ error: "步数上限必须是非负整数" });
      }
      const duration = body.taskMaxDurationSec;
      if ("taskMaxDurationSec" in body && duration !== null && (typeof duration !== "number" || !Number.isInteger(duration) || duration < 0)) {
        return reply.code(400).send({ error: "时长上限必须是非负整数" });
      }
      updateQuota(deps.db, scope, request.params.id, {
        ...(typeof body.maxBots === "number" ? { maxBots: body.maxBots } : {}),
        ...(typeof body.maxConcurrentTasks === "number" ? { maxConcurrentTasks: body.maxConcurrentTasks } : {}),
        ...(typeof body.maxRoutines === "number" ? { maxRoutines: body.maxRoutines } : {}),
        ...("taskTokenBudget" in body ? { taskTokenBudget: budget === null ? null : (budget as number) } : {}),
        ...("taskMaxSteps" in body ? { taskMaxSteps: steps === null ? null : (steps as number) } : {}),
        ...("taskMaxDurationSec" in body ? { taskMaxDurationSec: duration === null ? null : (duration as number) } : {}),
        ...(spec ? { spec } : {}),
      });
      return { ok: true };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.patch<{ Params: { id: string } }>("/api/admin/users/:id/process-detail", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    const enabled = record(request.body).enabled;
    if (typeof enabled !== "boolean") return reply.code(400).send({ error: "enabled 必须是布尔值" });
    if (!adminRepository(deps.db).findUser(scope, request.params.id)) return reply.code(404).send({ error: "找不到用户" });
    deps.db.update(users).set({ showProcess: enabled }).where(eq(users.id, request.params.id)).run();
    auditRepository(deps.db).write(scope, "user.process_detail", request.params.id, { enabled });
    return { ok: true, enabled };
  });

  app.get("/api/admin/templates", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    return { templates: settingsRepository(deps.db).templates() };
  });

  app.post("/api/admin/templates", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    try {
      const template = createTemplate(deps.db, scope, templateBody(request.body));
      return reply.code(201).send({ template });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.patch<{ Params: { id: string } }>("/api/admin/templates/:id", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    try {
      return { template: updateTemplate(deps.db, scope, request.params.id, templateBody(request.body)) };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>("/api/admin/templates/:id", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    try {
      deleteTemplate(deps.db, scope, request.params.id);
      return { ok: true };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/admin/machines", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    return { machines: await listMachines(deps.db, scope) };
  });

  app.get<{ Params: { id: string } }>("/api/admin/machines/:id/stats", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    try {
      return await machineStats(deps.machineControl, deps.db, scope, request.params.id);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/api/admin/machines/:id/start", async (request, reply) => {
    return act(request, reply, (scope) => startMachine(deps.machineControl, deps.db, scope, request.params.id));
  });

  app.post<{ Params: { id: string } }>("/api/admin/machines/:id/stop", async (request, reply) => {
    return act(request, reply, (scope) => stopMachine(deps.machineControl, deps.db, scope, request.params.id));
  });

  app.post<{ Params: { id: string } }>("/api/admin/machines/:id/restart", async (request, reply) => {
    return act(request, reply, (scope) => restartMachine(deps.machineControl, deps.db, scope, request.params.id));
  });

  app.post<{ Params: { id: string } }>("/api/admin/machines/:id/rebuild", async (request, reply) => {
    return act(request, reply, (scope) => rebuildMachine(deps.machineControl, deps.db, scope, request.params.id));
  });

  app.post<{ Params: { id: string } }>("/api/admin/machines/:id/delete", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    const body = record(request.body);
    const email = typeof body.email === "string" ? body.email : "";
    try {
      await deleteMachine(deps.machineControl, deps.db, scope, request.params.id, email);
      return { ok: true };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/admin/settings", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    const settings = settingsRepository(deps.db);
    return {
      integration: deps.config.integration,
      defaultChannel: settings.defaultChannel(),
      platformPrompt: settings.platformPrompt(),
      modelLimits: readModelLimits(deps.db),
      modelDefaults: {
        contextTokens: deps.config.modelContextTokens,
        maxTokens: deps.config.modelMaxTokens,
      },
      taskTokenBudget: readGlobalTaskTokenBudget(deps.db) ?? deps.config.taskTokenBudget,
      taskMaxSteps: readGlobalTaskMaxSteps(deps.db) ?? deps.config.maxTaskSteps,
      taskMaxDurationSec: readGlobalTaskMaxDurationSec(deps.db) ?? deps.config.maxTaskDurationSec,
      models: deps.config.models,
      provisionDefaults: {
        maxBots: deps.config.defaultMaxBots,
        maxConcurrentTasks: deps.config.defaultMaxConcurrentTasks,
        maxRoutines: deps.config.defaultMaxRoutines,
        models: deps.config.models,
      },
      modelRate: readModelRate(deps.db, {
        userPerMin: deps.config.modelRateUserPerMin,
        botPerMin: deps.config.modelRateBotPerMin,
      }),
      fsConfine: settings.fsConfine(),
      fsConfineConfig: settings.fsConfineConfig(),
      crossUserBotMessaging: crossUserBotMessagingEnabled(deps.db),
      taskApprovalGrants: taskApprovalGloballyEnabled(deps.db),
    };
  });

  app.put("/api/admin/task-approval-grants", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    const enabled = record(request.body).enabled;
    if (typeof enabled !== "boolean") return reply.code(400).send({ error: "enabled 必须是布尔值" });
    setTaskApprovalGloballyEnabled(deps.db, enabled);
    auditRepository(deps.db).write(scope, "settings.task_approval_grants", "settings", { enabled });
    return { taskApprovalGrants: enabled };
  });

  app.put("/api/admin/bot-cross-user", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    const enabled = record(request.body).enabled;
    if (typeof enabled !== "boolean") return reply.code(400).send({ error: "enabled 必须是布尔值" });
    setCrossUserBotMessaging(deps.db, enabled);
    auditRepository(deps.db).write(scope, "bot.cross_user", "settings", { enabled });
    return { crossUserBotMessaging: enabled };
  });

  app.put("/api/admin/fs-confine", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    const body = record(request.body);
    const enabled = body.enabled;
    if (typeof enabled !== "boolean") return reply.code(400).send({ error: "enabled 必须是布尔值" });
    const hasAllow = Object.hasOwn(body, "allow");
    const hasDeny = Object.hasOwn(body, "deny");
    if (hasAllow && !isStringList(body.allow)) return reply.code(400).send({ error: "allow 必须是字符串数组" });
    if (hasDeny && !isStringList(body.deny)) return reply.code(400).send({ error: "deny 必须是字符串数组" });
    try {
      const saved = settingsRepository(deps.db).setFsConfineConfig({
        enabled,
        ...(hasAllow ? { allow: body.allow as string[] } : {}),
        ...(hasDeny ? { deny: body.deny as string[] } : {}),
      });
      auditRepository(deps.db).write(scope, "fs.confine", "settings", {
        enabled: saved.enabled,
        ...(hasAllow ? { allow: saved.allow } : {}),
        ...(hasDeny ? { deny: saved.deny } : {}),
      });
      return { fsConfine: saved.enabled };
    } catch (error) {
      if (error instanceof ConfinePathError) return reply.code(400).send({ error: error.message });
      return sendError(reply, error);
    }
  });

  app.put("/api/admin/model-rate", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    const body = record(request.body);
    try {
      const saved = saveModelRate(deps.db, {
        userPerMin: body.userPerMin as number,
        botPerMin: body.botPerMin as number,
      });
      auditRepository(deps.db).write(scope, "model.rate", "settings", { userPerMin: saved.userPerMin, botPerMin: saved.botPerMin });
      return { modelRate: saved };
    } catch (error) {
      if (error instanceof ModelRateRejected) return reply.code(400).send({ error: error.message });
      return sendError(reply, error);
    }
  });

  app.put("/api/admin/task-token-budget", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    const value = record(request.body).value;
    try {
      const saved = saveGlobalTaskTokenBudget(deps.db, value as number);
      auditRepository(deps.db).write(scope, "task.token_budget", "settings", { value: saved });
      return { taskTokenBudget: saved };
    } catch (error) {
      if (error instanceof TaskBudgetRejected) return reply.code(400).send({ error: error.message });
      return sendError(reply, error);
    }
  });

  app.put("/api/admin/task-max-steps", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    const value = record(request.body).value;
    try {
      const saved = saveGlobalTaskMaxSteps(deps.db, value as number);
      auditRepository(deps.db).write(scope, "task.max_steps", "settings", { value: saved });
      return { taskMaxSteps: saved };
    } catch (error) {
      if (error instanceof TaskLimitRejected) return reply.code(400).send({ error: error.message });
      return sendError(reply, error);
    }
  });

  app.put("/api/admin/task-max-duration-sec", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    const value = record(request.body).value;
    try {
      const saved = saveGlobalTaskMaxDurationSec(deps.db, value as number);
      auditRepository(deps.db).write(scope, "task.max_duration_sec", "settings", { value: saved });
      return { taskMaxDurationSec: saved };
    } catch (error) {
      if (error instanceof TaskLimitRejected) return reply.code(400).send({ error: error.message });
      return sendError(reply, error);
    }
  });

  app.put("/api/admin/model-limits", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    const body = record(request.body);
    const model = typeof body.model === "string" ? body.model : "";
    try {
      const saved = body.clear === true
        ? saveModelLimit(deps.db, model, null)
        : saveModelLimit(deps.db, model, assertModelLimit(body.contextTokens as number, body.maxTokens as number));
      auditRepository(deps.db).write(scope, "model.limits", model, body.clear === true ? { clear: true } : { contextTokens: body.contextTokens, maxTokens: body.maxTokens });
      return { modelLimits: saved };
    } catch (error) {
      if (error instanceof ModelLimitRejected) return reply.code(400).send({ error: error.message });
      return sendError(reply, error);
    }
  });

  app.patch("/api/admin/settings", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    const body = record(request.body);
    try {
      return updateSettings(deps.db, scope, {
        ...(body.defaultChannel === null || typeof body.defaultChannel === "string" ? { defaultChannel: body.defaultChannel } : {}),
        ...(typeof body.platformPrompt === "string" ? { platformPrompt: body.platformPrompt } : {}),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get<{ Querystring: { limit?: string } }>("/api/admin/audit", async (request, reply) => {
    const scope = actor(request);
    if (!scope) return reply.code(404).send({ error: "找不到" });
    return { audit: auditRepository(deps.db).list(scope, limitOf(request.query.limit)) };
  });
}

function actor(request: { id?: string }) {
  const resolved = authenticated.get(request as never);
  if (!resolved?.user.isAdmin) return undefined;
  return actorScope(resolved.user.id);
}

async function act(
  request: { id?: string; params: { id: string } },
  reply: { code: (status: number) => { send: (body: unknown) => unknown } },
  run: (scope: ReturnType<typeof actorScope>) => Promise<void>,
) {
  const scope = actor(request);
  if (!scope) return reply.code(404).send({ error: "找不到" });
  try {
    await run(scope);
    return { ok: true };
  } catch (error) {
    return sendError(reply, error);
  }
}

function templateBody(body: unknown) {
  const recordBody = record(body);
  return {
    ...(typeof recordBody.name === "string" ? { name: recordBody.name } : {}),
    ...(typeof recordBody.description === "string" ? { description: recordBody.description } : {}),
    ...(typeof recordBody.instructions === "string" ? { instructions: recordBody.instructions } : {}),
    ...(typeof recordBody.defaultModel === "string" ? { defaultModel: recordBody.defaultModel } : {}),
    ...(typeof recordBody.welcome === "string" ? { welcome: recordBody.welcome } : {}),
    ...(Array.isArray(recordBody.initialMemories) ? { initialMemories: recordBody.initialMemories.filter((item) => typeof item === "string") } : {}),
  };
}

function readSpec(value: unknown): MachineSpec | undefined {
  if (!value || typeof value !== "object") return undefined;
  const spec = value as { cpu?: unknown; memMb?: unknown; diskGb?: unknown };
  if (typeof spec.cpu !== "number" || typeof spec.memMb !== "number" || typeof spec.diskGb !== "number") return undefined;
  return { cpu: spec.cpu, memMb: spec.memMb, diskGb: spec.diskGb };
}

function limitOf(raw: string | undefined): number {
  const value = raw ? Number(raw) : 50;
  if (!Number.isInteger(value) || value < 1) return 50;
  return Math.min(value, 200);
}

function record(body: unknown): Record<string, unknown> {
  if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  return {};
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function sendError(reply: { code: (status: number) => { send: (body: unknown) => unknown } }, error: unknown) {
  if (error instanceof AdminRejected || error instanceof BotRejected) {
    return reply.code(error.statusCode).send({ error: error.message });
  }
  console.error("管理请求失败", error instanceof Error ? error.message : "unknown");
  return reply.code(500).send({ error: "请求失败" });
}
