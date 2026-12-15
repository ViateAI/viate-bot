import { remoteRetryBlocked } from "../agent/remote-uncertain.js";
import { ChatError, type ChatService } from "../agent/service.js";
import { chatRepository } from "../db/chat.js";
import type { AppDatabase } from "../db/index.js";
import { RoutineError, routineService } from "../routines/service.js";
import { userScope } from "../scope.js";
import { FeedError } from "./errors.js";

export async function retryTask(
  deps: { db: AppDatabase; now: () => Date; chat: Pick<ChatService, "send" | "enqueueRoutine"> },
  userId: string,
  taskId: string,
): Promise<{ taskId: string; conversationId: string | null }> {
  const scope = userScope(userId);
  const task = chatRepository(deps.db).findTask(scope, taskId);
  if (!task) throw new FeedError("找不到任务", 404);
  if (task.state !== "failed" && task.state !== "interrupted") throw new FeedError("这个任务不能重试", 409);
  if (remoteRetryBlocked(deps.db, userId, task.id, task.error)) throw new FeedError("需要先确认远端风险", 409);
  if (task.trigger === "bot_message") throw new FeedError("不能重发别人发起的消息", 409);
  if (task.trigger === "routine") {
    const link = deps.db.$client.prepare("select routine_run_id as routineRunId from tasks where id=?").get(task.id) as
      | { routineRunId: string | null }
      | undefined;
    return retryRoutine(deps, userId, task.id, link?.routineRunId ?? null);
  }
  const text = originalText(deps.db, task.id);
  if (!text) throw new FeedError("找不到原来的消息", 409);
  if (chatRepository(deps.db).systemBotBusy(task.botId)) throw new FeedError("这个 bot 还有未完成的任务", 409);
  try {
    const sent = await deps.chat.send({
      userId,
      botId: task.botId,
      text,
      mode: "queue",
      ...(task.conversationId ? { conversationId: task.conversationId } : {}),
    });
    return { taskId: sent.taskId, conversationId: sent.conversationId };
  } catch (error) {
    if (error instanceof ChatError) throw new FeedError(error.message, error.statusCode);
    throw error;
  }
}

function retryRoutine(
  deps: { db: AppDatabase; now: () => Date; chat: Pick<ChatService, "enqueueRoutine"> },
  userId: string,
  taskId: string,
  routineRunId: string | null,
): { taskId: string; conversationId: string | null } {
  const run = routineRunId
    ? deps.db.$client
        .prepare(
          `select r.id as routineId, r.prompt as prompt from routine_runs rr
           join routines r on r.id = rr.routine_id
           join bots b on b.id = r.bot_id
           where rr.id=? and b.user_id=?`,
        )
        .get(routineRunId, userId)
    : deps.db.$client
        .prepare(
          `select r.id as routineId, r.prompt as prompt from routine_runs rr
           join routines r on r.id = rr.routine_id
           join bots b on b.id = r.bot_id
           where rr.task_id=? and b.user_id=?
           order by rr.scheduled_at desc limit 1`,
        )
        .get(taskId, userId);
  const row = run as { routineId: string; prompt: string } | undefined;
  if (!row) throw new FeedError("找不到例行任务", 404);
  let work: { runId: string; botId: string; prompt: string };
  try {
    const manual = routineService(deps.db).manual(userId, row.routineId, deps.now());
    work = { runId: manual.runId, botId: manual.botId, prompt: manual.prompt };
  } catch (error) {
    if (error instanceof RoutineError) throw new FeedError(error.message, error.statusCode);
    throw error;
  }
  try {
    const nextId = deps.chat.enqueueRoutine({ userId, botId: work.botId, prompt: work.prompt, routineRunId: work.runId });
    routineService(deps.db).attachTask(work.runId, nextId);
    const created = deps.db.$client.prepare("select conversation_id as conversationId from tasks where id=?").get(nextId) as
      | { conversationId: string | null }
      | undefined;
    return { taskId: nextId, conversationId: created?.conversationId ?? null };
  } catch (error) {
    deps.db.$client.prepare("delete from routine_runs where id=? and task_id is null").run(work.runId);
    if (error instanceof ChatError) throw new FeedError(error.message, error.statusCode);
    throw error;
  }
}

function originalText(db: AppDatabase, taskId: string): string {
  const rows = db.$client
    .prepare("select content_json as contentJson from messages where task_id=? and role='user' order by created_at asc limit 5")
    .all(taskId) as Array<{ contentJson: string }>;
  for (const row of rows) {
    try {
      const parsed: unknown = JSON.parse(row.contentJson);
      if (parsed && typeof parsed === "object" && "text" in parsed && typeof parsed.text === "string" && parsed.text.trim()) {
        return parsed.text.trim();
      }
    } catch {
      continue;
    }
  }
  return "";
}
