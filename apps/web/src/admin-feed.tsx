import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "./api.js";

type Category = "all" | "audit" | "event" | "publish" | "push" | "machine" | "anomaly";

interface AdminItem {
  id: string;
  at: string;
  category: Exclude<Category, "all">;
  title: string;
  summary: string;
}

const FILTERS: Array<[Category, string]> = [
  ["all", "全部"],
  ["audit", "审计"],
  ["event", "事件"],
  ["publish", "发布审核"],
  ["push", "推送"],
  ["machine", "机器"],
  ["anomaly", "异常"],
];

const CATEGORY_LABEL: Record<Exclude<Category, "all">, string> = {
  audit: "审计",
  event: "事件",
  publish: "发布审核",
  push: "推送",
  machine: "机器",
  anomaly: "异常",
};

export function AdminFeedPage() {
  const [category, setCategory] = useState<Category>("all");
  const feed = useQuery({
    queryKey: ["admin-feed", category],
    queryFn: () => api<{ items: AdminItem[]; nextCursor: string | null }>(category === "all" ? "/api/admin/feed" : `/api/admin/feed?category=${category}`),
  });
  return (
    <section className="work-page grid min-w-0 gap-4" data-testid="admin-feed">
      <div className="work-head">
        <h1 className="text-2xl font-semibold">动态</h1>
        <p className="text-sm text-muted">平台治理和运维事件。这里没有用户的对话、提示词或工具参数。</p>
      </div>
      <div className="flex min-w-0 max-w-4xl flex-wrap gap-2" role="group" aria-label="治理动态筛选">
        {FILTERS.map(([value, label]) => (
          <button key={value} type="button" className="ui-btn-ghost min-h-11" aria-pressed={category === value} onClick={() => setCategory(value)}>
            {label}
          </button>
        ))}
      </div>
      {feed.isPending ? <p className="text-sm text-muted">正在加载动态…</p> : null}
      {feed.isError ? <p role="alert" className="text-sm text-danger">{feed.error instanceof Error ? feed.error.message : "动态加载失败"}</p> : null}
      {feed.data && feed.data.items.length === 0 ? <p className="text-sm text-muted">这段时间没有治理事件。</p> : null}
      <div className="grid min-w-0 max-w-4xl gap-3">
        {feed.data?.items.map((item) => (
          <article key={item.id} data-testid="admin-feed-card" data-category={item.category} className="grid min-w-0 gap-1 rounded-xl border border-line bg-surface p-3 text-sm">
            <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
              <h2 className="min-w-0 font-medium [overflow-wrap:anywhere]">{item.title}</h2>
              <p className={item.category === "anomaly" || item.category === "machine" ? "font-medium text-danger" : "font-medium text-secondary"}>{CATEGORY_LABEL[item.category]}</p>
            </div>
            <p className="[overflow-wrap:anywhere]">{item.summary}</p>
            <p className="text-muted">{item.at}</p>
          </article>
        ))}
      </div>
    </section>
  );
}
