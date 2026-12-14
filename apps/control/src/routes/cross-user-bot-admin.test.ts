import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type ControlContext } from "../app.js";
import { loadConfig } from "../config.js";
import { loadOrCreateKey } from "../crypto.js";
import { auditRepository } from "../db/audit.js";
import { openDatabase } from "../db/index.js";
import { settingsRepository } from "../db/settings.js";
import { userRepository } from "../db/users.js";
import { CROSS_USER_BOT_MESSAGING_KEY, crossUserBotMessagingEnabled } from "../agent/bot-peer-policy.js";
import { createSession } from "../session.js";
import { adminScope } from "../scope.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function headers(session: { token: string; csrf: string }, json = false) {
  return {
    cookie: `vb_session=${session.token}`,
    "x-vb-csrf": session.csrf,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), "vb-cross-admin-"));
  dirs.push(dir);
  const config = loadConfig({
    VB_DATA_DIR: dir,
    VB_PUBLIC_URL: "http://127.0.0.1:4418",
    VB_MODEL_API_KEY: "test-key",
    VB_OIDC_ISSUER: "http://127.0.0.1:9",
    VB_OIDC_CLIENT_ID: "bot",
    VB_OIDC_CLIENT_SECRET: "secret",
  });
  const db = openDatabase(config.databasePath);
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  const key = loadOrCreateKey(config.secretKeyPath);
  userRepository(db).insert({ id: "admin-1", email: "admin@example.com", name: "Admin", status: "active", isAdmin: true });
  userRepository(db).insert({ id: "user-1", email: "user@example.com", name: "User", status: "active", isAdmin: false });
  const ctx: ControlContext = { db, config, key, driver: {} as ControlContext["driver"] };
  const app = buildApp(ctx, { ensureMachine: async () => {} });
  await app.ready();
  const now = new Date();
  return {
    app,
    db,
    admin: createSession(db, key, "admin-1", "refresh-admin", now),
    user: createSession(db, key, "user-1", "refresh-user", now),
  };
}

describe("admin cross-user bot messaging switch", () => {
  it("stays off until an administrator turns it on, and writes an audit row", async () => {
    const { app, db, admin, user } = await boot();
    try {
      expect(crossUserBotMessagingEnabled(db)).toBe(false);
      settingsRepository(db).setJson(CROSS_USER_BOT_MESSAGING_KEY, { enabled: true });
      expect(crossUserBotMessagingEnabled(db)).toBe(false);
      settingsRepository(db).setJson(CROSS_USER_BOT_MESSAGING_KEY, "true");
      expect(crossUserBotMessagingEnabled(db)).toBe(false);
      settingsRepository(db).setJson(CROSS_USER_BOT_MESSAGING_KEY, null);

      const before = await app.inject({ method: "GET", url: "/api/admin/settings", headers: headers(admin) });
      expect(before.statusCode).toBe(200);
      expect(before.json().crossUserBotMessaging).toBe(false);

      const denied = await app.inject({
        method: "PUT",
        url: "/api/admin/bot-cross-user",
        headers: headers(user, true),
        payload: { enabled: true },
      });
      expect(denied.statusCode).toBe(404);
      expect(crossUserBotMessagingEnabled(db)).toBe(false);

      const invalid = await app.inject({
        method: "PUT",
        url: "/api/admin/bot-cross-user",
        headers: headers(admin, true),
        payload: { enabled: "yes" },
      });
      expect(invalid.statusCode).toBe(400);
      expect(crossUserBotMessagingEnabled(db)).toBe(false);

      const saved = await app.inject({
        method: "PUT",
        url: "/api/admin/bot-cross-user",
        headers: headers(admin, true),
        payload: { enabled: true },
      });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toEqual({ crossUserBotMessaging: true });
      expect((await app.inject({ method: "GET", url: "/api/admin/settings", headers: headers(admin) })).json().crossUserBotMessaging).toBe(true);
      const audit = auditRepository(db).list(adminScope("admin-1"), 20);
      expect(audit.some((row) => row.action === "bot.cross_user" && JSON.stringify(row.attrs).includes('"enabled":true'))).toBe(true);
    } finally {
      await app.close();
      db.$client.close();
    }
  });
});
