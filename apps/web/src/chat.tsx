import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent } from "react";
import { api, uploadAttachment, taskLabel, type Bot, type ChatMessage, type MemoryItem, type ModelCatalog, type Step, type Task, type ToolSummary } from "./api.js";
import { ChannelModelPicker, deriveProfileSelection } from "./model-picker.js";
import { AttachmentCards, ComposerSend, PendingAttachments, composerEnterSubmits, reserveIncoming, sendBlocked, withoutSent, type LocalFile, type PendingItem } from "./attachments.js";
import { showContinueButton } from "./task-limit.js";
import { activityLine } from "./activity.js";
import { usesMarkdown } from "./markdown-policy.js";
import { ApprovalList, ApprovalRules, TaskGrantBar } from "./approval.js";
import { Computer } from "./computer.js";
import { BotMark, presenceFromTask } from "./presence.js";
import { botAvatarUrl } from "./avatar-url.js";
import { followScrollTop, jumpLatestLabel, pinFollow, reduceFollowArrival, reduceFollowScroll, type FollowState } from "./transcript.js";
import { useOpenDrawer } from "./shell-ui.js";
import { trapTabKey } from "./focus-trap.js";
import { Routines } from "./routines.js";

// The parser stays out of the first screen. Login and the bot list should not download it.
const MarkdownView = lazy(() => import("./markdown.js"));
const TOOL_OUTCOMES = { ok: "成功", failed: "失败", unknown: "无法判断", running: "执行中" };

export function ChatPage({ botId, requestedConversationId }: { botId: string; requestedConversationId?: string | undefined }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(pinFollow());
  const [jump, setJump] = useState(pinFollow());
  const ignoreScroll = useRef(false);
  const seen = useRef(0);
  const openDrawer = useOpenDrawer();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const pendingRef = useRef<PendingItem[]>([]);
  const reservedRef = useRef<LocalFile[]>([]);
  const uploadingCount = useRef(0);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<PendingItem[]>([]);
  const [uploading, setUploading] = useState(false);
  const [mode, setMode] = useState<"queue" | "steer">("steer");
  const [stream, setStream] = useState("");
  const [machine, setMachine] = useState<"starting" | "ready" | "idle">("idle");
  const [error, setError] = useState("");
  const [sheet, setSheet] = useState(false);
  const sheetTriggerRef = useRef<HTMLElement | null>(null);
  const [screen, setScreen] = useState(false);
  const memories = useQuery({
    queryKey: ["memories", botId],
    queryFn: () => api<{ memories: MemoryItem[] }>(`/api/bots/${botId}/memories`),
  });
  const removeMemory = useMutation({
    mutationFn: (id: string) => api(`/api/bots/${botId}/memories/${id}`, { method: "DELETE" }),
    onSuccess: async () => {
      setError("");
      await queryClient.invalidateQueries({ queryKey: ["memories", botId] });
    },
    onError: (caught: Error) => setError(caught.message),
  });
  const bot = useQuery({
    queryKey: ["bot", botId],
    queryFn: () => api<{ bot: Bot }>(`/api/bots/${botId}`),
  });
  const conversations = useQuery({
    queryKey: ["conversations", botId],
    queryFn: () => api<{ conversations: { id: string }[] }>(`/api/bots/${botId}/conversations`),
  });
  const list = conversations.data?.conversations;
  const conversationId = list?.find((item) => item.id === requestedConversationId)?.id ?? list?.[0]?.id;
  const messages = useQuery({
    queryKey: ["messages", conversationId],
    enabled: Boolean(conversationId),
    queryFn: () => api<{ messages: ChatMessage[] }>(`/api/conversations/${conversationId}/messages`),
  });
  const tasks = useQuery({
    queryKey: ["tasks", conversationId],
    enabled: Boolean(conversationId),
    queryFn: () => api<{ tasks: Task[]; showProcess?: boolean }>(`/api/conversations/${conversationId}/tasks`),
    refetchInterval: (query) => {
      const latest = query.state.data?.tasks[0];
      return latest && ["queued", "running", "waiting_input", "waiting_approval", "waiting_takeover"].includes(latest.state) ? 1000 : false;
    },
  });
  const task = tasks.data?.tasks[0];
  useEffect(() => {
    if (task?.state === "succeeded" || task?.state === "failed" || task?.state === "cancelled" || task?.state === "interrupted") {
      void queryClient.invalidateQueries({ queryKey: ["memories", botId] });
      void queryClient.invalidateQueries({ queryKey: ["bot", botId] });
      void queryClient.invalidateQueries({ queryKey: ["bots"] });
    }
  }, [botId, queryClient, task?.id, task?.state]);
  const steps = useQuery({
    queryKey: ["steps", task?.id],
    enabled: Boolean(task?.id),
    queryFn: () => api<{ steps: Step[] }>(`/api/tasks/${task?.id}/steps`),
    refetchInterval: task && ["queued", "running", "waiting_input", "waiting_approval", "waiting_takeover"].includes(task.state) ? 1000 : false,
  });
  const active = task?.state === "queued" || task?.state === "running";
  const stoppable = active || task?.state === "waiting_input" || task?.state === "waiting_approval" || task?.state === "waiting_takeover";
  const secret = task?.state === "waiting_input" ? pendingSecret(steps.data?.steps ?? []) : undefined;
  const name = bot.data?.bot.name ?? "对话";
  const status = taskLabel(task?.state ?? "", machine, task?.error, task?.waitingRate);
  const line = activityLine({
    state: task?.state ?? "",
    waitingRate: task?.waitingRate,
    stream,
    detail: tasks.data?.showProcess === true,
    elapsedMs: task?.elapsedMs ?? 0,
    steps: steps.data?.steps ?? [],
  });

  useEffect(() => {
    setSheet(false);
  }, [botId]);

  useEffect(() => {
    setScreen(false);
  }, [botId]);

  useEffect(() => {
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${protocol}//${window.location.host}/ws`);
    socket.addEventListener("open", () => {
      if (conversationId) socket.send(JSON.stringify({ type: "subscribe", conversationId }));
    });
    socket.addEventListener("message", (event) => {
      const data = JSON.parse(String(event.data)) as {
        type?: string;
        text?: string;
        phase?: "starting" | "ready";
        conversationId?: string;
      };
      if (data.type === "machine" && data.phase) setMachine(data.phase);
      if (data.type === "delta" && typeof data.text === "string") setStream(data.text);
      if (data.type === "approval_overdue") {
        void queryClient.invalidateQueries({ queryKey: ["approvals"] });
      }
      if (data.type === "message" || data.type === "task" || data.type === "step" || data.type === "approval_overdue") {
        if (data.type === "message") setStream("");
        void queryClient.invalidateQueries({ queryKey: ["messages", conversationId] });
        void queryClient.invalidateQueries({ queryKey: ["tasks", conversationId] });
        void queryClient.invalidateQueries({ queryKey: ["steps"] });
        void queryClient.invalidateQueries({ queryKey: ["conversations", botId] });
      }
    });
    return () => socket.close();
  }, [botId, conversationId, queryClient]);

  const activityVisible = line !== null;
  function publish(next: FollowState) {
    follow.current = next;
    setJump((current) => (current.following === next.following && current.unseen === next.unseen ? current : next));
  }
  function revealLatest() {
    const node = scroller.current;
    const top = node ? followScrollTop(follow.current, node) : undefined;
    if (!node || top === undefined || Math.abs(node.scrollTop - top) <= 1) return;
    ignoreScroll.current = true;
    node.scrollTop = top;
    requestAnimationFrame(() => {
      ignoreScroll.current = false;
    });
  }
  function pinLatest() {
    publish(pinFollow());
    revealLatest();
  }
  useLayoutEffect(() => {
    publish(pinFollow());
    seen.current = messages.data?.messages.length ?? 0;
  }, [botId, conversationId]);
  useEffect(() => {
    const node = scroller.current;
    if (!node) return;
    const onScroll = () => {
      const programmatic = ignoreScroll.current;
      ignoreScroll.current = false;
      publish(reduceFollowScroll(follow.current, node, programmatic));
    };
    node.addEventListener("scroll", onScroll, { passive: true });
    return () => node.removeEventListener("scroll", onScroll);
  }, [conversationId, screen]);
  useEffect(() => {
    const count = messages.data?.messages.length ?? 0;
    const arrived = count - seen.current;
    seen.current = count;
    if (arrived > 0) publish(reduceFollowArrival(follow.current, arrived));
  }, [messages.data?.messages.length, conversationId]);
  useLayoutEffect(() => {
    revealLatest();
  }, [botId, conversationId, messages.data, stream, secret, task?.error, error, activityVisible, screen]);

  useEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    node.style.height = "0px";
    node.style.height = `${Math.min(node.scrollHeight, 128)}px`;
  }, [draft]);

  const send = useMutation({
    mutationFn: (input: string | { text: string; uploadIds?: string[] }) => {
      const text = typeof input === "string" ? input : input.text;
      const uploadIds = typeof input === "string" ? undefined : input.uploadIds;
      return api(`/api/bots/${botId}/messages`, {
        method: "POST",
        body: JSON.stringify({
          text,
          mode,
          ...(conversationId ? { conversationId } : {}),
          ...(uploadIds && uploadIds.length > 0 ? { uploadIds } : {}),
        }),
      });
    },
    onSuccess: async (_data, variables) => {
      const sentIds = typeof variables === "string" ? [] : (variables.uploadIds ?? []);
      for (const item of pendingRef.current) {
        if (sentIds.includes(item.id) && item.preview) URL.revokeObjectURL(item.preview);
      }
      replacePending(withoutSent(pendingRef.current, sentIds));
      setDraft("");
      setError("");
      await queryClient.invalidateQueries({ queryKey: ["conversations", botId] });
      await queryClient.invalidateQueries({ queryKey: ["messages"] });
      await queryClient.invalidateQueries({ queryKey: ["tasks"] });
    },
    onError: (caught: Error) => setError(caught.message),
  });
  const stop = useMutation({
    mutationFn: () => api(`/api/tasks/${task?.id}/stop`, { method: "POST" }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["tasks", conversationId] });
    },
    onError: (caught: Error) => setError(caught.message),
  });
  const acceptRemote = useMutation({
    mutationFn: () => api(`/api/tasks/${task?.id}/accept-remote-risk`, { method: "POST" }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["tasks", conversationId] });
    },
    onError: (caught: Error) => setError(caught.message),
  });
  const removeBot = useMutation({
    mutationFn: () => api(`/api/bots/${botId}`, { method: "DELETE" }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["bots"] });
      await navigate({ to: "/" });
    },
    onError: (caught: Error) => setError(caught.message),
  });

  function composerGate(): boolean {
    return sendBlocked({
      sending: send.isPending,
      uploading: uploadingCount.current,
      pending: pendingRef.current,
      text: draft,
    });
  }

  function submitDraft() {
    if (composerGate()) return;
    const ready = pendingRef.current.filter((item) => !item.failed);
    pinLatest();
    send.mutate({ text: draft, uploadIds: ready.map((item) => item.id) });
  }

  function replacePending(items: PendingItem[]) {
    pendingRef.current = items;
    setPending(items);
  }

  async function addFiles(files: File[]) {
    const incoming = files.map((file) => ({ name: file.name, size: file.size, type: file.type, file }));
    const decision = reserveIncoming(
      [
        ...pendingRef.current.map((item) => ({ name: item.name, size: item.size, type: item.mime })),
        ...reservedRef.current,
      ],
      incoming,
    );
    if (decision.error) setError(decision.error);
    const reserved = decision.held.slice(decision.held.length - decision.accepted.length);
    reservedRef.current = [...reservedRef.current, ...reserved];
    if (decision.accepted.length === 0) return;
    uploadingCount.current += 1;
    setUploading(true);
    try {
      for (let index = 0; index < decision.accepted.length; index += 1) {
        const item = decision.accepted[index]!;
        const reservation = reserved[index]!;
        try {
          const saved = await uploadAttachment(item.file);
          reservedRef.current = reservedRef.current.filter((row) => row !== reservation);
          const preview = saved.kind === "image" ? URL.createObjectURL(item.file) : undefined;
          replacePending([...pendingRef.current, { ...saved, ...(preview ? { preview } : {}) }]);
        } catch (caught) {
          reservedRef.current = reservedRef.current.filter((row) => row !== reservation);
          const message = caught instanceof Error ? caught.message : "上传失败";
          replacePending([
            ...pendingRef.current,
            {
              id: `failed-${crypto.randomUUID()}`,
              name: item.name,
              size: item.size,
              mime: item.type || "application/octet-stream",
              kind: item.type.startsWith("image/") ? "image" : "file",
              failed: true,
              error: message,
              file: item.file,
            },
          ]);
          setError(message);
        }
      }
    } finally {
      uploadingCount.current -= 1;
      if (uploadingCount.current === 0) setUploading(false);
    }
  }

  async function retryPending(id: string) {
    const current = pendingRef.current.find((item) => item.id === id);
    if (!current?.failed || !current.file) return;
    const file = current.file;
    uploadingCount.current += 1;
    setUploading(true);
    try {
      const saved = await uploadAttachment(file);
      const preview = saved.kind === "image" ? URL.createObjectURL(file) : undefined;
      replacePending(pendingRef.current.map((item) => (item.id === id ? { ...saved, ...(preview ? { preview } : {}) } : item)));
      setError("");
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "上传失败";
      replacePending(pendingRef.current.map((item) => (item.id === id ? { ...item, error: message } : item)));
      setError(message);
    } finally {
      uploadingCount.current -= 1;
      if (uploadingCount.current === 0) setUploading(false);
    }
  }

  function removePending(id: string) {
    const found = pendingRef.current.find((item) => item.id === id);
    if (found?.preview) URL.revokeObjectURL(found.preview);
    replacePending(pendingRef.current.filter((item) => item.id !== id));
  }

  function onDrop(event: DragEvent<HTMLFormElement>) {
    event.preventDefault();
    const files = [...event.dataTransfer.files];
    if (files.length > 0) void addFiles(files);
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = [...event.clipboardData.files];
    if (files.length === 0) return;
    event.preventDefault();
    void addFiles(files);
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    submitDraft();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const pressed = {
      key: event.key,
      shiftKey: event.shiftKey,
      composing: event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229,
    };
    if (pressed.key !== "Enter" || pressed.shiftKey || pressed.composing) return;
    event.preventDefault();
    if (!composerEnterSubmits(pressed, composerGate())) return;
    submitDraft();
  }

  const items = messages.data?.messages ?? [];
  const canContinue = showContinueButton((tasks.data?.tasks ?? []).map((item) => ({ state: item.state, error: item.error })));
  const presence = presenceFromTask(task?.state);
  const avatar = botAvatarUrl(botId, bot.data?.bot.avatar, bot.data?.bot.updatedAt);
  const pillClass = task?.state === "failed"
    ? "pill pill-bad"
    : task?.state === "succeeded"
      ? "pill pill-ok"
      : task?.state === "waiting_approval" || task?.state === "waiting_input" || task?.state === "waiting_takeover" || task?.error === "remote_unconfirmed"
        ? "pill pill-wait"
        : "pill";

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
        <header className="stage-bar">
          <Link to="/" className="stage-back inline-flex items-center shrink-0 text-sm text-muted min-[800px]:hidden">
            返回
          </Link>
          <button type="button" data-testid="open-partners" className="partners-open ui-btn-ghost shrink-0 px-2 py-1 min-[800px]:hidden" onClick={openDrawer}>
            伙伴
          </button>
          <BotMark name={name} avatarUrl={avatar} presence={presence} className="size-8 text-xs" />
          <h1>{name}</h1>
          <p data-testid="task-status" className={pillClass}>{status}</p>
          {screen ? (
            <button
              type="button"
              data-testid="close-computer"
              className="ui-btn-ghost shrink-0 px-2 py-1"
              onClick={() => setScreen(false)}
            >
              返回对话
            </button>
          ) : null}
          <button
            type="button"
            className="stage-more ui-btn-ghost shrink-0 px-2 py-1"
            onClick={() => {
              if (document.activeElement instanceof HTMLElement) sheetTriggerRef.current = document.activeElement;
              setSheet(true);
            }}
          >
            资料
          </button>
        </header>
        {screen ? (
          <div className="flex min-h-0 flex-1 flex-col p-3">
            <Computer botId={botId} />
          </div>
        ) : (
        <>
        <div className="thread-wrap">
        <div ref={scroller} data-testid="transcript" className="thread px-3 py-3 md:px-4">
          <ol data-testid="message-list" className="thread-inner grid gap-3">
            {items.map((message, index) => (
              <MessageItem key={message.id} message={message} previous={items[index - 1]} botName={name} avatarUrl={avatar} presence={presence} />
            ))}
            {stream ? (
              <li className="msg-bot">
                <BotMark name={name} avatarUrl={avatar} presence="live" className="size-8 text-xs" />
                <div className="prose-msg min-w-0">
                  <Suspense fallback={<p className="whitespace-pre-wrap break-words">{stream}</p>}>
                    <MarkdownView text={stream} />
                  </Suspense>
                </div>
              </li>
            ) : null}
            {line ? (
              <li data-testid="activity-status" className="flex items-center gap-2 px-1 text-sm text-muted">
                <span aria-hidden className="size-1.5 rounded-full bg-primary motion-safe:animate-pulse" />
                {line}
              </li>
            ) : null}
            {items.length === 0 && !stream && !line ? <li className="py-16 text-center text-sm text-muted">发一条消息，开始和 {name} 对话</li> : null}
          </ol>
        </div>
        {jump.following ? null : (
          <button type="button" data-testid="jump-latest" className={`jump-latest${jump.unseen > 0 ? " has-unseen" : ""}`} onClick={pinLatest}>
            {jumpLatestLabel(jump.unseen)}
          </button>
        )}
        </div>
        {secret && task ? (
          <div className="dock-slot">
            <SecretForm key={`${task.id}:${secret.name}`} taskId={task.id} request={secret} onDone={() => void queryClient.invalidateQueries({ queryKey: ["tasks", conversationId] })} />
          </div>
        ) : null}
        {task?.state === "waiting_approval" ? (
          <section data-testid="task-approval" className="dock-slot dock-slot-scroll">
            <div>
              <h2 className="mb-2 text-sm font-medium text-amber-fg">待批准</h2>
              <ApprovalList taskId={task.id} />
            </div>
          </section>
        ) : null}
        {task && (task.state === "running" || task.state === "waiting_approval") ? (
          <div className="dock-slot">
            <TaskGrantBar taskId={task.id} />
          </div>
        ) : null}
        {task?.error === "remote_unconfirmed" ? (
          <div className="dock-slot">
            <div className="hatch-banner" data-testid="remote-unconfirmed">
              <p><strong>本地已停等。</strong>停止只结束了本地等待。</p>
              <p><strong>远端未确认。</strong>远端可能仍在执行。继续写操作或接管可能并发或重复。这不是远端已停止。</p>
              {task.remoteUncertain ? (
                <button
                  type="button"
                  data-testid="accept-remote-risk"
                  className="ui-btn-danger mt-2"
                  disabled={acceptRemote.isPending}
                  onClick={() => acceptRemote.mutate()}
                >
                  我知道远端可能仍在执行，仍要继续
                </button>
              ) : null}
            </div>
          </div>
        ) : task?.error ? (
          <div className="dock-slot">
            <pre className="ui-alert max-h-48 overflow-auto whitespace-pre-wrap break-all">{task.error}</pre>
            {canContinue ? (
              <button
                type="button"
                data-testid="continue-task"
                className="ui-btn mt-2"
                disabled={send.isPending}
                onClick={() => {
                  pinLatest();
                  send.mutate("继续");
                }}
              >
                继续
              </button>
            ) : null}
          </div>
        ) : null}
        {error ? <p className="dock-slot text-sm text-danger">{error}</p> : null}
        <PendingAttachments items={pending} onRemove={removePending} onRetry={(id) => void retryPending(id)} />
        <form
          className="composer-dock"
          onSubmit={onSubmit}
          onDragOver={(event) => event.preventDefault()}
          onDrop={onDrop}
          aria-busy={send.isPending}
        >
          <div className={`composer${send.isPending ? " is-sending" : ""}`}>
          <div className="composer-bar">
            <input
              ref={fileRef}
              data-testid="attach-input"
              className="hidden"
              type="file"
              multiple
              onChange={(event) => {
                const files = [...(event.target.files ?? [])];
                event.target.value = "";
                if (files.length > 0) void addFiles(files);
              }}
            />
            <button
              type="button"
              data-testid="attach-file"
              aria-label="添加附件"
              className="grid size-9 shrink-0 place-items-center rounded-full text-secondary hover:bg-hover"
              onClick={() => fileRef.current?.click()}
            >
              <Paperclip />
            </button>
            <select
              data-testid="send-mode"
              aria-label="发送方式"
              className="h-9 shrink-0 rounded-lg bg-transparent px-2 text-sm text-secondary hover:bg-hover"
              value={mode}
              onChange={(event) => setMode(event.target.value === "steer" ? "steer" : "queue")}
            >
              <option value="queue">排队</option>
              <option value="steer">引导</option>
            </select>
            <textarea
              ref={inputRef}
              data-testid="message-input"
              rows={1}
              aria-label={`给 ${name} 发消息`}
              className="max-h-32 min-h-10 w-full min-w-0 flex-1 resize-none bg-transparent py-2 text-[15px] leading-6 text-fg outline-none placeholder:text-muted"
              value={draft}
              readOnly={send.isPending}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              placeholder={`给 ${name} 发消息`}
            />
            {stoppable ? (
              <button
                data-testid="stop-task"
                className="ui-btn-ghost shrink-0"
                type="button"
                disabled={stop.isPending}
                onClick={() => stop.mutate()}
              >
                {task?.error === "remote_unconfirmed" ? "停止本地等待" : "停止"}
              </button>
            ) : (
              <button data-testid="stop-task" className="sr-only" type="button" disabled>
                停止
              </button>
            )}
            <ComposerSend
              busy={send.isPending}
              blocked={sendBlocked({
                sending: send.isPending,
                uploading: uploading ? Math.max(uploadingCount.current, 1) : uploadingCount.current,
                pending,
                text: draft,
              })}
            >
              <ArrowUp />
            </ComposerSend>
          </div>
          </div>
        </form>
        </>
        )}
      </section>
      {sheet ? (
        <button type="button" className="fixed inset-0 z-20 bg-black/30 lg:hidden" aria-label="关闭资料" onClick={() => {
          setSheet(false);
          sheetTriggerRef.current?.focus();
        }} />
      ) : null}
      <ProfilePanel
        key={botId}
        showProcess={tasks.data?.showProcess === true}
        botId={botId}
        name={name}
        bio={bot.data?.bot.bio ?? ""}
        avatarUrl={botAvatarUrl(botId, bot.data?.bot.avatar, bot.data?.bot.updatedAt)}
        model={bot.data?.bot.model ?? ""}
        modelChannelId={bot.data?.bot.modelChannelId ?? null}
        instructions={bot.data?.bot.instructions ?? ""}
        primary={bot.data?.bot.primary === true}
        deleting={removeBot.isPending}
        onDelete={() => removeBot.mutate()}
        machine={machine}
        sheet={sheet}
        onClose={() => {
          setSheet(false);
          sheetTriggerRef.current?.focus();
        }}
        screen={screen}
        onToggleScreen={() => {
          setScreen((open) => {
            const next = !open;
            if (next) setSheet(false);
            return next;
          });
        }}
        status={status}
        presence={screen ? "hold" : presence}
        memories={memories.data?.memories ?? []}
        memoryReady={Boolean(memories.data)}
        onDeleteMemory={(id) => removeMemory.mutate(id)}
        steps={steps.data?.steps ?? []}
      />
    </div>
  );
}

function ProfilePanel({
  botId,
  name,
  bio,
  avatarUrl,
  model,
  modelChannelId,
  instructions,
  primary,
  deleting,
  onDelete,
  machine,
  sheet,
  onClose,
  screen,
  onToggleScreen,
  status,
  presence,
  memories,
  memoryReady,
  onDeleteMemory,
  steps,
  showProcess,
}: {
  botId: string;
  name: string;
  bio: string;
  avatarUrl: string | undefined;
  model: string;
  modelChannelId: string | null;
  instructions: string;
  primary: boolean;
  deleting: boolean;
  onDelete: () => void;
  machine: "starting" | "ready" | "idle";
  sheet: boolean;
  onClose: () => void;
  screen: boolean;
  onToggleScreen: () => void;
  status: string;
  presence: "idle" | "live" | "wait" | "hold";
  memories: MemoryItem[];
  memoryReady: boolean;
  onDeleteMemory: (id: string) => void;
  steps: Step[];
  showProcess: boolean;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [tab, setTab] = useState<"activity" | "library">("activity");
  const queryClient = useQueryClient();
  const models = useQuery({ queryKey: ["models"], queryFn: () => api<ModelCatalog>("/api/models") });
  const channels = models.data?.channels ?? [];
  const derived = deriveProfileSelection(channels, modelChannelId, model);
  const [editSelection, setEditSelection] = useState<{ channelId: string; model: string } | null>(null);
  const selection = editSelection ?? derived;
  const [switchSaved, setSwitchSaved] = useState("");
  const [switchError, setSwitchError] = useState("");
  const switchModel = useMutation({
    mutationFn: () =>
      api<{ bot: Bot }>(`/api/bots/${botId}`, {
        method: "PATCH",
        body: JSON.stringify({
          channelId: selection.channelId || null,
          model: selection.model,
        }),
      }),
    onSuccess: async (result) => {
      setEditSelection(null);
      setSwitchError("");
      setSwitchSaved("已切换，下一次新任务生效");
      queryClient.setQueryData<{ bot: Bot }>(["bot", botId], (previous) => (previous ? { ...previous, bot: result.bot } : previous));
      await queryClient.invalidateQueries({ queryKey: ["bot", botId] });
      await queryClient.invalidateQueries({ queryKey: ["bots"] });
    },
    onError: (caught: Error) => {
      setSwitchSaved("");
      setSwitchError(caught.message);
    },
  });
  const switchDirty = selection.channelId !== (modelChannelId ?? "") || selection.model !== model;
  useEffect(() => {
    if (!sheet) return;
    const modal = typeof window.matchMedia === "function" && window.matchMedia("(max-width: 1023px)").matches;
    if (modal) closeRef.current?.focus();
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        onCloseRef.current();
        return;
      }
      const root = panelRef.current;
      if (!root || typeof window.matchMedia !== "function" || !window.matchMedia("(max-width: 1023px)").matches) return;
      trapTabKey(event, root);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sheet]);

  return (
    <aside
      ref={panelRef}
      className={`${sheet ? "sheet-panel fixed inset-y-0 right-0 z-30 flex w-[min(100%,24rem)]" : "hidden"} min-h-0 flex-col border-l border-line bg-canvas lg:static lg:flex lg:w-[320px] lg:shrink-0 lg:shadow-none`}
    >
      <div className="flex justify-end px-3 pt-3 lg:hidden">
        <button
          ref={closeRef}
          type="button"
          className="ui-btn-ghost"
          onClick={onClose}
        >
          关闭
        </button>
      </div>
      <div className="flex items-start gap-3 px-4 pt-4 pb-1">
        <BotMark name={name} avatarUrl={avatarUrl} presence={presence} className="size-11 shrink-0 text-sm" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-base font-semibold">{name}</h2>
            {primary ? <span data-testid="primary-bot" className="shrink-0 rounded bg-active px-1.5 py-0.5 text-[11px] font-medium text-primary">主 bot</span> : null}
          </div>
          <p className="mt-0.5 truncate text-xs text-muted">{[model, status].filter((item) => item.length > 0).join(" · ")}</p>
          {bio ? <p className="mt-1 line-clamp-2 text-xs leading-5 text-muted">{bio}</p> : null}
        </div>
      </div>
      <div className="flex gap-6 px-4 pt-2 text-sm">
        <button
          type="button"
          className={`border-b-2 px-1 py-2 ${tab === "activity" ? "border-primary font-medium text-primary" : "border-transparent text-muted"}`}
          aria-pressed={tab === "activity"}
          onClick={() => setTab("activity")}
        >
          动态
        </button>
        <button
          type="button"
          className={`border-b-2 px-1 py-2 ${tab === "library" ? "border-primary font-medium text-primary" : "border-transparent text-muted"}`}
          aria-pressed={tab === "library"}
          onClick={() => setTab("library")}
        >
          资料库
        </button>
      </div>
      <div className={`min-h-0 flex-1 overflow-y-auto px-4 py-4 ${tab === "activity" ? "" : "hidden"}`}>
        <div className="grid gap-6">
          <Routines botId={botId} />
          {channels.length > 0 ? (
            <section data-testid="bot-model-switch" className="grid gap-2">
              <h3 className="px-1 text-xs text-muted">渠道与模型</h3>
              <p className="px-1 text-xs text-muted">切换后对下一次新任务生效，不中断当前进行中的任务。</p>
              <ChannelModelPicker
                channels={channels}
                channelId={selection.channelId}
                model={selection.model}
                onChange={(next) => {
                  setEditSelection(next);
                  setSwitchSaved("");
                  setSwitchError("");
                }}
                prefix="profile"
              />
              <button
                data-testid="bot-model-save"
                type="button"
                className="ui-btn w-full"
                disabled={!switchDirty || switchModel.isPending}
                onClick={() => switchModel.mutate()}
              >
                {switchModel.isPending ? "正在切换…" : "保存渠道与模型"}
              </button>
              {switchSaved ? <p role="status" className="px-1 text-xs text-ok">{switchSaved}</p> : null}
              {switchError ? <p role="alert" className="px-1 text-xs text-danger">{switchError}</p> : null}
            </section>
          ) : null}
          <section>
            <h3 className="px-1 text-xs text-muted">电脑</h3>
            <button
              type="button"
              className="mt-2 flex w-full items-center gap-3 rounded-2xl bg-surface px-3 py-3 text-left"
              aria-expanded={screen}
              onClick={onToggleScreen}
            >
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-hover text-xs text-secondary">屏</span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">Bot 的电脑</span>
                <span className="block text-xs text-muted">{screen ? "已在主舞台打开" : machineCaption(machine)}</span>
              </span>
            </button>
          </section>
          <section>
            <h3 className="px-1 text-xs text-muted">步骤</h3>
            <ol data-testid="step-list" className="mt-2 grid gap-2">
              {steps.map((step) => {
                const summary = step.kind === "tool" ? step.summary : undefined;
                const auto = step.approvalMeta?.label && step.approvalMeta.label.startsWith("自动放行") ? step.approvalMeta.label : "";
                const title = summary
                  ? [auto, summary.action, showProcess ? summary.target : undefined, showProcess ? toolOutcomeText(summary) : TOOL_OUTCOMES[summary.outcome]].filter(Boolean).join(" · ")
                  : `${stepTitle(step)}${step.kind === "compact" ? "" : ` · ${stepStatusText(step.status)}`}`;
                return (
                  <li key={step.id}>
                    {step.kind === "tool" && !showProcess ? (
                      <p className="rounded-2xl bg-surface px-3 py-2 text-sm break-all">{title}</p>
                    ) : (
                      <details className="rounded-2xl bg-surface px-3 py-2 text-sm">
                        <summary className={`cursor-pointer break-all ${step.kind === "compact" ? "text-muted" : ""}`}>{title}</summary>
                        <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-all text-xs text-secondary">{stepBody(step)}</pre>
                      </details>
                    )}
                  </li>
                );
              })}
              {steps.length === 0 ? <li className="px-1 text-sm text-muted">还没有步骤</li> : null}
            </ol>
          </section>
        </div>
      </div>
      <div className={`min-h-0 flex-1 overflow-y-auto px-4 py-4 ${tab === "library" ? "" : "hidden"}`}>
        {instructions ? (
          <section className="mb-6">
            <h3 className="text-xs text-muted">指令</h3>
            <p className="mt-2 text-sm leading-6 whitespace-pre-wrap">{instructions}</p>
          </section>
        ) : null}
        <ApprovalRules botId={botId} />
        <div data-testid="memory-list">
          <h3 className="text-xs text-muted">记忆</h3>
          <ul className="mt-2 grid gap-2">
            {memories.map((item) => (
              <li key={item.id} data-testid="memory-item" className="flex items-start justify-between gap-3 rounded-2xl bg-surface px-3 py-2 text-sm">
                <span className="whitespace-pre-wrap">{item.content}</span>
                <button
                  data-testid={`delete-memory-${item.id}`}
                  className="shrink-0 rounded px-1 text-muted hover:text-fg"
                  type="button"
                  onClick={() => onDeleteMemory(item.id)}
                >
                  删除
                </button>
              </li>
            ))}
            {memoryReady && memories.length === 0 ? <li className="text-sm text-muted">还没有记忆</li> : null}
          </ul>
        </div>
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-line px-4 py-3">
        <div className="min-w-0">
          {primary ? <p data-testid="delete-bot-reason" className="text-xs text-muted">主 bot 不能删除</p> : <p className="text-xs text-muted">删除后无法恢复</p>}
        </div>
        <button
          data-testid="delete-bot"
          className="ui-btn-danger shrink-0 disabled:cursor-not-allowed"
          type="button"
          disabled={primary || deleting}
          onClick={onDelete}
        >
          删除 bot
        </button>
      </div>
    </aside>
  );
}

export function MessageItem({ message, previous, botName, avatarUrl, presence }: { message: ChatMessage; previous?: ChatMessage | undefined; botName: string; avatarUrl: string | undefined; presence: "idle" | "live" | "wait" | "hold" }) {
  const text = messageText(message);
  const stamp = showStamp(message.createdAt, previous?.createdAt) ? formatStamp(message.createdAt) : null;
  const summary = message.toolSummary;
  const failed = summary ? summary.outcome === "failed" : Boolean(message.isError);
  return (
    <>
      {stamp ? <li className="py-1 text-center text-xs text-muted">{stamp}</li> : null}
      {message.role === "toolResult" ? (
        <li className={`tool-card justify-self-start${failed ? " is-error" : ""}`}>
          {summary ? (
            <>
              <p className="tool-card-title [overflow-wrap:anywhere]" data-testid="tool-summary">{summary.action}{summary.target ? ` · ${summary.target}` : ""}</p>
              <p className="[overflow-wrap:anywhere]" data-testid="tool-outcome" data-outcome={summary.outcome}>{toolOutcomeText(summary)}</p>
              <details data-testid="tool-raw" className="mt-1">
                <summary className="cursor-pointer">原始输出</summary>
                <pre className="tool-card-body">{text}</pre>
              </details>
            </>
          ) : (
            <>
              <div className="tool-card-head">
                <p className="tool-card-kicker">工具结果</p>
                {message.toolName ? <p className="tool-card-name">{message.toolName}</p> : null}
                {message.isError ? <p className="tool-card-fail">失败</p> : null}
              </div>
              <pre className="tool-card-body">{text}</pre>
            </>
          )}
        </li>
      ) : message.notice ? (
        message.notice.kind === "bot_message" || message.notice.kind === "bot_reply" ? (
          <BotExchangeCard message={message} text={text} />
        ) : (
        <li data-testid="system-notice" className="notice-card justify-self-start">
          <p className="mb-1 text-xs font-medium">{message.notice.kind === "routine_digest" ? "晨间汇总" : "系统通知"}</p>
          <p className="whitespace-pre-wrap break-words">{text}</p>
        </li>
        )
      ) : message.role === "user" ? (
        <li className="flex justify-end">
          <div className="bubble">
            {text ? <p className="whitespace-pre-wrap break-words">{text}</p> : null}
            <AttachmentCards items={message.attachments ?? []} />
          </div>
        </li>
      ) : (
        <li className="msg-bot">
          <BotMark name={botName} avatarUrl={avatarUrl} presence={presence} className="size-8 text-xs" />
          <div className="min-w-0">
            {text ? (
              usesMarkdown(message.role, message.isError) ? (
                <div className="prose-msg">
                  <Suspense fallback={<p className="whitespace-pre-wrap break-words">{text}</p>}>
                    <MarkdownView text={text} />
                  </Suspense>
                </div>
              ) : (
                <div className="prose-msg">
                  <p className="whitespace-pre-wrap break-words">{text}</p>
                </div>
              )
            ) : null}
            <AttachmentCards items={message.attachments ?? []} />
          </div>
        </li>
      )}
    </>
  );
}

function messageText(message: ChatMessage): string {
  if (message.text.trim()) return message.text;
  if (message.toolCalls?.length) return message.toolCalls.map((call) => call.name).join("、");
  return "";
}

function BotExchangeCard({ message, text }: { message: ChatMessage; text: string }) {
  const reply = message.notice?.kind === "bot_reply";
  const name = message.notice?.peerName ?? "另一个 bot";
  const owner = message.notice?.peerOwnerName;
  const cross = message.notice?.crossUser === true || Boolean(owner);
  const who = cross ? `${owner ?? "同事"}的${name}` : name;
  const title = reply ? `来自${who}的回复` : `来自${who}的 bot 消息`;
  const testId = reply ? "bot-reply" : "bot-message";
  const body = (
    <>
      <p className="mb-1 break-words text-xs font-medium">{title}</p>
      {message.notice?.shown ? (
        <p data-testid="bot-reply-held" className="mb-1 text-xs">未自动继续处理</p>
      ) : null}
      <p className="whitespace-pre-wrap break-words">{text}</p>
    </>
  );
  const peer = cross ? undefined : message.notice?.peerBotId;
  const conversationId = message.notice?.peerConversationId;
  return (
    <li data-testid={testId} className="notice-card bot-exchange justify-self-start">
      {peer ? (
        <Link to="/b/$botId" params={{ botId: peer }} search={conversationId ? { conversationId } : {}} className="block min-w-0" data-testid="bot-message-jump">
          {body}
        </Link>
      ) : (
        body
      )}
    </li>
  );
}

function showStamp(current: string, previous?: string): boolean {
  const next = Date.parse(current);
  if (!Number.isFinite(next)) return false;
  if (!previous) return true;
  const prev = Date.parse(previous);
  if (!Number.isFinite(prev)) return true;
  return next - prev > 5 * 60_000;
}

function formatStamp(iso: string): string {
  const date = new Date(iso);
  const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  const today = new Date();
  const startToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  if (start === startToday) return `今天 ${time}`;
  if (startToday - start === 86_400_000) return `昨天 ${time}`;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}

function machineCaption(machine: "starting" | "ready" | "idle"): string {
  if (machine === "starting") return "启动中";
  if (machine === "ready") return "使用中";
  return "空闲";
}

interface SecretRequestView {
  name: string;
  label: string;
  kind: "password" | "otp" | "text";
  reason: string;
}

function SecretForm({ taskId, request, onDone }: { taskId: string; request: SecretRequestView; onDone: () => void }) {
  const [value, setValue] = useState("");
  const [save, setSave] = useState(request.kind === "password");
  const [error, setError] = useState("");
  const submit = useMutation({
    mutationFn: (decision: "provide" | "reject") =>
      api(`/api/tasks/${taskId}/secrets`, {
        method: "POST",
        body: JSON.stringify({
          decision,
          name: request.name,
          ...(decision === "provide" ? { value, ...(request.kind === "otp" ? {} : { save }) } : {}),
        }),
      }),
    onSuccess: () => {
      setValue("");
      setError("");
      onDone();
    },
    onError: (caught: Error) => setError(caught.message),
  });

  return (
    <form
      data-testid="secret-form"
      className="decide decide-primary grid w-full gap-2 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        submit.mutate("provide");
      }}
    >
      <p className="text-sm font-medium">{request.label}</p>
      <p className="text-sm text-secondary">{request.reason}</p>
      <p className="text-xs text-muted">{request.kind === "otp" ? "验证码不保存" : "密码不回显，可选保存"}</p>
      <input
        data-testid="secret-value"
        className="ui-field"
        type={request.kind === "text" ? "text" : "password"}
        autoComplete={request.kind === "otp" ? "one-time-code" : request.kind === "password" ? "current-password" : "off"}
        inputMode={request.kind === "otp" ? "numeric" : undefined}
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
      {request.kind === "otp" ? null : (
        <label className="flex items-center gap-2 text-sm text-secondary">
          <input data-testid="secret-save" type="checkbox" checked={save} onChange={(event) => setSave(event.target.checked)} />
          保存以便下次使用
        </label>
      )}
      {error ? <p className="text-sm text-danger">{error}</p> : null}
      <div className="flex gap-2">
        <button data-testid="secret-submit" className="ui-btn" type="submit" disabled={submit.isPending || value.length === 0}>
          提交
        </button>
        <button data-testid="secret-reject" className="ui-btn-ghost" type="button" disabled={submit.isPending} onClick={() => submit.mutate("reject")}>
          拒绝
        </button>
      </div>
    </form>
  );
}

function pendingSecret(steps: Step[]): SecretRequestView | undefined {
  const step = [...steps].reverse().find((item) => item.kind === "tool" && item.status === "running");
  const request = step?.request;
  if (!request || typeof request !== "object") return undefined;
  const record = request as { name?: string; args?: { name?: string; label?: string; kind?: string; reason?: string } };
  if (record.name !== "request_secret" || !record.args) return undefined;
  const kind = record.args.kind;
  if (kind !== "password" && kind !== "otp" && kind !== "text") return undefined;
  if (!record.args.name || !record.args.label || !record.args.reason) return undefined;
  return { name: record.args.name, label: record.args.label, kind, reason: record.args.reason };
}

function stepTitle(step: Step): string {
  const request = step.request as { label?: string } | null;
  if (request?.label) return request.label;
  if (step.kind === "compact") return "已压缩较早的上下文";
  if (step.kind === "mcp") return mcpTitle(step);
  if (step.kind === "tool") return toolTitle(step);
  return "模型";
}

function toolOutcomeText({ outcome, note }: ToolSummary): string {
  const word = TOOL_OUTCOMES[outcome];
  return note ? `${word} · ${note}` : word;
}

function stepStatusText(status: string): string {
  switch (status) {
    case "running":
      return "执行中";
    case "succeeded":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
      return "已停止";
    case "interrupted":
      return "已中断";
    case "waiting_approval":
      return "等待批准";
    case "waiting_input":
      return "等待输入";
    case "waiting_takeover":
      return "等待接管";
    case "pending":
    case "queued":
      return "排队中";
    default:
      return status;
  }
}

function mcpTitle(step: Step): string {
  const request = step.request as { app?: string } | null;
  return request?.app ? `应用 ${request.app} 的工具当前不可用` : "MCP 加载失败";
}

function toolTitle(step: Step): string {
  const request = step.request as { name?: string } | null;
  return request?.name ? `工具 ${request.name}` : "工具";
}

function stepBody(step: Step): string {
  const labeled = step.request as { label?: string; args?: unknown } | null;
  if (labeled?.label && labeled.args === undefined && step.response == null) return labeled.label;
  if (step.kind === "compact") return "较早的对话已收成摘要，原文仍留在记录里。";
  if (step.kind === "mcp") {
    const request = step.request as { category?: string } | null;
    const response = step.response as { text?: string } | null;
    return response?.text ?? (request?.category ? `（${request.category}）` : "启动失败");
  }
  const request = step.request as { name?: string; args?: unknown } | null;
  const response = step.response as { text?: string } | null;
  if (request?.name === "browser_screenshot") return response?.text ?? "截图";
  if (request?.name === "browser_snapshot") return clip(response?.text ?? "");
  const args = JSON.stringify(request?.args ?? request, null, 2);
  const result = response?.text ? `\n\n${clip(response.text)}` : "";
  return `${args}${result}`;
}

function clip(text: string): string {
  if (text.length <= 2000) return text;
  return `${text.slice(0, 2000)}\n…[已截断]…`;
}

function ArrowUp() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d="M8 12.5V3.5M8 3.5 4.5 7M8 3.5 11.5 7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Paperclip() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden>
      <path d="M7.2 9.6 11.4 5.4a2.1 2.1 0 0 1 3 3L8.2 14.6a3.4 3.4 0 0 1-4.8-4.8l6.3-6.3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
