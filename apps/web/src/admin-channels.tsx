import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "./api.js";

export interface AdminChannelModel {
  id: string;
  label: string;
  vision: boolean;
  contextTokens?: number;
  maxTokens?: number;
  enabled: boolean;
}

export interface AdminChannel {
  id: string;
  name: string;
  baseUrl: string;
  apiType: "openai-completions" | "openai-responses";
  hasApiKey: boolean;
  models: AdminChannelModel[];
  allowCustomModels: boolean;
  enabled: boolean;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

interface ModelRow {
  id: string;
  label: string;
  vision: boolean;
  contextTokens: string;
  maxTokens: string;
  enabled: boolean;
}

export interface ChannelDraft {
  name: string;
  baseUrl: string;
  apiType: "openai-completions" | "openai-responses";
  apiKey: string;
  allowCustomModels: boolean;
  enabled: boolean;
  isDefault: boolean;
  models: ModelRow[];
}

const field = "ui-field";
const button = "ui-btn";
const smallButton = "ui-btn-ghost min-h-8 px-2.5 text-xs";

function emptyDraft(): ChannelDraft {
  return {
    name: "",
    baseUrl: "",
    apiType: "openai-completions",
    apiKey: "",
    allowCustomModels: false,
    enabled: true,
    isDefault: false,
    models: [],
  };
}

function draftFrom(channel: AdminChannel): ChannelDraft {
  return {
    name: channel.name,
    baseUrl: channel.baseUrl,
    apiType: channel.apiType,
    apiKey: "",
    allowCustomModels: channel.allowCustomModels,
    enabled: channel.enabled,
    isDefault: channel.isDefault,
    models: channel.models.map((model) => ({
      id: model.id,
      label: model.label,
      vision: model.vision,
      contextTokens: model.contextTokens === undefined ? "" : String(model.contextTokens),
      maxTokens: model.maxTokens === undefined ? "" : String(model.maxTokens),
      enabled: model.enabled,
    })),
  };
}

export function validateChannelDraft(draft: ChannelDraft): string {
  const seen = new Set<string>();
  for (const model of draft.models) {
    const id = model.id.trim();
    if (id.length === 0) return "模型 ID 不能为空";
    if (seen.has(id)) return `模型 ID 重复: ${id}`;
    seen.add(id);
    for (const [value, label] of [[model.contextTokens, "上下文上限"], [model.maxTokens, "输出上限"]] as const) {
      const trimmed = value.trim();
      if (trimmed.length === 0) continue;
      if (!/^[1-9]\d*$/.test(trimmed)) return `${label}必须是正整数`;
    }
    if (model.contextTokens.trim().length > 0 && model.maxTokens.trim().length > 0 && Number(model.maxTokens) > Number(model.contextTokens)) {
      return `模型 ${id} 的输出上限不得超过上下文窗口`;
    }
  }
  return "";
}

function bodyFrom(draft: ChannelDraft, includeEmptyKey: boolean) {
  return {
    name: draft.name,
    baseUrl: draft.baseUrl,
    apiType: draft.apiType,
    ...(includeEmptyKey || draft.apiKey.length > 0 ? { apiKey: draft.apiKey } : {}),
    allowCustomModels: draft.allowCustomModels,
    enabled: draft.enabled,
    isDefault: draft.isDefault,
    models: draft.models.map((model) => ({
      id: model.id.trim(),
      label: model.label.trim(),
      vision: model.vision,
      ...(model.contextTokens.trim().length > 0 ? { contextTokens: Number(model.contextTokens.trim()) } : {}),
      ...(model.maxTokens.trim().length > 0 ? { maxTokens: Number(model.maxTokens.trim()) } : {}),
      enabled: model.enabled,
    })),
  };
}

function ModelRows({ draft, onChange }: { draft: ChannelDraft; onChange: (next: ChannelDraft) => void }) {
  function patch(index: number, patch: Partial<ModelRow>) {
    onChange({ ...draft, models: draft.models.map((row, current) => (current === index ? { ...row, ...patch } : row)) });
  }
  return (
    <fieldset className="grid min-w-0 gap-2">
      <legend className="text-sm">可用模型</legend>
      {draft.models.length === 0 ? <p className="text-sm text-muted">还没有模型。可添加模型或开启允许自定义模型。</p> : null}
      <ul className="grid min-w-0 gap-2">
        {draft.models.map((row, index) => (
          <li key={index} data-testid="channel-model-row" className="grid min-w-0 gap-2 rounded-lg border border-line bg-canvas p-3 sm:grid-cols-2 lg:grid-cols-6">
            <label className="grid gap-1 text-xs text-muted">
              模型 ID
              <input data-testid="channel-model-id" className={`${field} min-w-0`} value={row.id} onChange={(event) => patch(index, { id: event.target.value })} />
            </label>
            <label className="grid gap-1 text-xs text-muted">
              展示名
              <input data-testid="channel-model-label" className={`${field} min-w-0`} value={row.label} onChange={(event) => patch(index, { label: event.target.value })} />
            </label>
            <label className="grid gap-1 text-xs text-muted">
              上下文上限
              <input data-testid="channel-model-context" className={`${field} min-w-0`} inputMode="numeric" placeholder={row.contextTokens || "默认"} value={row.contextTokens} onChange={(event) => patch(index, { contextTokens: event.target.value })} />
            </label>
            <label className="grid gap-1 text-xs text-muted">
              输出上限
              <input data-testid="channel-model-max" className={`${field} min-w-0`} inputMode="numeric" placeholder={row.maxTokens || "默认"} value={row.maxTokens} onChange={(event) => patch(index, { maxTokens: event.target.value })} />
            </label>
            <label className="flex items-center gap-2 text-xs text-muted">
              <input data-testid="channel-model-vision" type="checkbox" checked={row.vision} onChange={(event) => patch(index, { vision: event.target.checked })} />
              看图
            </label>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs text-muted">
                <input data-testid="channel-model-enabled" type="checkbox" checked={row.enabled} onChange={(event) => patch(index, { enabled: event.target.checked })} />
                启用
              </label>
              <button type="button" className={smallButton} data-testid="channel-model-remove" onClick={() => onChange({ ...draft, models: draft.models.filter((_, current) => current !== index) })}>
                移除
              </button>
            </div>
          </li>
        ))}
      </ul>
      <div>
        <button type="button" className={smallButton} data-testid="channel-model-add" onClick={() => onChange({ ...draft, models: [...draft.models, { id: "", label: "", vision: false, contextTokens: "", maxTokens: "", enabled: true }] })}>
          添加模型
        </button>
      </div>
    </fieldset>
  );
}

function ChannelForm({
  heading,
  initial,
  editing,
  onSubmit,
  onCancel,
}: {
  heading: string;
  initial: ChannelDraft;
  editing: AdminChannel | null;
  onSubmit: (body: ReturnType<typeof bodyFrom>) => void;
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [formError, setFormError] = useState("");
  const [fetchState, setFetchState] = useState<{ pending: boolean; error: string; message: string }>({ pending: false, error: "", message: "" });
  const fetchModels = useMutation({
    mutationFn: () =>
      api<{ models: string[] }>("/api/admin/model-channels/fetch-models", {
        method: "POST",
        body: JSON.stringify({
          baseUrl: draft.baseUrl,
          ...(draft.apiKey.length > 0 ? { apiKey: draft.apiKey } : {}),
          ...(editing ? { channelId: editing.id } : {}),
        }),
      }),
    onSuccess: (result) => {
      setDraft((current) => {
        const existing = new Set(current.models.map((row) => row.id.trim()));
        const additions: ModelRow[] = result.models
          .filter((id) => !existing.has(id))
          .map((id) => ({ id, label: "", vision: false, contextTokens: "", maxTokens: "", enabled: true }));
        return { ...current, models: [...current.models, ...additions] };
      });
      setFetchState({ pending: false, error: "", message: `已拉取 ${result.models.length} 个模型` });
    },
    onError: (error: Error) => setFetchState({ pending: false, error: error.message, message: "" }),
  });
  return (
    <form
      data-testid={editing ? "channel-edit-form" : "channel-create-form"}
      className="grid min-w-0 gap-3 rounded-xl border border-line bg-surface p-4"
      onSubmit={(event) => {
        event.preventDefault();
        const error = validateChannelDraft(draft);
        if (error) {
          setFormError(error);
          return;
        }
        setFormError("");
        onSubmit(bodyFrom(draft, false));
      }}
    >
      <h2 className="text-sm font-semibold">{heading}</h2>
      <div className="grid min-w-0 gap-3 md:grid-cols-2">
        <label className="grid min-w-0 gap-1 text-sm">
          名称
          <input data-testid="channel-name" className={`${field} min-w-0`} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} required />
        </label>
        <label className="grid min-w-0 gap-1 text-sm">
          接口地址
          <input data-testid="channel-base-url" className={`${field} min-w-0`} placeholder="https://gateway.example/v1" value={draft.baseUrl} onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })} required />
        </label>
        <label className="grid min-w-0 gap-1 text-sm">
          协议类型
          <select data-testid="channel-api-type" className={`${field} min-w-0`} value={draft.apiType} onChange={(event) => setDraft({ ...draft, apiType: event.target.value as ChannelDraft["apiType"] })}>
            <option value="openai-completions">OpenAI 兼容 Chat Completions</option>
            <option value="openai-responses">OpenAI 兼容 Responses</option>
          </select>
        </label>
        <label className="grid min-w-0 gap-1 text-sm">
          访问密钥
          <input
            data-testid="channel-api-key"
            type="password"
            autoComplete="off"
            className={`${field} min-w-0`}
            placeholder={editing ? (editing.hasApiKey ? "已保存，留空保留原密钥" : "未设置，留空保持不变") : "粘贴上游密钥"}
            value={draft.apiKey}
            onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })}
          />
          {editing ? <span className="text-xs text-muted">{editing.hasApiKey ? "已设置密钥，保存后不会回显明文。" : "尚未设置密钥。"}</span> : null}
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-4 text-sm">
        <label className="flex items-center gap-2">
          <input data-testid="channel-enabled" type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} />
          启用
        </label>
        <label className="flex items-center gap-2">
          <input data-testid="channel-default" type="checkbox" checked={draft.isDefault} onChange={(event) => setDraft({ ...draft, isDefault: event.target.checked })} />
          设为默认渠道
        </label>
        <label className="flex items-center gap-2">
          <input data-testid="channel-allow-custom" type="checkbox" checked={draft.allowCustomModels} onChange={(event) => setDraft({ ...draft, allowCustomModels: event.target.checked })} />
          允许用户手填自定义模型
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          data-testid="channel-fetch-models"
          type="button"
          className={smallButton}
          disabled={fetchModels.isPending}
          onClick={() => {
            setFetchState({ pending: true, error: "", message: "" });
            fetchModels.mutate();
          }}
        >
          {fetchModels.isPending ? "正在拉取…" : "拉取上游模型列表"}
        </button>
        {fetchState.message ? <span data-testid="channel-fetch-message" className="text-sm text-ok">{fetchState.message}</span> : null}
        {fetchState.error ? <span role="alert" className="text-sm text-danger">{fetchState.error}</span> : null}
      </div>
      <ModelRows draft={draft} onChange={(next) => { setFormError(""); setDraft(next); }} />
      {formError ? <p role="alert" className="text-sm text-danger">{formError}</p> : null}
      <div className="flex flex-wrap gap-2">
        <button data-testid="channel-submit" className={button} type="submit">
          {editing ? "保存修改" : "新增渠道"}
        </button>
        {onCancel ? <button className={smallButton} type="button" onClick={onCancel}>取消</button> : null}
      </div>
    </form>
  );
}

export function AdminChannels() {
  const queryClient = useQueryClient();
  const channels = useQuery({ queryKey: ["admin-channels"], queryFn: () => api<{ channels: AdminChannel[] }>("/api/admin/model-channels") });
  const [editing, setEditing] = useState<AdminChannel | null>(null);
  const [createVersion, setCreateVersion] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ["admin-channels"] });
    await queryClient.invalidateQueries({ queryKey: ["models"] });
  };
  const create = useMutation({
    mutationFn: (body: ReturnType<typeof bodyFrom>) => api("/api/admin/model-channels", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: async () => {
      setError("");
      setNotice("渠道已新增");
      setCreateVersion((value) => value + 1);
      await refresh();
    },
    onError: (caught: Error) => { setNotice(""); setError(caught.message); },
  });
  const update = useMutation({
    mutationFn: (input: { id: string; body: ReturnType<typeof bodyFrom> }) => api(`/api/admin/model-channels/${input.id}`, { method: "PATCH", body: JSON.stringify(input.body) }),
    onSuccess: async () => {
      setEditing(null);
      setError("");
      setNotice("渠道已保存");
      await refresh();
    },
    onError: (caught: Error) => { setNotice(""); setError(caught.message); },
  });
  const toggle = useMutation({
    mutationFn: (input: { id: string; enabled: boolean }) => api(`/api/admin/model-channels/${input.id}`, { method: "PATCH", body: JSON.stringify({ enabled: input.enabled }) }),
    onSuccess: async () => {
      setError("");
      await refresh();
    },
    onError: (caught: Error) => setError(caught.message),
  });
  const makeDefault = useMutation({
    mutationFn: (id: string) => api(`/api/admin/model-channels/${id}/default`, { method: "POST" }),
    onSuccess: async () => {
      setError("");
      await refresh();
    },
    onError: (caught: Error) => setError(caught.message),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/api/admin/model-channels/${id}`, { method: "DELETE" }),
    onSuccess: async () => {
      setError("");
      setNotice("渠道已删除");
      await refresh();
    },
    onError: (caught: Error) => { setNotice(""); setError(caught.message); },
  });
  return (
    <div className="work-page grid min-w-0 gap-6">
      <div className="work-head">
        <h1 className="text-2xl font-semibold">渠道</h1>
      </div>
      <div className="grid min-w-0 max-w-4xl gap-4">
        <p className="text-sm text-muted">管理模型渠道、上游地址与可选模型。未配置本地渠道时继续沿用启动环境变量兜底；密钥保存后不再回显明文。</p>
        {error ? <p role="alert" className="ui-alert">{error}</p> : null}
        {notice ? <p role="status" className="text-sm text-ok">{notice}</p> : null}
        {channels.isPending ? <p className="text-sm text-muted">正在加载渠道…</p> : null}
        {channels.isError ? <p role="alert" className="ui-alert">{channels.error.message}</p> : null}
        {channels.data && channels.data.channels.length === 0 ? <p className="text-sm text-muted">还没有本地渠道，当前使用启动环境变量兜底。</p> : null}
        <ul className="grid min-w-0 gap-3">
          {(channels.data?.channels ?? []).map((channel) => (
            <li key={channel.id} data-testid="channel-card" className="grid min-w-0 gap-2 rounded-xl border border-line bg-surface p-4">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h2 className="min-w-0 text-base font-semibold [overflow-wrap:anywhere]">{channel.name}</h2>
                {channel.isDefault ? <span data-testid="channel-default-badge" className="rounded bg-active px-1.5 py-0.5 text-xs text-primary">默认</span> : null}
                <span className={`rounded px-1.5 py-0.5 text-xs ${channel.enabled ? "text-ok" : "text-muted"}`}>{channel.enabled ? "已启用" : "已停用"}</span>
                <span className="rounded px-1.5 py-0.5 text-xs text-muted">{channel.apiType === "openai-responses" ? "Responses" : "Chat Completions"}</span>
              </div>
              <p className="min-w-0 text-sm text-muted [overflow-wrap:anywhere]">{channel.baseUrl}</p>
              <p className="text-xs text-muted">
                密钥 {channel.hasApiKey ? "已加密保存" : "未设置"} · {channel.allowCustomModels ? "允许自定义模型" : "仅限列表模型"}
              </p>
              <ul className="grid gap-1 text-sm sm:grid-cols-2">
                {channel.models.map((model) => (
                  <li key={model.id} className="min-w-0 rounded bg-canvas px-2 py-1 [overflow-wrap:anywhere]">
                    {model.label && model.label !== model.id ? `${model.label} · ` : ""}{model.id}
                    {model.vision ? " · 看图" : ""}
                    {model.enabled ? "" : " · 已停用"}
                    {model.contextTokens || model.maxTokens ? ` · ${model.contextTokens ?? "默认"}/${model.maxTokens ?? "默认"}` : ""}
                  </li>
                ))}
                {channel.models.length === 0 ? <li className="text-xs text-muted">没有配置模型</li> : null}
              </ul>
              <div className="flex flex-wrap gap-2">
                {channel.enabled && !channel.isDefault ? (
                  <button data-testid="channel-set-default" className={smallButton} type="button" disabled={makeDefault.isPending} onClick={() => makeDefault.mutate(channel.id)}>
                    设为默认
                  </button>
                ) : null}
                <button
                  data-testid="channel-toggle"
                  className={smallButton}
                  type="button"
                  disabled={toggle.isPending}
                  onClick={() => toggle.mutate({ id: channel.id, enabled: !channel.enabled })}
                >
                  {channel.enabled ? "停用" : "启用"}
                </button>
                <button
                  data-testid="channel-edit"
                  className={smallButton}
                  type="button"
                  onClick={() => {
                    setEditing(channel);
                    setNotice("");
                    setError("");
                  }}
                >
                  编辑
                </button>
                <button data-testid="channel-delete" className="ui-btn-danger min-h-8 px-2.5 text-xs" type="button" disabled={remove.isPending} onClick={() => remove.mutate(channel.id)}>
                  删除
                </button>
              </div>
              {editing?.id === channel.id ? (
                <ChannelForm
                  key={channel.id + channel.updatedAt}
                  heading={`编辑渠道：${channel.name}`}
                  initial={draftFrom(channel)}
                  editing={channel}
                  onSubmit={(body) => {
                    if ((body.apiKey ?? "").length > 0) update.mutate({ id: channel.id, body });
                    else update.mutate({ id: channel.id, body: { ...body, apiKey: "" } });
                  }}
                  onCancel={() => setEditing(null)}
                />
              ) : null}
            </li>
          ))}
        </ul>
        <ChannelForm
          key={`new-channel-${createVersion}`}
          heading="新增渠道"
          initial={emptyDraft()}
          editing={null}
          onSubmit={(body) => create.mutate(body)}
        />
      </div>
    </div>
  );
}
