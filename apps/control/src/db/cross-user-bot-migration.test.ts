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

describe("cross-user bot message migration", () => {
  it("backfills to_user_id from the sender and keeps the row", () => {
    const dir = mkdtempSync(join(tmpdir(), "vb-bot-msg-upgrade-"));
    dirs.push(dir);
    const migrations = fileURLToPath(new URL("../../drizzle", import.meta.url));
    const previous = join(dir, "previous");
    mkdirSync(join(previous, "meta"), { recursive: true });
    const journal = JSON.parse(readFileSync(join(migrations, "meta/_journal.json"), "utf8")) as {
      entries: Array<{ idx: number; tag: string }>;
    };
    const kept = journal.entries.filter((entry) => entry.idx < 15);
    writeFileSync(join(previous, "meta/_journal.json"), JSON.stringify({ ...journal, entries: kept }));
    for (const entry of kept) copyFileSync(join(migrations, `${entry.tag}.sql`), join(previous, `${entry.tag}.sql`));

    const db = openDatabase(join(dir, "db.sqlite"));
    try {
      migrate(db, { migrationsFolder: previous });
      db.$client.exec(`insert into users(id,email,name,status,created_at) values
        ('user-a','a@example.com','甲','active','t'),
        ('user-b','b@example.com','乙','active','t');
        insert into bots(id,user_id,name,model,created_at,updated_at) values
        ('bot-a','user-a','Ada','m','t','t'),
        ('bot-b','user-b','Bea','m','t','t');
        insert into bot_messages(id,user_id,from_bot_id,to_bot_id,hop,body,state,created_at,updated_at)
        values ('msg-1','user-a','bot-a','bot-a',1,'旧消息','queued','t','t');`);
      const before = db.$client.prepare("select name from pragma_table_info('bot_messages')").all() as Array<{ name: string }>;
      expect(before.map((row) => row.name)).not.toContain("to_user_id");
      migrate(db, { migrationsFolder: migrations });
      expect(db.$client.prepare("select user_id as userId, to_user_id as toUserId, body from bot_messages where id='msg-1'").get()).toEqual({
        userId: "user-a",
        toUserId: "user-a",
        body: "旧消息",
      });
      const indexes = db.$client.prepare("select name from sqlite_master where type='index' and tbl_name='bot_messages'").all() as Array<{ name: string }>;
      expect(indexes.map((row) => row.name)).toContain("bot_messages_to_user");
    } finally {
      db.$client.close();
    }
  });
});
