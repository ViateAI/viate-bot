import type { FastifyInstance } from "fastify";
import { and, desc, eq, gte, isNull } from "drizzle-orm";
import { parseSkillMarkdown } from "@viate-bot/protocol";
import { lineDiff } from "../agent/profile-tool.js";
import { isSkillName } from "../agent/skill-tools.js";
import { authenticated } from "../auth.js";
import { auditRepository } from "../db/audit.js";
import { decrypt } from "../crypto.js";
import type { AppDatabase } from "../db/index.js";
import {
  appInstalls,
  appVersions,
  apps,
  botApps,
  bots,
  appPublishRequests,
  skillProposals,
} from "../db/schema.js";
import { secretRepository } from "../db/secrets.js";
import { ulid } from "../id.js";
import { adminScope, userScope } from "../scope.js";
import { readPackageFiles, wrapSkill } from "./archive.js";
import type { ValidatedPackage } from "./archive.js";
import {
  APP_SOURCE_USER,
  CatalogRejected,
  installForUser,
  listUserInstalls,
  publishValidatedPackage,
  uninstallForUser,
  type CatalogDeps,
  type PackagePublishResult,
} from "./catalog.js";
import { secretTextRule } from "./package-app.js";
import { requestAppPublish, requireNote } from "./publish-request.js";
import { readSkillProposalPolicy, type SkillProposalPolicy } from "./skill-proposal-policy.js";

const NOTE_LIMIT = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface SkillProposalInput {
  userId: string;
  botId: string;
  taskId: string;
  conversationId: string;
  trigger: string;
  stepCount: number;
  name: string;
  description: string;
  content: string;
  note: string;
  knownSecrets: readonly string[];
  configValues?: readonly string[];
}

export function skillSourceVisible(db: AppDatabase, userId: string, botId: string, source: string | undefined): boolean {
  if (!source || source === "user") return true;
  const row = db.$client
    .prepare(
      `select 1 as hit from bot_apps ba
       join bots b on b.id = ba.bot_id
       join app_installs i on i.id = ba.app_install_id
       join app_versions v on v.id = i.app_version_id
       join apps a on a.id = v.app_id
       where ba.bot_id = ? and b.user_id = ? and a.name = ? and ba.enabled = 0
         and i.desired = 'present' and i.state = 'installed' and b.deleted_at is null`,
    )
    .get(botId, userId, source);
  return !row;
}

export function proposeSkill(deps: CatalogDeps, input: SkillProposalInput): { id: string; skillName: string } {
  const policy = readSkillProposalPolicy(deps.db);
  if (!policy.enabled) throw new CatalogRejected("技能提议已关闭", 403);
  if (input.trigger === "bot_message") throw new CatalogRejected("不能从 bot 消息提议技能", 403);
  const name = input.name.trim();
  if (!isSkillName(name)) throw new CatalogRejected("技能名字无效", 400);
  if (!isSkillDescription(input.description)) throw new CatalogRejected("技能说明无效", 400);
  const note = input.note.trim();
  if ([...note].length === 0) throw new CatalogRejected("说明不能为空", 400);
  if ([...note].length > NOTE_LIMIT) throw new CatalogRejected("说明过长", 400);
  const body = input.content.replace(/\r\n/g, "\n");
  if ([...body.replace(/\s/g, "")].length < policy.minContentChars) throw new CatalogRejected("技能内容过短", 400);
  const markdown = renderSkillMarkdown(name, input.description.trim(), body);
  if (Buffer.byteLength(markdown) > 64 * 1024) throw new CatalogRejected("技能超过 64KB", 400);
  if (!parseSkillMarkdown(name, markdown, Buffer.byteLength(markdown))) throw new CatalogRejected("技能无效", 400);
  const secretRule = secretTextRule(markdown, input.knownSecrets, input.configValues ?? []);
  if (secretRule) throw new CatalogRejected(secretRule, 400);
  assertNameFree(deps.db, input.userId, name);
  const pending = deps.db
    .select({ id: skillProposals.id })
    .from(skillProposals)
    .where(and(eq(skillProposals.userId, input.userId), eq(skillProposals.skillName, name), eq(skillProposals.state, "pending")))
    .get();
  if (pending) throw new CatalogRejected("已有同名待审草稿", 409);
  const baseline = activeSkillMarkdown(deps, input.userId, name);
  if (baseline && baseline.markdown === markdown) throw new CatalogRejected("内容与现行版本相同", 409);
  assertWithinLimits(deps, policy, input);
  const id = ulid();
  const now = (deps.now?.() ?? new Date()).toISOString();
  deps.db.insert(skillProposals).values({
    id,
    userId: input.userId,
    botId: input.botId,
    taskId: input.taskId,
    conversationId: input.conversationId,
    skillName: name,
    description: input.description.trim(),
    contentMarkdown: markdown,
    note,
    baseVersionId: baseline?.versionId ?? null,
    suggestedBotIdsJson: JSON.stringify([input.botId]),
    state: "pending",
    rejectReason: null,
    approvedAppId: null,
    approvedVersionId: null,
    publishRequestId: null,
    createdAt: now,
    decidedAt: null,
  }).run();
  return { id, skillName: name };
}

export function listSkillProposals(deps: CatalogDeps, userId: string) {
  const rows = deps.db
    .select({
      id: skillProposals.id,
      skillName: skillProposals.skillName,
      description: skillProposals.description,
      note: skillProposals.note,
      state: skillProposals.state,
      botId: skillProposals.botId,
      botName: bots.name,
      taskId: skillProposals.taskId,
      conversationId: skillProposals.conversationId,
      baseVersionId: skillProposals.baseVersionId,
      createdAt: skillProposals.createdAt,
      decidedAt: skillProposals.decidedAt,
    })
    .from(skillProposals)
    .innerJoin(bots, eq(bots.id, skillProposals.botId))
    .where(eq(skillProposals.userId, userId))
    .orderBy(desc(skillProposals.createdAt))
    .all();
  return {
    pendingCount: rows.filter((row) => row.state === "pending").length,
    proposals: rows.map((row) => ({
      id: row.id,
      skillName: row.skillName,
      description: row.description,
      note: row.note,
      state: row.state,
      botId: row.botId,
      botName: row.botName,
      taskId: row.taskId,
      conversationId: row.conversationId,
      createdAt: row.createdAt,
      decidedAt: row.decidedAt,
      hasBaseline: row.baseVersionId !== null,
    })),
  };
}

export function readSkillProposal(deps: CatalogDeps, userId: string, id: string) {
  const row = ownedProposal(deps.db, userId, id);
  const baseline = activeSkillMarkdown(deps, userId, row.skillName);
  const diff = baseline ? lineDiff(baseline.markdown, row.contentMarkdown) : null;
  const bot = deps.db.select({ id: bots.id, name: bots.name }).from(bots).where(eq(bots.id, row.botId)).get();
  return {
    id: row.id,
    skillName: row.skillName,
    description: row.description,
    note: row.note,
    state: row.state,
    contentMarkdown: row.contentMarkdown,
    bot: { id: row.botId, name: bot?.name ?? "" },
    taskId: row.taskId,
    conversationId: row.conversationId,
    diff,
    suggestedBotIds: parseBotIds(row.suggestedBotIdsJson),
    rejectReason: row.rejectReason,
    createdAt: row.createdAt,
    decidedAt: row.decidedAt,
  };
}

export async function approveSkillProposal(
  deps: CatalogDeps,
  userId: string,
  id: string,
  input: { enabledBotIds: string[]; submitForPublish?: boolean; publishNote?: string },
): Promise<{ id: string; state: "approved"; appId: string; versionId: string; installId: string; publishRequestId: string | null }> {
  const row = ownedProposal(deps.db, userId, id);
  if (row.state !== "pending") throw new CatalogRejected("草稿已处理", 409);
  if (!Array.isArray(input.enabledBotIds) || input.enabledBotIds.some((botId) => typeof botId !== "string")) {
    throw new CatalogRejected("启用的 bot 不合法", 400);
  }
  const enabled = [...new Set(input.enabledBotIds)];
  assertOwnedBots(deps.db, userId, enabled);
  assertNameFree(deps.db, userId, row.skillName);
  const secretRule = secretTextRule(row.contentMarkdown, knownSecretValues(deps, userId));
  if (secretRule) throw new CatalogRejected(secretRule, 400);
  const publishNote = input.submitForPublish === true ? requireNote(input.publishNote ?? row.note) : undefined;
  let pkg;
  try {
    pkg = wrapSkill(row.skillName, [{ path: "SKILL.md", data: Buffer.from(row.contentMarkdown) }]);
  } catch (error) {
    throw new CatalogRejected("技能无效", 400, { cause: error });
  }
  const published = await publishSkillPackage(deps, userId, row, pkg);
  let publishRequestId: string | null = null;
  if (publishNote !== undefined) {
    const requested = requestAppPublish(deps, userId, {
      name: row.skillName,
      version: published.version,
      note: publishNote,
      botId: row.botId,
      taskId: row.taskId,
    });
    publishRequestId = requested.id;
  }
  const decidedAt = (deps.now?.() ?? new Date()).toISOString();
  const changed = deps.db
    .update(skillProposals)
    .set({
      state: "approved",
      approvedAppId: published.appId,
      approvedVersionId: published.versionId,
      publishRequestId,
      decidedAt,
    })
    .where(and(eq(skillProposals.id, id), eq(skillProposals.state, "pending")))
    .run();
  if (changed.changes !== 1) {
    dropPendingRequest(deps, publishRequestId);
    throw new CatalogRejected("草稿已处理", 409);
  }
  try {
    const install = await installForUser(deps, userId, row.skillName, { version: published.version });
    setInstallBots(deps, userId, install.id, enabled);
    auditRepository(deps.db).write(adminScope(userId), "skill.proposal.approve", id, {
      appId: published.appId,
      versionId: published.versionId,
      installId: install.id,
      publishRequestId: publishRequestId ?? "",
      enabledBots: enabled.length,
    });
    return { id, state: "approved" as const, appId: published.appId, versionId: published.versionId, installId: install.id, publishRequestId };
  } catch (error) {
    await undoApproval(deps, userId, id, row.skillName, publishRequestId);
    if (error instanceof CatalogRejected) throw error;
    throw new CatalogRejected("安装失败", 502, { cause: error });
  }
}

function dropPendingRequest(deps: CatalogDeps, publishRequestId: string | null): void {
  if (!publishRequestId) return;
  deps.db.delete(appPublishRequests).where(and(eq(appPublishRequests.id, publishRequestId), eq(appPublishRequests.state, "pending"))).run();
}

async function undoApproval(deps: CatalogDeps, userId: string, proposalId: string, name: string, publishRequestId: string | null): Promise<void> {
  const live = listUserInstalls(deps, userId).filter((item) => item.name === name && item.state !== "removed");
  for (const item of live) await uninstallForUser(deps, userId, item.id);
  const stillThere = listUserInstalls(deps, userId).some((item) => item.name === name && item.state !== "removed" && item.desired === "present");
  if (stillThere) return;
  dropPendingRequest(deps, publishRequestId);
  deps.db.update(skillProposals).set({
    state: "pending",
    approvedAppId: null,
    approvedVersionId: null,
    publishRequestId: null,
    decidedAt: null,
  }).where(and(eq(skillProposals.id, proposalId), eq(skillProposals.state, "approved"))).run();
}

export function rejectSkillProposal(deps: CatalogDeps, userId: string, id: string, reason?: string): { id: string; state: "rejected" } {
  const row = ownedProposal(deps.db, userId, id);
  if (row.state !== "pending") throw new CatalogRejected("草稿已处理", 409);
  const text = typeof reason === "string" ? reason.trim() : "";
  if ([...text].length > NOTE_LIMIT) throw new CatalogRejected("说明过长", 400);
  const decidedAt = (deps.now?.() ?? new Date()).toISOString();
  const changed = deps.db
    .update(skillProposals)
    .set({ state: "rejected", rejectReason: text.length > 0 ? text : null, decidedAt })
    .where(and(eq(skillProposals.id, id), eq(skillProposals.state, "pending")))
    .run();
  if (changed.changes !== 1) throw new CatalogRejected("草稿已处理", 409);
  auditRepository(deps.db).write(adminScope(userId), "skill.proposal.reject", id, {});
  return { id, state: "rejected" };
}

export function listInstallBots(deps: CatalogDeps, userId: string, installId: string) {
  const owned = ownedInstall(deps.db, userId, installId);
  if (!owned) throw new CatalogRejected("找不到", 404);
  return { bots: botEnablement(deps.db, userId, installId) };
}

export function setInstallBots(deps: CatalogDeps, userId: string, installId: string, enabledBotIds: readonly string[]) {
  const owned = ownedInstall(deps.db, userId, installId);
  if (!owned) throw new CatalogRejected("找不到", 404);
  const enabled = [...new Set(enabledBotIds)];
  assertOwnedBots(deps.db, userId, enabled);
  const wanted = new Set(enabled);
  const rows = deps.db.select({ id: bots.id }).from(bots).where(and(eq(bots.userId, userId), isNull(bots.deletedAt))).all();
  const write = deps.db.$client.prepare(
    "insert into bot_apps (bot_id, app_install_id, enabled) values (?, ?, ?) on conflict(bot_id, app_install_id) do update set enabled = excluded.enabled",
  );
  for (const bot of rows) {
    const on = wanted.has(bot.id);
    write.run(bot.id, installId, on ? 1 : 0);
  }
  return { enabledBotIds: enabled };
}

export function registerSkillProposalRoutes(app: FastifyInstance, deps: CatalogDeps): void {
  app.get("/api/skill-proposals", async (request, reply) => {
    const user = authenticated.get(request)?.user;
    if (!user) return reply.code(401).send({ error: "未登录" });
    return listSkillProposals(deps, user.id);
  });

  app.get<{ Params: { id: string } }>("/api/skill-proposals/:id", async (request, reply) => {
    const user = authenticated.get(request)?.user;
    if (!user) return reply.code(401).send({ error: "未登录" });
    try {
      return readSkillProposal(deps, user.id, request.params.id);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/api/skill-proposals/:id/approve", async (request, reply) => {
    const user = authenticated.get(request)?.user;
    if (!user) return reply.code(401).send({ error: "未登录" });
    const body = asRecord(request.body);
    if (!Array.isArray(body.enabledBotIds)) return reply.code(400).send({ error: "启用的 bot 不合法" });
    try {
      return await approveSkillProposal(deps, user.id, request.params.id, {
        enabledBotIds: body.enabledBotIds.filter((item): item is string => typeof item === "string"),
        ...(body.submitForPublish === true ? { submitForPublish: true } : {}),
        ...(typeof body.publishNote === "string" ? { publishNote: body.publishNote } : {}),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/api/skill-proposals/:id/reject", async (request, reply) => {
    const user = authenticated.get(request)?.user;
    if (!user) return reply.code(401).send({ error: "未登录" });
    const body = asRecord(request.body);
    try {
      return rejectSkillProposal(deps, user.id, request.params.id, typeof body.reason === "string" ? body.reason : undefined);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>("/api/apps/installs/:id/bots", async (request, reply) => {
    const user = authenticated.get(request)?.user;
    if (!user) return reply.code(401).send({ error: "未登录" });
    try {
      return listInstallBots(deps, user.id, request.params.id);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.put<{ Params: { id: string } }>("/api/apps/installs/:id/bots", async (request, reply) => {
    const user = authenticated.get(request)?.user;
    if (!user) return reply.code(401).send({ error: "未登录" });
    const body = asRecord(request.body);
    if (!Array.isArray(body.enabledBotIds)) return reply.code(400).send({ error: "启用的 bot 不合法" });
    try {
      return setInstallBots(
        deps,
        user.id,
        request.params.id,
        body.enabledBotIds.filter((item): item is string => typeof item === "string"),
      );
    } catch (error) {
      return sendError(reply, error);
    }
  });
}

function assertWithinLimits(deps: CatalogDeps, policy: SkillProposalPolicy, input: SkillProposalInput): void {
  if (input.stepCount < policy.minTaskSteps) throw new CatalogRejected("任务步骤不足", 400);
  const now = deps.now?.() ?? new Date();
  const since = new Date(now.getTime() - DAY_MS).toISOString();
  const perBot = deps.db
    .select({ id: skillProposals.id })
    .from(skillProposals)
    .where(and(eq(skillProposals.botId, input.botId), gte(skillProposals.createdAt, since)))
    .all().length;
  if (perBot >= policy.maxPerBotPerDay) throw new CatalogRejected("超出提议频率", 429);
  const pending = deps.db
    .select({ id: skillProposals.id })
    .from(skillProposals)
    .where(and(eq(skillProposals.userId, input.userId), eq(skillProposals.state, "pending")))
    .all().length;
  if (pending >= policy.maxPendingPerUser) throw new CatalogRejected("待审提议已达上限", 429);
  const perTask = deps.db
    .select({ id: skillProposals.id })
    .from(skillProposals)
    .where(eq(skillProposals.taskId, input.taskId))
    .all().length;
  if (perTask >= policy.maxPerTask) throw new CatalogRejected("这个任务的提议已达上限", 429);
}

function assertNameFree(db: AppDatabase, userId: string, name: string): void {
  const existing = db.select().from(apps).where(eq(apps.name, name)).get();
  if (existing && (existing.source !== APP_SOURCE_USER || existing.ownerUserId !== userId)) {
    throw new CatalogRejected("名称已被占用", 409);
  }
}

function assertOwnedBots(db: AppDatabase, userId: string, botIds: readonly string[]): void {
  for (const botId of botIds) {
    const bot = db.select().from(bots).where(eq(bots.id, botId)).get();
    if (!bot || bot.userId !== userId || bot.deletedAt) throw new CatalogRejected("找不到 bot", 404);
  }
}

function ownedProposal(db: AppDatabase, userId: string, id: string) {
  const row = db.select().from(skillProposals).where(eq(skillProposals.id, id)).get();
  if (!row || row.userId !== userId) throw new CatalogRejected("找不到", 404);
  return row;
}

function ownedInstall(db: AppDatabase, userId: string, installId: string) {
  const row = db
    .select({ id: appInstalls.id })
    .from(appInstalls)
    .innerJoin(appVersions, eq(appVersions.id, appInstalls.appVersionId))
    .innerJoin(apps, eq(apps.id, appVersions.appId))
    .where(eq(appInstalls.id, installId))
    .get();
  if (!row) return undefined;
  const machine = db.$client.prepare(
    "select m.user_id as userId from app_installs i join machines m on m.id = i.machine_id where i.id = ?",
  ).get(installId) as { userId: string } | undefined;
  if (!machine || machine.userId !== userId) return undefined;
  return row;
}

function botEnablement(db: AppDatabase, userId: string, installId: string) {
  const live = db.select().from(bots).where(eq(bots.userId, userId)).all().filter((bot) => !bot.deletedAt);
  const flags = new Map(
    db.select().from(botApps).where(eq(botApps.appInstallId, installId)).all().map((row) => [row.botId, row.enabled]),
  );
  return live.map((bot) => ({
    id: bot.id,
    name: bot.name,
    enabled: flags.has(bot.id) ? flags.get(bot.id) === true : true,
  }));
}

function activeSkillMarkdown(deps: CatalogDeps, userId: string, name: string): { versionId: string; markdown: string } | undefined {
  const app = deps.db.select().from(apps).where(eq(apps.name, name)).get();
  if (!app || app.source !== APP_SOURCE_USER || app.ownerUserId !== userId) return undefined;
  const version = deps.db
    .select()
    .from(appVersions)
    .where(and(eq(appVersions.appId, app.id), eq(appVersions.status, "active")))
    .all()
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))[0];
  if (!version) return undefined;
  try {
    const file = readPackageFiles(version.archivePath, version.sha256).find((item) => item.path === `skills/${name}/SKILL.md`);
    if (!file || file.data.includes(0)) return { versionId: version.id, markdown: "" };
    return { versionId: version.id, markdown: file.data.toString("utf8") };
  } catch {
    return undefined;
  }
}

async function publishSkillPackage(
  deps: CatalogDeps,
  userId: string,
  row: { id: string; botId: string; taskId: string; skillName: string },
  pkg: ValidatedPackage,
): Promise<PackagePublishResult> {
  const app = deps.db.select().from(apps).where(eq(apps.name, row.skillName)).get();
  const versions = app
    ? deps.db.select({ version: appVersions.version, sha256: appVersions.sha256, id: appVersions.id }).from(appVersions).where(eq(appVersions.appId, app.id)).all()
    : [];
  let version = nextSkillVersion(versions.map((item) => item.version));
  const provenance = { proposalId: row.id, botId: row.botId, taskId: row.taskId };
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      return await publishValidatedPackage(deps, userId, pkg, { version, privateUserId: userId, provenance });
    } catch (error) {
      if (!(error instanceof CatalogRejected) || error.message !== "版本已存在") throw error;
      const existing = deps.db
        .select({ version: appVersions.version, sha256: appVersions.sha256, id: appVersions.id })
        .from(appVersions)
        .innerJoin(apps, eq(apps.id, appVersions.appId))
        .where(and(eq(apps.name, row.skillName), eq(appVersions.version, version)))
        .get();
      const current = deps.db.select().from(apps).where(eq(apps.name, row.skillName)).get();
      if (existing && current && existing.sha256 === pkg.sha256) {
        deps.db.update(appVersions).set({
          sourceProposalId: row.id,
          sourceBotId: row.botId,
          sourceTaskId: row.taskId,
        }).where(eq(appVersions.id, existing.id)).run();
        return { appId: current.id, versionId: existing.id, name: row.skillName, version, warnings: [] };
      }
      version = bumpPatch(version);
    }
  }
  throw new CatalogRejected("版本已存在", 409);
}

function nextSkillVersion(versions: readonly string[]): string {
  let best: [number, number, number] | undefined;
  for (const version of versions) {
    const parts = semver(version);
    if (!parts) continue;
    if (!best || parts[0] > best[0] || (parts[0] === best[0] && (parts[1] > best[1] || (parts[1] === best[1] && parts[2] > best[2])))) best = parts;
  }
  if (!best) return "1.0.0";
  return unusedPatch(versions, best[0], best[1], best[2] + 1);
}

function bumpPatch(version: string): string {
  const parts = semver(version) ?? [1, 0, 0];
  return `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
}

function unusedPatch(versions: readonly string[], major: number, minor: number, patch: number): string {
  let next = patch;
  while (versions.includes(`${major}.${minor}.${next}`)) next += 1;
  return `${major}.${minor}.${next}`;
}

function semver(version: string): [number, number, number] | undefined {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function renderSkillMarkdown(name: string, description: string, body: string): string {
  const trimmed = body.replace(/^\n+/, "").replace(/\s+$/, "");
  const suffix = trimmed.length === 0 ? "\n" : `\n\n${trimmed}\n`;
  return `---\nname: ${name}\ndescription: ${description}\n---${suffix}`;
}

function isSkillDescription(value: string): boolean {
  const text = value.trim();
  return text.length >= 1 && text.length <= 1024 && !/[\r\n'"]/.test(text);
}

function parseBotIds(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function asRecord(body: unknown): Record<string, unknown> {
  if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  return {};
}

function sendError(reply: { code: (status: number) => { send: (body: unknown) => unknown } }, error: unknown) {
  if (error instanceof CatalogRejected) return reply.code(error.statusCode).send({ error: error.message });
  return reply.code(500).send({ error: "请求失败" });
}

function knownSecretValues(deps: CatalogDeps, userId: string): string[] {
  return secretRepository(deps.db).list(userScope(userId)).flatMap((row) => {
    try {
      return [decrypt(deps.key, row.valueEnc)];
    } catch {
      return [];
    }
  });
}
