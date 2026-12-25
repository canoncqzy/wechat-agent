import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface SessionRow {
  id: number;
  thread_id: string;
  created_at: string;
  closed_at: string | null;
  summary: string;
  summary_upto_seq: number;
}

export interface MessageRow {
  seq: number;
  session_id: number;
  thread_id: string;
  role: string;
  wx_message_id: string | null;
  sender_id: string | null;
  content: string;
  created_at: string;
}

export interface NewMessage {
  sessionId: number;
  threadId: string;
  role: 'user' | 'assistant' | 'tool';
  content: string;
  wxMessageId?: string | null;
  senderId?: string | null;
  createdAt?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  closed_at TEXT,
  summary TEXT NOT NULL DEFAULT '',
  summary_upto_seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  thread_id TEXT NOT NULL,
  role TEXT NOT NULL,
  wx_message_id TEXT,
  sender_id TEXT,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS processed (
  wx_message_id TEXT PRIMARY KEY,
  thread_id TEXT,
  processed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memories (
  owner_id TEXT PRIMARY KEY,
  content TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_sessions_thread ON sessions(thread_id, closed_at);
`;

export class Store {
  db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      this.db.exec(SCHEMA);
    } catch (e) {
      try {
        this.db.close();
      } catch {
        /* ignore */
      }
      throw e;
    }
  }

  getActiveSession(threadId: string): SessionRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE thread_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1')
      .get(threadId) as SessionRow | undefined;
    return row;
  }

  getSession(id: number): SessionRow | undefined {
    return this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
  }

  /** 关闭旧的 active 会话并开一个新会话。 */
  createSession(threadId: string): SessionRow {
    const now = new Date().toISOString();
    // 关旧 + 开新必须是原子的：中途失败不能留下「旧已关、新没建」的状态
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('UPDATE sessions SET closed_at = ? WHERE thread_id = ? AND closed_at IS NULL')
        .run(now, threadId);
      const res = this.db
        .prepare('INSERT INTO sessions (thread_id, created_at, summary, summary_upto_seq) VALUES (?, ?, ?, 0)')
        .run(threadId, now, '');
      this.db.exec('COMMIT');
      return this.getSession(Number(res.lastInsertRowid)) as SessionRow;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw e;
    }
  }

  addMessage(m: NewMessage): number {
    const res = this.db
      .prepare(
        'INSERT INTO messages (session_id, thread_id, role, wx_message_id, sender_id, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        m.sessionId,
        m.threadId,
        m.role,
        m.wxMessageId ?? null,
        m.senderId ?? null,
        m.content,
        m.createdAt ?? new Date().toISOString(),
      );
    return Number(res.lastInsertRowid);
  }

  /** 返回 seq > fromSeq 的消息，按 seq 升序。 */
  getMessages(sessionId: number, fromSeq: number = 0): MessageRow[] {
    return this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq ASC')
      .all(sessionId, fromSeq) as unknown as MessageRow[];
  }

  updateSummary(sessionId: number, summary: string, uptoSeq: number): void {
    this.db
      .prepare('UPDATE sessions SET summary = ?, summary_upto_seq = ? WHERE id = ?')
      .run(summary, uptoSeq, sessionId);
  }

  countMessages(sessionId: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?')
      .get(sessionId) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  lastSeq(sessionId: number): number {
    const row = this.db
      .prepare('SELECT MAX(seq) AS m FROM messages WHERE session_id = ?')
      .get(sessionId) as { m: number | null } | undefined;
    return Number(row?.m ?? 0);
  }

  isProcessed(wxMessageId: string): boolean {
    const row = this.db.prepare('SELECT 1 AS x FROM processed WHERE wx_message_id = ?').get(wxMessageId);
    return Boolean(row);
  }

  /** 原子占位：首次插入返回 true，已存在（重复事件/并发重放）返回 false。 */
  markProcessed(wxMessageId: string, threadId: string): boolean {
    const res = this.db
      .prepare('INSERT OR IGNORE INTO processed (wx_message_id, thread_id, processed_at) VALUES (?, ?, ?)')
      .run(wxMessageId, threadId, new Date().toISOString());
    return Number(res.changes) > 0;
  }

  /** 撤销占位（例如读取消息失败，允许事件重放时重试）。 */
  unmarkProcessed(wxMessageId: string): void {
    this.db.prepare('DELETE FROM processed WHERE wx_message_id = ?').run(wxMessageId);
  }

  getMemory(ownerId: string): string {
    const row = this.db.prepare('SELECT content FROM memories WHERE owner_id = ?').get(ownerId) as
      | { content: string }
      | undefined;
    return row?.content ?? '';
  }

  setMemory(ownerId: string, content: string): void {
    this.db
      .prepare(
        'INSERT INTO memories (owner_id, content, updated_at) VALUES (?, ?, ?) ON CONFLICT(owner_id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at',
      )
      .run(ownerId, content, new Date().toISOString());
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }
}

export function openStore(dbPath: string): Store {
  return new Store(dbPath);
}
