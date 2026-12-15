import type { AppDatabase } from "../db/index.js";

export type FeedMode = "normal" | "followed" | "muted";

function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) record[key] = item;
  return record;
}

export function readFeedMode(settingsJson: string): FeedMode {
  try {
    const mode = recordOf(JSON.parse(settingsJson) as unknown)?.feedMode;
    if (mode === "followed" || mode === "muted") return mode;
  } catch {
    return "normal";
  }
  return "normal";
}

/** 只改 feedMode，保留审批等其它设置。normal 会删掉这个键。 */
export function setBotFeedMode(db: AppDatabase, userId: string, botId: string, mode: FeedMode, now = new Date()): FeedMode | undefined {
  const row = db.$client
    .prepare("select settings_json as settingsJson from bots where id=? and user_id=? and deleted_at is null")
    .get(botId, userId) as { settingsJson: string } | undefined;
  if (!row) return undefined;
  let settings: Record<string, unknown> = {};
  try {
    settings = recordOf(JSON.parse(row.settingsJson) as unknown) ?? {};
  } catch {
    settings = {};
  }
  if (mode === "normal") delete settings.feedMode;
  else settings.feedMode = mode;
  db.$client
    .prepare("update bots set settings_json=?, updated_at=? where id=? and user_id=?")
    .run(JSON.stringify(settings), now.toISOString(), botId, userId);
  return mode;
}
