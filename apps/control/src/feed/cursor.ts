export function encodeCursor(at: string, id: string): string {
  return Buffer.from(`${at}\n${id}`, "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): { at: string; id: string } | undefined {
  let text: string;
  try {
    text = Buffer.from(cursor, "base64url").toString("utf8");
  } catch {
    return undefined;
  }
  const split = text.indexOf("\n");
  if (split <= 0 || split >= text.length - 1) return undefined;
  const at = text.slice(0, split);
  const id = text.slice(split + 1);
  if (id.includes("\n")) return undefined;
  return { at, id };
}

export function sliceByCursor<T extends { at: string; id: string }>(
  items: T[],
  cursor: { at: string; id: string } | undefined,
  limit: number,
): { items: T[]; nextCursor: string | null } {
  const sorted = [...items].sort((a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1));
  const start = cursor
    ? sorted.findIndex((item) => item.at < cursor.at || (item.at === cursor.at && item.id < cursor.id))
    : 0;
  const from = start < 0 ? sorted.length : start;
  const page = sorted.slice(from, from + limit);
  const last = page.at(-1);
  const more = from + limit < sorted.length;
  return { items: page, nextCursor: more && last ? encodeCursor(last.at, last.id) : null };
}
