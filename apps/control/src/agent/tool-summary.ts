import { basename } from "node:path";

export type ToolOutcome = "ok" | "failed" | "unknown" | "running";

export interface ToolSummary {
  action: string;
  target?: string;
  outcome: ToolOutcome;
  note?: string;
}

export const INTERRUPTED_TOOL = "执行被中断，结果未知";
export const UNCONFIRMED_TOOL = "远端是否已停止未确认";

const ACTIONS: Record<string, string> = {
  shell_exec: "执行命令",
  fs_read: "读取文件",
  fs_write: "写入文件",
  fs_list: "列出目录",
  fs_search: "搜索文件",
  bulk_delete_action: "批量删除",
  browser_open: "打开网页",
  browser_click: "点击网页元素",
  browser_type: "在网页输入",
  browser_select: "选择网页选项",
  browser_scroll: "滚动网页",
  browser_wait: "等待网页",
  browser_snapshot: "查看网页",
  browser_screenshot: "网页截图",
  browser_tabs: "管理标签页",
  desktop_mouse: "操作鼠标",
  desktop_key: "按键",
  desktop_type: "在桌面输入",
  desktop_screenshot: "桌面截图",
  memory_save: "保存记忆",
  memory_search: "搜索记忆",
  memory_delete: "删除记忆",
  send_file: "发送文件",
  send_to_bot: "发消息给另一个 bot",
  request_secret: "请求你提供密钥",
  request_takeover: "请求你接管",
  install_mcp: "申请安装应用",
  propose_routine: "创建定时任务草稿",
  propose_skill: "提议技能草稿",
  update_bot_profile: "修改资料",
  propose_approval_rule: "提议自动审批规则",
  request_app_publish: "申请公开应用",
  package_app: "打包应用",
  search_apps: "搜索应用",
  mcp_inspect: "查看应用工具",
  mcp_call: "调用应用工具",
};

export function toolHeadline(name: string, args: unknown): Pick<ToolSummary, "action" | "target"> {
  const params = record(args);
  const action = Object.hasOwn(ACTIONS, name) ? ACTIONS[name]! : line(`工具 ${name}`, 80) ?? "工具";
  const target = name === "shell_exec" ? shellTarget(params) : line(toolTarget(name, params), 120);
  return { action, ...(target ? { target } : {}) };
}

export function summarizeTool({ name, args, result, status }: {
  name: string;
  args: unknown;
  result?: { text: string; isError: boolean; details?: unknown };
  status?: string;
}): ToolSummary {
  const headline = toolHeadline(name, args);
  if (!result) {
    if (status === "running") return { ...headline, outcome: "running" };
    const note = status === "cancelled" ? "已停止" : status === "interrupted" ? "已中断" : "没有结果";
    return { ...headline, outcome: "unknown", note };
  }
  const text = result.text.trim();
  if (result.isError && (text === "remote_unconfirmed" || text === UNCONFIRMED_TOOL)) return { ...headline, outcome: "unknown", note: "远端未确认" };
  if (result.isError && text === INTERRUPTED_TOOL) return { ...headline, outcome: "unknown", note: "已中断" };
  const details = record(result.details);
  const params = record(args);
  if (name === "shell_exec") {
    const exit = /^exit=(-?\d+|null)( timeout)?\s*$/u.exec(result.text.split(/[\r\n]/u, 1)[0] ?? "");
    const code = details.code === null || Number.isInteger(details.code) ? details.code : exit?.[1] === "null" ? null : exit ? Number(exit[1]) : undefined;
    const timedOut = typeof details.timedOut === "boolean" ? details.timedOut : Boolean(exit?.[2]);
    if (timedOut) return { ...headline, outcome: "failed", note: "超时" };
    if (code === null) return { ...headline, outcome: "failed", note: "无退出码" };
    if (typeof code === "number" && code !== 0) return { ...headline, outcome: "failed", note: `退出码 ${code}` };
    if (!result.isError) return code === 0
      ? { ...headline, outcome: "ok", note: "退出码 0" }
      : { ...headline, outcome: "unknown", note: "未拿到退出码" };
  }
  if (result.isError) {
    const note = failureNote(name, params, details, firstLine(text));
    return { ...headline, outcome: "failed", ...(note ? { note } : {}) };
  }
  if (name === "mcp_call") return { ...headline, outcome: "ok", note: "应用返回成功" };
  if (name === "request_secret") {
    if (text.startsWith("已提供")) return { ...headline, outcome: "ok", note: "已提供" };
    return { ...headline, outcome: "unknown", ...(text === "仍在等待用户输入" ? { note: text } : {}) };
  }
  if (!Object.hasOwn(ACTIONS, name)) return { ...headline, outcome: "unknown", note: "未识别的工具，无法判断结果" };
  const note = line(successNote(name, params, details), 80);
  return { ...headline, outcome: "ok", ...(note ? { note } : {}) };
}

function shellTarget(args: Record<string, unknown>): string | undefined {
  const cmd = cleanLine(firstLine(args.cmd));
  const cwd = cleanLine(string(args.cwd));
  return bounded(redactEnv(cmd && cwd ? `${cmd}（在 ${cwd}）` : cmd ?? cwd, args.env), 120);
}

function toolTarget(name: string, args: Record<string, unknown>): string | undefined {
  switch (name) {
    case "fs_read":
    case "fs_write":
    case "fs_list":
      return string(args.path);
    case "fs_search": {
      const path = string(args.path);
      const pattern = string(args.pattern);
      return path && pattern ? `${path} 中的 ${pattern}` : path ?? pattern;
    }
    case "bulk_delete_action": {
      const paths = args.paths;
      if (!Array.isArray(paths) || !paths.length || typeof paths[0] !== "string") return undefined;
      return `${paths.length} 个路径：${paths[0]}${paths.length > 1 ? "…" : ""}`;
    }
    case "browser_open":
      return safeUrl(args.url);
    case "browser_click":
    case "browser_type":
    case "browser_select":
    case "browser_scroll":
      return string(args.ref);
    case "browser_tabs": {
      const action = string(args.action);
      return action && Number.isInteger(args.index) ? `${action} ${args.index}` : action;
    }
    case "desktop_mouse":
      return typeof args.x === "number" && typeof args.y === "number" ? `(${args.x}, ${args.y}) ${string(args.action) ?? ""}` : undefined;
    case "desktop_key":
      return string(args.key);
    case "memory_search":
    case "search_apps":
      return string(args.query);
    case "memory_delete":
      return string(args.id);
    case "send_file":
      return string(args.filename) ?? (typeof args.path === "string" ? basename(args.path) : undefined);
    case "send_to_bot":
      return string(args.bot);
    case "propose_skill":
      return string(args.name);
    case "request_secret":
      return string(args.label);
    case "install_mcp":
      return string(record(args.catalog).name) ?? string(record(args.remote).name) ?? string(record(args.package).name);
    case "mcp_inspect":
      return string(args.app);
    case "mcp_call": {
      const app = string(args.app);
      const tool = string(args.tool);
      return app && tool ? `${app} · ${tool}` : app ?? tool;
    }
    default:
      return undefined;
  }
}

function successNote(name: string, args: Record<string, unknown>, details: Record<string, unknown>): string | undefined {
  switch (name) {
    case "fs_read":
      return details.truncated === true ? "已截断" : undefined;
    case "fs_write":
      return typeof details.bytes === "number" ? `${details.bytes} 字节` : undefined;
    case "fs_list":
      return typeof details.count === "number" ? `${details.count} 项` : undefined;
    case "fs_search":
    case "memory_search":
      return typeof details.count === "number" ? `${details.count} 条${details.truncated === true ? "，已截断" : ""}` : undefined;
    case "browser_type":
    case "desktop_type":
      return typeof args.text === "string" ? `${args.text.length} 个字符` : undefined;
    case "browser_select":
      return typeof details.value === "string" ? `已选 ${details.value}` : undefined;
    case "send_to_bot":
      return "已发出";
    case "propose_skill":
      return "已提交审阅";
    default:
      return undefined;
  }
}

const SAFE_WAIT_ERRORS: Record<string, true> = {
  已拒绝: true,
  用户拒绝安装: true,
  用户拒绝了审批: true,
  审批未完成或已失效: true,
  用户拒绝提供: true,
  等待用户输入超时: true,
  用户停止了任务: true,
  用户正在接管屏幕: true,
  "用户正在接管，已拒绝执行": true,
};

function failureNote(name: string, args: Record<string, unknown>, details: Record<string, unknown>, first: string | undefined): string | undefined {
  if (first && Object.hasOwn(SAFE_WAIT_ERRORS, first)) return first;
  if (name === "mcp_call") return details.isError === true ? "应用返回错误" : "调用返回错误";
  if (!first) return undefined;
  // Free-form errors for these tools may echo protected input, even after known secrets are masked.
  if (name === "browser_type" || name === "desktop_type" || name === "install_mcp" || name === "memory_save" || name === "request_secret") return undefined;
  return line(first, 80, name === "shell_exec" ? args.env : undefined);
}

function safeUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === "about:" && url.pathname === "blank") return "about:blank";
    if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "file:") return undefined;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return undefined;
  }
}

function firstLine(value: unknown): string | undefined {
  return typeof value === "string" ? value.trimStart().split(/[\r\n\u2028\u2029]/u, 1)[0]?.trimEnd() || undefined : undefined;
}

function cleanLine(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.replace(/[\r\n\u2028\u2029]+/gu, " ").trim().replace(/(["']?)(https?:\/\/\S+)/giu, (match, quote: string, url: string) => {
    if (!/[?@#]/u.test(url)) return match;
    // Parentheses and quotes can be part of a URL. Don't leave a redacted query's suffix behind.
    const closed = quote !== "" && url.endsWith(quote);
    return `${quote}${safeUrl(closed ? url.slice(0, -1) : url) ?? "[网址]"}${closed ? quote : ""}`;
  }) || undefined;
}

function redactEnv(text: string | undefined, env: unknown): string | undefined {
  if (!text || env === undefined) return text;
  const values = Object.values(record(env)).filter((entry): entry is string =>
    typeof entry === "string" && !!entry && !/^\{\{secret:[^}]+\}\}$/u.test(entry));
  for (const entry of values.sort((a, b) => b.length - a.length)) text = text.replaceAll(entry, "[已隐藏]");
  return text;
}

function line(value: string | undefined, limit: number, env?: unknown): string | undefined {
  return bounded(redactEnv(cleanLine(value), env), limit);
}

function bounded(clean: string | undefined, limit: number): string | undefined {
  if (!clean || clean.length <= limit) return clean;
  const end = limit - 1;
  const last = clean.charCodeAt(end - 1);
  return `${clean.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end)}…`;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}
