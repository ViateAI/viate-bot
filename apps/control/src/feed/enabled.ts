import type { AppDatabase } from "../db/index.js";
import { settingsRepository } from "../db/settings.js";

/** 缺省视为开启，已有部署不用补行。只有显式 false 才关闭。 */
export const FEED_ENABLED_KEY = "feed_enabled";

export function feedEnabled(db: AppDatabase): boolean {
  return settingsRepository(db).getJson(FEED_ENABLED_KEY) !== false;
}

export function setFeedEnabled(db: AppDatabase, enabled: boolean): void {
  settingsRepository(db).setJson(FEED_ENABLED_KEY, enabled);
}
