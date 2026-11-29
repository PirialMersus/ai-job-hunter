import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { resolve } from 'node:path';
import type {
  D1DatabaseLike,
  D1PreparedStatementLike
} from '../../src/worker/d1Repository.js';

function normalizeBindValues(values: unknown[]): SQLInputValue[] {
  return values.map((value) => {
    if (value === undefined || value === null) {
      return null;
    }
    if (typeof value === 'boolean') {
      return value ? 1 : 0;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
      return value;
    }
    return String(value);
  });
}

class InMemoryD1PreparedStatement implements D1PreparedStatementLike {
  private readonly db: DatabaseSync;
  private readonly query: string;
  private boundValues: SQLInputValue[] = [];

  constructor(db: DatabaseSync, query: string) {
    this.db = db;
    this.query = query;
  }

  bind(...values: unknown[]): D1PreparedStatementLike {
    this.boundValues = normalizeBindValues(values);
    return this;
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const statement = this.db.prepare(this.query);
    const row = statement.get(...this.boundValues) as T | undefined;
    return row ?? null;
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
    const statement = this.db.prepare(this.query);
    const rows = statement.all(...this.boundValues) as T[];
    return { results: rows };
  }

  async run(): Promise<{ success: boolean; meta?: { changes?: number } }> {
    const statement = this.db.prepare(this.query);
    const result = statement.run(...this.boundValues);
    return {
      success: true,
      meta: { changes: Number(result.changes) }
    };
  }
}

export class InMemoryD1Database implements D1DatabaseLike {
  readonly rawDatabase: DatabaseSync;

  constructor() {
    this.rawDatabase = new DatabaseSync(':memory:');
    const migrationsDir = resolve(process.cwd(), 'migrations');
    const sqlFiles = readdirSync(migrationsDir)
      .filter((file) => file.endsWith('.sql'))
      .sort();
    for (const file of sqlFiles) {
      const sql = readFileSync(resolve(migrationsDir, file), 'utf8');
      this.rawDatabase.exec(sql);
    }
  }

  prepare(query: string): D1PreparedStatementLike {
    return new InMemoryD1PreparedStatement(this.rawDatabase, query);
  }
}
