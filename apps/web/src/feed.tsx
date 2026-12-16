import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { api, ApiError } from "./api.js";
import { ProposalCardView, type ProposalView } from "./proposal-card.js";

export type FeedKind = "all" | "running" | "pending" | "succeeded" | "failed" | "anomaly" | "digest";
export type FeedScope = "all" | "followed";
export type FeedMode = "normal" | "followed" | "muted";
export type CardKind = "running" | "pending" | "needs_user" | "succeeded" | "failed" | "anomaly" | "digest" | "proposal";

export interface FeedFilter {
  botId: string;
  kind: FeedKind;
  scope: FeedScope;
}

interface FeedApproval {
  id: string;
  tool: string;
  summary: string;
  args: unknown;
  headline: { action: string; target?: string };
  consequence: string;
  consequenceLabel: string;
  consequenceNote: string;
}

interface DigestItem {
  runId: string;
  routineId: string;
  taskId: string | null;
  botId: string;
  botName: string;
  state: string;
  error: string | null;
  tokens: number;
}

export interface FeedCard {
  id: string;
  kind: CardKind;
  botId: string;
  botName: string;
  title: string;
  summary: string;
  elapsedMs: number | null;
  totalTokens: number | null;
  tokenBudget: number | null;
  costUsd: string | null;
  actions: string[];
  warning?: boolean;
  taskId?: string;
  conversationId?: string | null;
  routineId?: string;
  state?: string;
  currentStep?: string | null;
  needsUser?: "input" | "takeover";
  approval?: FeedApproval;
  digest?: {
    window: "morning" | "evening";
    day: string;
    succeeded: number;
    failed: number;
    missed: number;
    skipped: number;
    totalTokens: number;
    elapsedMs: number;
    items: DigestItem[];
  };
  proposal?: ProposalView;
}

interface FeedBot {
  id: string;
  name: string;
  mode: FeedMode;
}

export interface FeedResponse {
  active: FeedCard[];
  attention: FeedCard[];
  items: FeedCard[];
  nextCursor: string | null;
  bots: FeedBot[];
}

interface FeedDetail {
  resultSummary: string;
  evidence: Array<{ id: string; label: string; action?: string; outcome?: string }>;
  rawAllowed: boolean;
  raw?: Array<{ id: string; kind: string; status: string; request: unknown; response: unknown }>;
  conversationId: string | null;
}

const KIND_LABEL: Record<CardKind, string> = {
  running: "运行中",
  pending: "待批准",
  needs_user: "待处理",
  succeeded: "已完成",
  failed: "失败",
  anomaly: "异常",
  digest: "汇总",
  proposal: "目标提案",
};

const FILTERS: Array<[FeedKind, string]> = [
  ["all", "全部"],
  ["running", "运行中"],
  ["pending", "待处理"],
  ["succeeded", "已完成"],
  ["failed", "失败"],
  ["anomaly", "异常"],
  ["digest", "晨晚刊"],
];

export function feedNavVisible(me: { feedEnabled?: boolean } | undefined): boolean {
  return me?.feedEnabled !== false;
}

export function formatElapsed(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "";
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes <= 0) return `${seconds} 秒`;
  if (rest === 0) return `${minutes} 分`;
  return `${minutes} 分 ${rest} 秒`;
}

export function feedPath(filter: FeedFilter, cursor?: string): string {
  const params = new URLSearchParams();
  if (filter.botId) params.set("botId", filter.botId);
  if (filter.kind !== "all") params.set("kind", filter.kind);
  if (filter.scope !== "all") params.set("scope", filter.scope);
  if (cursor) params.set("cursor", cursor);
  const query = params.toString();
  return query ? `/api/feed?${query}` : "/api/feed";
}

export function FeedPage() {
  const [filter, setFilter] = useState<FeedFilter>({ botId: "", kind: "all", scope: "all" });
  const feed = useQuery({
    queryKey: ["feed", filter],
    queryFn: () => api<FeedResponse>(feedPath(filter)),
  });
  return (
    <section className="work-page grid min-w-0 gap-4">
      <div className="work-head">
        <h1 className="text-2xl font-semibold">动态</h1>
        <p className="text-sm text-muted">伙伴今天做完了什么、谁在等你、哪里失败了。</p>
      </div>
      {feed.isPending ? <p className="text-sm text-muted">正在加载动态…</p> : null}
      {feed.isError ? <p role="alert" className="text-sm text-danger">{feed.error instanceof Error ? feed.error.message : "动态加载失败"}</p> : null}
      {feed.data ? <FeedBoard key={`${filter.botId}:${filter.kind}:${filter.scope}`} data={feed.data} filter={filter} onFilter={setFilter} /> : null}
    </section>
  );
}

export function FeedBoard({ data, filter, onFilter }: { data: FeedResponse; filter: FeedFilter; onFilter: (next: FeedFilter) => void }) {
  const [older, setOlder] = useState<FeedCard[]>([]);
  const [cursor, setCursor] = useState<string | null>(data.nextCursor);
  const [page, setPage] = useState(data);
  if (page !== data) {
    setPage(data);
    setOlder([]);
    setCursor(data.nextCursor);
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const items = [...data.items, ...older];
  const selected = data.bots.find((bot) => bot.id === filter.botId);
  const empty = data.active.length === 0 && data.attention.length === 0 && items.length === 0;
  async function more() {
    if (!cursor || busy) return;
    setBusy(true);
    setError("");
    try {
      const page = await api<FeedResponse>(feedPath(filter, cursor));
      setOlder((current) => [...current, ...page.items]);
      setCursor(page.nextCursor);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "加载更早的动态失败");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="grid min-w-0 max-w-4xl gap-4">
      <div className="flex min-w-0 flex-wrap gap-2" role="group" aria-label="动态筛选">
        {FILTERS.map(([kind, label]) => (
          <button key={kind} type="button" className="ui-btn-ghost min-h-11" aria-pressed={filter.kind === kind} onClick={() => onFilter({ ...filter, kind })}>
            {label}
          </button>
        ))}
        <button type="button" className="ui-btn-ghost min-h-11" aria-pressed={filter.scope === "followed"} onClick={() => onFilter({ ...filter, scope: filter.scope === "followed" ? "all" : "followed" })}>
          只看关注
        </button>
        <label className="grid gap-1 text-sm">
          伙伴
          <select className="ui-field min-h-11" aria-label="按伙伴筛选" value={filter.botId} onChange={(event) => onFilter({ ...filter, botId: event.target.value })}>
            <option value="">全部伙伴</option>
            {data.bots.map((bot) => (
              <option key={bot.id} value={bot.id}>{bot.name}{bot.mode === "muted" ? "（静音）" : bot.mode === "followed" ? "（关注）" : ""}</option>
            ))}
          </select>
        </label>
      </div>
      <BotModes bots={data.bots} />
      {selected?.mode === "muted" ? <p className="text-sm text-muted">这个伙伴已静音。普通完成和没有失败的例行汇总不会出现，等待批准、输入或接管仍然显示。</p> : null}
      {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
      {data.active.length > 0 ? (
        <section className="grid min-w-0 gap-3" aria-label="正在运行" data-testid="feed-active">
          {data.active.map((card) => <FeedCardView key={card.id} card={card} bots={data.bots} />)}
        </section>
      ) : null}
      {data.attention.length > 0 ? (
        <section className="grid min-w-0 gap-3" aria-label="等待处理" data-testid="feed-attention">
          {data.attention.map((card) => <FeedCardView key={card.id} card={card} bots={data.bots} />)}
        </section>
      ) : null}
      <div className="grid min-w-0 gap-3">
        {items.map((card) => <FeedCardView key={card.id} card={card} bots={data.bots} />)}
      </div>
      {empty ? <p className="text-sm text-muted">还没有动态。伙伴开始工作后，完成、等待和异常会出现在这里。</p> : null}
      {cursor ? (
        <button type="button" className="ui-btn-ghost min-h-11 justify-self-start" disabled={busy} onClick={() => void more()}>
          {busy ? "正在加载…" : "更早"}
        </button>
      ) : null}
    </div>
  );
}

function BotModes({ bots }: { bots: FeedBot[] }) {
  const client = useQueryClient();
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: (input: { botId: string; mode: FeedMode }) =>
      api(`/api/feed/preferences/bots/${input.botId}`, { method: "PUT", body: JSON.stringify({ mode: input.mode }) }),
    onSuccess: async () => {
      setError("");
      await client.invalidateQueries({ queryKey: ["feed"] });
    },
    onError: (caught: Error) => setError(caught.message),
  });
  if (bots.length === 0) return null;
  return (
    <details className="min-w-0 rounded-xl border border-line bg-surface p-3">
      <summary className="min-h-11 cursor-pointer text-sm font-medium">伙伴显示</summary>
      <div className="grid gap-3 pt-3">
        {bots.map((bot) => (
          <div key={bot.id} className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="min-w-0 text-sm [overflow-wrap:anywhere]">{bot.name}</span>
            {(["normal", "followed", "muted"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                className="ui-btn-ghost min-h-11"
                aria-pressed={bot.mode === mode}
                disabled={save.isPending}
                onClick={() => save.mutate({ botId: bot.id, mode })}
              >
                {mode === "normal" ? "普通" : mode === "followed" ? "关注" : "静音"}
              </button>
            ))}
          </div>
        ))}
        {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
      </div>
    </details>
  );
}

function FeedCardView({ card, bots }: { card: FeedCard; bots: FeedBot[] }) {
  const client = useQueryClient();
  const [evidence, setEvidence] = useState(false);
  const [raw, setRaw] = useState(false);
  const [follow, setFollow] = useState(false);
  const [text, setText] = useState(card.summary);
  const [target, setTarget] = useState(card.botId);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const detail = useQuery({
    queryKey: ["feed-detail", card.taskId],
    enabled: evidence && Boolean(card.taskId),
    queryFn: () => api<FeedDetail>(`/api/feed/tasks/${card.taskId}/detail`),
  });
  if (card.proposal) {
    return (
      <ProposalCardView
        proposal={card.proposal}
        botName={card.botName}
        botId={card.botId}
        conversationId={card.conversationId ?? null}
        showOpen={card.actions.includes("open")}
      />
    );
  }
  const tone = card.kind === "failed" || card.kind === "anomaly" ? "text-danger" : card.kind === "succeeded" ? "text-ok" : "text-amber-fg";
  const status = card.needsUser === "takeover" ? "等待接管" : card.needsUser === "input" ? "等待输入" : KIND_LABEL[card.kind];
  async function act(path: string, init: RequestInit) {
    setPending(true);
    setError("");
    try {
      await api(path, init);
      await client.invalidateQueries({ queryKey: ["feed"] });
      await client.invalidateQueries({ queryKey: ["approvals"] });
      await client.invalidateQueries({ queryKey: ["bots"] });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "操作失败");
    } finally {
      setPending(false);
    }
  }
  return (
    <article data-testid="feed-card" data-kind={card.kind} className="grid min-w-0 gap-2 rounded-xl border border-line bg-surface p-3 text-sm">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <h2 className="min-w-0 font-medium [overflow-wrap:anywhere]">{card.title}</h2>
        <p className={`font-medium ${tone}`}>{status}{card.warning && card.kind === "running" ? " · 用量偏高" : ""}</p>
      </div>
      <p className="text-muted [overflow-wrap:anywhere]">{card.botName}{card.currentStep ? ` · ${card.currentStep}` : ""}</p>
      {card.approval ? null : <p className="[overflow-wrap:anywhere]">{card.summary}</p>}
      <p className="text-muted">
        {formatElapsed(card.elapsedMs) ? `已跑 ${formatElapsed(card.elapsedMs)}` : ""}
        {card.totalTokens !== null ? `${formatElapsed(card.elapsedMs) ? " · " : ""}${card.totalTokens}${card.tokenBudget ? ` / ${card.tokenBudget}` : ""} token` : ""}
        {card.costUsd ? ` · 外源 ${card.costUsd}` : ""}
      </p>
      {card.approval ? (
        <div className="grid min-w-0 gap-1">
          <p className="font-medium text-amber-fg">{card.approval.consequenceLabel}{card.approval.consequenceNote ? ` · ${card.approval.consequenceNote}` : ""}</p>
          <p data-testid="feed-approval-headline">{card.approval.headline.action}{card.approval.headline.target ? ` · ${card.approval.headline.target}` : ""}</p>
          <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(card.approval.args, null, 2)}</pre>
        </div>
      ) : null}
      {card.digest && (card.digest.failed > 0 || card.digest.missed > 0) ? <p className="font-medium text-danger">有失败或未跑</p> : null}
      {card.digest ? (
        <details className="min-w-0">
          <summary className="min-h-11 cursor-pointer">查看明细</summary>
          <ul className="grid gap-2 pt-2">
            {card.digest.items.map((item) => (
              <li key={item.runId} className="min-w-0 [overflow-wrap:anywhere]">
                {item.botName} · {item.state === "failed" ? "失败" : item.state === "missed" ? "未跑" : item.state === "skipped" ? "跳过" : "成功"}
                {item.error ? ` · ${item.error}` : ""} · {item.tokens} token
                {item.state === "failed" && item.taskId ? (
                  <button type="button" className="ui-btn-ghost ml-2 min-h-11" disabled={pending} onClick={() => void act(`/api/tasks/${item.taskId}/retry`, { method: "POST" })}>重试</button>
                ) : null}
                {item.state === "missed" ? (
                  <button type="button" className="ui-btn-ghost ml-2 min-h-11" disabled={pending} onClick={() => void act(`/api/routines/${item.routineId}/run`, { method: "POST" })}>现在运行</button>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      <div className="flex min-w-0 flex-wrap gap-2">
        {card.approval ? (
          <>
            <button type="button" className="ui-btn min-h-11" disabled={pending} onClick={() => void act(`/api/approvals/${card.approval?.id}/decide`, { method: "POST", body: JSON.stringify({ decision: "allow" }) })}>允许</button>
            <button type="button" className="ui-btn-ghost min-h-11" disabled={pending} onClick={() => void act(`/api/approvals/${card.approval?.id}/decide`, { method: "POST", body: JSON.stringify({ decision: "deny" }) })}>拒绝</button>
          </>
        ) : null}
        {card.actions.includes("accept_remote_risk") && card.taskId ? (
          <button type="button" className="ui-btn min-h-11" disabled={pending} onClick={() => void act(`/api/tasks/${card.taskId}/accept-remote-risk`, { method: "POST" })}>确认远端风险</button>
        ) : null}
        {card.actions.includes("retry") && card.taskId ? (
          <button type="button" className="ui-btn min-h-11" disabled={pending} onClick={() => void act(`/api/tasks/${card.taskId}/retry`, { method: "POST" })}>重试</button>
        ) : null}
        {card.actions.includes("run_routine") && card.routineId ? (
          <button type="button" className="ui-btn min-h-11" disabled={pending} onClick={() => void act(`/api/routines/${card.routineId}/run`, { method: "POST" })}>现在运行</button>
        ) : null}
        {card.actions.includes("follow_up") ? (
          <button type="button" className="ui-btn-ghost min-h-11" onClick={() => setFollow((open) => !open)}>转任务</button>
        ) : null}
        {card.actions.includes("open") && card.conversationId ? (
          <Link className="ui-btn-ghost inline-flex min-h-11 items-center" to="/b/$botId" params={{ botId: card.botId }} search={{ conversationId: card.conversationId }}>打开对话</Link>
        ) : null}
        {card.taskId ? (
          <button type="button" className="ui-btn-ghost min-h-11" aria-expanded={evidence} onClick={() => setEvidence((open) => !open)}>查看证据</button>
        ) : null}
      </div>
      {follow ? (
        <form
          className="grid gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void act(`/api/bots/${target}/messages`, { method: "POST", body: JSON.stringify({ text }) });
          }}
        >
          <label className="grid gap-1">跟进说明
            <textarea className="ui-field min-h-24" value={text} onChange={(event) => setText(event.target.value)} />
          </label>
          <label className="grid gap-1">发给
            <select className="ui-field min-h-11" value={target} onChange={(event) => setTarget(event.target.value)}>
              {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </select>
          </label>
          <button type="submit" className="ui-btn min-h-11 justify-self-start" disabled={pending || text.trim().length === 0}>发送</button>
        </form>
      ) : null}
      {evidence && card.taskId ? (
        <div className="grid min-w-0 gap-2">
          {detail.isPending ? <p className="text-muted">正在加载证据…</p> : null}
          {detail.isError ? <p role="alert" className="text-danger">{detail.error instanceof Error ? detail.error.message : "证据加载失败"}</p> : null}
          {detail.data ? (
            <>
              {detail.data.resultSummary ? <p>{detail.data.resultSummary}</p> : null}
              <ul className="grid gap-1">
                {detail.data.evidence.map((step) => (
                  <li key={step.id} className="[overflow-wrap:anywhere]">{step.label}{step.action ? ` · ${step.action}` : ""}{step.outcome ? ` · ${step.outcome}` : ""}</li>
                ))}
              </ul>
              <button type="button" className="ui-btn-ghost min-h-11 justify-self-start" aria-expanded={raw} onClick={() => setRaw((open) => !open)}>查看原始日志</button>
              {raw ? (
                detail.data.rawAllowed && detail.data.raw ? (
                  <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(detail.data.raw, null, 2)}</pre>
                ) : (
                  <p>没有查看过程详情的权限，工具参数和原始输出不会显示。</p>
                )
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
      {error ? <p role="alert" className="text-danger">{error}</p> : null}
    </article>
  );
}
