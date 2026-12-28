import { Database } from "bun:sqlite";
import { homedir } from "os";
import { join } from "path";
import { mkdirSync, existsSync } from "fs";
import type { ParsedLine, ParsedMessage, Session } from "./types.js";

// CLAUDE_RECORDER_DIR relocates the data directory (tests, trial runs on a copy).
export function dataDir(): string {
  return process.env.CLAUDE_RECORDER_DIR || join(homedir(), ".claude-recorder");
}

let db: Database | null = null;

export function getDatabase(): Database {
  if (db) return db;

  // Ensure data directory exists
  const dir = dataDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  db = new Database(join(dir, "recorder.db"));

  // Enable WAL mode for better concurrency (allows reads while writing)
  db.exec("PRAGMA journal_mode = WAL");
  // Wait for a lock rather than fail: a backfill and the daemon may write at the same time
  db.exec("PRAGMA busy_timeout = 30000");

  initializeSchema(db);
  return db;
}

/** Close the connection; the next getDatabase() reopens it (and re-reads CLAUDE_RECORDER_DIR). */
export function closeDatabase(): void {
  db?.close();
  db = null;
}

function initializeSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL,
      project_path TEXT NOT NULL,
      working_dir TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT,
      message_count INTEGER DEFAULT 0,
      version TEXT,
      transcript_path TEXT
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid TEXT UNIQUE NOT NULL,
      session_id TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      role TEXT NOT NULL,
      text_content TEXT NOT NULL,
      thinking_content TEXT,
      model TEXT,
      cwd TEXT,
      FOREIGN KEY (session_id) REFERENCES sessions(id)
    );

    CREATE TABLE IF NOT EXISTS tool_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tool_id TEXT NOT NULL,
      message_uuid TEXT NOT NULL,
      session_id TEXT NOT NULL,
      name TEXT NOT NULL,
      input TEXT NOT NULL,
      output TEXT,
      FOREIGN KEY (message_uuid) REFERENCES messages(uuid),
      FOREIGN KEY (session_id) REFERENCES sessions(id)
    );

    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
    CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_session ON tool_calls(session_id);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_name ON tool_calls(name);

    -- Full-text search for messages
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      text_content,
      content='messages',
      content_rowid='id'
    );

    -- Triggers to keep FTS in sync
    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, text_content) VALUES (new.id, new.text_content);
    END;

    CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text_content) VALUES('delete', old.id, old.text_content);
    END;

    CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text_content) VALUES('delete', old.id, old.text_content);
      INSERT INTO messages_fts(rowid, text_content) VALUES (new.id, new.text_content);
    END;

    -- Track file positions for incremental parsing
    CREATE TABLE IF NOT EXISTS file_positions (
      transcript_path TEXT PRIMARY KEY,
      byte_position INTEGER NOT NULL,
      last_updated TEXT NOT NULL
    );
  `);

  ensureToolCallsUnique(db);
  ensureCaptureSchema(db);
}

function addColumnIfMissing(db: Database, table: string, column: string, type: string): void {
  const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
  if (!columns.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

/**
 * Schema for capturing everything in a transcript, not only user/assistant text:
 *
 * - `entries` holds every transcript line verbatim (all line types, main and
 *   subagent files). It is the lossless record; `messages` and `tool_calls`
 *   are views parsed from it and can be rebuilt.
 * - `transcript_files` tracks each transcript by its path relative to the
 *   projects root, so a copy restored from a backup lands on the same row
 *   as the original, and carries the read position.
 * - `sidecar_files` holds the files Claude Code writes next to a transcript
 *   (tool-results/, custom-title.json, subagents/*.meta.json, ...).
 */
function ensureCaptureSchema(db: Database): void {
  addColumnIfMissing(db, "messages", "parent_uuid", "TEXT");
  addColumnIfMissing(db, "messages", "is_sidechain", "INTEGER");
  addColumnIfMissing(db, "messages", "agent_id", "TEXT");
  addColumnIfMissing(db, "messages", "git_branch", "TEXT");
  addColumnIfMissing(db, "messages", "usage", "TEXT");
  addColumnIfMissing(db, "tool_calls", "is_error", "INTEGER");
  addColumnIfMissing(db, "sessions", "title", "TEXT");

  db.exec(`
    CREATE TABLE IF NOT EXISTS transcript_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rel_path TEXT UNIQUE NOT NULL,
      session_id TEXT NOT NULL,
      agent_id TEXT,
      byte_position INTEGER NOT NULL DEFAULT 0,
      last_updated TEXT
    );

    CREATE TABLE IF NOT EXISTS entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id INTEGER NOT NULL,
      byte_offset INTEGER NOT NULL,
      line_hash TEXT NOT NULL,
      session_id TEXT NOT NULL,
      agent_id TEXT,
      type TEXT NOT NULL,
      uuid TEXT,
      timestamp TEXT,
      raw TEXT NOT NULL,
      FOREIGN KEY (file_id) REFERENCES transcript_files(id)
    );

    -- The hash keeps a rewritten file from being mistaken for an already-read one.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_unique ON entries(file_id, byte_offset, line_hash);
    CREATE INDEX IF NOT EXISTS idx_entries_session_type ON entries(session_id, type);
    CREATE INDEX IF NOT EXISTS idx_entries_uuid ON entries(uuid) WHERE uuid IS NOT NULL;

    CREATE TABLE IF NOT EXISTS sidecar_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rel_path TEXT UNIQUE NOT NULL,
      session_id TEXT NOT NULL,
      size INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      content BLOB NOT NULL,
      captured_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sidecar_files_session ON sidecar_files(session_id);

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_agent ON messages(agent_id) WHERE agent_id IS NOT NULL;

    -- Only re-index when the text changes; filling in the new columns must not churn FTS.
    DROP TRIGGER IF EXISTS messages_au;
    CREATE TRIGGER messages_au AFTER UPDATE OF text_content ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text_content) VALUES('delete', old.id, old.text_content);
      INSERT INTO messages_fts(rowid, text_content) VALUES (new.id, new.text_content);
    END;
  `);
}

/**
 * One-time migration: tool_calls had no uniqueness, so re-reading a transcript
 * (e.g. after a path change) inserted duplicates despite INSERT OR IGNORE.
 * De-duplicate once, then add the unique index that makes the ignore effective.
 */
function ensureToolCallsUnique(db: Database): void {
  const existing = db
    .query<{ name: string }, [string]>(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?`
    )
    .get("idx_tool_calls_unique");
  if (existing) return;

  const removed = db.run(
    `DELETE FROM tool_calls WHERE id NOT IN (SELECT MIN(id) FROM tool_calls GROUP BY tool_id, message_uuid)`
  ).changes;
  if (removed > 0) {
    console.error(`[storage] Removed ${removed} duplicate tool_calls row(s) before adding unique index`);
  }
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_tool_calls_unique ON tool_calls(tool_id, message_uuid)`
  );
}

export function upsertSession(
  sessionId: string,
  slug: string,
  projectPath: string,
  workingDir: string,
  startTime: Date,
  version: string,
  transcriptPath: string
): void {
  const db = getDatabase();
  db.run(
    `
    INSERT INTO sessions (id, slug, project_path, working_dir, start_time, version, transcript_path)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      slug = excluded.slug,
      project_path = excluded.project_path,
      working_dir = excluded.working_dir,
      version = excluded.version,
      transcript_path = excluded.transcript_path
  `,
    [
      sessionId,
      slug,
      projectPath,
      workingDir,
      startTime.toISOString(),
      version,
      transcriptPath,
    ]
  );
}

export function endSession(sessionId: string, endTime: Date): void {
  const db = getDatabase();
  db.run(
    `UPDATE sessions SET end_time = ? WHERE id = ?`,
    [endTime.toISOString(), sessionId]
  );
}

/** Insert a message and its tool calls; an existing row only has its missing columns filled in. */
function writeMessage(db: Database, message: ParsedMessage): void {
  db.run(
    `
    INSERT INTO messages (uuid, session_id, timestamp, role, text_content, thinking_content, model, cwd,
                          parent_uuid, is_sidechain, agent_id, git_branch, usage)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(uuid) DO UPDATE SET
      parent_uuid = COALESCE(messages.parent_uuid, excluded.parent_uuid),
      is_sidechain = COALESCE(messages.is_sidechain, excluded.is_sidechain),
      agent_id = COALESCE(messages.agent_id, excluded.agent_id),
      git_branch = COALESCE(messages.git_branch, excluded.git_branch),
      usage = COALESCE(messages.usage, excluded.usage)
    WHERE messages.session_id = excluded.session_id
  `,
    [
      message.uuid,
      message.sessionId,
      message.timestamp.toISOString(),
      message.role,
      message.textContent,
      message.thinkingContent,
      message.model,
      message.cwd ?? null,
      message.parentUuid ?? null,
      message.isSidechain === undefined ? null : message.isSidechain ? 1 : 0,
      message.agentId ?? null,
      message.gitBranch ?? null,
      message.usage ?? null,
    ]
  );

  for (const tool of message.toolCalls) {
    db.run(
      `
      INSERT OR IGNORE INTO tool_calls (tool_id, message_uuid, session_id, name, input, output, is_error)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
      [
        tool.id,
        message.uuid,
        message.sessionId,
        tool.name,
        tool.input,
        tool.output,
        tool.isError === undefined || tool.isError === null ? null : tool.isError ? 1 : 0,
      ]
    );
    if (tool.output !== null) {
      writeToolResult(db, tool.id, tool.output, tool.isError === true);
    }
  }
}

/** A result arrives after its call was stored, so it is an update, never part of the insert. */
function writeToolResult(db: Database, toolUseId: string, output: string, isError: boolean): void {
  db.run(`UPDATE tool_calls SET output = ?, is_error = ? WHERE tool_id = ? AND output IS NULL`, [
    output,
    isError ? 1 : 0,
    toolUseId,
  ]);
}

/** message_count is the main conversation only; subagent messages are counted separately. */
function refreshMessageCount(db: Database, sessionId: string): void {
  db.run(
    `UPDATE sessions SET message_count = (SELECT COUNT(*) FROM messages WHERE session_id = ? AND agent_id IS NULL) WHERE id = ?`,
    [sessionId, sessionId]
  );
}

export function insertMessage(message: ParsedMessage): void {
  const db = getDatabase();
  writeMessage(db, message);
  refreshMessageCount(db, message.sessionId);
}

/**
 * A random id created with the database. A backup set records it, so a backup
 * is never continued from a different database (whose row ids would not line up).
 */
export function getDatabaseId(): string {
  const db = getDatabase();
  db.run(`INSERT OR IGNORE INTO meta (key, value) VALUES ('db_id', ?)`, [crypto.randomUUID()]);
  return db.query<{ value: string }, []>(`SELECT value FROM meta WHERE key = 'db_id'`).get()!.value;
}

export interface TranscriptFileRef {
  /** Path relative to the projects root, e.g. `<project>/<session>.jsonl`. */
  relPath: string;
  sessionId: string;
  agentId: string | null;
}

export function getTranscriptPosition(relPath: string): number {
  const row = getDatabase()
    .query<{ byte_position: number }, [string]>(
      `SELECT byte_position FROM transcript_files WHERE rel_path = ?`
    )
    .get(relPath);
  return row?.byte_position ?? 0;
}

/**
 * Store a batch of lines read from one transcript file and advance its read
 * position, in one transaction: either the lines are stored and the position
 * moves, or neither happens.
 */
export function recordLines(
  file: TranscriptFileRef,
  lines: ParsedLine[],
  newPosition: number,
  // Restoring a backup replays lines in batches; the position must never move backwards there.
  options: { keepFurthest?: boolean } = {}
): { entries: number; messages: number } {
  const db = getDatabase();
  let entries = 0;
  let messages = 0;

  db.transaction(() => {
    db.run(
      `INSERT OR IGNORE INTO transcript_files (rel_path, session_id, agent_id) VALUES (?, ?, ?)`,
      [file.relPath, file.sessionId, file.agentId]
    );
    const fileId = db
      .query<{ id: number }, [string]>(`SELECT id FROM transcript_files WHERE rel_path = ?`)
      .get(file.relPath)!.id;

    const insertEntry = db.prepare(
      `INSERT OR IGNORE INTO entries (file_id, byte_offset, line_hash, session_id, agent_id, type, uuid, timestamp, raw)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const touchedSessions = new Set<string>();

    for (const line of lines) {
      const sessionId = line.sessionId ?? file.sessionId;
      entries += insertEntry.run(
        fileId,
        line.offset,
        Bun.hash(line.raw).toString(16),
        sessionId,
        line.agentId ?? file.agentId,
        line.type,
        line.uuid,
        line.timestamp,
        line.raw
      ).changes;

      if (line.message) {
        // Subagent lines carry agentId themselves; fall back to the file's.
        if (!line.message.agentId && file.agentId) line.message.agentId = file.agentId;
        writeMessage(db, line.message);
        touchedSessions.add(line.message.sessionId);
        messages++;
      }
      for (const result of line.toolResults) {
        writeToolResult(db, result.toolUseId, result.output, result.isError);
      }
      if (line.title) {
        // A title the user set wins over a generated one.
        if (line.title.kind === "custom") {
          db.run(`UPDATE sessions SET title = ? WHERE id = ?`, [line.title.title, sessionId]);
        } else {
          db.run(
            `UPDATE sessions SET title = ? WHERE id = ? AND id NOT IN
               (SELECT session_id FROM entries WHERE session_id = ? AND type = 'custom-title')`,
            [line.title.title, sessionId, sessionId]
          );
        }
      }
    }

    for (const sessionId of touchedSessions) refreshMessageCount(db, sessionId);

    const positionSql = options.keepFurthest ? "MAX(byte_position, ?)" : "?";
    db.run(`UPDATE transcript_files SET byte_position = ${positionSql}, last_updated = ? WHERE id = ?`, [
      newPosition,
      new Date().toISOString(),
      fileId,
    ]);
  })();

  return { entries, messages };
}

export function getSidecarStamp(relPath: string): { size: number; mtimeMs: number } | null {
  const row = getDatabase()
    .query<{ size: number; mtime_ms: number }, [string]>(
      `SELECT size, mtime_ms FROM sidecar_files WHERE rel_path = ?`
    )
    .get(relPath);
  return row ? { size: row.size, mtimeMs: row.mtime_ms } : null;
}

export function upsertSidecarFile(
  relPath: string,
  sessionId: string,
  size: number,
  mtimeMs: number,
  content: Buffer
): void {
  getDatabase().run(
    `
    INSERT INTO sidecar_files (rel_path, session_id, size, mtime_ms, content, captured_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(rel_path) DO UPDATE SET
      size = excluded.size,
      mtime_ms = excluded.mtime_ms,
      content = excluded.content,
      captured_at = excluded.captured_at
  `,
    [relPath, sessionId, size, mtimeMs, content, new Date().toISOString()]
  );
}

export function listSessions(limit = 20): Session[] {
  const db = getDatabase();
  const rows = db
    .query<
      {
        id: string;
        slug: string;
        project_path: string;
        working_dir: string;
        start_time: string;
        end_time: string | null;
        message_count: number;
        version: string;
      },
      [number]
    >(
      `
    SELECT id, slug, project_path, working_dir, start_time, end_time, message_count, version
    FROM sessions
    ORDER BY start_time DESC
    LIMIT ?
  `
    )
    .all(limit);

  return rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    projectPath: row.project_path,
    workingDir: row.working_dir,
    startTime: new Date(row.start_time),
    endTime: row.end_time ? new Date(row.end_time) : null,
    messageCount: row.message_count,
    version: row.version,
  }));
}

export function listRecentlyActiveSessions(limit = 10): Session[] {
  const db = getDatabase();
  const rows = db
    .query<
      {
        id: string;
        slug: string;
        project_path: string;
        working_dir: string;
        start_time: string;
        end_time: string | null;
        message_count: number;
        version: string;
        last_activity: string;
      },
      [number]
    >(
      `
    SELECT
      s.id, s.slug, s.project_path, s.working_dir, s.start_time, s.end_time,
      s.message_count, s.version,
      MAX(m.timestamp) as last_activity
    FROM sessions s
    LEFT JOIN messages m ON s.id = m.session_id
    GROUP BY s.id
    ORDER BY last_activity DESC
    LIMIT ?
  `
    )
    .all(limit);

  return rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    projectPath: row.project_path,
    workingDir: row.working_dir,
    startTime: new Date(row.start_time),
    endTime: row.end_time ? new Date(row.end_time) : null,
    messageCount: row.message_count,
    version: row.version,
    lastActivity: row.last_activity ? new Date(row.last_activity) : undefined,
  }));
}

export function getSession(sessionId: string): Session | null {
  const db = getDatabase();
  const row = db
    .query<
      {
        id: string;
        slug: string;
        project_path: string;
        working_dir: string;
        start_time: string;
        end_time: string | null;
        message_count: number;
        version: string;
      },
      [string]
    >(`SELECT * FROM sessions WHERE id = ?`)
    .get(sessionId);

  if (!row) return null;

  return {
    id: row.id,
    slug: row.slug,
    projectPath: row.project_path,
    workingDir: row.working_dir,
    startTime: new Date(row.start_time),
    endTime: row.end_time ? new Date(row.end_time) : null,
    messageCount: row.message_count,
    version: row.version,
  };
}

export function findSessionByPrefix(prefix: string): Session | null {
  const db = getDatabase();
  const rows = db
    .query<
      {
        id: string;
        slug: string;
        project_path: string;
        working_dir: string;
        start_time: string;
        end_time: string | null;
        message_count: number;
        version: string;
      },
      [string]
    >(`SELECT * FROM sessions WHERE id LIKE ? || '%'`)
    .all(prefix);

  if (rows.length !== 1) return null;

  const row = rows[0];
  return {
    id: row.id,
    slug: row.slug,
    projectPath: row.project_path,
    workingDir: row.working_dir,
    startTime: new Date(row.start_time),
    endTime: row.end_time ? new Date(row.end_time) : null,
    messageCount: row.message_count,
    version: row.version,
  };
}

export function getSessionMessages(sessionId: string): ParsedMessage[] {
  const db = getDatabase();
  const messages = db
    .query<
      {
        uuid: string;
        session_id: string;
        timestamp: string;
        role: string;
        text_content: string;
        thinking_content: string | null;
        model: string | null;
        cwd: string;
      },
      [string]
    >(
      `
    SELECT uuid, session_id, timestamp, role, text_content, thinking_content, model, cwd
    FROM messages
    WHERE session_id = ? AND agent_id IS NULL
    ORDER BY timestamp ASC
  `
    )
    .all(sessionId);

  const allToolCalls = db
    .query<
      {
        message_uuid: string;
        tool_id: string;
        name: string;
        input: string;
        output: string | null;
      },
      [string]
    >(
      `SELECT message_uuid, tool_id, name, input, output FROM tool_calls WHERE session_id = ? ORDER BY id`
    )
    .all(sessionId);

  const toolCallsByMessage = new Map<
    string,
    Array<{ id: string; name: string; input: string; output: string | null }>
  >();
  for (const tc of allToolCalls) {
    let list = toolCallsByMessage.get(tc.message_uuid);
    if (!list) {
      list = [];
      toolCallsByMessage.set(tc.message_uuid, list);
    }
    list.push({
      id: tc.tool_id,
      name: tc.name,
      input: tc.input,
      output: tc.output,
    });
  }

  return messages.map((msg) => ({
    uuid: msg.uuid,
    sessionId: msg.session_id,
    timestamp: new Date(msg.timestamp),
    role: msg.role as "user" | "assistant",
    textContent: msg.text_content,
    thinkingContent: msg.thinking_content,
    toolCalls: toolCallsByMessage.get(msg.uuid) ?? [],
    model: msg.model,
    cwd: msg.cwd,
  }));
}

export function searchMessages(
  query: string,
  limit = 50
): Array<{ sessionId: string; message: ParsedMessage; snippet: string }> {
  const db = getDatabase();
  const results = db
    .query<
      {
        uuid: string;
        session_id: string;
        timestamp: string;
        role: string;
        text_content: string;
        thinking_content: string | null;
        model: string | null;
        cwd: string;
        snippet: string;
      },
      [string, number]
    >(
      `
    SELECT m.uuid, m.session_id, m.timestamp, m.role, m.text_content, m.thinking_content, m.model, m.cwd,
           snippet(messages_fts, 0, '>>>', '<<<', '...', 64) as snippet
    FROM messages_fts
    JOIN messages m ON messages_fts.rowid = m.id
    WHERE messages_fts MATCH ?
    ORDER BY rank
    LIMIT ?
  `
    )
    .all(query, limit);

  return results.map((r) => ({
    sessionId: r.session_id,
    message: {
      uuid: r.uuid,
      sessionId: r.session_id,
      timestamp: new Date(r.timestamp),
      role: r.role as "user" | "assistant",
      textContent: r.text_content,
      thinkingContent: r.thinking_content,
      toolCalls: [],
      model: r.model,
      cwd: r.cwd,
    },
    snippet: r.snippet,
  }));
}

export function getStats(): {
  totalSessions: number;
  totalMessages: number;
  totalToolCalls: number;
  toolUsage: Array<{ name: string; count: number }>;
} {
  const db = getDatabase();

  const sessionCount = db
    .query<{ count: number }, []>(`SELECT COUNT(*) as count FROM sessions`)
    .get();
  const messageCount = db
    .query<{ count: number }, []>(`SELECT COUNT(*) as count FROM messages`)
    .get();
  const toolCallCount = db
    .query<{ count: number }, []>(`SELECT COUNT(*) as count FROM tool_calls`)
    .get();
  const toolUsage = db
    .query<{ name: string; count: number }, []>(
      `SELECT name, COUNT(*) as count FROM tool_calls GROUP BY name ORDER BY count DESC LIMIT 20`
    )
    .all();

  return {
    totalSessions: sessionCount?.count ?? 0,
    totalMessages: messageCount?.count ?? 0,
    totalToolCalls: toolCallCount?.count ?? 0,
    toolUsage,
  };
}
