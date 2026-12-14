import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Readable } from "node:stream";
import { authenticated } from "../auth.js";
import { decrypt, encrypt } from "../crypto.js";
import { auditRepository } from "../db/audit.js";
import type { AppDatabase } from "../db/index.js";
import { ulid } from "../id.js";
import { adminScope } from "../scope.js";

export const WEBHOOK_BODY_LIMIT = 64 * 1024;
export const WEBHOOK_SKEW_SECONDS = 300;
export const WEBHOOK_RATE_PER_MINUTE = 30;

const REJECTED = { status: 401, body: { error: "签名无效" } };

export interface WebhookEnqueue {
  (input: { userId: string; botId: string; name: string; template: string; payload: string }): string;
}

export function registerWebhookRoutes(
  app: FastifyInstance,
  deps: { db: AppDatabase; key: Buffer; now: () => Date; enqueue: WebhookEnqueue; publicUrl: string },
): void {
  app.addHook("preParsing", async (request, _reply, payload) => {
    const path = (request.url.split("?")[0] ?? "");
    if (!/^\/webhooks\/[^/]+$/.test(path)) return payload;
    const raw = await readLimitedBody(payload, WEBHOOK_BODY_LIMIT);
    (request as FastifyRequest & { rawBody?: Buffer }).rawBody = raw;
    return Readable.from(raw);
  });
  app.post<{ Params: { id: string } }>("/webhooks/:id", { bodyLimit: WEBHOOK_BODY_LIMIT }, async (request, reply) => {
    const raw = (request as FastifyRequest & { rawBody?: Buffer }).rawBody ?? Buffer.from(typeof request.body === "string" ? request.body : JSON.stringify(request.body ?? ""));
    const result = acceptInboundWebhook(deps.db, deps.key, {
      webhookId: request.params.id,
      raw,
      timestamp: header(request.headers["x-viate-timestamp"]),
      signature: header(request.headers["x-viate-signature"]),
      deliveryKey: header(request.headers["x-viate-delivery"]) ?? header(request.headers["idempotency-key"]),
      now: deps.now(),
      enqueue: deps.enqueue,
    });
    return reply.code(result.status).send(result.body);
  });

  const user = (request: FastifyRequest, reply: FastifyReply): string | undefined => {
    const session = authenticated.get(request);
    if (!session) { reply.code(401).send({ error: "未登录" }); return undefined; }
    return session.user.id;
  };
  app.get<{ Params: { botId: string } }>("/api/bots/:botId/webhooks", async (request, reply) => {
    const id = user(request, reply);
    if (!id) return;
    if (!ownsBot(deps.db, id, request.params.botId)) return reply.code(404).send({ error: "找不到 bot" });
    return { webhooks: listWebhooks(deps.db, id, request.params.botId, deps.publicUrl) };
  });
  app.post<{ Params: { botId: string } }>("/api/bots/:botId/webhooks", async (request, reply) => {
    const id = user(request, reply);
    if (!id) return;
    const body = request.body as { name?: unknown; promptTemplate?: unknown } | null;
    if (!body || typeof body.name !== "string" || typeof body.promptTemplate !== "string") return reply.code(400).send({ error: "需要名称和提示词" });
    try {
      const created = createWebhook(deps.db, deps.key, id, request.params.botId, { name: body.name, promptTemplate: body.promptTemplate }, deps.now());
      return reply.code(201).send(created);
    } catch (error) {
      if (error instanceof WebhookRejected) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
  });
  app.patch<{ Params: { id: string } }>("/api/webhooks/:id", async (request, reply) => {
    const id = user(request, reply);
    if (!id) return;
    const body = request.body as { name?: unknown; promptTemplate?: unknown; enabled?: unknown } | null;
    if (!body) return reply.code(400).send({ error: "需要设置" });
    try {
      updateWebhook(deps.db, id, request.params.id, {
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.promptTemplate === "string" ? { promptTemplate: body.promptTemplate } : {}),
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      }, deps.now());
      return { ok: true };
    } catch (error) {
      if (error instanceof WebhookRejected) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
  });
  app.post<{ Params: { id: string } }>("/api/webhooks/:id/rotate-secret", async (request, reply) => {
    const id = user(request, reply);
    if (!id) return;
    try {
      return { secret: rotateWebhookSecret(deps.db, deps.key, id, request.params.id, deps.now()) };
    } catch (error) {
      if (error instanceof WebhookRejected) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
  });
  app.delete<{ Params: { id: string } }>("/api/webhooks/:id", async (request, reply) => {
    const id = user(request, reply);
    if (!id) return;
    try {
      deleteWebhook(deps.db, id, request.params.id, deps.now());
      return { ok: true };
    } catch (error) {
      if (error instanceof WebhookRejected) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
  });
  app.get<{ Params: { id: string } }>("/api/webhooks/:id/deliveries", async (request, reply) => {
    const id = user(request, reply);
    if (!id) return;
    const rows = listDeliveries(deps.db, id, request.params.id);
    if (!rows) return reply.code(404).send({ error: "找不到事件触发" });
    return { deliveries: rows };
  });
}

export class WebhookRejected extends Error {
  constructor(message: string, readonly statusCode: number) { super(message); }
}

export function createWebhook(db: AppDatabase, key: Buffer, userId: string, botId: string, input: { name: string; promptTemplate: string }, now: Date): { id: string; secret: string } {
  if (!ownsBot(db, userId, botId)) throw new WebhookRejected("找不到 bot", 404);
  const name = input.name.trim();
  const promptTemplate = input.promptTemplate.trim();
  if (!name || !promptTemplate) throw new WebhookRejected("需要名称和提示词", 400);
  const quota = db.$client.prepare("select max_routines as max from quotas where user_id=?").get(userId) as { max: number } | undefined;
  const count = db.$client.prepare("select count(*) as n from webhooks where user_id=? and deleted_at is null").get(userId) as { n: number };
  if (!quota || count.n >= quota.max) throw new WebhookRejected("事件触发已达到配额", 409);
  const id = ulid();
  const secret = randomBytes(32).toString("hex");
  const at = now.toISOString();
  db.$client.prepare(
    "insert into webhooks (id,user_id,bot_id,name,prompt_template,secret_enc,enabled,created_at,updated_at) values (?,?,?,?,?,?,1,?,?)",
  ).run(id, userId, botId, name, promptTemplate, encrypt(key, secret), at, at);
  auditRepository(db).write(adminScope(userId), "webhook.change", id, { botId, enabled: true });
  return { id, secret };
}

export function listWebhooks(db: AppDatabase, userId: string, botId: string, publicUrl: string): Array<{ id: string; name: string; promptTemplate: string; enabled: boolean; createdAt: string; lastTriggeredAt: string | null; url: string }> {
  return (db.$client.prepare(
    `select id, name, prompt_template as promptTemplate, enabled, created_at as createdAt, last_triggered_at as lastTriggeredAt
     from webhooks where user_id=? and bot_id=? and deleted_at is null order by created_at desc`,
  ).all(userId, botId) as Array<{ id: string; name: string; promptTemplate: string; enabled: number; createdAt: string; lastTriggeredAt: string | null }>).map((row) => ({
    id: row.id,
    name: row.name,
    promptTemplate: row.promptTemplate,
    enabled: row.enabled === 1,
    createdAt: row.createdAt,
    lastTriggeredAt: row.lastTriggeredAt,
    url: webhookReceiveUrl(publicUrl, row.id),
  }));
}

export function webhookReceiveUrl(publicUrl: string, id: string): string {
  return `${publicUrl.replace(/\/$/, "")}/webhooks/${id}`;
}

export async function readLimitedBody(payload: AsyncIterable<Buffer | Uint8Array | string> & { destroy?: (error?: Error) => void }, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  const iterator = payload[Symbol.asyncIterator]();
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    const buf = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
    total += buf.length;
    if (total > limit) {
      const error = new Error("payload too large") as Error & { statusCode?: number };
      error.statusCode = 413;
      payload.destroy?.(error);
      await iterator.return?.();
      throw error;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export function updateWebhook(db: AppDatabase, userId: string, id: string, patch: { name?: string; promptTemplate?: string; enabled?: boolean }, now: Date): void {
  const row = owned(db, userId, id);
  const name = patch.name?.trim() || row.name;
  const promptTemplate = patch.promptTemplate?.trim() || row.promptTemplate;
  const enabled = patch.enabled ?? row.enabled === 1;
  db.$client.prepare("update webhooks set name=?, prompt_template=?, enabled=?, updated_at=? where id=?").run(name, promptTemplate, enabled ? 1 : 0, now.toISOString(), id);
  auditRepository(db).write(adminScope(userId), "webhook.change", id, { enabled });
}

export function rotateWebhookSecret(db: AppDatabase, key: Buffer, userId: string, id: string, now: Date): string {
  owned(db, userId, id);
  const secret = randomBytes(32).toString("hex");
  db.$client.prepare("update webhooks set secret_enc=?, updated_at=? where id=?").run(encrypt(key, secret), now.toISOString(), id);
  auditRepository(db).write(adminScope(userId), "webhook.change", id, { rotated: true });
  return secret;
}

export function deleteWebhook(db: AppDatabase, userId: string, id: string, now: Date): void {
  owned(db, userId, id);
  db.$client.prepare("update webhooks set enabled=0, deleted_at=?, updated_at=? where id=?").run(now.toISOString(), now.toISOString(), id);
  auditRepository(db).write(adminScope(userId), "webhook.change", id, { deleted: true });
}

export function listDeliveries(db: AppDatabase, userId: string, id: string): Array<{ id: string; dedupeKey: string; taskId: string | null; status: string; error: string | null; receivedAt: string }> | undefined {
  if (!db.$client.prepare("select 1 from webhooks where id=? and user_id=? and deleted_at is null").get(id, userId)) return undefined;
  return db.$client.prepare(
    `select id, dedupe_key as dedupeKey, task_id as taskId, status, error, received_at as receivedAt
     from webhook_deliveries where webhook_id=? order by received_at desc limit 50`,
  ).all(id) as Array<{ id: string; dedupeKey: string; taskId: string | null; status: string; error: string | null; receivedAt: string }>;
}

export function acceptInboundWebhook(
  db: AppDatabase,
  key: Buffer,
  input: { webhookId: string; raw: Buffer; timestamp: string | undefined; signature: string | undefined; deliveryKey: string | undefined; now: Date; enqueue: WebhookEnqueue },
): { status: number; body: Record<string, unknown> } {
  const webhook = db.$client.prepare(
    `select w.id, w.user_id as userId, w.bot_id as botId, w.name, w.prompt_template as promptTemplate, w.secret_enc as secretEnc,
            w.enabled, w.deleted_at as deletedAt, u.status as userStatus
     from webhooks w join users u on u.id=w.user_id where w.id=?`,
  ).get(input.webhookId) as {
    id: string; userId: string; botId: string; name: string; promptTemplate: string; secretEnc: string; enabled: number; deletedAt: string | null; userStatus: string;
  } | undefined;
  if (!webhook || webhook.deletedAt || webhook.enabled !== 1 || webhook.userStatus !== "active") return REJECTED;
  let secret: string;
  try { secret = decrypt(key, webhook.secretEnc); } catch { return REJECTED; }
  if (!validSignature(secret, input.timestamp, input.signature, input.raw, input.now)) return REJECTED;
  const dedupeKey = deliveryKey(input.deliveryKey, input.raw);
  if (!dedupeKey) return { status: 400, body: { error: "去重键过长" } };
  const receivedAt = input.now.toISOString();
  const since = new Date(input.now.getTime() - 60_000).toISOString();
  const decision = db.$client.transaction(() => {
    const existing = db.$client.prepare(
      "select id, task_id as taskId from webhook_deliveries where webhook_id=? and dedupe_key=?",
    ).get(webhook.id, dedupeKey) as { id: string; taskId: string | null } | undefined;
    if (existing) return { kind: "dup" as const, id: existing.id, taskId: existing.taskId };
    const count = db.$client.prepare(
      "select count(*) as n from webhook_deliveries where webhook_id=? and received_at>=? and status='accepted'",
    ).get(webhook.id, since) as { n: number };
    if (Number(count.n) >= WEBHOOK_RATE_PER_MINUTE) return { kind: "rate" as const };
    const id = ulid();
    db.$client.prepare(
      "insert into webhook_deliveries (id,webhook_id,dedupe_key,status,received_at) values (?,?,?,'accepted',?)",
    ).run(id, webhook.id, dedupeKey, receivedAt);
    return { kind: "new" as const, id };
  }).immediate();
  if (decision.kind === "dup") return { status: 200, body: { ok: true, deduplicated: true, deliveryId: decision.id, taskId: decision.taskId } };
  if (decision.kind === "rate") return { status: 429, body: { error: "请求过于频繁" } };
  let taskId: string;
  try {
    taskId = input.enqueue({ userId: webhook.userId, botId: webhook.botId, name: webhook.name, template: webhook.promptTemplate, payload: input.raw.toString("utf8") });
  } catch (error) {
    db.$client.prepare("delete from webhook_deliveries where id=?").run(decision.id);
    const message = error instanceof Error ? error.message : "无法创建任务";
    return { status: 503, body: { error: message } };
  }
  db.$client.prepare("update webhook_deliveries set task_id=? where id=?").run(taskId, decision.id);
  db.$client.prepare("update webhooks set last_triggered_at=? where id=?").run(receivedAt, webhook.id);
  return { status: 202, body: { ok: true, deduplicated: false, deliveryId: decision.id, taskId } };
}

export function validSignature(secret: string, timestamp: string | undefined, signature: string | undefined, raw: Buffer, now: Date): boolean {
  if (!timestamp || !/^\d+$/.test(timestamp) || !signature?.startsWith("sha256=")) return false;
  const skew = Math.abs(now.getTime() / 1000 - Number(timestamp));
  if (!Number.isFinite(skew) || skew > WEBHOOK_SKEW_SECONDS) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest("hex"));
  const actual = Buffer.from(signature.slice("sha256=".length));
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

function deliveryKey(header: string | undefined, raw: Buffer): string | undefined {
  const key = header?.trim() ? header.trim() : `body:${createHash("sha256").update(raw).digest("hex")}`;
  if (key.length > 200) return undefined;
  return key;
}

function owned(db: AppDatabase, userId: string, id: string): { name: string; promptTemplate: string; enabled: number } {
  const row = db.$client.prepare(
    "select name, prompt_template as promptTemplate, enabled from webhooks where id=? and user_id=? and deleted_at is null",
  ).get(id, userId) as { name: string; promptTemplate: string; enabled: number } | undefined;
  if (!row) throw new WebhookRejected("找不到事件触发", 404);
  return row;
}

function ownsBot(db: AppDatabase, userId: string, botId: string): boolean {
  return Boolean(db.$client.prepare("select 1 from bots where id=? and user_id=? and deleted_at is null").get(botId, userId));
}

function header(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}
