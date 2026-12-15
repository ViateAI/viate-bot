import type { AppDatabase } from "../db/index.js";
import { decodeCursor, sliceByCursor } from "./cursor.js";
import { FeedError } from "./errors.js";

export type AdminFeedCategory = "all" | "audit" | "event" | "publish" | "push" | "machine" | "anomaly";

export interface AdminFeedItem {
  id: string;
  at: string;
  category: Exclude<AdminFeedCategory, "all">;
  title: string;
  summary: string;
}

export interface AdminFeedPage {
  items: AdminFeedItem[];
  nextCursor: string | null;
}

const HEARTBEAT_MS = 3 * 60 * 1000;

/** 只取 id、状态、动作名和计数。不读对话、提示词、审批参数或发布说明。 */
export function listAdminFeed(
  db: AppDatabase,
  input: { now: Date; category: AdminFeedCategory; cursor?: string; limit: number },
): AdminFeedPage {
  const decoded = input.cursor ? decodeCursor(input.cursor) : undefined;
  if (input.cursor && !decoded) throw new FeedError("无效的游标", 400);
  const items: AdminFeedItem[] = [];
  const want = (category: AdminFeedItem["category"]) => input.category === "all" || input.category === category;
  if (want("audit")) {
    const rows = db.$client.prepare("select id, ts, action, target from audit_log order by ts desc limit 100").all() as Array<{
      id: string;
      ts: string;
      action: string;
      target: string;
    }>;
    for (const row of rows) items.push({ id: `audit:${row.id}`, at: row.ts, category: "audit", title: row.action, summary: row.target });
  }
  if (want("event")) {
    const rows = db.$client.prepare("select id, ts, type from events order by ts desc limit 100").all() as Array<{ id: string; ts: string; type: string }>;
    for (const row of rows) items.push({ id: `event:${row.id}`, at: row.ts, category: "event", title: row.type, summary: row.type });
  }
  if (want("publish")) {
    const rows = db.$client
      .prepare("select id, state, created_at as createdAt from app_publish_requests order by created_at desc limit 50")
      .all() as Array<{ id: string; state: string; createdAt: string }>;
    for (const row of rows) items.push({ id: `publish:${row.id}`, at: row.createdAt, category: "publish", title: "应用发布审核", summary: row.state });
  }
  if (want("push")) {
    const rows = db.$client.prepare("select id, state, created_at as createdAt from app_pushes order by created_at desc limit 50").all() as Array<{
      id: string;
      state: string;
      createdAt: string;
    }>;
    for (const row of rows) items.push({ id: `push:${row.id}`, at: row.createdAt, category: "push", title: "应用推送", summary: row.state });
  }
  if (want("machine")) {
    const rows = db.$client.prepare("select id, state, last_heartbeat_at as beat from machines").all() as Array<{
      id: string;
      state: string;
      beat: string | null;
    }>;
    const nowMs = input.now.getTime();
    for (const row of rows) {
      if (row.state === "error") {
        items.push({ id: `machine:${row.id}:error`, at: input.now.toISOString(), category: "machine", title: "机器异常", summary: row.id });
      }
      if (row.state === "running") {
        const beat = row.beat ? Date.parse(row.beat) : Number.NaN;
        if (!Number.isFinite(beat) || nowMs - beat > HEARTBEAT_MS) {
          items.push({ id: `machine:${row.id}:heartbeat`, at: input.now.toISOString(), category: "machine", title: "机器心跳异常", summary: row.id });
        }
      }
    }
  }
  if (want("anomaly")) {
    const day = input.now.toISOString().slice(0, 10);
    const dayStart = `${day}T00:00:00.000Z`;
    const failed = db.$client
      .prepare("select count(*) as n from tasks where state='failed' and started_at>=?")
      .get(dayStart) as { n: number };
    items.push({
      id: `anomaly:${day}`,
      at: input.now.toISOString(),
      category: "anomaly",
      title: "失败统计",
      summary: `今日失败 ${Number(failed.n)} 个任务`,
    });
    const cost = db.$client
      .prepare("select count(cost_usd) as n, coalesce(sum(cast(cost_usd as real)), 0) as cost from usage_hourly where cost_usd is not null and hour>=?")
      .get(dayStart.slice(0, 13)) as { n: number; cost: number };
    if (Number(cost.n) > 0) {
      items.push({
        id: `cost:${day}`,
        at: input.now.toISOString(),
        category: "anomaly",
        title: "外源费用",
        summary: `今日外源费用 ${cost.cost}`,
      });
    }
  }
  const page = sliceByCursor(items, decoded, input.limit);
  return { items: page.items, nextCursor: page.nextCursor };
}
