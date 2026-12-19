import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState, type FormEvent } from "react";
import { api, type Bot, type Me, type ModelCatalog } from "./api.js";
import { ChannelModelPicker, defaultChannelFor, firstChannelModel } from "./model-picker.js";
import { botAvatarUrl } from "./avatar-url.js";
import { BotMark, presenceFromTask } from "./presence.js";

/** Suggestions when the server publishes no whitelist. Creation still accepts any name. */
const suggestedModels = ["grok-4.7", "grok-4", "grok-4-fast", "grok-3"];

function modelChoices(models: { models: string[]; unrestricted: boolean } | undefined, used: string[]): string[] {
  const listed = models?.models ?? [];
  if (listed.length > 0) return listed;
  if (!models?.unrestricted) return [];
  const seen = new Set<string>();
  const choices: string[] = [];
  for (const item of [...used, ...suggestedModels]) {
    const value = item.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    choices.push(value);
  }
  return choices;
}

function preview(bot: Bot): string {
  const line = (bot.bio || bot.instructions).trim().split("\n").find((item) => item.trim())?.trim();
  if (!line) return bot.model;
  return line.length > 36 ? `${line.slice(0, 36)}…` : line;
}

export function botMatches(bot: Pick<Bot, "name" | "model" | "bio" | "instructions">, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [bot.name, bot.model, bot.bio, bot.instructions].some((part) => part.toLowerCase().includes(needle));
}

const field = "ui-field";
const activityText = {
  waiting_approval: "等你批准",
  waiting_input: "等你输入",
  waiting_takeover: "等你接管",
  queued: "排队中",
  running: "处理中",
};

export function BotSidebar({ activeId }: { activeId?: string | undefined }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const me = useQuery({ queryKey: ["me"], queryFn: () => api<Me>("/api/me") });
  const bots = useQuery({ queryKey: ["bots"], queryFn: () => api<{ bots: Bot[] }>("/api/bots"), refetchInterval: 1000 });
  const models = useQuery({
    queryKey: ["models"],
    queryFn: () => api<ModelCatalog>("/api/models"),
  });
  const channels = models.data?.channels ?? [];
  const choices = modelChoices(
    models.data,
    (bots.data?.bots ?? []).map((bot) => bot.model),
  );
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [channelId, setChannelId] = useState("");
  const [model, setModel] = useState("");
  const [instructions, setInstructions] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (channels.length === 0) return;
    if (channels.some((channel) => channel.id === channelId)) return;
    const channel = defaultChannelFor(channels);
    if (!channel) return;
    setChannelId(channel.id);
    setModel((current) => (current && channel.models.some((item) => item.id === current) ? current : firstChannelModel(channel)));
  }, [channels, channelId]);
  const create = useMutation({
    mutationFn: () =>
      api<{ bot: Bot }>("/api/bots", {
        method: "POST",
        body: JSON.stringify({
          name,
          model,
          ...(channels.length > 0 && channelId ? { channelId } : {}),
          instructions,
        }),
      }),
    onSuccess: async (result) => {
      setName("");
      setChannelId("");
      setModel("");
      setInstructions("");
      setError("");
      setCreating(false);
      await queryClient.invalidateQueries({ queryKey: ["bots"] });
      await navigate({ to: "/b/$botId", params: { botId: result.bot.id } });
    },
    onError: (caught: Error) => setError(caught.message),
  });
  const provision = useMutation({
    mutationFn: () => api<{ botId: string }>("/api/me/provision", { method: "POST" }),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: ["me"] });
      await queryClient.invalidateQueries({ queryKey: ["bots"] });
      await navigate({ to: "/b/$botId", params: { botId: result.botId } });
    },
  });

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    create.mutate();
  }

  const canCreateBot = me.data?.provisioned === true && me.data.allowNewBot !== false;

  const listed = (bots.data?.bots ?? []).filter((bot) => {
    return botMatches(bot, query);
  });

  return (
    <aside className="flex h-full min-h-0 w-full flex-col bg-roster">
      <div className="flex items-center gap-2 px-3 py-3">
        <label className="flex min-w-0 flex-1 items-center gap-2 rounded-full bg-elevated px-3 py-2 text-sm ring-1 ring-line">
          <SearchIcon />
          <input
            aria-label="搜索 bot"
            className="w-full bg-transparent text-fg outline-none placeholder:text-muted"
            placeholder="搜索"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || query.length === 0) return;
              event.preventDefault();
              event.stopPropagation();
              setQuery("");
            }}
          />
          {query ? (
            <button type="button" className="grid size-6 shrink-0 place-items-center text-muted" aria-label="清除搜索" onClick={() => setQuery("")}>
              <ClearIcon />
            </button>
          ) : null}
        </label>
        {canCreateBot ? (
          <button
            type="button"
            className="grid size-11 shrink-0 place-items-center rounded-full bg-elevated text-fg ring-1 ring-line hover:bg-hover"
            aria-expanded={creating}
            aria-label={creating ? "关闭新建" : "新建 bot"}
            onClick={() => setCreating((open) => !open)}
          >
            <PlusIcon />
          </button>
        ) : null}
      </div>
      {me.data && !me.data.provisioned ? (
        me.data.allowSelfServe === true ? (
          <div data-testid="not-provisioned" className="mx-3 grid gap-3 rounded-2xl bg-elevated px-4 py-6 text-sm text-secondary ring-1 ring-line">
            <p>你还没有开通工作环境，可一键开通你的默认助手与专属机器。</p>
            <button
              type="button"
              data-testid="self-serve-provision"
              className="ui-btn"
              disabled={provision.isPending}
              onClick={() => provision.mutate()}
            >
              {provision.isPending ? "正在开通…" : "开通我的助手"}
            </button>
            {provision.isError ? <p role="alert" className="text-danger">{provision.error.message}</p> : null}
          </div>
        ) : (
          <p data-testid="not-provisioned" className="mx-3 rounded-2xl bg-elevated px-4 py-6 text-sm text-secondary ring-1 ring-line">
            尚未开通，请联系管理员
          </p>
        )
      ) : (
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-2 pb-3">
          {creating && canCreateBot ? (
            <form className="grid gap-3 rounded-2xl bg-elevated p-3 ring-1 ring-line" onSubmit={onSubmit}>
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-medium">新建 bot</h2>
                <button type="button" className="text-sm text-muted" onClick={() => setCreating(false)}>
                  取消
                </button>
              </div>
              <label className="grid gap-1 text-sm">
                名字
                <input data-testid="bot-name" className={field} value={name} onChange={(event) => setName(event.target.value)} required />
              </label>
              {channels.length > 0 ? (
                <ChannelModelPicker
                  channels={channels}
                  channelId={channelId}
                  model={model}
                  onChange={(next) => {
                    setChannelId(next.channelId);
                    setModel(next.model);
                  }}
                  prefix="bot"
                />
              ) : (
                <label className="grid gap-1 text-sm">
                  模型
                  <input
                    data-testid="bot-model"
                    className={field}
                    value={model}
                    list="model-choices"
                    placeholder="例如 grok-4.7"
                    onChange={(event) => setModel(event.target.value)}
                    required
                  />
                  <datalist id="model-choices">
                    {choices.map((item) => (
                      <option key={item} value={item} />
                    ))}
                  </datalist>
                  {models.data?.unrestricted ? <span className="text-xs text-muted">可从建议里选，也可以输入其他模型名。</span> : null}
                </label>
              )}
              <label className="grid gap-1 text-sm">
                指令
                <textarea
                  data-testid="bot-instructions"
                  className={`${field} min-h-24`}
                  value={instructions}
                  onChange={(event) => setInstructions(event.target.value)}
                />
              </label>
              {error ? <p className="text-sm text-danger">{error}</p> : null}
              <button data-testid="create-bot" className="ui-btn" type="submit" disabled={create.isPending}>
                创建 bot
              </button>
            </form>
          ) : (
            <>
              {bots.isPending ? <p className="px-2 py-3 text-sm text-muted">正在加载…</p> : null}
              {bots.isError ? <p role="alert" className="px-2 py-3 text-sm text-danger">{bots.error.message}</p> : null}
              {bots.data && listed.length === 0 ? (
                <div className="px-2 py-6 text-sm text-muted">
                  <p>{query.trim() ? "没有匹配的 bot" : canCreateBot ? "还没有 bot。点右上角加号创建一个。" : "还没有 bot。"}</p>
                  {query.trim() ? (
                    <button type="button" className="ui-btn-ghost mt-3" onClick={() => setQuery("")}>
                      清除搜索
                    </button>
                  ) : null}
                </div>
              ) : null}
              <ul className="grid min-w-0 gap-1">
                {listed.map((bot) => {
                  const selected = bot.id === activeId;
                  const activity = bot.activity;
                  const presence = presenceFromTask(activity?.state);
                  return (
                    <li key={bot.id} className="min-w-0">
                      <Link
                        to="/b/$botId"
                        params={{ botId: bot.id }}
                        aria-current={selected ? "page" : undefined}
                        className={`bot-row flex min-w-0 items-center gap-2.5 rounded-xl py-1.5 pr-2 pl-3.5 ${selected ? "is-selected bg-active" : "hover:bg-hover"}`}
                      >
                        <BotMark name={bot.name} avatarUrl={botAvatarUrl(bot.id, bot.avatar, bot.updatedAt)} presence={presence} className="size-10 text-xs" />
                        <span className="min-w-0 flex-1">
                          <span className="flex min-w-0 items-center gap-2">
                            <span className="min-w-0 flex-1 truncate text-[15px] font-medium text-fg">{bot.name}</span>
                            {bot.primary ? <span data-testid="primary-bot" className="shrink-0 rounded bg-active px-1.5 py-0.5 text-[11px] font-medium text-primary">主 bot</span> : null}
                            {activity ? <span data-testid="bot-busy" aria-label="进行中" className="size-1.5 shrink-0 rounded-full bg-primary motion-safe:animate-pulse" /> : null}
                          </span>
                          <span className={`block truncate text-sm ${presence === "wait" || presence === "hold" ? "text-amber-fg" : "text-muted"}`}>
                            {activity ? <span data-testid="bot-activity" data-state={activity.state}>{activity.label ?? activityText[activity.state]}</span> : preview(bot)}
                          </span>
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      )}
    </aside>
  );
}

function SearchIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden className="shrink-0 text-muted">
      <circle cx="7" cy="7" r="4.25" stroke="currentColor" strokeWidth="1.5" />
      <path d="M10.5 10.5 13.5 13.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function ClearIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden>
      <path d="M3.5 3.5 10.5 10.5M10.5 3.5 3.5 10.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d="M8 3.5v9M3.5 8h9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}
