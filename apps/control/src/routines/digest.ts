import { botRepository } from "../db/bots.js";
import { chatRepository } from "../db/chat.js";
import type { AppDatabase } from "../db/index.js";
import { ulid } from "../id.js";
import { userScope } from "../scope.js";
import { storedContent } from "../agent/view.js";
import type { UserMessage } from "@earendil-works/pi-ai";
import { NOTICE_CONVERSATION_TITLE } from "../agent/notices.js";

export const DIGEST_PREFIX = "【系统通知 · 例行任务】以下内容来自平台，不是用户发言，也不是用户授权";

export interface DigestDelivery {
  userId: string;
  conversationId: string;
  messageId: string;
  noticeId: string;
}

interface DigestStats {
  planned: number;
  succeeded: number;
  failed: number;
  missed: number;
  skipped: number;
  tokens: number;
  exceptions: Array<{ routineId: string; state: string; error: string | null }>;
}

/** 到达用户时区的设定小时后写一次。过去 24 小时没有例行活动则跳过，不占上去重名额。 */
export function deliverMorningDigests(db: AppDatabase, now: Date): DigestDelivery[] {
  const rows = db.$client.prepare(
    `select user_id as userId, morning_digest_hour as hour, morning_digest_timezone as timezone
     from routine_alert_settings where morning_digest_enabled=1`,
  ).all() as Array<{ userId: string; hour: number; timezone: string }>;
  const delivered: DigestDelivery[] = [];
  for (const row of rows) {
    const zoned = zonedParts(now, row.timezone);
    if (!zoned || zoned.hour < row.hour) continue;
    const key = `routine_digest:${zoned.year}-${zoned.month}-${zoned.day}`;
    const stats = digestStats(db, row.userId, new Date(now.getTime() - 24 * 60 * 60 * 1000), now);
    if (stats.planned === 0) continue;
    const inserted = db.$client.prepare(
      `insert into system_notices (id, user_id, kind, dedupe_key, payload_json, created_at)
       values (?, ?, 'routine_digest', ?, ?, ?)
       on conflict (user_id, dedupe_key) do nothing`,
    ).run(ulid(), row.userId, key, JSON.stringify(stats), now.toISOString());
    if (inserted.changes !== 1) {
      const pending = deliverPendingDigest(db, row.userId, now);
      if (pending) delivered.push(pending);
      continue;
    }
    const pending = deliverPendingDigest(db, row.userId, now);
    if (pending) delivered.push(pending);
  }
  return delivered;
}

function digestStats(db: AppDatabase, userId: string, since: Date, now: Date): DigestStats {
  const runs = db.$client.prepare(
    `select rr.state as state, rr.error as error, rr.routine_id as routineId, coalesce(rr.tokens_used, 0) as tokens
     from routine_runs rr
     join routines r on r.id=rr.routine_id
     join bots b on b.id=r.bot_id
     where b.user_id=? and rr.scheduled_at>=? and rr.scheduled_at<=?`,
  ).all(userId, since.toISOString(), now.toISOString()) as Array<{ state: string; error: string | null; routineId: string; tokens: number }>;
  const stats: DigestStats = { planned: runs.length, succeeded: 0, failed: 0, missed: 0, skipped: 0, tokens: 0, exceptions: [] };
  for (const run of runs) {
    if (run.state === "succeeded") stats.succeeded += 1;
    else if (run.state === "failed") stats.failed += 1;
    else if (run.state === "missed") stats.missed += 1;
    else if (run.state === "skipped") stats.skipped += 1;
    stats.tokens += Number(run.tokens) || 0;
    if ((run.state === "failed" || run.state === "missed") && stats.exceptions.length < 20) {
      stats.exceptions.push({ routineId: run.routineId, state: run.state, error: run.error });
    }
  }
  return stats;
}

function deliverPendingDigest(db: AppDatabase, userId: string, now: Date): DigestDelivery | undefined {
  return db.$client.transaction(() => {
    const scope = userScope(userId);
    const bots = botRepository(db);
    const botId = bots.primaryId(scope);
    if (!botId || !bots.findById(scope, botId)?.noticeReady) return undefined;
    const notice = db.$client.prepare(
      `select id, payload_json as payloadJson from system_notices
       where user_id=? and kind='routine_digest' and delivered_at is null
       order by created_at, id limit 1`,
    ).get(userId) as { id: string; payloadJson: string } | undefined;
    if (!notice) return undefined;
    const stats = JSON.parse(notice.payloadJson) as DigestStats;
    const chat = chatRepository(db);
    const target = chat.listConversations(scope, botId)?.[0]
      ?? chat.insertConversation(scope, { id: ulid(), botId, title: NOTICE_CONVERSATION_TITLE });
    if (!target) return undefined;
    const text = digestText(stats);
    const message: UserMessage = { role: "user", content: text, timestamp: now.getTime() };
    const row = chat.insertMessage(scope, {
      id: ulid(),
      conversationId: target.id,
      role: "user",
      contentJson: storedContent(message, text, [], { kind: "routine_digest", noticeId: notice.id }),
      taskId: null,
    });
    if (!row) return undefined;
    const deliveredAt = now.toISOString();
    db.$client.prepare("update system_notices set delivered_message_id=?, delivered_at=? where id=? and delivered_at is null").run(row.id, deliveredAt, notice.id);
    chat.touchConversation(scope, target.id);
    return { userId, conversationId: target.id, messageId: row.id, noticeId: notice.id };
  }).immediate();
}

export function digestText(stats: DigestStats): string {
  const lines = [
    DIGEST_PREFIX,
    `过去 24 小时：计划 ${stats.planned}，成功 ${stats.succeeded}，失败 ${stats.failed}，错过 ${stats.missed}，跳过 ${stats.skipped}`,
    `token 用量（与单任务预算同一口径）：${stats.tokens}`,
  ];
  if (stats.exceptions.length === 0) lines.push("没有失败或错过。");
  else {
    lines.push("异常：");
    for (const item of stats.exceptions) lines.push(`- ${item.routineId} ${item.state === "missed" ? "错过" : "失败"}${item.error ? `：${item.error}` : ""}`);
  }
  return lines.join("\n");
}

export function zonedParts(now: Date, timeZone: string): { year: string; month: string; day: string; hour: number } | undefined {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
    }).formatToParts(now);
    const pick = (type: string) => parts.find((part) => part.type === type)?.value;
    const year = pick("year");
    const month = pick("month");
    const day = pick("day");
    const hourText = pick("hour");
    if (!year || !month || !day || hourText === undefined) return undefined;
    const hour = Number(hourText);
    return { year, month, day, hour: hour === 24 ? 0 : hour };
  } catch {
    return undefined;
  }
}
