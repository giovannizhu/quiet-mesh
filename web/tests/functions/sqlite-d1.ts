import path from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { SqliteD1 as MigratedSqliteD1 } from "@server/docker/sqlite-d1";

/** In-memory Registry for BFF handler tests: the Docker deployment's D1 adapter with all migrations applied. */
export class SqliteD1 extends MigratedSqliteD1 {
  constructor() {
    super();
    this.applyMigrations(path.resolve("migrations"));
  }

  scalar(sql: string, ...values: unknown[]): number {
    const row = this.database.prepare(sql).get(
      ...values.map((value) => value as SQLInputValue),
    ) as Record<string, number>;
    return Number(Object.values(row)[0]);
  }
}
