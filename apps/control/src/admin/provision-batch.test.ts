import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { provisionBatch, provisionUser, type MachineControl, type ProvisionDeps } from "./service.js";
import { buildApp, type ControlContext } from "../app.js";
import { loadConfig } from "../config.js";
import { loadOrCreateKey } from "../crypto.js";
import { openDatabase } from "../db/index.js";
import { quotaRepository } from "../db/quotas.js";
import { userRepository } from "../db/users.js";
import { createSession } from "../session.js";
import { adminScope, userScope } from "../scope.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "vb-batch-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "viate-bot.sqlite"));
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  const key = loadOrCreateKey(join(dir, "secret.key"));
  const config = loadConfig({ VB_DATA_DIR: dir, VB_MODEL_API_KEY: "shared", VB_ALLOW_SIGNUP: "false", VB_MODELS: "fake" });
  const deps: ProvisionDeps = {
    db,
    key,
    credentials: {
      async issue(bot) {
        return { provider: "fake", externalId: `ext-${bot.id}`, secret: `secret-${bot.id}`, policyRef: null, shared: false };
      },
      async revoke() {},
    },
    directory: {},
    providerId: "oidc",
    config,
    ensureMachine: async () => {},
    waitHealthy: async () => {},
    deleteMachine: async () => {},
  };
  userRepository(db).insert({ id: "admin-1", email: "admin@example.com", name: "Admin", status: "active", isAdmin: true });
  return { db, deps, scope: adminScope("admin-1"), key, config };
}

describe("provision batch", () => {
  it("opens the rest of the batch when one person is duplicate, already open, or invalid", async () => {
    const { db, deps, scope } = setup();
    await provisionUser(deps, scope, { email: "ada@example.com", name: "Ada", templateId: "general" });
    const result = await provisionBatch(deps, scope, {
      templateId: "general",
      targets: [
        { email: "Ada@Example.com", name: "Ada" },
        { email: "ada@example.com", name: "Again" },
        { email: "" },
        { email: "bea@example.com", name: "Bea" },
      ],
    });
    expect(result).toMatchObject({ total: 4, succeeded: 1, skipped: 2, failed: 1 });
    expect(result.results.map((item) => item.status)).toEqual(["skipped", "skipped", "failed", "succeeded"]);
    expect(result.results[0]?.error).toBe("已经开通");
    expect(result.results[1]?.error).toBe("重复");
    expect(result.results[3]?.email).toBe("bea@example.com");
    expect(quotaRepository(db).find(userScope(result.results[3]?.userId ?? ""))).toBeDefined();
    const audit = db.$client.prepare("select action, attrs_json as attrs from audit_log where action = 'user.provision_batch'").all() as Array<{ action: string; attrs: string }>;
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]?.attrs ?? "{}")).toMatchObject({ templateId: "general", total: 4, succeeded: 1, skipped: 2, failed: 1 });
    expect(db.$client.prepare("select count(*) as n from audit_log where action = 'user.provision' and attrs_json like '%\"ok\":true%'").get()).toEqual({ n: 2 });
    db.$client.close();
  });

  it("rejects an unknown template and an oversized batch before creating users", async () => {
    const { db, deps, scope } = setup();
    await expect(provisionBatch(deps, scope, { templateId: "missing", targets: [{ email: "a@example.com", name: "A" }] })).rejects.toMatchObject({ statusCode: 404 });
    await expect(provisionBatch(deps, scope, {
      templateId: "general",
      targets: Array.from({ length: 51 }, (_, index) => ({ email: `u${index}@example.com`, name: `U${index}` })),
    })).rejects.toMatchObject({ statusCode: 400 });
    expect(db.$client.prepare("select count(*) as n from users where id != 'admin-1'").get()).toEqual({ n: 0 });
    db.$client.close();
  });

  it("treats the same email with different subjects as one person", async () => {
    const { db, deps, scope } = setup();
    const result = await provisionBatch(deps, scope, {
      templateId: "general",
      targets: [
        { subject: "s-1", email: "Same@Example.com", name: "Ada" },
        { subject: "s-2", email: "same@example.com", name: "Ada" },
        { subject: "s-1", email: "other@example.com", name: "Other" },
      ],
    });
    expect(result).toMatchObject({ total: 3, succeeded: 1, skipped: 2, failed: 0 });
    expect(result.results.map((item) => [item.status, item.error])).toEqual([
      ["succeeded", undefined],
      ["skipped", "重复"],
      ["skipped", "重复"],
    ]);
    expect(db.$client.prepare("select count(*) as n from users where email = 'same@example.com'").get()).toEqual({ n: 1 });
    expect(db.$client.prepare("select count(*) as n from users where email = 'other@example.com'").get()).toEqual({ n: 0 });
    expect(db.$client.prepare("select count(*) as n from quotas").get()).toEqual({ n: 1 });
    db.$client.close();
  });

  it("does not consume an email when the first row fails before a user exists", async () => {
    const { db, deps, scope } = setup();
    const missingName = await provisionBatch(deps, scope, {
      templateId: "general",
      targets: [
        { subject: "s-1", email: "ada@example.com" },
        { subject: "s-2", email: "ada@example.com", name: "Ada" },
      ],
    });
    expect(missingName.results.map((item) => item.status)).toEqual(["failed", "succeeded"]);
    expect(db.$client.prepare("select count(*) as n from users where email = 'ada@example.com'").get()).toEqual({ n: 1 });
    expect(db.$client.prepare("select count(*) as n from quotas").get()).toEqual({ n: 1 });

    const afterInsert = await provisionBatch(deps, scope, {
      templateId: "general",
      maxBots: 0,
      targets: [
        { subject: "s-3", email: "bea@example.com", name: "Bea" },
        { subject: "s-4", email: "bea@example.com", name: "Bea" },
      ],
    });
    expect(afterInsert.results.map((item) => [item.status, item.error])).toEqual([
      ["failed", "maxBots 必须是正整数"],
      ["skipped", "重复"],
    ]);
    expect(db.$client.prepare("select count(*) as n from users where email = 'bea@example.com'").get()).toEqual({ n: 1 });
    expect(db.$client.prepare("select count(*) as n from quotas").get()).toEqual({ n: 1 });
    db.$client.close();
  });

  it("hides the batch route from a non-admin and returns per-person results to an admin", async () => {
    const { db, key, config } = setup();
    userRepository(db).insert({ id: "user-1", email: "user@example.com", name: "User", status: "active", isAdmin: false });
    const control: MachineControl = {
      async start() {},
      async stop() {},
      async restart() {},
      async rebuild() {},
      async remove() {},
      async stats() {
        return { cpuPct: 0, memMb: 0 };
      },
    };
    const app = buildApp({ db, driver: {} as ControlContext["driver"], config, key }, {
      ensureMachine: async () => {},
      waitHealthy: async () => {},
      deleteMachine: async () => {},
      machineControl: control,
      prepareEndpoint: async () => ({ host: "127.0.0.1", port: 9, token: "t" }),
    });
    await app.ready();
    const now = new Date();
    const admin = createSession(db, key, "admin-1", "refresh-a", now);
    const user = createSession(db, key, "user-1", "refresh-u", now);
    const headers = (session: { token: string; csrf: string }) => ({
      cookie: `vb_session=${session.token}`,
      "x-vb-csrf": session.csrf,
      "content-type": "application/json",
    });
    const denied = await app.inject({
      method: "POST",
      url: "/api/admin/users/provision-batch",
      headers: headers(user),
      payload: { templateId: "general", targets: [{ email: "a@example.com", name: "A" }] },
    });
    expect(denied.statusCode).toBe(404);
    const opened = await app.inject({
      method: "POST",
      url: "/api/admin/users/provision-batch",
      headers: headers(admin),
      payload: { templateId: "general", maxRoutines: 0, taskTokenBudget: 0, targets: [{ email: "batch@example.com", name: "Batch" }] },
    });
    expect(opened.statusCode).toBe(200);
    expect(opened.json()).toMatchObject({ succeeded: 1, results: [{ status: "succeeded", email: "batch@example.com" }] });
    const created = userRepository(db).findByEmail("batch@example.com")[0];
    expect(quotaRepository(db).find(userScope(created?.id ?? ""))).toMatchObject({ maxRoutines: 0, taskTokenBudget: 0 });
    const badSpec = await app.inject({
      method: "POST",
      url: "/api/admin/templates",
      headers: headers(admin),
      payload: { name: "坏规格", spec: { cpu: 1 } },
    });
    expect(badSpec.statusCode).toBe(400);
    await app.close();
    db.$client.close();
  });
});
