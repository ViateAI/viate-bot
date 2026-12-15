import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { skillPrompt, skillTools } from "../agent/skill-tools.js";
import { authenticated } from "../auth.js";
import { botRepository } from "../db/bots.js";
import { openDatabase, type AppDatabase } from "../db/index.js";
import { machineRepository } from "../db/machines.js";
import { appInstalls, appPublishRequests, bots, conversations, messages, skillProposals, tasks } from "../db/schema.js";
import { userRepository, type UserRecord } from "../db/users.js";
import type { ResolvedSession } from "../session.js";
import { adminScope, userScope } from "../scope.js";
import { publishCatalogVersion, registerCatalogRoutes, type CatalogDeps, type CatalogInstaller, type CatalogMachineInstall } from "./catalog.js";
import { decidePublishReview, publishReviewDetail } from "./publish-review.js";
import { readSkillProposalPolicy, saveSkillProposalPolicy } from "./skill-proposal-policy.js";
import {
  approveSkillProposal,
  listSkillProposals,
  proposeSkill,
  readSkillProposal,
  registerSkillProposalRoutes,
  rejectSkillProposal,
  skillSourceVisible,
  type SkillProposalInput,
} from "./skill-proposals.js";

const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const BODY = `Record the steps that worked. ${"Check the input, then repeat the same order, and leave a result that can be reviewed. ".repeat(2)}`;

function boot() {
  const dir = mkdtempSync(join(tmpdir(), "vb-skill-proposal-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "viate-bot.sqlite"));
  closers.push(() => db.$client.close());
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  const key = randomBytes(32);
  const users = userRepository(db);
  const alice = users.insert({ id: "alice", email: "alice@example.com", name: "Alice", status: "active", isAdmin: false });
  const bob = users.insert({ id: "bob", email: "bob@example.com", name: "Bob", status: "active", isAdmin: false });
  users.insert({ id: "admin", email: "admin@example.com", name: "Admin", status: "active", isAdmin: true });
  machineRepository(db).insert(userScope("alice"), {
    id: "machine-alice",
    userId: "alice",
    state: "running",
    containerId: "c",
    networkId: "n",
    volumeName: "vol-alice",
    imageVersion: "dev",
    spec: { cpu: 1, memMb: 512, diskGb: 10 },
    tokenEnc: "enc",
  });
  machineRepository(db).insert(userScope("bob"), {
    id: "machine-bob",
    userId: "bob",
    state: "running",
    containerId: "cb",
    networkId: "nb",
    volumeName: "vol-bob",
    imageVersion: "dev",
    spec: { cpu: 1, memMb: 512, diskGb: 10 },
    tokenEnc: "enc",
  });
  botRepository(db).insert(userScope("alice"), { id: "bot-a", name: "Alpha", model: "fake" });
  botRepository(db).insert(userScope("alice"), { id: "bot-b", name: "Beta", model: "fake" });
  const now = "2026-12-14T00:00:00.000Z";
  db.insert(conversations).values({ id: "conv-1", botId: "bot-a", title: "任务", createdAt: now, updatedAt: now }).run();
  db.insert(tasks).values({ id: "task-1", botId: "bot-a", conversationId: "conv-1", state: "running", trigger: "user", stepCount: 0 }).run();
  db.insert(messages).values({
    id: "msg-1",
    conversationId: "conv-1",
    role: "user",
    contentJson: JSON.stringify({ text: "原来的任务" }),
    taskId: "task-1",
    createdAt: now,
  }).run();
  const installed: CatalogMachineInstall[] = [];
  const installer: CatalogInstaller = {
    async install(command) {
      installed.push(command);
    },
    async uninstall() {},
  };
  const deps: CatalogDeps = { db, key, installer, dataDir: dir, now: () => new Date("2026-12-14T12:00:00.000Z") };
  return { dir, db, deps, alice, bob, installed };
}

function draft(overrides: Partial<SkillProposalInput> = {}): SkillProposalInput {
  return {
    userId: "alice",
    botId: "bot-a",
    taskId: "task-1",
    conversationId: "conv-1",
    trigger: "user",
    stepCount: 3,
    name: "review-notes",
    description: "Summarize a finished task into a reusable skill",
    content: BODY,
    note: "这次步骤以后还会用到",
    knownSecrets: [],
    ...overrides,
  };
}

function sessionFor(user: UserRecord): ResolvedSession {
  const now = new Date().toISOString();
  return {
    token: `token-${user.id}`,
    user,
    session: {
      id: `session-${user.id}`,
      userId: user.id,
      tokenHash: "hash",
      csrf: "csrf",
      refreshTokenEnc: "enc",
      expiresAt: now,
      lastSeenAt: now,
      lastValidatedAt: now,
      createdAt: now,
    },
  };
}

describe("skill proposals", () => {
  it("keeps a draft out of the machine until the user approves it for selected bots", async () => {
    const ctx = boot();
    const saved = proposeSkill(ctx.deps, draft());
    expect(ctx.installed).toEqual([]);
    expect(ctx.db.select().from(appInstalls).all()).toEqual([]);
    expect(listSkillProposals(ctx.deps, "alice").pendingCount).toBe(1);
    const detail = readSkillProposal(ctx.deps, "alice", saved.id);
    expect(detail.bot).toEqual({ id: "bot-a", name: "Alpha" });
    expect(detail.taskId).toBe("task-1");
    expect(detail.conversationId).toBe("conv-1");
    expect(detail.contentMarkdown).toContain("name: review-notes");
    expect(detail.diff).toBeNull();

    const approved = await approveSkillProposal(ctx.deps, "alice", saved.id, { enabledBotIds: ["bot-a"] });
    expect(ctx.installed.map((item) => item.name)).toEqual(["review-notes"]);
    const enabled = ctx.db.$client.prepare("select bot_id as botId, enabled from bot_apps where app_install_id = ?").all(approved.installId) as Array<{ botId: string; enabled: number }>;
    expect(enabled).toEqual(expect.arrayContaining([
      { botId: "bot-a", enabled: 1 },
      { botId: "bot-b", enabled: 0 },
    ]));
    expect(skillSourceVisible(ctx.db, "alice", "bot-a", "review-notes")).toBe(true);
    expect(skillSourceVisible(ctx.db, "alice", "bot-b", "review-notes")).toBe(false);
    const machine = {
      async listSkills() {
        return { skills: [{ name: "review-notes", description: "Summarize", source: "review-notes" }] };
      },
      async readSkill(name: string) {
        return { name, content: "secret body", truncated: false };
      },
      async writeSkill() {
        return { path: "/tmp/nope", bytes: 0 };
      },
    };
    const hidden = await skillPrompt({ machine, knownSecrets: () => [], sourceVisible: (source) => skillSourceVisible(ctx.db, "alice", "bot-b", source) });
    expect(hidden).not.toContain("review-notes");
    const visible = await skillPrompt({ machine, knownSecrets: () => [], sourceVisible: (source) => skillSourceVisible(ctx.db, "alice", "bot-a", source) });
    expect(visible).toContain("review-notes");
    const tools = skillTools({
      ownerUserId: "alice",
      machine,
      knownSecrets: () => [],
      apps: { async saveUserSkill() { throw new Error("不应写盘"); } },
      sourceVisible: (source) => skillSourceVisible(ctx.db, "alice", "bot-b", source),
    });
    const read = tools.find((tool) => tool.name === "skill_read");
    await expect(read?.execute("call", { name: "review-notes" })).rejects.toThrow("找不到这个技能");
  });

  it("rejects a draft without touching the task, messages, or installed skills", async () => {
    const ctx = boot();
    const saved = proposeSkill(ctx.deps, draft({ name: "discard-notes" }));
    const beforeTasks = ctx.db.select().from(tasks).all();
    const beforeMessages = ctx.db.select().from(messages).all();
    rejectSkillProposal(ctx.deps, "alice", saved.id, "不需要");
    expect(ctx.db.select().from(skillProposals).all()[0]?.state).toBe("rejected");
    expect(ctx.db.select().from(tasks).all()).toEqual(beforeTasks);
    expect(ctx.db.select().from(messages).all()).toEqual(beforeMessages);
    expect(ctx.installed).toEqual([]);
    await expect(approveSkillProposal(ctx.deps, "alice", saved.id, { enabledBotIds: ["bot-a"] })).rejects.toThrow(/已处理/);
  });

  it("blocks closed, untrusted, duplicate, empty, short, and occupied proposals", async () => {
    const ctx = boot();
    saveSkillProposalPolicy(ctx.db, { ...readSkillProposalPolicy(ctx.db), enabled: false });
    expect(() => proposeSkill(ctx.deps, draft())).toThrow("技能提议已关闭");
    const reopened = saveSkillProposalPolicy(ctx.db, {
      enabled: true,
      maxPerBotPerDay: 3,
      maxPendingPerUser: 10,
      maxPerTask: 1,
      minTaskSteps: 2,
      minContentChars: 80,
    });
    expect(reopened.enabled).toBe(true);
    expect(() => proposeSkill(ctx.deps, draft({ trigger: "bot_message" }))).toThrow("不能从 bot 消息提议技能");
    expect(() => proposeSkill(ctx.deps, draft({ stepCount: 1 }))).toThrow("任务步骤不足");
    expect(() => proposeSkill(ctx.deps, draft({ content: "too short" }))).toThrow("技能内容过短");
    const prefix = ["s", "k", "-"].join("");
    expect(() => proposeSkill(ctx.deps, draft({ content: `${BODY} ${prefix}${"a".repeat(24)}` }))).toThrow("密钥前缀");
    expect(() => proposeSkill(ctx.deps, draft({ content: `${BODY}\n-----BEGIN PRIVATE KEY-----\nAAAA` }))).toThrow("私钥块");
    expect(() => proposeSkill(ctx.deps, draft({ knownSecrets: ["plain-config-value"], content: `${BODY} plain-config-value` }))).toThrow("已知密钥");
    expect(proposeSkill(ctx.deps, draft({ knownSecrets: ["plain-config-value"] })).id).toBeTruthy();
    expect(() => proposeSkill(ctx.deps, draft())).toThrow("已有同名待审草稿");
    expect(() => proposeSkill(ctx.deps, draft({ name: "second-notes" }))).toThrow("这个任务的提议已达上限");

    publishCatalogVersion(ctx.deps, adminScope("admin"), {
      name: "taken-name",
      version: "1.0.0",
      manifestJson: "{}",
      archivePath: join(ctx.dir, "taken.tar.zst"),
      sha256: "ab".repeat(32),
    });
    expect(() => proposeSkill(ctx.deps, draft({ name: "taken-name", taskId: "task-1" }))).toThrow("名称已被占用");
  });

  it("shows a line diff, bumps semver, and keeps the update private until an admin approves it", async () => {
    const ctx = boot();
    const first = proposeSkill(ctx.deps, draft());
    await approveSkillProposal(ctx.deps, "alice", first.id, { enabledBotIds: ["bot-a"], submitForPublish: true, publishNote: "第一次公开" });
    const firstRequest = ctx.db.select().from(appPublishRequests).all()[0];
    if (!firstRequest) throw new Error("缺少公开申请");
    decidePublishReview(ctx.deps, adminScope("admin"), firstRequest.id, { decision: "approve" });
    ctx.db.insert(tasks).values({ id: "task-2", botId: "bot-a", conversationId: "conv-1", state: "running", trigger: "user", stepCount: 4 }).run();
    expect(() => proposeSkill(ctx.deps, draft({ taskId: "task-2" }))).toThrow("内容与现行版本相同");
    const nextBody = `${BODY}\nAdd a final check before answering.`;
    const second = proposeSkill(ctx.deps, draft({ taskId: "task-2", content: nextBody, note: "补上最后的核对" }));
    const detail = readSkillProposal(ctx.deps, "alice", second.id);
    expect(detail.diff).toContain("+Add a final check before answering.");
    const updated = await approveSkillProposal(ctx.deps, "alice", second.id, { enabledBotIds: ["bot-a", "bot-b"], submitForPublish: true });
    expect(updated.publishRequestId).toBeTruthy();
    const request = ctx.db.select().from(appPublishRequests).where(eq(appPublishRequests.id, updated.publishRequestId ?? "")).get();
    expect(request?.taskId).toBe("task-2");
    expect(request?.botId).toBe("bot-a");
    const review = publishReviewDetail(ctx.deps, adminScope("admin"), updated.publishRequestId ?? "");
    expect(review.origin).toBe("skill_proposal");
    expect(review.taskId).toBe("task-2");
    expect(review.bot).toBe("Alpha");
    expect(review.requester).toBe("Alice");
    expect(JSON.stringify(review)).not.toContain("原来的任务");
    expect(review.fileDiffs.some((item) => item.path.endsWith("SKILL.md") && item.diff.includes("+Add a final check"))).toBe(true);
    expect(review.version).toBe("1.0.1");

    const holder: { user?: UserRecord } = {};
    const app = Fastify({ logger: false });
    app.addHook("preHandler", async (request) => {
      if (holder.user) authenticated.set(request, sessionFor(holder.user));
    });
    registerCatalogRoutes(app, ctx.deps);
    registerSkillProposalRoutes(app, ctx.deps);
    await app.ready();
    closers.push(() => void app.close());
    holder.user = ctx.bob;
    const hidden = await app.inject({ method: "GET", url: "/api/apps" });
    const listed = JSON.stringify(hidden.json());
    expect(listed).toContain("review-notes");
    expect(listed).toContain("1.0.0");
    expect(listed).not.toContain("1.0.1");
    const foreign = await app.inject({ method: "GET", url: `/api/skill-proposals/${second.id}` });
    expect(foreign.statusCode).toBe(404);
  });

  it("does not install a skill when approval fails or loses the race", async () => {
    const ctx = boot();
    const saved = proposeSkill(ctx.deps, draft({ name: "gated-notes" }));
    let calls = 0;
    ctx.deps.installer = {
      async install() {
        calls += 1;
      },
      async uninstall() {},
    };
    await expect(approveSkillProposal(ctx.deps, "alice", saved.id, { enabledBotIds: ["bot-a"], submitForPublish: true, publishNote: "   " })).rejects.toThrow("说明不能为空");
    await expect(approveSkillProposal(ctx.deps, "alice", saved.id, { enabledBotIds: ["bot-a"], submitForPublish: true, publishNote: "字".repeat(2001) })).rejects.toThrow("说明过长");
    expect(calls).toBe(0);
    expect(ctx.db.select().from(skillProposals).where(eq(skillProposals.id, saved.id)).get()?.state).toBe("pending");
    expect(ctx.db.select().from(appInstalls).all()).toEqual([]);

    ctx.deps.installer = {
      async install() {
        throw new Error("disk");
      },
      async uninstall() {},
    };
    await expect(approveSkillProposal(ctx.deps, "alice", saved.id, { enabledBotIds: ["bot-a"] })).rejects.toThrow("安装失败");
    expect(ctx.db.select().from(skillProposals).where(eq(skillProposals.id, saved.id)).get()?.state).toBe("pending");
    const leftover = ctx.db.select().from(appInstalls).all().filter((row) => row.state !== "removed" && row.desired === "present");
    expect(leftover).toEqual([]);
    ctx.db.insert(tasks).values({ id: "task-2", botId: "bot-a", conversationId: "conv-1", state: "running", trigger: "user", stepCount: 4 }).run();
    const other = proposeSkill(ctx.deps, draft({ name: "race-notes", taskId: "task-2" }));
    let entered = 0;
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    ctx.deps.installer = {
      async install() {
        entered += 1;
        started.resolve();
        await gate.promise;
      },
      async uninstall() {},
    };
    const first = approveSkillProposal(ctx.deps, "alice", other.id, { enabledBotIds: ["bot-a"], submitForPublish: true, publishNote: "公开这份技能" });
    const second = approveSkillProposal(ctx.deps, "alice", other.id, { enabledBotIds: ["bot-b"], submitForPublish: true, publishNote: "公开这份技能" });
    const loser = Promise.race([
      first.then(() => "kept", () => "lost"),
      second.then(() => "kept", () => "lost"),
    ]);
    try {
      await started.promise;
      await loser;
      expect(entered).toBe(1);
    } finally {
      gate.resolve();
    }
    const results = await Promise.allSettled([first, second]);
    expect(entered).toBe(1);
    expect(results.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((item) => item.status === "rejected").map((item) => item.reason instanceof Error ? item.reason.message : "");
    expect(rejected).toHaveLength(1);
    expect(["草稿已处理", "该版本已有待审批或已通过的申请", "名称已被占用"]).toContain(rejected[0]);
    expect(ctx.db.select().from(skillProposals).where(eq(skillProposals.id, other.id)).get()?.state).toBe("approved");
    expect(ctx.db.select().from(appInstalls).all().filter((item) => item.state === "installed")).toHaveLength(1);
  });
});
