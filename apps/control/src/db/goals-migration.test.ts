import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "./index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("goals migration", () => {
  it("adds goal tables on top of the previous migration without touching existing data", () => {
    const dir = mkdtempSync(join(tmpdir(), "vb-goals-migration-"));
    dirs.push(dir);
    const migrations = fileURLToPath(new URL("../../drizzle", import.meta.url));
    const previous = join(dir, "previous");
    mkdirSync(join(previous, "meta"), { recursive: true });
    const journal = JSON.parse(readFileSync(join(migrations, "meta/_journal.json"), "utf8")) as {
      entries: Array<{ idx: number; tag: string }>;
    };
    const kept = journal.entries.filter((entry) => entry.idx < 20);
    writeFileSync(join(previous, "meta/_journal.json"), JSON.stringify({ ...journal, entries: kept }));
    for (const entry of kept) copyFileSync(join(migrations, `${entry.tag}.sql`), join(previous, `${entry.tag}.sql`));
    const db = openDatabase(join(dir, "db.sqlite"));
    try {
      migrate(db, { migrationsFolder: previous });
      db.$client.prepare("insert into users (id,email,name,status,created_at) values ('u','u@example.com','U','active','2025-01-01')").run();
      db.$client.prepare("insert into bots (id,user_id,name,model,created_at,updated_at) values ('b','u','B','m','2025-01-01','2025-01-01')").run();
      expect(db.$client.prepare("select name from sqlite_master where type='table' and name='goals'").get()).toBeUndefined();
      migrate(db, { migrationsFolder: migrations });
      const columns = (table: string) =>
        (db.$client.prepare("select name from pragma_table_info(?)").all(table) as Array<{ name: string }>).map((row) => row.name);
      expect(columns("goals")).toEqual(expect.arrayContaining([
        "id", "user_id", "bot_id", "title", "description", "status", "proactive_enabled", "due_at",
        "last_progress_summary", "last_progress_at", "next_candidates_json", "source_task_id", "last_inspected_at",
      ]));
      expect(columns("goal_proposals")).toEqual(expect.arrayContaining([
        "id", "user_id", "bot_id", "goal_id", "inspection_id", "trigger_kind", "headline", "why_now",
        "prep_summary", "action_prompt", "topic_fingerprint", "status", "user_direction", "execute_task_id",
        "decided_at", "created_at",
      ]));
      expect(columns("goal_inspections")).toEqual(expect.arrayContaining([
        "id", "user_id", "bot_id", "trigger_source", "task_id", "state", "skip_reason", "proposal_id", "started_at", "ended_at",
      ]));
      expect(columns("goal_policies")).toEqual(expect.arrayContaining([
        "id", "user_id", "bot_id", "goal_id", "mode", "scope_label", "match_json", "revoked_at", "created_at",
      ]));
      expect(columns("goal_settings")).toEqual(expect.arrayContaining([
        "bot_id", "user_id", "proactive_goals_enabled", "daily_inspection_limit", "min_interval_minutes",
        "quiet_minutes", "inspect_token_budget", "daily_proposal_limit", "dnd_start", "dnd_end", "timezone",
        "stall_hours", "due_soon_hours", "created_at", "updated_at",
      ]));
      expect(db.$client.prepare("select id from bots where id='b'").get()).toEqual({ id: "b" });
      expect(() =>
        db.$client.prepare("insert into goals (id,user_id,bot_id,title,status,created_at,updated_at) values ('g','u','b','T','active','now','now')").run(),
      ).not.toThrow();
      expect(() =>
        db.$client.prepare("insert into goal_settings (bot_id,user_id,created_at,updated_at) values ('b','u','now','now')").run(),
      ).not.toThrow();
    } finally {
      db.$client.close();
    }
  });
});