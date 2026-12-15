import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type ControlContext } from "../app.js";
import { loadConfig } from "../config.js";
import { loadOrCreateKey } from "../crypto.js";
import { botRepository } from "../db/bots.js";
import { chatRepository } from "../db/chat.js";
import { openDatabase } from "../db/index.js";
import { memoryRepository } from "../db/memories.js";
import { ensureDevUser } from "../db/users.js";
import { createSession } from "../session.js";
import { userScope } from "../scope.js";

const dirs: string[] = [];
const leaks = ["leak-chat-body-9f3a", "leak-memory-body-9f3a", "leak-args-body-9f3a", "leak-note-body-9f3a", "leak-manifest-body-9f3a"];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("admin feed", () => {
  it("shows ops events to an admin and no private text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vb-feed-admin-"));
    dirs.push(dir);
    const config = loadConfig({
      VB_DATA_DIR: dir,
      VB_PUBLIC_URL: "http://127.0.0.1:4418",
      VB_MODEL_API_KEY: "shared-secret",
      VB_OIDC_ISSUER: "http://127.0.0.1:9",
      VB_OIDC_CLIENT_ID: "bot",
      VB_OIDC_CLIENT_SECRET: "secret",
    });
    const db = openDatabase(config.databasePath);
    migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
    ensureDevUser(db, "user-1", { maxBots: 2, maxConcurrentTasks: 1 });
    ensureDevUser(db, "admin-1", { maxBots: 1, maxConcurrentTasks: 1 });
    db.$client.prepare("update users set is_admin=1 where id=?").run("admin-1");
    const scope = userScope("user-1");
    const bot = botRepository(db).insert(scope, { id: "bot-1", name: "助手", model: "fake", instructions: "" });
    memoryRepository(db).save(scope, bot.id, { id: "mem-1", content: leaks[1] ?? "", sourceTaskId: null });
    const conversation = chatRepository(db).insertConversation(scope, { id: "conv-1", botId: bot.id, title: "私聊" });
    if (!conversation) throw new Error("conversation");
    const task = chatRepository(db).insertTask(scope, { id: "task-1", botId: bot.id, conversationId: conversation.id });
    if (!task) throw new Error("task");
    db.$client.prepare("insert into messages (id,conversation_id,role,content_json,task_id,created_at) values (?,?,?,?,?,?)").run(
      "msg-1",
      conversation.id,
      "user",
      JSON.stringify({ text: leaks[0] }),
      task.id,
      new Date().toISOString(),
    );
    db.$client.prepare("insert into approvals (id,task_id,tool,summary,args_json,state,created_at) values (?,?,?,?,?,?,?)").run(
      "apr-1",
      task.id,
      "shell_exec",
      "批准",
      JSON.stringify({ cmd: leaks[2] }),
      "pending",
      new Date().toISOString(),
    );
    const now = new Date().toISOString();
    db.$client.prepare(
      "insert into machines (id,user_id,state,spec_json,image_version,volume_name,machined_token_enc,created_at,updated_at) values (?,?,?,?,?,?,?,?,?)",
    ).run("machine-err", "user-1", "error", "{}", "viate-bot/machine:dev", "vol-user-1", "enc", now, now);
    db.$client.prepare("insert into apps (id,name,source,created_at) values (?,?,?,?)").run("app-1", "demo", "catalog", now);
    db.$client.prepare(
      "insert into app_versions (id,app_id,version,manifest_json,archive_path,sha256,status,created_at) values (?,?,?,?,?,?,?,?)",
    ).run("ver-1", "app-1", "1.0.0", JSON.stringify({ note: leaks[4] }), "archive", "abc", "active", now);
    db.$client.prepare(
      "insert into app_publish_requests (id,app_version_id,requester_user_id,note,state,created_at) values (?,?,?,?,?,?)",
    ).run("pub-1", "ver-1", "user-1", leaks[3], "pending", now);
    db.$client.prepare("insert into audit_log (id,ts,actor_user_id,action,target,attrs_json) values (?,?,?,?,?,?)").run(
      "aud-1",
      now,
      "admin-1",
      "settings.feed_enabled",
      "settings",
      "{}",
    );
    const key = loadOrCreateKey(config.secretKeyPath);
    const ctx: ControlContext = { db, driver: {} as ControlContext["driver"], config, key };
    const app = buildApp(ctx, { ensureMachine: async () => {}, prepareEndpoint: async () => ({ host: "127.0.0.1", port: 9, token: "t" }) });
    await app.ready();
    const admin = createSession(db, key, "admin-1", "refresh-a", new Date());
    const user = createSession(db, key, "user-1", "refresh-u", new Date());
    const headers = (session: { token: string }) => ({ cookie: `vb_session=${session.token}` });
    expect((await app.inject({ method: "GET", url: "/api/admin/feed", headers: headers(user) })).statusCode).toBe(404);
    const feed = await app.inject({ method: "GET", url: "/api/admin/feed", headers: headers(admin) });
    expect(feed.statusCode).toBe(200);
    const body = JSON.stringify(feed.json());
    expect(body).toContain("settings.feed_enabled");
    expect(body).toContain("机器异常");
    expect(body).toContain("应用发布审核");
    expect(body).toContain("pending");
    for (const leak of leaks) expect(body).not.toContain(leak);
    await app.close();
  });
});
