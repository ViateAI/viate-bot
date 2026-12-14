import { and, asc, eq, isNull, ne } from "drizzle-orm";
import type { AppDatabase } from "../db/index.js";
import { bots, users } from "../db/schema.js";
import { settingsRepository } from "../db/settings.js";

/** 缺省、损坏或非布尔 true 一律关闭。 */
export const CROSS_USER_BOT_MESSAGING_KEY = "bot.cross_user";

export interface ReachablePeer {
  id: string;
  name: string;
  userId: string;
  ownerName: string;
}

export function crossUserBotMessagingEnabled(db: AppDatabase): boolean {
  return settingsRepository(db).getJson(CROSS_USER_BOT_MESSAGING_KEY) === true;
}

export function setCrossUserBotMessaging(db: AppDatabase, enabled: boolean): void {
  settingsRepository(db).setJson(CROSS_USER_BOT_MESSAGING_KEY, enabled);
}

export function peerOwnerName(db: AppDatabase, userId: string): string {
  const row = db.select({ name: users.name }).from(users).where(eq(users.id, userId)).get();
  const name = row?.name.trim() ?? "";
  return name.length > 0 ? name : "同事";
}

/** 同用户始终允许。跨用户只在总开关打开且双方都活跃时允许。 */
export function canMessagePeer(db: AppDatabase, fromUserId: string, toUserId: string): boolean {
  if (fromUserId === toUserId) return true;
  if (!crossUserBotMessagingEnabled(db)) return false;
  return userActive(db, fromUserId) && userActive(db, toUserId);
}

/** 不含自己。开关关闭时只有同一用户的其他 bot。 */
export function listReachablePeers(db: AppDatabase, fromUserId: string, fromBotId: string): ReachablePeer[] {
  const own = db
    .select({ id: bots.id, name: bots.name, userId: bots.userId, ownerName: users.name })
    .from(bots)
    .innerJoin(users, eq(users.id, bots.userId))
    .where(and(eq(bots.userId, fromUserId), isNull(bots.deletedAt), ne(bots.id, fromBotId)))
    .orderBy(asc(bots.createdAt), asc(bots.id))
    .all()
    .map(toPeer);
  if (!crossUserBotMessagingEnabled(db) || !userActive(db, fromUserId)) return own;
  const others = db
    .select({ id: bots.id, name: bots.name, userId: bots.userId, ownerName: users.name })
    .from(bots)
    .innerJoin(users, eq(users.id, bots.userId))
    .where(and(ne(users.id, fromUserId), eq(users.status, "active"), isNull(bots.deletedAt)))
    .orderBy(asc(users.name), asc(users.id), asc(bots.createdAt), asc(bots.id))
    .all()
    .map(toPeer);
  return own.concat(others);
}

function userActive(db: AppDatabase, userId: string): boolean {
  const row = db.select({ status: users.status }).from(users).where(eq(users.id, userId)).get();
  return row?.status === "active";
}

function toPeer(row: { id: string; name: string; userId: string; ownerName: string }): ReachablePeer {
  const ownerName = row.ownerName.trim();
  return { id: row.id, name: row.name, userId: row.userId, ownerName: ownerName.length > 0 ? ownerName : "同事" };
}
