import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { api } from "./api.js";

const fieldClass = "ui-field min-h-11 text-sm";
const buttonClass = "ui-btn min-h-11";
const dangerClass = "ui-btn-danger min-h-11";
const ghostClass = "ui-btn-ghost min-h-11";

export interface SkillProposalSummary {
  id: string;
  skillName: string;
  description: string;
  note: string;
  state: string;
  botId: string;
  botName: string;
  taskId: string;
  conversationId: string;
  createdAt: string;
  decidedAt: string | null;
  hasBaseline: boolean;
}

export interface SkillProposalDetailData {
  id: string;
  skillName: string;
  description: string;
  note: string;
  state: string;
  contentMarkdown: string;
  bot: { id: string; name: string };
  taskId: string;
  conversationId: string;
  diff: string | null;
  suggestedBotIds: string[];
  rejectReason: string | null;
}

interface InstallBot {
  id: string;
  name: string;
  enabled: boolean;
}

export function SkillProposalDetail({ id, onChanged, onClose }: { id: string; onChanged: () => Promise<void>; onClose?: () => void }) {
  const client = useQueryClient();
  const detail = useQuery({
    queryKey: ["skill-proposal", id],
    queryFn: () => api<SkillProposalDetailData>(`/api/skill-proposals/${id}`),
  });
  const bots = useQuery({
    queryKey: ["bots"],
    queryFn: () => api<{ bots: Array<{ id: string; name: string }> }>("/api/bots"),
  });
  const card = detail.data;
  const [selected, setSelected] = useState<string[] | null>(null);
  const [publish, setPublish] = useState(false);
  const [publishNote, setPublishNote] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const enabled = selected ?? card?.suggestedBotIds ?? [];

  useEffect(() => {
    setSelected(null);
    setPublish(false);
    setPublishNote("");
    setReason("");
    setError("");
  }, [id]);

  const decide = useMutation({
    mutationFn: async (action: "approve" | "reject") => {
      if (action === "reject") {
        await api(`/api/skill-proposals/${id}/reject`, { method: "POST", body: JSON.stringify({ reason }) });
        return;
      }
      await api(`/api/skill-proposals/${id}/approve`, {
        method: "POST",
        body: JSON.stringify({
          enabledBotIds: enabled,
          ...(publish ? { submitForPublish: true, publishNote: publishNote || card?.note || "" } : {}),
        }),
      });
    },
    onSuccess: async () => {
      setError("");
      await client.invalidateQueries({ queryKey: ["skill-proposals"] });
      await client.invalidateQueries({ queryKey: ["skill-proposal", id] });
      await client.invalidateQueries({ queryKey: ["apps"] });
      await client.invalidateQueries({ queryKey: ["app-installs"] });
      await onChanged();
    },
    onError: (caught: Error) => setError(caught.message),
  });

  if (detail.isPending) return <p className="text-sm text-muted">正在加载提议…</p>;
  if (!card) return <p role="alert" className="ui-alert">无法加载提议</p>;
  const pending = card.state === "pending";
  return (
    <article className="master-detail grid min-w-0 gap-4 overflow-auto rounded-xl border border-line bg-surface p-4" data-testid="skill-proposal-detail">
      <div>
        {onClose ? (
          <button className={`${ghostClass} master-back mb-3`} type="button" data-testid="skill-proposal-back" onClick={onClose}>返回</button>
        ) : null}
        <h2 className="break-all text-xl font-semibold">{card.skillName}</h2>
        <p className="mt-1 text-sm text-secondary">{card.description}</p>
        <p className="mt-2 text-sm">提议 bot：{card.bot.name}</p>
        <p className="mt-1 text-sm">
          <Link to="/b/$botId" params={{ botId: card.bot.id }} search={{ conversationId: card.conversationId }} data-testid="skill-proposal-source">
            查看来源对话
          </Link>
        </p>
      </div>
      <section className="grid gap-2">
        <h3 className="text-sm font-medium">提议理由</h3>
        <p className="whitespace-pre-wrap break-all text-sm" data-testid="skill-proposal-note">{card.note}</p>
      </section>
      <section className="grid gap-2">
        <h3 className="text-sm font-medium">技能正文</h3>
        <div className="code-block">
          <pre className="overflow-auto whitespace-pre-wrap break-all px-3 py-2 text-sm" data-testid="skill-proposal-body">{card.contentMarkdown}</pre>
        </div>
      </section>
      <section className="grid gap-2">
        <h3 className="text-sm font-medium">与现行版本的差异</h3>
        {card.diff ? (
          <div className="code-block">
            <pre className="overflow-auto whitespace-pre-wrap break-all px-3 py-2 text-sm" data-testid="skill-proposal-diff">{card.diff}</pre>
          </div>
        ) : <p className="text-sm text-muted">没有现行版本</p>}
      </section>
      {pending ? (
        <fieldset className="grid gap-2" data-testid="skill-proposal-bots">
          <legend className="text-sm font-medium">启用到以下 bot</legend>
          {(bots.data?.bots ?? []).map((bot) => (
            <label key={bot.id} className="flex min-w-0 items-start gap-2 text-sm">
              <input
                className="mt-1"
                type="checkbox"
                checked={enabled.includes(bot.id)}
                onChange={(event) => {
                  const next = new Set(enabled);
                  if (event.target.checked) next.add(bot.id);
                  else next.delete(bot.id);
                  setSelected([...next]);
                }}
              />
              <span className="min-w-0 break-all">{bot.name}</span>
            </label>
          ))}
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={publish} onChange={(event) => setPublish(event.target.checked)} data-testid="skill-proposal-publish" />
            <span>批准并申请公开</span>
          </label>
          {publish ? (
            <label className="grid gap-1 text-sm">
              给管理员的说明
              <textarea className={fieldClass} value={publishNote} onChange={(event) => setPublishNote(event.target.value)} />
            </label>
          ) : null}
        </fieldset>
      ) : <p className="text-sm">{card.state === "approved" ? "已批准" : "已拒绝"}{card.rejectReason ? `：${card.rejectReason}` : ""}</p>}
      {error ? <p role="alert" className="break-words text-sm text-danger">{error}</p> : null}
      {pending ? (
        <div className="flex flex-wrap gap-2">
          <button className={buttonClass} type="button" data-testid="skill-proposal-approve" disabled={decide.isPending} onClick={() => decide.mutate("approve")}>批准使用</button>
          <button className={dangerClass} type="button" data-testid="skill-proposal-reject" disabled={decide.isPending} onClick={() => decide.mutate("reject")}>拒绝</button>
        </div>
      ) : null}
      {pending ? (
        <label className="grid gap-1 text-sm">
          拒绝原因（可选）
          <input className={fieldClass} value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
      ) : null}
    </article>
  );
}

export function InstallBotPicker({ installId }: { installId: string }) {
  const client = useQueryClient();
  const listed = useQuery({
    queryKey: ["install-bots", installId],
    queryFn: () => api<{ bots: InstallBot[] }>(`/api/apps/installs/${installId}/bots`),
  });
  const [selected, setSelected] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const bots = listed.data?.bots ?? [];
  const enabled = selected ?? bots.filter((bot) => bot.enabled).map((bot) => bot.id);
  const save = useMutation({
    mutationFn: () => api(`/api/apps/installs/${installId}/bots`, { method: "PUT", body: JSON.stringify({ enabledBotIds: enabled }) }),
    onSuccess: async () => {
      setError("");
      setSaved("已保存启用范围");
      setSelected(null);
      await client.invalidateQueries({ queryKey: ["install-bots", installId] });
    },
    onError: (caught: Error) => {
      setSaved("");
      setError(caught.message);
    },
  });
  if (listed.isPending) return null;
  if (bots.length === 0) return null;
  return (
    <section className="grid gap-2" data-testid="install-bots">
      <h3 className="text-sm font-medium">启用到以下 bot</h3>
      {bots.map((bot) => (
        <label key={bot.id} className="flex min-w-0 items-start gap-2 text-sm">
          <input
            className="mt-1"
            type="checkbox"
            checked={enabled.includes(bot.id)}
            onChange={(event) => {
              const next = new Set(enabled);
              if (event.target.checked) next.add(bot.id);
              else next.delete(bot.id);
              setSelected([...next]);
              setSaved("");
            }}
          />
          <span className="min-w-0 break-all">{bot.name}</span>
        </label>
      ))}
      <button className={ghostClass} type="button" disabled={save.isPending} onClick={() => save.mutate()}>保存启用范围</button>
      {saved ? <p className="text-sm text-ok">{saved}</p> : null}
      {error ? <p role="alert" className="break-words text-sm text-danger">{error}</p> : null}
    </section>
  );
}

export function proposalStateText(state: string): string {
  if (state === "approved") return "已批准";
  if (state === "rejected") return "已拒绝";
  return "待审";
}
