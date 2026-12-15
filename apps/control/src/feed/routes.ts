import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authenticated } from "../auth.js";
import type { PendingApprovalView } from "../approvals/gate.js";
import type { ChatService } from "../agent/service.js";
import type { AppDatabase } from "../db/index.js";
import type { ActiveRun } from "../task-limits.js";
import { listAdminFeed, type AdminFeedCategory } from "./admin-query.js";
import { feedEnabled } from "./enabled.js";
import { FeedError } from "./errors.js";
import { setBotFeedMode, type FeedMode } from "./preferences.js";
import { feedTaskDetail, listFeed, type FeedKind, type FeedScope } from "./query.js";
import { retryTask } from "./retry.js";

const KINDS: Record<FeedKind, true> = { all: true, running: true, pending: true, succeeded: true, failed: true, anomaly: true, digest: true };
const SCOPES: Record<FeedScope, true> = { all: true, followed: true };
const MODES: Record<FeedMode, true> = { normal: true, followed: true, muted: true };
const ADMIN_CATEGORIES: Record<AdminFeedCategory, true> = {
  all: true,
  audit: true,
  event: true,
  publish: true,
  push: true,
  machine: true,
  anomaly: true,
};

export function registerFeedRoutes(
  app: FastifyInstance,
  deps: {
    db: AppDatabase;
    now: () => Date;
    listPending: (userId: string) => Promise<PendingApprovalView[]>;
    liveRun?: (taskId: string) => ActiveRun | undefined;
    chat: Pick<ChatService, "send" | "enqueueRoutine">;
  },
): void {
  app.get<{ Querystring: { botId?: string; kind?: string; scope?: string; cursor?: string; limit?: string } }>("/api/feed", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId || closed(deps.db, reply)) return;
    try {
      return await listFeed(deps, {
        userId,
        ...(request.query.botId ? { botId: request.query.botId } : {}),
        kind: kindOf(request.query.kind),
        scope: scopeOf(request.query.scope),
        ...(request.query.cursor ? { cursor: request.query.cursor } : {}),
        limit: limitOf(request.query.limit),
      });
    } catch (error) {
      return sendFeedError(reply, error);
    }
  });

  app.get<{ Params: { taskId: string } }>("/api/feed/tasks/:taskId/detail", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId || closed(deps.db, reply)) return;
    const detail = feedTaskDetail(deps.db, userId, request.params.taskId);
    if (!detail) return reply.code(404).send({ error: "找不到任务" });
    return detail;
  });

  app.put<{ Params: { botId: string } }>("/api/feed/preferences/bots/:botId", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId || closed(deps.db, reply)) return;
    const mode = record(request.body).mode;
    if (typeof mode !== "string" || !MODES[mode as FeedMode]) return reply.code(400).send({ error: "无效的显示方式" });
    const saved = setBotFeedMode(deps.db, userId, request.params.botId, mode as FeedMode, deps.now());
    if (!saved) return reply.code(404).send({ error: "找不到 bot" });
    return { mode: saved };
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/retry", async (request, reply) => {
    const userId = user(request, reply);
    if (!userId || closed(deps.db, reply)) return;
    try {
      const result = await retryTask(deps, userId, request.params.id);
      return reply.code(202).send(result);
    } catch (error) {
      return sendFeedError(reply, error);
    }
  });

  app.get<{ Querystring: { category?: string; cursor?: string; limit?: string } }>("/api/admin/feed", async (request, reply) => {
    const auth = authenticated.get(request);
    if (!auth?.user.isAdmin) return reply.code(404).send({ error: "找不到" });
    if (closed(deps.db, reply)) return;
    const category = request.query.category ?? "all";
    if (!ADMIN_CATEGORIES[category as AdminFeedCategory]) return reply.code(400).send({ error: "无效的类型" });
    try {
      return listAdminFeed(deps.db, {
        now: deps.now(),
        category: category as AdminFeedCategory,
        ...(request.query.cursor ? { cursor: request.query.cursor } : {}),
        limit: limitOf(request.query.limit),
      });
    } catch (error) {
      return sendFeedError(reply, error);
    }
  });
}

function user(request: FastifyRequest, reply: FastifyReply): string | undefined {
  const auth = authenticated.get(request);
  if (!auth) {
    reply.code(401).send({ error: "未登录" });
    return undefined;
  }
  return auth.user.id;
}

function closed(db: AppDatabase, reply: FastifyReply): boolean {
  if (feedEnabled(db)) return false;
  reply.code(404).send({ error: "找不到" });
  return true;
}

function kindOf(value: string | undefined): FeedKind {
  if (value === undefined || value === "") return "all";
  if (KINDS[value as FeedKind]) return value as FeedKind;
  throw new FeedError("无效的类型", 400);
}

function scopeOf(value: string | undefined): FeedScope {
  if (value === undefined || value === "") return "all";
  if (SCOPES[value as FeedScope]) return value as FeedScope;
  throw new FeedError("无效的范围", 400);
}

function limitOf(value: string | undefined): number {
  if (value === undefined || value === "") return 30;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) throw new FeedError("无效的分页", 400);
  return parsed;
}

function sendFeedError(reply: FastifyReply, error: unknown) {
  if (error instanceof FeedError) return reply.code(error.statusCode).send({ error: error.message });
  throw error;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) copy[key] = item;
  return copy;
}
