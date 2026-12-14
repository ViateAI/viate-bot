import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BeforeToolCallContext } from "@earendil-works/pi-agent-core";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type AppDatabase } from "../db/index.js";
import { createApprovalGate } from "./gate.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(): AppDatabase {
  const dir = mkdtempSync(join(tmpdir(), "vb-webhook-approval-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "test.sqlite"));
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db.$client.exec(`insert into users (id,email,name,status,created_at) values ('a','a@example.com','A','active','now');
    insert into bots (id,user_id,name,model,settings_json,created_at,updated_at) values ('bot','a','bot','model','{}','now','now');
    insert into tasks (id,bot_id,state,trigger) values ('task','bot','running','webhook');`);
  return db;
}

describe("webhook approval", () => {
  it("still waits for the owner when approve-none and an auto rule would have skipped a user task", async () => {
    const db = fixture();
    db.$client.prepare("update bots set settings_json=? where id='bot'").run(JSON.stringify({ approveNone: true }));
    db.$client.prepare("insert into approval_rules (id,user_id,bot_id,category,match_json,created_at) values ('rule','a','bot','shell',?,'now')")
      .run(JSON.stringify({ prefix: ["echo", "ok"] }));
    const gate = createApprovalGate({ db, waitMs: 5000 });
    const hook = gate.bind("task").beforeToolCall!;
    const signal = new AbortController();
    const waiting = hook({ toolCall: { name: "shell_exec" }, args: { cmd: "echo ok" } } as BeforeToolCallContext, signal.signal);
    try {
      const approval = db.$client.prepare("select id, state from approvals where task_id='task'").get() as { id: string; state: string };
      expect(approval.state).toBe("pending");
      expect(db.$client.prepare("select state from tasks where id='task'").get()).toEqual({ state: "waiting_approval" });
      expect(gate.decide("a", approval.id, "deny")).toBe("ok");
      expect((await waiting)?.block).toBe(true);
    } finally {
      signal.abort();
      await waiting;
      db.$client.close();
    }
  });
});
