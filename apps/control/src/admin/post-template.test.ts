import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { createTemplate, provisionUser, selfServeProvision, updateTemplate, type ProvisionDeps } from "./service.js";
import { loadConfig } from "../config.js";
import { loadOrCreateKey } from "../crypto.js";
import { openDatabase, type AppDatabase } from "../db/index.js";
import { machineRepository, type MachineRecord } from "../db/machines.js";
import { quotaRepository } from "../db/quotas.js";
import { apps, appVersions } from "../db/schema.js";
import { settingsRepository } from "../db/settings.js";
import { userRepository } from "../db/users.js";
import { adminScope, userScope } from "../scope.js";
import type { CatalogDeps } from "../apps/catalog.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "vb-post-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "viate-bot.sqlite"));
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  const key = loadOrCreateKey(join(dir, "secret.key"));
  const config = loadConfig({ VB_DATA_DIR: dir, VB_MODEL_API_KEY: "shared", VB_ALLOW_SIGNUP: "false", VB_MODELS: "fake", VB_ALLOW_SELF_SERVE: "true" });
  const installed: string[] = [];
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
    ensureMachine: async (userId) => {
      machineRepository(db).insert(userScope(userId), machine(userId));
    },
    waitHealthy: async () => {},
    deleteMachine: async () => {},
    catalog: catalog(db, key, installed),
  };
  userRepository(db).insert({ id: "admin-1", email: "admin@example.com", name: "Admin", status: "active", isAdmin: true });
  return { db, deps, scope: adminScope("admin-1"), installed, key };
}

function catalog(db: AppDatabase, key: Buffer, installed: string[]): CatalogDeps {
  return {
    db,
    key,
    installer: {
      async install(command) {
        installed.push(command.version);
      },
      async uninstall() {},
    },
  };
}

function machine(userId: string): MachineRecord {
  return {
    id: `machine-${userId}`,
    userId,
    state: "running",
    containerId: "c",
    networkId: "n",
    volumeName: `vb-home-${userId}`,
    imageVersion: "viate-bot/machine:dev",
    spec: { cpu: 1, memMb: 1024, diskGb: 10 },
    tokenEnc: "enc",
  };
}

function seedApp(db: AppDatabase, id: string, source: "catalog" | "user", versions: Array<{ id: string; version: string; status: string; recommended?: boolean; createdAt: string }>) {
  db.insert(apps).values({ id, name: id, source, ownerUserId: source === "user" ? "admin-1" : null, createdAt: "2026-06-01T00:00:00.000Z" }).run();
  for (const version of versions) {
    db.insert(appVersions).values({
      id: version.id,
      appId: id,
      version: version.version,
      manifestJson: "{}",
      archivePath: `apps/${id}/${version.version}.tar.zst`,
      sha256: version.id,
      status: version.status,
      recommended: version.recommended === true,
      createdAt: version.createdAt,
    }).run();
  }
}

describe("post templates", () => {
  it("keeps an old template provisioning on environment defaults", async () => {
    const { db, deps, scope } = setup();
    settingsRepository(db).setJson("bot_templates", [{
      id: "legacy",
      name: "旧模板",
      description: "",
      instructions: "",
      defaultModel: "",
      initialMemories: [],
      welcome: "你好",
      spec: { cpu: "bad" },
    }]);
    const opened = await provisionUser(deps, scope, { email: "old@example.com", name: "Old", templateId: "legacy" });
    const quota = quotaRepository(db).find(userScope(opened.userId));
    expect(quota?.maxBots).toBe(5);
    expect(quota?.maxConcurrentTasks).toBe(2);
    expect(quota?.maxRoutines).toBe(10);
    expect(quota?.taskTokenBudget).toBeNull();
    expect(quota?.spec).toEqual({ cpu: 1, memMb: 1024, diskGb: 10 });
    expect(opened.apps).toEqual([]);
    expect(settingsRepository(db).templates().find((item) => item.id === "legacy")?.spec).toBeUndefined();
    db.$client.close();
  });

  it("prefers an explicit value, then the template, and keeps zero as unlimited", async () => {
    const { db, deps, scope } = setup();
    settingsRepository(db).saveTemplates([{
      id: "desk",
      name: "岗位",
      description: "",
      instructions: "",
      defaultModel: "fake",
      initialMemories: [],
      welcome: "你好",
      spec: { cpu: 2, memMb: 512, diskGb: 8 },
      maxBots: 2,
      maxRoutines: 0,
      taskTokenBudget: 0,
      taskMaxSteps: 4,
    }]);
    const fromTemplate = await provisionUser(deps, scope, { email: "a@example.com", name: "A", templateId: "desk" });
    expect(quotaRepository(db).find(userScope(fromTemplate.userId))).toMatchObject({
      maxBots: 2,
      maxRoutines: 0,
      taskTokenBudget: 0,
      taskMaxSteps: 4,
      taskMaxDurationSec: null,
      spec: { cpu: 2, memMb: 512, diskGb: 8 },
    });
    const overridden = await provisionUser(deps, scope, {
      email: "b@example.com",
      name: "B",
      templateId: "desk",
      maxBots: 4,
      spec: { cpu: 1, memMb: 256, diskGb: 4 },
      taskTokenBudget: null,
      maxRoutines: 3,
    });
    expect(quotaRepository(db).find(userScope(overridden.userId))).toMatchObject({
      maxBots: 4,
      maxRoutines: 3,
      taskTokenBudget: null,
      taskMaxSteps: 4,
      spec: { cpu: 1, memMb: 256, diskGb: 4 },
    });
    db.$client.close();
  });

  it("uses template defaults for self-serve, including zero", async () => {
    const { db, deps } = setup();
    userRepository(db).insert({ id: "member-1", email: "member@example.com", name: "Member", status: "active", isAdmin: false });
    settingsRepository(db).saveTemplates([{
      id: "general",
      name: "通用助手",
      description: "",
      instructions: "",
      defaultModel: "fake",
      initialMemories: [],
      welcome: "你好",
      maxRoutines: 0,
      taskTokenBudget: 0,
    }]);
    const opened = await selfServeProvision(deps, "member-1");
    expect(quotaRepository(db).find(userScope(opened.userId))?.maxRoutines).toBe(0);
    expect(quotaRepository(db).find(userScope(opened.userId))?.taskTokenBudget).toBe(0);
    db.$client.close();
  });

  it("validates catalog apps and round-trips optional fields", () => {
    const { db, scope } = setup();
    seedApp(db, "desk-app", "catalog", [{ id: "ver-1", version: "1.0.0", status: "active", recommended: true, createdAt: "2026-06-01T00:00:00.000Z" }]);
    seedApp(db, "priv", "user", [{ id: "ver-priv", version: "1.0.0", status: "active", createdAt: "2026-06-01T00:00:00.000Z" }]);
    expect(() => createTemplate(db, scope, { name: "缺应用", preinstalledAppIds: ["missing"] })).toThrow(/预装应用不存在/);
    expect(() => createTemplate(db, scope, { name: "私有", preinstalledAppIds: ["priv"] })).toThrow(/目录应用/);
    expect(() => createTemplate(db, scope, { name: "太多", preinstalledAppIds: Array.from({ length: 21 }, (_, index) => `app-${index}`) })).toThrow(/20/);
    const created = createTemplate(db, scope, {
      name: "岗位",
      spec: { cpu: 2, memMb: 2048, diskGb: 20 },
      maxBots: 3,
      maxRoutines: 0,
      taskTokenBudget: 0,
      preinstalledAppIds: ["desk-app", "desk-app"],
    });
    expect(created.preinstalledAppIds).toEqual(["desk-app"]);
    expect(created.taskTokenBudget).toBe(0);
    const cleared = updateTemplate(db, scope, created.id, { maxRoutines: null, preinstalledAppIds: null, spec: null });
    expect(cleared.maxBots).toBe(3);
    expect(cleared.maxRoutines).toBeUndefined();
    expect(cleared.spec).toBeUndefined();
    expect(cleared.preinstalledAppIds).toBeUndefined();
    expect(settingsRepository(db).templates().find((item) => item.id === created.id)?.taskTokenBudget).toBe(0);
    db.$client.close();
  });

  it("installs the recommended catalog version and does not roll back when another app fails", async () => {
    const { db, deps, scope, installed } = setup();
    seedApp(db, "kept", "catalog", [
      { id: "old", version: "1.0.0", status: "active", recommended: true, createdAt: "2026-06-01T00:00:00.000Z" },
      { id: "new", version: "2.0.0", status: "active", createdAt: "2026-06-02T00:00:00.000Z" },
    ]);
    seedApp(db, "gone", "catalog", [{ id: "retired", version: "0.1.0", status: "retired", createdAt: "2026-06-01T00:00:00.000Z" }]);
    seedApp(db, "broken", "catalog", [{ id: "broken-ver", version: "1.0.0", status: "active", recommended: true, createdAt: "2026-06-01T00:00:00.000Z" }]);
    const template = createTemplate(db, scope, { name: "岗位", defaultModel: "fake", preinstalledAppIds: ["kept", "gone", "broken"] });
    deps.catalog = {
      ...catalog(db, deps.key, installed),
      installer: {
        async install(command) {
          installed.push(`${command.name}:${command.version}`);
          if (command.name === "broken") throw new Error("boom");
        },
        async uninstall() {},
      },
    };
    const opened = await provisionUser(deps, scope, { email: "c@example.com", name: "C", templateId: template.id });
    expect(quotaRepository(db).find(userScope(opened.userId))).toBeDefined();
    expect(opened.apps.map((item) => [item.appId, item.status])).toEqual([
      ["kept", "installed"],
      ["gone", "skipped_retired"],
      ["broken", "failed"],
    ]);
    expect(opened.apps[0]?.pushId).toEqual(expect.any(String));
    expect(installed).toEqual(["kept:1.0.0", "broken:1.0.0"]);
    const skipped = await provisionUser(deps, scope, { email: "d@example.com", name: "D", templateId: template.id, installApps: false });
    expect(skipped.apps).toEqual([]);
    expect(installed).toEqual(["kept:1.0.0", "broken:1.0.0"]);
    db.update(appVersions).set({ status: "retired" }).where(eq(appVersions.id, "old")).run();
    db.$client.close();
  });
});
