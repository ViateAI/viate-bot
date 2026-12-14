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

describe("task approval migration", () => {
  it("adds grants and reminder columns on top of the previous migration", () => {
    const dir = mkdtempSync(join(tmpdir(), "vb-grant-upgrade-"));
    dirs.push(dir);
    const migrations = fileURLToPath(new URL("../../drizzle", import.meta.url));
    const previous = join(dir, "previous");
    mkdirSync(join(previous, "meta"), { recursive: true });
    const journal = JSON.parse(readFileSync(join(migrations, "meta/_journal.json"), "utf8")) as {
      entries: Array<{ idx: number; tag: string }>;
    };
    const kept = journal.entries.filter((entry) => entry.idx < 16);
    writeFileSync(join(previous, "meta/_journal.json"), JSON.stringify({ ...journal, entries: kept }));
    for (const entry of kept) copyFileSync(join(migrations, `${entry.tag}.sql`), join(previous, `${entry.tag}.sql`));
    const db = openDatabase(join(dir, "db.sqlite"));
    try {
      migrate(db, { migrationsFolder: previous });
      expect(db.$client.prepare("select name from sqlite_master where type='table' and name='task_approval_grants'").get()).toBeUndefined();
      migrate(db, { migrationsFolder: migrations });
      const columns = (table: string) => (db.$client.prepare("select name from pragma_table_info(?)").all(table) as Array<{ name: string }>).map((row) => row.name);
      expect(columns("task_approval_grants")).toEqual(expect.arrayContaining(["scope_json", "revoked_at", "hit_count"]));
      expect(columns("approvals")).toEqual(expect.arrayContaining(["created_at", "reminded_at"]));
      expect(columns("task_steps")).toContain("approval_meta_json");
    } finally {
      db.$client.close();
    }
  });
});
