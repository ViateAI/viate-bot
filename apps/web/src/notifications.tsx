import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "./api.js";

type Note = { id: string; botId: string | null; taskId: string | null; kind: string; createdAt: string; routineId: string | null; summary: string | null; conversationId: string | null };

function kindText(kind: string): string {
  switch (kind) {
    case "task_finished": return "任务完成";
    case "task_failed": return "任务失败";
    case "needs_user": return "需要你处理";
    case "routine_missed": return "例行任务未跑";
    case "routine_failed": return "例行任务失败";
    case "routine_stuck": return "例行任务卡住";
    case "routine_watchdog": return "调度异常";
    default: return kind;
  }
}

export function NotificationsBell({ initialOpen = false }: { initialOpen?: boolean }) {
  const [open, setOpen] = useState(initialOpen);
  const client = useQueryClient();
  const notes = useQuery({ queryKey: ["notifications"], queryFn: () => api<{ notifications: Note[] }>("/api/notifications") });
  const list = notes.data?.notifications ?? [];
  const read = useMutation({
    mutationFn: (id: string | "all") => api(id === "all" ? "/api/notifications/read-all" : `/api/notifications/${encodeURIComponent(id)}/read`, { method: "POST" }),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: ["notifications"] }); },
  });
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  return <>
    <button type="button" className="rail-btn" aria-expanded={open} aria-label={list.length > 0 ? `通知，${list.length} 条未读` : "通知"} onClick={() => setOpen((value) => !value)}>
      通知{list.length > 0 ? <span className="ml-1">{list.length > 9 ? "9+" : list.length}</span> : null}
    </button>
    {open ? <>
      <button type="button" className="notice-backdrop" aria-label="关闭通知" onClick={() => setOpen(false)} />
      <div role="dialog" aria-label="通知" className="notice-panel max-w-full overflow-auto rounded-2xl bg-surface p-3 text-sm shadow-lg">
        <div className="mb-2 flex min-w-0 items-center justify-between gap-2">
          <strong>通知</strong>
          <div className="flex gap-2">
            <button type="button" className="ui-btn-ghost" disabled={list.length === 0 || read.isPending} onClick={() => read.mutate("all")}>全部已读</button>
            <button type="button" className="ui-btn-ghost" onClick={() => setOpen(false)}>关闭</button>
          </div>
        </div>
        {notes.isLoading ? <p className="text-muted">加载中…</p> : null}
        {notes.error ? <p role="alert" className="ui-alert">{notes.error.message}</p> : null}
        {list.length === 0 && !notes.isLoading ? <p className="text-muted">没有未读通知</p> : null}
        <ul className="min-w-0">
          {list.map((note) => <li key={note.id} className="min-w-0 border-t border-line py-2 [overflow-wrap:anywhere]">
            <p>{kindText(note.kind)}</p>
            {note.summary ? <p>{note.summary}</p> : null}
            <p className="text-xs text-muted">{new Date(note.createdAt).toLocaleString()}</p>
            <div className="mt-1 flex min-w-0 flex-wrap gap-2">
              {note.botId ? <a href={`/b/${encodeURIComponent(note.botId)}${note.conversationId ? `?conversationId=${encodeURIComponent(note.conversationId)}` : ""}`}>打开对话</a> : null}
              <button type="button" className="ui-btn-ghost" onClick={() => read.mutate(note.id)}>已读</button>
            </div>
          </li>)}
        </ul>
      </div>
    </> : null}
  </>;
}
