import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ensure } from '../contracts.ts';
import type { Actor, Input } from '../contracts.ts';

export type Collection =
  'projects' | 'dossiers' | 'reviews' | 'grids' | 'workCompletions' |
  'studies' | 'studyCandidates' | 'offers' | 'milestones' | 'costEntries' | 'commissioning';

export type AuditEvent = {
  sequence: number;
  projectId: string;
  kind: string;
  actor: string;
  role: string;
  at: string;
  reference: string;
  facts: Record<string, unknown>;
};

export type CommandResponse = { status: number; value: unknown; replayed?: boolean };
type Command = {
  actor: Actor;
  key: string;
  path: string;
  input: Input;
  status: number;
  clock: () => number;
};

function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return '[' + value.map(canonical).join(',') + ']';
  }
  if (value !== null && typeof value === 'object') {
    const entry = value as Record<string, unknown>;
    return '{' + Object.keys(entry).sort().map(key =>
      JSON.stringify(key) + ':' + canonical(entry[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export class DeskDatabase {
  private readonly sql: DatabaseSync;

  constructor(file: string) {
    this.sql = new DatabaseSync(file);
    this.sql.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    try {
      this.write(() => this.initialize());
    } catch (error) {
      this.sql.close();
      throw error;
    }
  }

  private initialize() {
    const version = Number(this.sql.prepare('PRAGMA user_version').get()?.user_version);
    ensure(version === 0 || version === 1, 500, 'DATABASE_VERSION', '数据库使用了当前服务无法识别的版本');
    if (version === 1) {
      return;
    }
    this.sql.exec(`
      CREATE TABLE documents(
        seq INTEGER PRIMARY KEY,
        collection TEXT NOT NULL,
        id TEXT NOT NULL,
        scope TEXT NOT NULL,
        payload TEXT NOT NULL CHECK(json_valid(payload)),
        UNIQUE(collection, id)
      ) STRICT;
      CREATE INDEX documents_scope ON documents(collection, scope, seq);
      CREATE TABLE audit(
        sequence INTEGER PRIMARY KEY,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL,
        role TEXT NOT NULL,
        at TEXT NOT NULL,
        reference TEXT NOT NULL,
        facts TEXT NOT NULL CHECK(json_valid(facts))
      ) STRICT;
      CREATE INDEX audit_project ON audit(project_id, sequence);
      CREATE TABLE commands(
        actor TEXT NOT NULL,
        key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        status INTEGER NOT NULL,
        response TEXT NOT NULL CHECK(json_valid(response)),
        executed_at TEXT NOT NULL,
        PRIMARY KEY(actor, key)
      ) STRICT;
      PRAGMA user_version=1;
    `);
  }

  close() {
    this.sql.close();
  }

  private transaction<T>(begin: string, action: () => T): T {
    this.sql.exec(begin);
    try {
      const value = action();
      this.sql.exec('COMMIT');
      return value;
    } catch (error) {
      this.sql.exec('ROLLBACK');
      throw error;
    }
  }

  write<T>(action: () => T): T {
    return this.transaction('BEGIN IMMEDIATE', action);
  }

  read<T>(action: () => T): T {
    return this.transaction('BEGIN', action);
  }

  get<T>(collection: Collection, id: string): T | undefined {
    const row = this.sql.prepare('SELECT payload FROM documents WHERE collection=? AND id=?').get(collection, id);
    return row ? JSON.parse(String(row.payload)) as T : undefined;
  }

  must<T>(collection: Collection, id: string, label: string): T {
    const value = this.get<T>(collection, id);
    ensure(value !== undefined, 404, 'NOT_FOUND', `未找到${label}`, { id });
    return value;
  }

  all<T>(collection: Collection, scope?: string): T[] {
    const query = scope === undefined
      ? this.sql.prepare('SELECT payload FROM documents WHERE collection=? ORDER BY seq').all(collection)
      : this.sql.prepare('SELECT payload FROM documents WHERE collection=? AND scope=? ORDER BY seq').all(collection, scope);
    return query.map(row => JSON.parse(String(row.payload)) as T);
  }

  insert<T>(collection: Collection, id: string, scope: string, value: T): T {
    this.sql.prepare('INSERT INTO documents(collection,id,scope,payload) VALUES(?,?,?,?)')
      .run(collection, id, scope, JSON.stringify(value));
    return value;
  }

  replace<T>(collection: Collection, id: string, value: T): T {
    const result = this.sql.prepare('UPDATE documents SET payload=? WHERE collection=? AND id=?')
      .run(JSON.stringify(value), collection, id);
    ensure(result.changes === 1, 500, 'MISSING_DOCUMENT', '修改的业务记录不存在');
    return value;
  }

  command(request: Command, action: (now: number) => unknown): CommandResponse {
    const { actor, key, path, input, status, clock } = request;
    const digest = createHash('sha256').update(canonical({
      path, input, role: actor.role, organization: actor.organization ?? null,
    })).digest('hex');
    return this.write(() => {
      const row = this.sql.prepare('SELECT request_hash,status,response FROM commands WHERE actor=? AND key=?')
        .get(actor.id, key);
      if (row) {
        ensure(row.request_hash === digest, 409, 'KEY_REUSED', '此操作键已用于不同的请求');
        return { status: Number(row.status), value: JSON.parse(String(row.response)), replayed: true };
      }
      const now = clock();
      const value = action(now);
      this.sql.prepare('INSERT INTO commands VALUES(?,?,?,?,?,?)')
        .run(actor.id, key, digest, status, JSON.stringify(value), new Date(now).toISOString());
      return { status, value };
    });
  }

  audit(projectId: string, kind: string, actor: Pick<Actor, 'id' | 'role'> | { id: 'desk'; role: 'system' },
    now: number, reference: string, facts: Record<string, unknown> = {}) {
    this.sql.prepare('INSERT INTO audit(project_id,kind,actor,role,at,reference,facts) VALUES(?,?,?,?,?,?,?)')
      .run(projectId, kind, actor.id, actor.role, new Date(now).toISOString(), reference, JSON.stringify(facts));
  }

  history(projectId: string): AuditEvent[] {
    return this.sql.prepare('SELECT * FROM audit WHERE project_id=? ORDER BY sequence').all(projectId)
      .map(row => ({
        sequence: Number(row.sequence),
        projectId: String(row.project_id),
        kind: String(row.kind),
        actor: String(row.actor),
        role: String(row.role),
        at: String(row.at),
        reference: String(row.reference),
        facts: JSON.parse(String(row.facts)),
      }));
  }
}

export function identifier(prefix: string) {
  return `${prefix}-${randomUUID()}`;
}
