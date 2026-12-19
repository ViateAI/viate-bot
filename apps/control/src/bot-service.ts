import { encrypt } from "./crypto.js";
import { deliverAppUpdateNotices } from "./apps/catalog.js";
import { botRepository, type BotRecord } from "./db/bots.js";
import { credentialRepository } from "./db/credentials.js";
import { identityRepository } from "./db/identities.js";
import type { AppDatabase } from "./db/index.js";
import { settingsRepository } from "./db/settings.js";
import { ulid } from "./id.js";
import { checkChannelModelSelection, ChannelError, defaultChannelModel, modelChannelRepository, type ModelChannelRecord } from "./model-channels.js";
import type { CredentialProvider, IssuedCredential } from "./providers.js";
import type { UserScope } from "./scope.js";

export interface CreateBotInput {
  name: string;
  model: string;
  channelId?: string;
  instructions?: string;
  policyRef?: string;
}

export interface SwitchBotModelInput {
  /** undefined 保持当前渠道；null 取消本地渠道并回到环境 / Viate；字符串为本地渠道 id 或 Viate 渠道 id。 */
  channelId?: string | null;
  model?: string;
}

export class BotRejected extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "BotRejected";
  }
}

export interface BotServiceDeps {
  db: AppDatabase;
  key: Buffer;
  credentials: CredentialProvider;
  providerId: string;
  /** 缺省不限制。创建 bot 时先检查，避免先写入再拒绝。 */
  allowModel?: (model: string) => boolean;
  maxBots?: (scope: UserScope) => number;
  /** 该用户还没有机器时创建一台停止的机器。失败则删掉刚创建的 bot。 */
  ensureMachine?: (userId: string) => Promise<void>;
  /** 开通流程在健康检查和配额准备完成后才允许投递。 */
  deferNoticeDelivery?: boolean;
}

export async function createBot(deps: BotServiceDeps, scope: UserScope, input: CreateBotInput): Promise<BotRecord> {
  const bots = botRepository(deps.db);
  const credentials = credentialRepository(deps.db);
  const channelId = input.channelId?.trim() || undefined;
  let model = input.model.trim();
  let localChannel: ModelChannelRecord | undefined;
  if (channelId) {
    localChannel = modelChannelRepository(deps.db).findById(channelId);
    if (!localChannel) throw new BotRejected("找不到渠道", 404);
    if (!model) {
      const first = defaultChannelModel(localChannel);
      if (!first) throw new ChannelError(`渠道「${localChannel.name}」没有可用模型`, 400);
      model = first.id;
    }
    checkChannelModelSelection(localChannel, model);
  } else {
    if (!model) throw new BotRejected("需要模型", 400);
    if (deps.allowModel && !deps.allowModel(model)) {
      throw new BotRejected(`模型不在白名单内: ${model}`, 400);
    }
  }
  const maxBots = deps.maxBots?.(scope);
  if (maxBots !== undefined && bots.list(scope).length >= maxBots) {
    throw new BotRejected("已达到 bot 数量上限", 403);
  }
  const id = ulid();
  bots.insert(scope, {
    id,
    name: input.name,
    model,
    modelChannelId: localChannel?.id ?? null,
    noticeReady: false,
    ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
  });
  const subject = identityRepository(deps.db).findByUser(scope.userId, deps.providerId)?.subject ?? null;
  const policyRef = input.policyRef ?? settingsRepository(deps.db).defaultChannel() ?? undefined;
  let issued: IssuedCredential | undefined;
  try {
    if (!localChannel) {
      const credential = await deps.credentials.issue(
        { id, name: input.name, userId: scope.userId, subject },
        ...(policyRef !== undefined ? [policyRef] : []),
      );
      issued = credential;
      deps.db.transaction(() => {
        if (credential.shared) {
          const existing = credentials.findShared();
          const shared = existing ?? credentials.insertShared(ulid(), encrypt(deps.key, credential.secret));
          if (existing) credentials.updateSecret(existing.id, encrypt(deps.key, credential.secret));
          bots.setCredential(scope, id, shared.id);
        } else {
          const row = credentials.insertOwned(scope, {
            id: ulid(),
            botId: id,
            provider: credential.provider,
            externalId: credential.externalId,
            secretEnc: encrypt(deps.key, credential.secret),
            policyRef: credential.policyRef,
          });
          bots.setCredential(scope, id, row.id);
        }
      });
    }
  } catch (error) {
    bots.remove(scope, id);
    if (issued && !issued.shared) {
      try {
        await deps.credentials.revoke({ provider: issued.provider, externalId: issued.externalId, shared: false });
      } catch {
        throw new BotRejected("凭据保存失败；回滚未完成：凭据吊销失败", 503);
      }
    }
    retryNoticesAfterBotRollback(deps.db, scope, error);
    throw error;
  }
  try {
    if (deps.ensureMachine) await deps.ensureMachine(scope.userId);
    if (!deps.deferNoticeDelivery) activateBotNotices(deps.db, scope, id);
  } catch (error) {
    const message = error instanceof Error ? error.message : "机器创建失败";
    let failure = new BotRejected(message, 503);
    try {
      await revokeOwned(deps, scope, id);
    } catch {
      failure = new BotRejected(`${message}；回滚未完成：凭据吊销失败`, 503);
    } finally {
      // 保留未吊销凭据供对账回收，但失败的 bot 不能继续接收任务。
      bots.softDelete(scope, id);
    }
    retryNoticesAfterBotRollback(deps.db, scope, failure);
    throw failure;
  }
  const created = bots.findById(scope, id);
  if (!created) throw new Error("创建 bot 后读不回来");
  return created;
}

export function botHasActiveTask(db: AppDatabase, botId: string): boolean {
  const row = db.$client
    .prepare("select count(*) as n from tasks where bot_id = ? and state in ('running','waiting_approval','waiting_input','waiting_takeover')")
    .get(botId) as { n: number } | undefined;
  return (row?.n ?? 0) > 0;
}

async function issueForBot(deps: BotServiceDeps, bot: BotRecord, policyRef: string | undefined): Promise<IssuedCredential> {
  const subject = identityRepository(deps.db).findByUser(bot.userId, deps.providerId)?.subject ?? null;
  return deps.credentials.issue(
    { id: bot.id, name: bot.name, userId: bot.userId, subject },
    ...(policyRef !== undefined ? [policyRef] : []),
  );
}

export async function switchBotModel(
  deps: BotServiceDeps,
  scope: UserScope,
  id: string,
  input: SwitchBotModelInput,
): Promise<BotRecord> {
  const bots = botRepository(deps.db);
  const credentials = credentialRepository(deps.db);
  const bot = bots.findById(scope, id);
  if (!bot) throw new BotRejected("找不到 bot", 404);
  const currentLocalId = bot.modelChannelId;
  let targetChannel: ModelChannelRecord | undefined;
  let nextLocalId: string | null = null;
  let targetPolicyRef: string | undefined;
  const channelInputProvided = input.channelId !== undefined;
  const channelInput = input.channelId === undefined ? undefined : input.channelId === null ? "" : input.channelId.trim();
  if (channelInput === undefined) {
    if (currentLocalId) {
      targetChannel = modelChannelRepository(deps.db).findById(currentLocalId);
      if (!targetChannel) throw new ChannelError("绑定的模型渠道已删除，请切换渠道或模型", 404);
      nextLocalId = currentLocalId;
    }
  } else if (channelInput.length > 0) {
    targetChannel = modelChannelRepository(deps.db).findById(channelInput);
    if (targetChannel) {
      nextLocalId = targetChannel.id;
    } else if (deps.credentials.listPolicies) {
      targetPolicyRef = channelInput;
    } else {
      throw new BotRejected("找不到渠道", 404);
    }
  }
  let modelId = input.model?.trim() ?? "";
  if (!modelId) {
    if (targetChannel) {
      const first = defaultChannelModel(targetChannel);
      if (!first) throw new ChannelError(`渠道「${targetChannel.name}」没有可用模型`, 400);
      modelId = first.id;
    } else if (channelInputProvided && channelInput !== undefined && channelInput.length > 0) {
      modelId = bot.model;
    } else if (channelInput !== undefined) {
      // 取消本地渠道时保留当前模型，除非它不在环境白名单内。
      modelId = bot.model;
    } else {
      modelId = bot.model;
    }
  }
  const owned = bot.modelCredentialId ? credentials.findById(scope, bot.modelCredentialId) : undefined;
  const viateMode = Boolean(deps.credentials.listPolicies);
  if (targetChannel) {
    checkChannelModelSelection(targetChannel, modelId);
  } else {
    if (deps.allowModel && !deps.allowModel(modelId)) throw new BotRejected(`模型不在白名单内: ${modelId}`, 400);
    if (viateMode) {
      if (channelInput === undefined && owned) {
        targetPolicyRef = owned.policyRef ?? undefined;
      } else if (targetPolicyRef === undefined) {
        const subject = identityRepository(deps.db).findByUser(scope.userId, deps.providerId)?.subject ?? null;
        let policies: Array<{ id: string; name: string }>;
        try {
          policies = await deps.credentials.listPolicies!({ subject });
        } catch (error) {
          throw new BotRejected(error instanceof Error ? error.message : "查询渠道失败", 503);
        }
        const preferred = settingsRepository(deps.db).defaultChannel() ?? undefined;
        if (preferred && (policies.length === 0 || policies.some((item) => item.id === preferred))) targetPolicyRef = preferred;
        else targetPolicyRef = policies[0]?.id;
      }
    }
  }
  const targetIsLocal = nextLocalId !== null;
  const currentIsLocal = currentLocalId !== null;

  if (currentIsLocal && targetIsLocal) {
    if (!bots.setModelBinding(scope, id, { model: modelId, modelChannelId: nextLocalId, modelCredentialId: bot.modelCredentialId })) {
      throw new BotRejected("找不到 bot", 404);
    }
    return bots.findById(scope, id)!;
  }

  if (currentIsLocal && !targetIsLocal) {
    const issued = await issueForBot(deps, bot, targetPolicyRef);
    try {
      deps.db.transaction(() => {
        if (issued.shared) {
          const existing = credentials.findShared();
          const shared = existing ?? credentials.insertShared(ulid(), encrypt(deps.key, issued.secret));
          if (existing) credentials.updateSecret(existing.id, encrypt(deps.key, issued.secret));
          bots.setModelBinding(scope, id, { model: modelId, modelChannelId: null, modelCredentialId: shared.id });
        } else {
          const row = credentials.insertOwned(scope, {
            id: ulid(),
            botId: id,
            provider: issued.provider,
            externalId: issued.externalId,
            secretEnc: encrypt(deps.key, issued.secret),
            policyRef: issued.policyRef,
          });
          bots.setModelBinding(scope, id, { model: modelId, modelChannelId: null, modelCredentialId: row.id });
        }
      });
    } catch (error) {
      if (!issued.shared) {
        try {
          await deps.credentials.revoke({ provider: issued.provider, externalId: issued.externalId, shared: false });
        } catch {
          throw new BotRejected("切换失败；回滚未完成：凭据吊销失败", 503);
        }
      }
      throw error;
    }
    return bots.findById(scope, id)!;
  }

  if (!currentIsLocal && targetIsLocal) {
    if (owned) {
      if (botHasActiveTask(deps.db, id)) throw new BotRejected("有正在进行的任务，请等任务结束后再切换渠道", 409);
      try {
        await deps.credentials.revoke({ provider: owned.provider, externalId: owned.externalId, shared: false });
      } catch {
        throw new BotRejected("旧凭据吊销失败，请稍后再试", 503);
      }
      credentials.markRevoked(scope, owned.id, new Date().toISOString());
    }
    if (!bots.setModelBinding(scope, id, { model: modelId, modelChannelId: nextLocalId, modelCredentialId: null })) {
      throw new BotRejected("找不到 bot", 404);
    }
    return bots.findById(scope, id)!;
  }

  // 当前和目标都不是本地渠道：环境共享凭据或 Viate 按 bot 签发凭据。
  if (channelInput === undefined && !viateMode) {
    if (!bots.setModelBinding(scope, id, { model: modelId, modelChannelId: null, modelCredentialId: bot.modelCredentialId })) {
      throw new BotRejected("找不到 bot", 404);
    }
    return bots.findById(scope, id)!;
  }
  if (owned) {
    const samePolicy = (owned.policyRef ?? null) === (targetPolicyRef ?? null);
    if (samePolicy) {
      if (!bots.setModelBinding(scope, id, { model: modelId, modelChannelId: null, modelCredentialId: bot.modelCredentialId })) {
        throw new BotRejected("找不到 bot", 404);
      }
      return bots.findById(scope, id)!;
    }
    if (botHasActiveTask(deps.db, id)) throw new BotRejected("有正在进行的任务，请等任务结束后再切换渠道", 409);
    const issued = await issueForBot(deps, bot, targetPolicyRef);
    try {
      deps.db.transaction(() => {
        if (issued.shared) {
          const existing = credentials.findShared();
          const shared = existing ?? credentials.insertShared(ulid(), encrypt(deps.key, issued.secret));
          if (existing) credentials.updateSecret(existing.id, encrypt(deps.key, issued.secret));
          bots.setModelBinding(scope, id, { model: modelId, modelChannelId: null, modelCredentialId: shared.id });
        } else {
          const row = credentials.insertOwned(scope, {
            id: ulid(),
            botId: id,
            provider: issued.provider,
            externalId: issued.externalId,
            secretEnc: encrypt(deps.key, issued.secret),
            policyRef: issued.policyRef,
          });
          bots.setModelBinding(scope, id, { model: modelId, modelChannelId: null, modelCredentialId: row.id });
        }
      });
    } catch (error) {
      if (!issued.shared) {
        try {
          await deps.credentials.revoke({ provider: issued.provider, externalId: issued.externalId, shared: false });
        } catch {
          throw new BotRejected("切换失败；回滚未完成：凭据吊销失败", 503);
        }
      }
      throw error;
    }
    try {
      await deps.credentials.revoke({ provider: owned.provider, externalId: owned.externalId, shared: false });
      credentials.markRevoked(scope, owned.id, new Date().toISOString());
    } catch {
      throw new BotRejected("切换已保存，但旧凭据吊销失败，请联系管理员", 503);
    }
    return bots.findById(scope, id)!;
  }
  // 目前是共享凭据（或没有凭据），目标是 Viate 签发渠道或保持共享。
  if (viateMode) {
    const issued = await issueForBot(deps, bot, targetPolicyRef);
    try {
      deps.db.transaction(() => {
        if (issued.shared) {
          const existing = credentials.findShared();
          const shared = existing ?? credentials.insertShared(ulid(), encrypt(deps.key, issued.secret));
          if (existing) credentials.updateSecret(existing.id, encrypt(deps.key, issued.secret));
          bots.setModelBinding(scope, id, { model: modelId, modelChannelId: null, modelCredentialId: shared.id });
        } else {
          const row = credentials.insertOwned(scope, {
            id: ulid(),
            botId: id,
            provider: issued.provider,
            externalId: issued.externalId,
            secretEnc: encrypt(deps.key, issued.secret),
            policyRef: issued.policyRef,
          });
          bots.setModelBinding(scope, id, { model: modelId, modelChannelId: null, modelCredentialId: row.id });
        }
      });
    } catch (error) {
      if (!issued.shared) {
        try {
          await deps.credentials.revoke({ provider: issued.provider, externalId: issued.externalId, shared: false });
        } catch {
          throw new BotRejected("切换失败；回滚未完成：凭据吊销失败", 503);
        }
      }
      throw error;
    }
    return bots.findById(scope, id)!;
  }
  if (!bot.modelCredentialId) {
    const issued = await issueForBot(deps, bot, targetPolicyRef);
    deps.db.transaction(() => {
      if (issued.shared) {
        const existing = credentials.findShared();
        const shared = existing ?? credentials.insertShared(ulid(), encrypt(deps.key, issued.secret));
        if (existing) credentials.updateSecret(existing.id, encrypt(deps.key, issued.secret));
        bots.setModelBinding(scope, id, { model: modelId, modelChannelId: null, modelCredentialId: shared.id });
      } else {
        const row = credentials.insertOwned(scope, {
          id: ulid(),
          botId: id,
          provider: issued.provider,
          externalId: issued.externalId,
          secretEnc: encrypt(deps.key, issued.secret),
          policyRef: issued.policyRef,
        });
        bots.setModelBinding(scope, id, { model: modelId, modelChannelId: null, modelCredentialId: row.id });
      }
    });
    return bots.findById(scope, id)!;
  }
  if (!bots.setModelBinding(scope, id, { model: modelId, modelChannelId: null, modelCredentialId: bot.modelCredentialId })) {
    throw new BotRejected("找不到 bot", 404);
  }
  return bots.findById(scope, id)!;
}

function retryNoticesAfterBotRollback(db: AppDatabase, scope: UserScope, original: unknown): void {
  // 较晚的 bot 可能已经创建成功；现在才轮到它接收积压。
  try {
    deliverAppUpdateNotices(db, scope.userId);
  } catch {
    const message = original instanceof Error ? original.message : "创建 bot 失败";
    throw new BotRejected(`${message}；更新通知补投失败`, 503);
  }
}

export function activateBotNotices(db: AppDatabase, scope: UserScope, id: string): void {
  db.$client.transaction(() => {
    if (!botRepository(db).markNoticeReady(scope, id)) throw new BotRejected("找不到 bot", 404);
    deliverAppUpdateNotices(db, scope.userId);
  }).immediate();
}

export async function deleteBot(deps: BotServiceDeps, scope: UserScope, id: string): Promise<boolean> {
  return removeBot(deps, scope, id, true);
}

/** 开通失败回滚用。刚建的 bot 就是主 bot，不能被主 bot 保护挡住。 */
export async function purgeBot(deps: BotServiceDeps, scope: UserScope, id: string): Promise<boolean> {
  return removeBot(deps, scope, id, false);
}

async function removeBot(deps: BotServiceDeps, scope: UserScope, id: string, guardPrimary: boolean): Promise<boolean> {
  const bots = botRepository(deps.db);
  const bot = bots.findById(scope, id);
  if (!bot) return false;
  if (guardPrimary && bots.primaryId(scope) === id) throw new BotRejected("主 bot 不能删除", 409);
  await revokeOwned(deps, scope, id);
  return bots.softDelete(scope, id);
}

/** 只吊销这个用户名下的按 bot 签发的凭据。共享 key 的 user_id 为空，findById 读不到，不会被吊销。 */
async function revokeOwned(deps: BotServiceDeps, scope: UserScope, id: string): Promise<void> {
  const bots = botRepository(deps.db);
  const credentials = credentialRepository(deps.db);
  const bot = bots.findById(scope, id);
  if (!bot?.modelCredentialId) return;
  const owned = credentials.findById(scope, bot.modelCredentialId);
  if (!owned) return;
  await deps.credentials.revoke({
    provider: owned.provider,
    externalId: owned.externalId,
    shared: false,
  });
  credentials.markRevoked(scope, owned.id, new Date().toISOString());
}
