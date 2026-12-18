// D1-shaped adapter over node:sqlite, so the shared Registry code in server/pages runs
// unchanged in the Docker deployment (ADR-0003). It implements only the D1 surface the
// Registry uses: prepare/bind/first/all/run and transactional batch.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

function result(changes: number, results: unknown[] = []): D1Result {
  return {
    success: true,
    results,
    meta: { changes },
  } as unknown as D1Result;
}

class SqlitePrepared {
  constructor(
    private readonly database: DatabaseSync,
    private readonly sql: string,
    private readonly values: SQLInputValue[] = [],
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new SqlitePrepared(
      this.database,
      this.sql,
      values.map((value) => value as SQLInputValue),
    ) as unknown as D1PreparedStatement;
  }

  execute(): D1Result {
    const statement = this.database.prepare(this.sql);
    if (/^\s*(?:SELECT|WITH|PRAGMA)\b/iu.test(this.sql)) {
      return result(0, statement.all(...this.values));
    }
    const output = statement.run(...this.values);
    return result(Number(output.changes));
  }

  async run(): Promise<D1Result> {
    return this.execute();
  }

  async first<T>(): Promise<T | null> {
    return (this.database.prepare(this.sql).get(...this.values) as T | undefined) ?? null;
  }

  async all<T>(): Promise<D1Result<T>> {
    return result(0, this.database.prepare(this.sql).all(...this.values)) as D1Result<T>;
  }
}

export class SqliteD1 {
  readonly database: DatabaseSync;

  constructor(filename = ":memory:") {
    this.database = new DatabaseSync(filename);
    this.database.exec("PRAGMA busy_timeout = 5000");
    if (filename !== ":memory:") this.database.exec("PRAGMA journal_mode = WAL");
  }

  prepare(sql: string): D1PreparedStatement {
    return new SqlitePrepared(this.database, sql) as unknown as D1PreparedStatement;
  }

  async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const output = statements.map((statement) => (statement as unknown as SqlitePrepared).execute());
      this.database.exec("COMMIT");
      return output;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Applies `*.sql` files from `directory` in name order, once each, recording them in
   * the same `d1_migrations` table wrangler uses for D1.
   */
  applyMigrations(directory: string): string[] {
    this.database.exec(`CREATE TABLE IF NOT EXISTS d1_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE,
      applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
    )`);
    const applied = new Set(
      (this.database.prepare("SELECT name FROM d1_migrations").all() as Array<{ name: string }>)
        .map((row) => row.name),
    );
    const pending = readdirSync(directory)
      .filter((name) => name.endsWith(".sql") && !applied.has(name))
      .sort();
    for (const name of pending) {
      const sql = readFileSync(path.join(directory, name), "utf8");
      this.database.exec("BEGIN IMMEDIATE");
      try {
        this.database.exec(sql);
        this.database.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(name);
        this.database.exec("COMMIT");
      } catch (error) {
        this.database.exec("ROLLBACK");
        throw error;
      }
    }
    return pending;
  }

  close(): void {
    this.database.close();
  }
}
