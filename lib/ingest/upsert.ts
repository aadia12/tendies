import "server-only";
import type { Queryable } from "../db/client";

/** Postgres caps a statement at 65535 bind parameters; stay well under it. */
const MAX_PARAMS = 30_000;

export interface UpsertSpec {
  table: string;
  columns: readonly string[];
  conflict: readonly string[];
  /** Columns overwritten on conflict. Defaults to every non-conflict column. */
  update?: readonly string[];
}

/**
 * INSERT ... ON CONFLICT DO UPDATE that only touches rows whose values actually changed
 * (`WHERE (cols) IS DISTINCT FROM (excluded.cols)`). Unchanged rows aren't rewritten, so
 * re-running ingestion is a true no-op and update triggers don't fire.
 * Returns the number of rows inserted or changed.
 */
export async function upsertRows(
  q: Queryable,
  spec: UpsertSpec,
  rows: readonly (readonly unknown[])[],
): Promise<number> {
  if (rows.length === 0) return 0;
  const update = spec.update ?? spec.columns.filter((c) => !spec.conflict.includes(c));
  const chunkSize = Math.max(1, Math.floor(MAX_PARAMS / spec.columns.length));

  const onConflict =
    update.length === 0
      ? "do nothing"
      : `do update set ${update.map((c) => `${c} = excluded.${c}`).join(", ")}
         where (${update.map((c) => `t.${c}`).join(", ")}) is distinct from (${update.map((c) => `excluded.${c}`).join(", ")})`;

  let changed = 0;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const params: unknown[] = [];
    const values = chunk.map((row) => {
      if (row.length !== spec.columns.length) throw new Error(`upsert into ${spec.table}: row has ${row.length} values`);
      const ph = row.map((v) => {
        params.push(v);
        return `$${params.length}`;
      });
      return `(${ph.join(", ")})`;
    });
    const sql = `insert into public.${spec.table} as t (${spec.columns.join(", ")})
      values ${values.join(", ")}
      on conflict (${spec.conflict.join(", ")}) ${onConflict}
      returning 1 as changed`;
    changed += (await q.query(sql, params)).length;
  }
  return changed;
}
