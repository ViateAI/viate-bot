import { createHmac } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authenticated } from "../auth.js";
import { encrypt, decrypt } from "../crypto.js";
import { auditRepository } from "../db/audit.js";
import type { AppDatabase } from "../db/index.js";
import { ulid } from "../id.js";
import { adminScope } from "../scope.js";
import { assertPublicHttpsUrl, postPinnedHttps, privateWebhooksAllowed, resolvePinnedAddress, WebhookUrlError } from "./webhook-url.js";

export interface AlertSettings {
  enabled: boolean;
  consecutiveFailureThreshold: number;
  stuckMinutes: number;
  cooldownMinutes: number;
  webhookEnabled: boolean;
  webhookUrl: string | null;
  webhookConfigured: boolean;
  morningDigestEnabled: boolean;
  morningDigestHour: number;
  morningDigestTimezone: string;
  lastDeliveryError: string | null;
}

export interface AlertPatch {
  enabled?: boolean;
  consecutiveFailureThreshold?: number;
  stuckMinutes?: number;
  cooldownMinutes?: number;
  webhookEnabled?: boolean;
  webhookUrl?: string | null;
  webhookSecret?: string | null;
  morningDigestEnabled?: boolean;
  morningDigestHour?: number;
  morningDigestTimezone?: string;
}

const defaults = {
  enabled: false,
  consecutiveFailureThreshold: 2,
  stuckMinutes: 30,
  cooldownMinutes: 30,
  webhookEnabled: false,
  morningDigestEnabled: false,
  morningDigestHour: 8,
  morningDigestTimezone: "UTC",
};

export function readAlertSettings(db: AppDatabase, userId: string): AlertSettings {
  const row = db.$client.prepare(
    `select enabled, consecutive_failure_threshold as consecutiveFailureThreshold, stuck_minutes as stuckMinutes,
            cooldown_minutes as cooldownMinutes, webhook_enabled as webhookEnabled, webhook_url as webhookUrl,
            webhook_secret_enc as webhookSecretEnc, morning_digest_enabled as morningDigestEnabled,
            morning_digest_hour as morningDigestHour, morning_digest_timezone as morningDigestTimezone,
            last_delivery_error as lastDeliveryError
     from routine_alert_settings where user_id=?`,
  ).get(userId) as {
    enabled: number; consecutiveFailureThreshold: number; stuckMinutes: number; cooldownMinutes: number;
    webhookEnabled: number; webhookUrl: string | null; webhookSecretEnc: string | null;
    morningDigestEnabled: number; morningDigestHour: number; morningDigestTimezone: string;
    lastDeliveryError: string | null;
  } | undefined;
  if (!row) {
    return { ...defaults, webhookUrl: null, webhookConfigured: false, lastDeliveryError: null };
  }
  return {
    enabled: row.enabled === 1,
    consecutiveFailureThreshold: row.consecutiveFailureThreshold,
    stuckMinutes: row.stuckMinutes,
    cooldownMinutes: row.cooldownMinutes,
    webhookEnabled: row.webhookEnabled === 1,
    webhookUrl: row.webhookUrl,
    webhookConfigured: Boolean(row.webhookSecretEnc),
    morningDigestEnabled: row.morningDigestEnabled === 1,
    morningDigestHour: row.morningDigestHour,
    morningDigestTimezone: row.morningDigestTimezone,
    lastDeliveryError: row.lastDeliveryError,
  };
}

export async function saveAlertSettings(
  db: AppDatabase,
  key: Buffer,
  userId: string,
  patch: AlertPatch,
  now: Date,
  options: { resolve?: (host: string) => Promise<string[]>; allowPrivate?: boolean } = {},
): Promise<AlertSettings> {
  const current = readAlertSettings(db, userId);
  const next = {
    enabled: patch.enabled ?? current.enabled,
    consecutiveFailureThreshold: patch.consecutiveFailureThreshold ?? current.consecutiveFailureThreshold,
    stuckMinutes: patch.stuckMinutes ?? current.stuckMinutes,
    cooldownMinutes: patch.cooldownMinutes ?? current.cooldownMinutes,
    webhookEnabled: patch.webhookEnabled ?? current.webhookEnabled,
    webhookUrl: patch.webhookUrl === undefined ? current.webhookUrl : patch.webhookUrl,
    morningDigestEnabled: patch.morningDigestEnabled ?? current.morningDigestEnabled,
    morningDigestHour: patch.morningDigestHour ?? current.morningDigestHour,
    morningDigestTimezone: patch.morningDigestTimezone ?? current.morningDigestTimezone,
  };
  if (!Number.isInteger(next.consecutiveFailureThreshold) || next.consecutiveFailureThreshold < 1) throw new WebhookUrlError("连续失败阈值必须是正整数");
  if (!Number.isInteger(next.stuckMinutes) || next.stuckMinutes < 1) throw new WebhookUrlError("卡死分钟数必须是正整数");
  if (!Number.isInteger(next.cooldownMinutes) || next.cooldownMinutes < 1) throw new WebhookUrlError("冷却分钟数必须是正整数");
  if (!Number.isInteger(next.morningDigestHour) || next.morningDigestHour < 0 || next.morningDigestHour > 23) throw new WebhookUrlError("晨间汇总小时必须是 0 到 23");
  assertTimezone(next.morningDigestTimezone);
  const url = next.webhookUrl?.trim() ? next.webhookUrl.trim() : null;
  if (next.webhookEnabled && !url) throw new WebhookUrlError("开启外发前需要 https 地址");
  if (url) await assertPublicHttpsUrl(url, { ...options, allowPrivate: options.allowPrivate ?? privateWebhooksAllowed() });
  const existing = db.$client.prepare("select webhook_secret_enc as secretEnc from routine_alert_settings where user_id=?").get(userId) as { secretEnc: string | null } | undefined;
  let secretEnc = existing?.secretEnc ?? null;
  if (patch.webhookSecret !== undefined) secretEnc = patch.webhookSecret ? encrypt(key, patch.webhookSecret) : null;
  const updatedAt = now.toISOString();
  db.$client.prepare(
    `insert into routine_alert_settings (
       user_id, enabled, consecutive_failure_threshold, stuck_minutes, cooldown_minutes,
       webhook_enabled, webhook_url, webhook_secret_enc, morning_digest_enabled, morning_digest_hour,
       morning_digest_timezone, last_delivery_error, updated_at
     ) values (?,?,?,?,?,?,?,?,?,?,?,?,?)
     on conflict(user_id) do update set
       enabled=excluded.enabled, consecutive_failure_threshold=excluded.consecutive_failure_threshold,
       stuck_minutes=excluded.stuck_minutes, cooldown_minutes=excluded.cooldown_minutes,
       webhook_enabled=excluded.webhook_enabled, webhook_url=excluded.webhook_url,
       webhook_secret_enc=excluded.webhook_secret_enc, morning_digest_enabled=excluded.morning_digest_enabled,
       morning_digest_hour=excluded.morning_digest_hour, morning_digest_timezone=excluded.morning_digest_timezone,
       updated_at=excluded.updated_at`,
  ).run(
    userId, next.enabled ? 1 : 0, next.consecutiveFailureThreshold, next.stuckMinutes, next.cooldownMinutes,
    next.webhookEnabled ? 1 : 0, url, secretEnc, next.morningDigestEnabled ? 1 : 0, next.morningDigestHour,
    next.morningDigestTimezone, null, updatedAt,
  );
  auditRepository(db).write(adminScope(userId), "routine_alert.change", userId, {
    enabled: next.enabled,
    webhookEnabled: next.webhookEnabled,
    morningDigestEnabled: next.morningDigestEnabled,
  });
  return readAlertSettings(db, userId);
}

export function signAlertBody(secret: string, timestamp: string, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

export async function postAlertWebhook(
  db: AppDatabase,
  key: Buffer,
  userId: string,
  payload: { kind: string; routineId: string | null; runId: string | null; summary: string; at: string },
  options: { fetch?: typeof fetch; resolve?: (host: string) => Promise<string[]>; allowPrivate?: boolean } = {},
): Promise<void> {
  const row = db.$client.prepare(
    "select webhook_enabled as enabled, webhook_url as url, webhook_secret_enc as secretEnc from routine_alert_settings where user_id=?",
  ).get(userId) as { enabled: number; url: string | null; secretEnc: string | null } | undefined;
  if (!row?.enabled || !row.url) return;
  const body = JSON.stringify(payload);
  try {
    const target: { resolve?: (host: string) => Promise<string[]>; allowPrivate?: boolean } = { allowPrivate: options.allowPrivate ?? privateWebhooksAllowed() };
    if (options.resolve) target.resolve = options.resolve;
    const url = await assertPublicHttpsUrl(row.url, target);
    const pinned = await resolvePinnedAddress(url, target);
    const timestamp = String(Math.floor(Date.parse(payload.at) / 1000));
    const headers: Record<string, string> = { "content-type": "application/json", "x-viate-timestamp": timestamp };
    if (row.secretEnc) headers["x-viate-signature"] = `sha256=${signAlertBody(decrypt(key, row.secretEnc), timestamp, body)}`;
    const response = options.fetch
      ? await options.fetch(url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(10_000) })
      : pinned
        ? await postPinnedHttps(url, pinned, body, headers)
        : await fetch(url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`外发返回 ${response.status}`);
    db.$client.prepare("update routine_alert_settings set last_delivery_error=null where user_id=?").run(userId);
  } catch (error) {
    const message = error instanceof Error ? error.message : "外发失败";
    db.$client.prepare("update routine_alert_settings set last_delivery_error=? where user_id=?").run(message.slice(0, 200), userId);
  }
}

export function notifyRoutine(
  db: AppDatabase,
  input: { userId: string; botId: string | null; routineId: string | null; runId: string | null; kind: string; summary: string; at: string },
): void {
  db.$client.prepare(
    `insert into notifications (id,user_id,bot_id,task_id,kind,created_at,routine_id,routine_run_id,summary)
     values (?,?,?,null,?,?,?,?,?)`,
  ).run(ulid(), input.userId, input.botId, input.kind, input.at, input.routineId, input.runId, input.summary.slice(0, 200));
}

/** 同一故障只记一次。卡住仍在持续时，冷却结束后可以再提醒一次。 */
export function claimAlertDelivery(db: AppDatabase, userId: string, dedupeKey: string, kind: string, routineId: string | null, now: Date, cooldownMs: number): boolean {
  const existing = db.$client.prepare(
    "select delivered_at as deliveredAt from routine_alert_deliveries where user_id=? and dedupe_key=?",
  ).get(userId, dedupeKey) as { deliveredAt: string } | undefined;
  const at = now.toISOString();
  if (existing) {
    if (kind !== "routine_stuck" || now.getTime() - Date.parse(existing.deliveredAt) < cooldownMs) return false;
    db.$client.prepare("update routine_alert_deliveries set delivered_at=?, kind=? where user_id=? and dedupe_key=?").run(at, kind, userId, dedupeKey);
    return true;
  }
  try {
    db.$client.prepare(
      "insert into routine_alert_deliveries (id,user_id,dedupe_key,kind,routine_id,delivered_at) values (?,?,?,?,?,?)",
    ).run(ulid(), userId, dedupeKey, kind, routineId, at);
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) return false;
    throw error;
  }
}

export function registerAlertRoutes(
  app: FastifyInstance,
  deps: { db: AppDatabase; key: Buffer; now: () => Date; resolve?: (host: string) => Promise<string[]>; fetch?: typeof fetch },
): void {
  const user = (request: FastifyRequest, reply: FastifyReply): string | undefined => {
    const session = authenticated.get(request);
    if (!session) { reply.code(401).send({ error: "未登录" }); return undefined; }
    return session.user.id;
  };
  app.get("/api/routine-alerts/settings", async (request, reply) => {
    const id = user(request, reply);
    if (!id) return;
    return { settings: readAlertSettings(deps.db, id) };
  });
  app.put("/api/routine-alerts/settings", async (request, reply) => {
    const id = user(request, reply);
    if (!id) return;
    const patch = request.body as AlertPatch | null;
    if (!patch || typeof patch !== "object") return reply.code(400).send({ error: "需要设置" });
    try {
      const target: { resolve?: (host: string) => Promise<string[]> } = {};
      if (deps.resolve) target.resolve = deps.resolve;
      return { settings: await saveAlertSettings(deps.db, deps.key, id, patch, deps.now(), target) };
    } catch (error) {
      if (error instanceof WebhookUrlError) return reply.code(400).send({ error: error.message });
      throw error;
    }
  });
  app.post("/api/routine-alerts/test", async (request, reply) => {
    const id = user(request, reply);
    if (!id) return;
    const settings = readAlertSettings(deps.db, id);
    if (!settings.webhookEnabled || !settings.webhookUrl) return reply.code(400).send({ error: "外发未开启" });
    await postAlertWebhook(deps.db, deps.key, id, {
      kind: "routine_watchdog",
      routineId: null,
      runId: null,
      summary: "这是一条测试告警",
      at: deps.now().toISOString(),
    }, outbound(deps));
    return { settings: readAlertSettings(deps.db, id) };
  });
}

function assertTimezone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
  } catch {
    throw new WebhookUrlError("无效的时区");
  }
}

function outbound(deps: { fetch?: typeof fetch; resolve?: (host: string) => Promise<string[]> }): { fetch?: typeof fetch; resolve?: (host: string) => Promise<string[]> } {
  const target: { fetch?: typeof fetch; resolve?: (host: string) => Promise<string[]> } = {};
  if (deps.fetch) target.fetch = deps.fetch;
  if (deps.resolve) target.resolve = deps.resolve;
  return target;
}
