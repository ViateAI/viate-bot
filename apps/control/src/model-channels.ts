import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { decrypt, encrypt } from "./crypto.js";
import type { ControlConfig, ModelApi } from "./config.js";
import { auditRepository } from "./db/audit.js";
import type { AppDatabase } from "./db/index.js";
import { bots, modelChannels } from "./db/schema.js";
import { readModelLimits } from "./model-limits.js";
import { settingsRepository, type BotTemplate } from "./db/settings.js";
import { ulid } from "./id.js";
import type { AdminScope } from "./scope.js";
import { redactSecret } from "./agent/text.js";

export interface ChannelModel {
  id: string;
  label: string;
  vision: boolean;
  contextTokens?: number;
  maxTokens?: number;
  enabled: boolean;
}

export interface ModelChannelRecord {
  id: string;
  name: string;
  baseUrl: string;
  apiType: ModelApi;
  apiKeyEnc: string;
  models: ChannelModel[];
  allowCustomModels: boolean;
  enabled: boolean;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ChannelAdminView {
  id: string;
  name: string;
  baseUrl: string;
  apiType: ModelApi;
  hasApiKey: boolean;
  models: ChannelModel[];
  allowCustomModels: boolean;
  enabled: boolean;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ChannelUserModelView {
  id: string;
  label: string;
  vision: boolean;
}

export interface ChannelUserView {
  id: string;
  name: string;
  isDefault: boolean;
  allowCustomModels: boolean;
  models: ChannelUserModelView[];
}

export interface ChannelModelInput {
  id?: unknown;
  label?: unknown;
  vision?: unknown;
  contextTokens?: unknown;
  maxTokens?: unknown;
  enabled?: unknown;
}

export interface ChannelInput {
  name?: unknown;
  baseUrl?: unknown;
  apiType?: unknown;
  apiKey?: unknown;
  models?: unknown;
  allowCustomModels?: unknown;
  enabled?: unknown;
  isDefault?: unknown;
}

export class ChannelError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
    this.name = "ChannelError";
  }
}

export interface LocalChannelRuntime {
  channel: ModelChannelRecord;
  model: ChannelModel | undefined;
  secret: string;
  vision: boolean;
  contextTokens: number;
  maxTokens: number;
}

const MAX_MODELS = 500;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

export function modelChannelRepository(db: AppDatabase) {
  return {
    list(): ModelChannelRecord[] {
      return db.select().from(modelChannels).orderBy(desc(modelChannels.isDefault), asc(modelChannels.createdAt), asc(modelChannels.id)).all().map(toRecord);
    },
    listEnabled(): ModelChannelRecord[] {
      return db.select().from(modelChannels).where(eq(modelChannels.enabled, true)).orderBy(desc(modelChannels.isDefault), asc(modelChannels.createdAt), asc(modelChannels.id)).all().map(toRecord);
    },
    findById(id: string): ModelChannelRecord | undefined {
      const row = db.select().from(modelChannels).where(eq(modelChannels.id, id)).get();
      return row ? toRecord(row) : undefined;
    },
    findDefaultEnabled(): ModelChannelRecord | undefined {
      const row = db.select().from(modelChannels).where(and(eq(modelChannels.isDefault, true), eq(modelChannels.enabled, true))).get();
      return row ? toRecord(row) : undefined;
    },
    insert(record: ModelChannelRecord): void {
      db.insert(modelChannels).values({
        id: record.id,
        name: record.name,
        baseUrl: record.baseUrl,
        apiType: record.apiType,
        apiKeyEnc: record.apiKeyEnc,
        modelsJson: JSON.stringify(record.models),
        allowCustomModels: record.allowCustomModels,
        enabled: record.enabled,
        isDefault: record.isDefault,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      }).run();
    },
    update(id: string, patch: Partial<Pick<ModelChannelRecord, "name" | "baseUrl" | "apiType" | "apiKeyEnc" | "models" | "allowCustomModels" | "enabled" | "isDefault">>, updatedAt: string): void {
      db.update(modelChannels).set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl } : {}),
        ...(patch.apiType !== undefined ? { apiType: patch.apiType } : {}),
        ...(patch.apiKeyEnc !== undefined ? { apiKeyEnc: patch.apiKeyEnc } : {}),
        ...(patch.models !== undefined ? { modelsJson: JSON.stringify(patch.models) } : {}),
        ...(patch.allowCustomModels !== undefined ? { allowCustomModels: patch.allowCustomModels } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.isDefault !== undefined ? { isDefault: patch.isDefault } : {}),
        updatedAt,
      }).where(eq(modelChannels.id, id)).run();
    },
    clearDefault(): void {
      db.update(modelChannels).set({ isDefault: false }).where(eq(modelChannels.isDefault, true)).run();
    },
    setDefault(id: string, updatedAt: string): void {
      db.$client.transaction(() => {
        db.update(modelChannels).set({ isDefault: false }).where(eq(modelChannels.isDefault, true)).run();
        db.update(modelChannels).set({ isDefault: true, updatedAt }).where(eq(modelChannels.id, id)).run();
      })();
    },
    remove(id: string): void {
      db.delete(modelChannels).where(eq(modelChannels.id, id)).run();
    },
    activeBotCount(id: string): number {
      const row = db.$client.prepare("select count(*) as n from bots where model_channel_id = ? and deleted_at is null").get(id) as { n: number } | undefined;
      return row?.n ?? 0;
    },
    clearBotReferences(id: string): void {
      db.$client.prepare("update bots set model_channel_id = null where model_channel_id = ?").run(id);
    },
  };
}

function toRecord(row: typeof modelChannels.$inferSelect): ModelChannelRecord {
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.baseUrl,
    apiType: row.apiType === "openai-responses" ? "openai-responses" : "openai-completions",
    apiKeyEnc: row.apiKeyEnc,
    models: parseModelsJson(row.modelsJson),
    allowCustomModels: row.allowCustomModels,
    enabled: row.enabled,
    isDefault: row.isDefault,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function parseModelsJson(value: string): ChannelModel[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    const models: ChannelModel[] = [];
    for (const raw of parsed) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Partial<ChannelModel>;
      if (typeof item.id !== "string" || item.id.length === 0) continue;
      models.push({
        id: item.id,
        label: typeof item.label === "string" ? item.label : "",
        vision: item.vision === true,
        ...(typeof item.contextTokens === "number" ? { contextTokens: item.contextTokens } : {}),
        ...(typeof item.maxTokens === "number" ? { maxTokens: item.maxTokens } : {}),
        enabled: item.enabled !== false,
      });
    }
    return models;
  } catch {
    return [];
  }
}

export function channelAdminView(record: ModelChannelRecord): ChannelAdminView {
  return {
    id: record.id,
    name: record.name,
    baseUrl: record.baseUrl,
    apiType: record.apiType,
    hasApiKey: record.apiKeyEnc.length > 0,
    models: record.models,
    allowCustomModels: record.allowCustomModels,
    enabled: record.enabled,
    isDefault: record.isDefault,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function channelUserView(record: ModelChannelRecord): ChannelUserView {
  return {
    id: record.id,
    name: record.name,
    isDefault: record.isDefault,
    allowCustomModels: record.allowCustomModels,
    models: record.models
      .filter((model) => model.enabled)
      .map((model) => ({ id: model.id, label: model.label || model.id, vision: model.vision })),
  };
}

export function userChannelViews(db: AppDatabase): ChannelUserView[] {
  return modelChannelRepository(db).listEnabled().map(channelUserView);
}

export function defaultChannelModel(channel: ModelChannelRecord): ChannelModel | undefined {
  return channel.models.find((model) => model.enabled);
}

export function findChannelModel(channel: ModelChannelRecord, modelId: string): ChannelModel | undefined {
  return channel.models.find((model) => model.id === modelId);
}

/** 校验渠道与模型是否可用于新开通、新建或切换。runtime 时错误码为 409。 */
export function checkChannelModelSelection(channel: ModelChannelRecord, modelId: string, mode: "select" | "runtime" = "select"): ChannelModel | undefined {
  const status = mode === "runtime" ? 409 : 400;
  if (!channel.enabled) throw new ChannelError(`渠道「${channel.name}」已停用，请切换渠道或模型`, status);
  const model = findChannelModel(channel, modelId);
  if (!model) {
    if (channel.allowCustomModels && modelId.trim().length > 0) return undefined;
    throw new ChannelError(`模型 ${modelId} 不在渠道「${channel.name}」的可用模型内，请切换渠道或模型`, status);
  }
  if (!model.enabled) throw new ChannelError(`模型 ${modelId} 已停用，请切换渠道或模型`, status);
  return model;
}

export function localChannelRuntime(
  db: AppDatabase,
  key: Buffer,
  config: ControlConfig,
  channelId: string,
  modelId: string,
): LocalChannelRuntime {
  const channel = modelChannelRepository(db).findById(channelId);
  if (!channel) throw new ChannelError("绑定的模型渠道已删除，请切换渠道或模型", 409);
  const model = checkChannelModelSelection(channel, modelId, "runtime");
  const stored = readModelLimits(db)[modelId];
  const contextTokens = model?.contextTokens ?? stored?.contextTokens ?? config.modelContextTokens;
  const rawMax = model?.maxTokens ?? stored?.maxTokens ?? config.modelMaxTokens;
  const maxTokens = Math.min(rawMax, contextTokens);
  const secret = channel.apiKeyEnc.length > 0 ? decrypt(key, channel.apiKeyEnc) : "";
  return {
    channel,
    model,
    secret,
    vision: model?.vision === true,
    contextTokens,
    maxTokens,
  };
}

export function createModelChannel(
  db: AppDatabase,
  scope: AdminScope,
  key: Buffer,
  config: ControlConfig,
  input: ChannelInput,
): ModelChannelRecord {
  const name = parseName(db, input.name, undefined);
  const baseUrl = parseBaseUrl(input.baseUrl);
  const apiType = parseApiType(input.apiType);
  const apiKeyEnc = parseApiKey(input.apiKey, key, "");
  const models = parseModels(input.models, config);
  const allowCustomModels = parseBoolean(input.allowCustomModels, false, "allowCustomModels");
  const enabled = parseBoolean(input.enabled, true, "enabled");
  const wantsDefault = parseBoolean(input.isDefault, false, "isDefault");
  if (wantsDefault && !enabled) throw new ChannelError("停用的渠道不能设为默认", 400);
  const now = new Date().toISOString();
  const hasDefault = modelChannelRepository(db).list().some((channel) => channel.isDefault);
  const isDefault = enabled && (wantsDefault || !hasDefault);
  const record: ModelChannelRecord = {
    id: ulid(),
    name,
    baseUrl,
    apiType,
    apiKeyEnc,
    models,
    allowCustomModels,
    enabled,
    isDefault,
    createdAt: now,
    updatedAt: now,
  };
  db.$client.transaction(() => {
    if (isDefault) modelChannelRepository(db).clearDefault();
    modelChannelRepository(db).insert(record);
  })();
  auditRepository(db).write(scope, "channel.create", record.id, {
    name: record.name,
    baseUrl: record.baseUrl,
    apiType: record.apiType,
    enabled: record.enabled,
    isDefault: record.isDefault,
    allowCustomModels: record.allowCustomModels,
    models: record.models.map((model) => model.id),
    keySet: record.apiKeyEnc.length > 0,
  });
  if (isDefault) auditRepository(db).write(scope, "channel.default", record.id, { name: record.name });
  return record;
}

export function updateModelChannel(
  db: AppDatabase,
  scope: AdminScope,
  key: Buffer,
  config: ControlConfig,
  id: string,
  input: ChannelInput,
): ModelChannelRecord {
  const repository = modelChannelRepository(db);
  const current = repository.findById(id);
  if (!current) throw new ChannelError("找不到渠道", 404);
  const patch: Partial<Pick<ModelChannelRecord, "name" | "baseUrl" | "apiType" | "apiKeyEnc" | "models" | "allowCustomModels" | "enabled" | "isDefault">> = {};
  let keyRotated = false;
  if (input.name !== undefined) patch.name = parseName(db, input.name, id);
  if (input.baseUrl !== undefined) patch.baseUrl = parseBaseUrl(input.baseUrl);
  if (input.apiType !== undefined) patch.apiType = parseApiType(input.apiType);
  if (input.apiKey !== undefined) {
    if (typeof input.apiKey !== "string") throw new ChannelError("apiKey 必须是字符串", 400);
    if (input.apiKey.length > 4096) throw new ChannelError("apiKey 过长", 400);
    if (input.apiKey.length > 0) {
      patch.apiKeyEnc = encrypt(key, input.apiKey);
      keyRotated = true;
    }
  }
  if (input.models !== undefined) patch.models = parseModels(input.models, config);
  if (input.allowCustomModels !== undefined) patch.allowCustomModels = parseBoolean(input.allowCustomModels, false, "allowCustomModels");
  if (input.enabled !== undefined) patch.enabled = parseBoolean(input.enabled, true, "enabled");
  if (input.isDefault !== undefined) patch.isDefault = parseBoolean(input.isDefault, false, "isDefault");
  const nextEnabled = patch.enabled ?? current.enabled;
  let nextDefault = patch.isDefault ?? current.isDefault;
  if (!nextEnabled && (patch.isDefault === true || nextDefault)) nextDefault = false;
  if (patch.isDefault === true && !nextEnabled) throw new ChannelError("停用的渠道不能设为默认", 400);
  patch.isDefault = nextDefault;
  const now = new Date().toISOString();
  db.$client.transaction(() => {
    if (nextDefault && !current.isDefault) repository.clearDefault();
    repository.update(id, patch, now);
  })();
  const contentChanged =
    (patch.name !== undefined && patch.name !== current.name) ||
    (patch.baseUrl !== undefined && patch.baseUrl !== current.baseUrl) ||
    (patch.apiType !== undefined && patch.apiType !== current.apiType) ||
    (patch.models !== undefined && JSON.stringify(patch.models) !== JSON.stringify(current.models)) ||
    (patch.allowCustomModels !== undefined && patch.allowCustomModels !== current.allowCustomModels) ||
    keyRotated;
  const enableChanged = patch.enabled !== undefined && patch.enabled !== current.enabled;
  const defaultChanged = patch.isDefault !== undefined && patch.isDefault !== current.isDefault;
  let audited = false;
  if (contentChanged) {
    auditRepository(db).write(scope, "channel.update", id, {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl } : {}),
      ...(patch.apiType !== undefined ? { apiType: patch.apiType } : {}),
      ...(patch.models !== undefined ? { models: patch.models.map((model) => model.id) } : {}),
      ...(patch.allowCustomModels !== undefined ? { allowCustomModels: patch.allowCustomModels } : {}),
      ...(keyRotated ? { keyRotated: true } : {}),
    });
    audited = true;
  }
  if (enableChanged) {
    auditRepository(db).write(scope, patch.enabled ? "channel.enable" : "channel.disable", id, {
      name: patch.name ?? current.name,
    });
    audited = true;
  }
  if (defaultChanged) {
    auditRepository(db).write(scope, "channel.default", id, {
      name: patch.name ?? current.name,
      isDefault: patch.isDefault,
    });
    audited = true;
  }
  if (!audited) {
    auditRepository(db).write(scope, "channel.update", id, {
      ...(keyRotated ? { keyRotated: true } : {}),
    });
  }
  const updated = repository.findById(id);
  if (!updated) throw new ChannelError("更新渠道后读不回来", 500);
  return updated;
}

export function setDefaultModelChannel(db: AppDatabase, scope: AdminScope, id: string): ModelChannelRecord {
  const repository = modelChannelRepository(db);
  const channel = repository.findById(id);
  if (!channel) throw new ChannelError("找不到渠道", 404);
  if (!channel.enabled) throw new ChannelError("停用的渠道不能设为默认", 409);
  repository.setDefault(id, new Date().toISOString());
  auditRepository(db).write(scope, "channel.default", id, { name: channel.name });
  return repository.findById(id)!;
}

export function deleteModelChannel(db: AppDatabase, scope: AdminScope, id: string): void {
  const repository = modelChannelRepository(db);
  const channel = repository.findById(id);
  if (!channel) throw new ChannelError("找不到渠道", 404);
  const active = repository.activeBotCount(id);
  if (active > 0) throw new ChannelError(`渠道正在被 ${active} 个伙伴使用，请先切换或停用这些伙伴`, 409);
  db.$client.transaction(() => {
    repository.clearBotReferences(id);
    const settings = settingsRepository(db);
    const templates = settings.templates();
    if (templates.some((template) => template.defaultChannelId === id)) {
      settings.saveTemplates(templates.map((template) => template.defaultChannelId === id ? withoutTemplateChannel(template) : template));
    }
    repository.remove(id);
  })();
  auditRepository(db).write(scope, "channel.delete", id, { name: channel.name });
}

function withoutTemplateChannel(template: BotTemplate): BotTemplate {
  const { defaultChannelId: _drop, ...rest } = template;
  return rest;
}

function parseName(db: AppDatabase, value: unknown, exceptId: string | undefined): string {
  if (typeof value !== "string") throw new ChannelError("渠道需要名称", 400);
  const name = value.trim();
  if (name.length === 0 || name.length > 100) throw new ChannelError("渠道名称长度需要在 1 到 100 之间", 400);
  const existing = db.$client.prepare("select id from model_channels where name = ?").get(name) as { id: string } | undefined;
  if (existing && existing.id !== exceptId) throw new ChannelError("已存在同名渠道", 409);
  return name;
}

export function parseBaseUrl(value: unknown): string {
  if (typeof value !== "string") throw new ChannelError("渠道需要接口地址", 400);
  const raw = value.trim();
  if (raw.length === 0 || raw.length > 2048) throw new ChannelError("接口地址无效", 400);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ChannelError("接口地址必须是有效的 URL", 400);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new ChannelError("接口地址必须是 http 或 https", 400);
  if (parsed.username || parsed.password) throw new ChannelError("接口地址不能包含用户名或密码", 400);
  if (parsed.search || parsed.hash) throw new ChannelError("接口地址不能包含查询参数或锚点", 400);
  const trimmed = raw.replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : `${parsed.protocol}//${parsed.host}`;
}

function parseApiType(value: unknown): ModelApi {
  if (value === undefined) return "openai-completions";
  if (value === "openai-completions" || value === "openai-responses") return value;
  throw new ChannelError("apiType 必须是 openai-completions 或 openai-responses", 400);
}

function parseApiKey(value: unknown, key: Buffer, existing: string): string {
  if (value === undefined) return existing;
  if (typeof value !== "string") throw new ChannelError("apiKey 必须是字符串", 400);
  if (value.length > 4096) throw new ChannelError("apiKey 过长", 400);
  if (value.length === 0) return existing;
  return encrypt(key, value);
}

function parseBoolean(value: unknown, fallback: boolean, label: string): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new ChannelError(`${label} 必须是布尔值`, 400);
  return value;
}

function parseModels(value: unknown, config: ControlConfig): ChannelModel[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ChannelError("models 必须是数组", 400);
  if (value.length > MAX_MODELS) throw new ChannelError(`模型最多 ${MAX_MODELS} 个`, 400);
  const seen = new Set<string>();
  const models: ChannelModel[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ChannelError("模型配置格式不正确", 400);
    const item = raw as ChannelModelInput;
    if (typeof item.id !== "string") throw new ChannelError("模型需要 id", 400);
    const id = item.id.trim();
    if (id.length === 0 || id.length > 200) throw new ChannelError("模型 id 无效", 400);
    if (seen.has(id)) throw new ChannelError(`模型 id 重复: ${id}`, 400);
    seen.add(id);
    if (item.label !== undefined && typeof item.label !== "string") throw new ChannelError("模型展示名必须是字符串", 400);
    const label = typeof item.label === "string" ? item.label.trim() : "";
    if (label.length > 100) throw new ChannelError("模型展示名不能超过 100 字", 400);
    if (item.vision !== undefined && typeof item.vision !== "boolean") throw new ChannelError("vision 必须是布尔值", 400);
    if (item.enabled !== undefined && typeof item.enabled !== "boolean") throw new ChannelError("模型 enabled 必须是布尔值", 400);
    const contextTokens = optionalPositiveInteger(item.contextTokens, "上下文窗口");
    const maxTokens = optionalPositiveInteger(item.maxTokens, "输出上限");
    const resolvedContext = contextTokens ?? config.modelContextTokens;
    const resolvedMax = maxTokens ?? config.modelMaxTokens;
    if (resolvedMax > resolvedContext) throw new ChannelError(`模型 ${id} 的输出上限不得超过上下文窗口`, 400);
    models.push({
      id,
      label,
      vision: item.vision === true,
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      enabled: item.enabled !== false,
    });
  }
  return models;
}

function optionalPositiveInteger(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new ChannelError(`${label}必须是正整数`, 400);
  return value;
}

export async function fetchUpstreamModelIds(
  input: { baseUrl: string; apiKey?: string; fetchImpl?: typeof fetch },
): Promise<string[]> {
  const baseUrl = parseBaseUrl(input.baseUrl);
  const apiKey = input.apiKey ?? "";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await (input.fetchImpl ?? fetch)(`${baseUrl}/models`, {
      method: "GET",
      headers: {
        accept: "application/json",
        ...(apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = await readLimitedText(response, 2048).catch(() => "");
      const message = `拉取上游模型失败: HTTP ${response.status}${detail ? ` ${detail.slice(0, 200)}` : ""}`;
      throw new ChannelError(redactSecret(message, apiKey), 502);
    }
    const text = await readLimitedText(response, MAX_RESPONSE_BYTES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ChannelError("上游模型列表不是有效 JSON", 502);
    }
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { data?: unknown }).data)
        ? (parsed as { data: unknown[] }).data
        : undefined;
    if (!list) throw new ChannelError("上游模型列表格式不正确", 502);
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const entry of list) {
      const id = typeof entry === "string"
        ? entry
        : entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string"
          ? (entry as { id: string }).id
          : "";
      const trimmed = id.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      ids.push(trimmed);
      if (ids.length >= MAX_MODELS) break;
    }
    return ids;
  } catch (error) {
    if (error instanceof ChannelError) throw error;
    if (error instanceof Error && error.name === "AbortError") throw new ChannelError("拉取上游模型超时", 504);
    const message = error instanceof Error ? error.message : "拉取上游模型失败";
    throw new ChannelError(redactSecret(message, apiKey), 502);
  } finally {
    clearTimeout(timer);
  }
}

async function readLimitedText(response: Response, limit: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new ChannelError("上游模型列表响应过大", 502);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

export function channelRuntimeForBot(
  db: AppDatabase,
  key: Buffer,
  config: ControlConfig,
  bot: { model: string; modelChannelId?: string | null },
): LocalChannelRuntime | undefined {
  if (!bot.modelChannelId) return undefined;
  return localChannelRuntime(db, key, config, bot.modelChannelId, bot.model);
}
