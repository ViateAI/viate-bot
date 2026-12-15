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

describe("skill proposal migration", () => {
  it("adds the draft table and version provenance on top of the previous migration", () => {
    const dir = mkdtempSync(join(tmpdir(), "vb-skill-proposal-upgrade-"));
    dirs.push(dir);
    const migrations = fileURLToPath(new URL("../../drizzle", import.meta.url));
    const previous = join(dir, "previous");
    mkdirSync(join(previous, "meta"), { recursive: true });
    const journal = JSON.parse(readFileSync(join(migrations, "meta/_journal.json"), "utf8")) as {
      entries: Array<{ idx: number; tag: string }>;
    };
    const kept = journal.entries.filter((entry) => entry.idx < 18);
    writeFileSync(join(previous, "meta/_journal.json"), JSON.stringify({ ...journal, entries: kept }));
    for (const entry of kept) copyFileSync(join(migrations, `${entry.tag}.sql`), join(previous, `${entry.tag}.sql`));
    const db = openDatabase(join(dir, "db.sqlite"));
    try {
      migrate(db, { migrationsFolder: previous });
      expect(db.$client.prepare("select name from sqlite_master where type='table' and name='skill_proposals'").get()).toBeUndefined();
      migrate(db, { migrationsFolder: migrations });
      const columns = (table: string) => (db.$client.prepare("select name from pragma_table_info(?)").all(table) as Array<{ name: string }>).map((row) => row.name);
      expect(columns("skill_proposals")).toEqual(expect.arrayContaining(["content_markdown", "state", "task_id"]));
      expect(columns("app_versions")).toEqual(expect.arrayContaining(["source_proposal_id", "source_bot_id", "source_task_id"]));
    } finally {
      db.$client.close();
    }
  });
});
