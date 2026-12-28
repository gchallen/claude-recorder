import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { hostname } from "os";
import { join } from "path";
import { pipeline } from "stream/promises";
import { createGunzip, createGzip } from "zlib";
import type { Database } from "bun:sqlite";
import { parseLine } from "./parser.js";
import { dataDir, getDatabase, getDatabaseId, recordLines } from "./storage.js";
import type { ParsedLine } from "./types.js";
import { ATTENTION_TABLES, ensureAttentionSchema } from "./attention.js";

/**
 * Incremental backup of the recorder database.
 *
 * A backup set is a directory of segments plus `manifest.json`. Each segment
 * is a gzipped SQLite file holding only rows added since the previous run, so
 * a run costs what was recorded since the last one, and a segment is readable
 * without this tool (`gunzip`, then `sqlite3`).
 *
 * What is backed up:
 * - `entries` segments: transcript lines, the lossless record. `messages`
 *   and `tool_calls` are not copied for these; restore re-parses them.
 * - `sidecars` segments: sidecar file blobs, new or changed.
 * - `legacy` segments: messages and tool calls that have no transcript lines
 *   behind them (recorded before the recorder kept every line). Written once.
 * - `attention` segments: new rows of the attention tables, one per run.
 * - `sessions.sqlite.gz`: the small sessions table, rewritten every run.
 *
 * A segment is written to `<name>.partial`, renamed, read back to check its
 * hash, and only then listed in the manifest, so an interrupted run leaves
 * nothing that restore would trust.
 */

const MANIFEST = "manifest.json";
const SESSIONS_SEGMENT = "sessions.sqlite.gz";
const tmpDir = () => join(dataDir(), "tmp");
const runDir = () => join(dataDir(), "run");
const statePath = () => join(runDir(), "backup.json");
const lockPath = () => join(runDir(), "backup.lock");

// Segment size limits: small enough for sync clients and network mounts to handle comfortably.
const MAX_SEGMENT_ROWS = 50_000;
const MAX_SEGMENT_BYTES = 256 * 1024 * 1024;

type SegmentKind = "entries" | "sidecars" | "legacy" | "sessions" | "attention";

interface Segment {
  file: string;
  kind: SegmentKind;
  rows: number;
  bytes: number;
  sha256: string;
  createdAt: string;
}

interface Manifest {
  version: 1;
  dbId: string;
  host: string;
  createdAt: string;
  lastRunAt: string | null;
  cursors: {
    entryId: number;
    sidecarId: number;
    /** Sidecar files captured after this time were changed in place and are backed up again. */
    sidecarCapturedAt: string;
    legacyMessageId: number;
    legacyDone: boolean;
    /** Last backed-up id per attention table; absent in sets made before attention logging. */
    attention?: Record<string, number>;
  };
  segments: Segment[];
  sessions: Segment | null;
}

export interface BackupState {
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastError?: string | null;
  dir?: string;
}

export interface BackupResult {
  dir: string;
  segments: number;
  rows: number;
  bytes: number;
}

export function readBackupState(): BackupState {
  try {
    return JSON.parse(readFileSync(statePath(), "utf-8"));
  } catch {
    return {};
  }
}

function writeBackupState(update: BackupState): void {
  mkdirSync(runDir(), { recursive: true });
  writeFileSync(statePath(), JSON.stringify({ ...readBackupState(), ...update }, null, 2) + "\n");
}

/** Each machine gets its own subdirectory, so several can share one destination. */
export function backupSetDir(dir: string): string {
  return join(dir, hostname().replace(/\.local$/, ""));
}

function writeJsonAtomic(path: string, value: unknown): void {
  writeFileSync(path + ".partial", JSON.stringify(value, null, 2) + "\n");
  renameSync(path + ".partial", path);
}

async function sha256(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of createReadStream(path)) hasher.update(chunk);
  return hasher.digest("hex");
}

function acquireLock(): void {
  mkdirSync(runDir(), { recursive: true });
  if (existsSync(lockPath())) {
    const pid = parseInt(readFileSync(lockPath(), "utf-8").trim());
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {
      // stale lock
    }
    if (alive && pid !== process.pid) throw new Error(`A backup is already running (PID ${pid})`);
  }
  writeFileSync(lockPath(), process.pid.toString());
}

function releaseLock(): void {
  rmSync(lockPath(), { force: true });
}

/**
 * Build one segment: `fill` copies rows into the attached, empty database
 * `seg` and returns how many. Returns null when there was nothing to copy.
 */
async function writeSegment(
  db: Database,
  setDir: string,
  file: string,
  kind: SegmentKind,
  fill: () => number
): Promise<Segment | null> {
  mkdirSync(tmpDir(), { recursive: true });
  const tmp = join(tmpDir(), `segment-${process.pid}.sqlite`);
  rmSync(tmp, { force: true });

  let rows: number;
  db.run(`ATTACH DATABASE ? AS seg`, [tmp]);
  try {
    rows = fill();
  } finally {
    db.run(`DETACH DATABASE seg`);
  }

  try {
    if (rows === 0) return null;

    const dest = join(setDir, file);
    await pipeline(createReadStream(tmp), createGzip(), createWriteStream(dest + ".partial"));
    const written = await sha256(dest + ".partial");
    renameSync(dest + ".partial", dest);

    // Read it back from the destination: a network mount or sync folder can accept a write and still lose it.
    const stored = await sha256(dest);
    if (stored !== written) throw new Error(`${file} did not read back intact from ${setDir}`);

    return { file, kind, rows, bytes: statSync(dest).size, sha256: stored, createdAt: new Date().toISOString() };
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** The id that ends a segment starting after `fromId`, keeping it within the row and byte limits. */
function segmentEnd(db: Database, sql: string, fromId: number, maxId: number): number {
  let end = fromId;
  let rows = 0;
  let bytes = 0;
  for (const row of db.query<{ id: number; bytes: number }, [number, number]>(sql).iterate(fromId, maxId)) {
    if (rows > 0 && (rows >= MAX_SEGMENT_ROWS || bytes + row.bytes > MAX_SEGMENT_BYTES)) break;
    end = row.id;
    rows++;
    bytes += row.bytes;
  }
  return end;
}

const pad = (n: number) => n.toString().padStart(10, "0");

function loadManifest(setDir: string, dbId: string): Manifest {
  const path = join(setDir, MANIFEST);
  if (!existsSync(path)) {
    return {
      version: 1,
      dbId,
      host: hostname(),
      createdAt: new Date().toISOString(),
      lastRunAt: null,
      cursors: { entryId: 0, sidecarId: 0, sidecarCapturedAt: "", legacyMessageId: 0, legacyDone: false },
      segments: [],
      sessions: null,
    };
  }
  const manifest = JSON.parse(readFileSync(path, "utf-8")) as Manifest;
  if (manifest.dbId !== dbId) {
    throw new Error(
      `${setDir} holds a backup of a different database (${manifest.dbId}); point backup.dir somewhere else or move that set aside`
    );
  }
  return manifest;
}

/** Back up everything recorded since the last run into `dir`. */
export async function runBackup(dir: string, log: (message: string) => void = () => {}): Promise<BackupResult> {
  const startedAt = new Date().toISOString();
  writeBackupState({ lastAttemptAt: startedAt, dir });
  acquireLock();

  try {
    // The destination must already exist: creating it would hide an unmounted volume.
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      throw new Error(`Backup directory not found (is it mounted?): ${dir}`);
    }
    const setDir = backupSetDir(dir);
    mkdirSync(setDir, { recursive: true });

    const db = getDatabase();
    const manifest = loadManifest(setDir, getDatabaseId());
    const result: BackupResult = { dir: setDir, segments: 0, rows: 0, bytes: 0 };

    const commit = (segment: Segment | null) => {
      if (segment) {
        if (segment.kind === "sessions") manifest.sessions = segment;
        else manifest.segments.push(segment);
        result.segments++;
        result.rows += segment.rows;
        result.bytes += segment.bytes;
        log(`${segment.file}: ${segment.rows} row(s), ${(segment.bytes / 1048576).toFixed(1)} MB`);
      }
      // After every segment, so an interrupted run resumes where it stopped.
      writeJsonAtomic(join(setDir, MANIFEST), manifest);
    };

    // Rows up to these ids exist now; anything recorded during the run waits for the next one.
    const maxEntryId = db.query<{ id: number | null }, []>(`SELECT MAX(id) id FROM entries`).get()?.id ?? 0;
    const maxSidecarId = db.query<{ id: number | null }, []>(`SELECT MAX(id) id FROM sidecar_files`).get()?.id ?? 0;
    const maxMessageId = db.query<{ id: number | null }, []>(`SELECT MAX(id) id FROM messages`).get()?.id ?? 0;

    // Messages recorded before every line was kept have nothing in `entries` to rebuild them from.
    while (!manifest.cursors.legacyDone) {
      const from = manifest.cursors.legacyMessageId;
      if (from >= maxMessageId) {
        manifest.cursors.legacyDone = true;
        commit(null);
        break;
      }
      const to = Math.min(from + MAX_SEGMENT_ROWS * 4, maxMessageId);
      const segment = await writeSegment(db, setDir, `legacy-${pad(from + 1)}-${pad(to)}.sqlite.gz`, "legacy", () => {
        db.run(
          `CREATE TABLE seg.messages AS
             SELECT uuid, session_id, timestamp, role, text_content, thinking_content, model, cwd
             FROM messages m
             WHERE m.id > ? AND m.id <= ? AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.uuid = m.uuid)`,
          [from, to]
        );
        db.run(
          `CREATE TABLE seg.tool_calls AS
             SELECT tool_id, message_uuid, session_id, name, input, output, is_error
             FROM tool_calls WHERE message_uuid IN (SELECT uuid FROM seg.messages)`
        );
        return db.query<{ n: number }, []>(`SELECT COUNT(*) n FROM seg.messages`).get()!.n;
      });
      manifest.cursors.legacyMessageId = to;
      commit(segment);
    }

    while (manifest.cursors.entryId < maxEntryId) {
      const from = manifest.cursors.entryId;
      const to = segmentEnd(
        db,
        `SELECT id, LENGTH(raw) bytes FROM entries WHERE id > ? AND id <= ? ORDER BY id`,
        from,
        maxEntryId
      );
      const segment = await writeSegment(db, setDir, `entries-${pad(from + 1)}-${pad(to)}.sqlite.gz`, "entries", () => {
        db.run(
          `CREATE TABLE seg.entries AS
             SELECT f.rel_path, f.session_id AS file_session_id, f.agent_id AS file_agent_id, e.byte_offset, e.raw
             FROM entries e JOIN transcript_files f ON f.id = e.file_id
             WHERE e.id > ? AND e.id <= ? ORDER BY e.id`,
          [from, to]
        );
        return db.query<{ n: number }, []>(`SELECT COUNT(*) n FROM seg.entries`).get()!.n;
      });
      manifest.cursors.entryId = to;
      commit(segment);
    }

    const sidecarColumns = `rel_path, session_id, size, mtime_ms, content, captured_at`;
    const firstNewSidecar = manifest.cursors.sidecarId;
    while (manifest.cursors.sidecarId < maxSidecarId) {
      const from = manifest.cursors.sidecarId;
      const to = segmentEnd(
        db,
        `SELECT id, size bytes FROM sidecar_files WHERE id > ? AND id <= ? ORDER BY id`,
        from,
        maxSidecarId
      );
      const segment = await writeSegment(db, setDir, `sidecars-${pad(from + 1)}-${pad(to)}.sqlite.gz`, "sidecars", () => {
        db.run(
          `CREATE TABLE seg.sidecar_files AS SELECT ${sidecarColumns} FROM sidecar_files WHERE id > ? AND id <= ? ORDER BY id`,
          [from, to]
        );
        return db.query<{ n: number }, []>(`SELECT COUNT(*) n FROM seg.sidecar_files`).get()!.n;
      });
      manifest.cursors.sidecarId = to;
      commit(segment);
    }

    // Attention tables are small and append-only: one segment per run with each table's new rows.
    ensureAttentionSchema();
    const attentionCursors = { ...(manifest.cursors.attention ?? {}) };
    const attention = await writeSegment(
      db,
      setDir,
      `attention-${startedAt.replace(/[-:.]/g, "")}.sqlite.gz`,
      "attention",
      () => {
        let rows = 0;
        for (const [table, columns] of Object.entries(ATTENTION_TABLES)) {
          const from = attentionCursors[table] ?? 0;
          const to = db.query<{ id: number | null }, []>(`SELECT MAX(id) id FROM ${table}`).get()?.id ?? 0;
          db.run(`CREATE TABLE seg.${table} AS SELECT ${columns} FROM ${table} WHERE id > ? AND id <= ? ORDER BY id`, [from, to]);
          rows += db.query<{ n: number }, []>(`SELECT COUNT(*) n FROM seg.${table}`).get()!.n;
          attentionCursors[table] = Math.max(from, to);
        }
        return rows;
      }
    );
    manifest.cursors.attention = attentionCursors;
    commit(attention);

    // Files already backed up that have since been rewritten (same row, newer capture).
    const stamp = startedAt.replace(/[-:.]/g, "");
    const changed = await writeSegment(db, setDir, `sidecars-changed-${stamp}.sqlite.gz`, "sidecars", () => {
      db.run(
        `CREATE TABLE seg.sidecar_files AS SELECT ${sidecarColumns} FROM sidecar_files WHERE id <= ? AND captured_at > ? AND captured_at <= ?`,
        [firstNewSidecar, manifest.cursors.sidecarCapturedAt, startedAt]
      );
      return db.query<{ n: number }, []>(`SELECT COUNT(*) n FROM seg.sidecar_files`).get()!.n;
    });
    manifest.cursors.sidecarCapturedAt = startedAt;
    commit(changed);

    const sessions = await writeSegment(db, setDir, SESSIONS_SEGMENT, "sessions", () => {
      db.run(`CREATE TABLE seg.sessions AS SELECT * FROM sessions`);
      return db.query<{ n: number }, []>(`SELECT COUNT(*) n FROM seg.sessions`).get()!.n;
    });
    manifest.lastRunAt = startedAt;
    commit(sessions);

    writeBackupState({ lastSuccessAt: new Date().toISOString(), lastError: null, dir });
    return result;
  } catch (err) {
    writeBackupState({ lastError: String(err instanceof Error ? err.message : err) });
    throw err;
  } finally {
    releaseLock();
  }
}

/** Whether a scheduled backup should start now. A failed attempt is retried after an hour, not every poll. */
export function backupDue(intervalHours: number, now = Date.now(), state = readBackupState()): boolean {
  const hour = 3600_000;
  const lastAttempt = state.lastAttemptAt ? Date.parse(state.lastAttemptAt) : 0;
  const lastSuccess = state.lastSuccessAt ? Date.parse(state.lastSuccessAt) : 0;
  if (now - lastSuccess < intervalHours * hour) return false;
  return now - lastAttempt >= Math.min(hour, intervalHours * hour);
}

export interface RestoreResult {
  segments: number;
  entries: number;
  messages: number;
  sidecars: number;
  legacyMessages: number;
  sessions: number;
  attention: number;
}

/**
 * Load a backup set (the per-machine directory holding manifest.json) into
 * the current database. Meant for an empty database, but only ever adds, so
 * running it twice or over existing data is harmless.
 */
export async function restoreBackup(setDir: string, log: (message: string) => void = () => {}): Promise<RestoreResult> {
  const manifestPath = join(setDir, MANIFEST);
  if (!existsSync(manifestPath)) throw new Error(`No ${MANIFEST} in ${setDir}`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Manifest;

  const db = getDatabase();
  mkdirSync(tmpDir(), { recursive: true });
  const tmp = join(tmpDir(), `restore-${process.pid}.sqlite`);
  const result: RestoreResult = { segments: 0, entries: 0, messages: 0, sidecars: 0, legacyMessages: 0, sessions: 0, attention: 0 };

  const withSegment = async (segment: Segment, apply: () => void) => {
    const source = join(setDir, segment.file);
    if ((await sha256(source)) !== segment.sha256) throw new Error(`${segment.file} is damaged (hash mismatch)`);
    rmSync(tmp, { force: true });
    await pipeline(createReadStream(source), createGunzip(), createWriteStream(tmp));
    db.run(`ATTACH DATABASE ? AS seg`, [tmp]);
    try {
      apply();
    } finally {
      db.run(`DETACH DATABASE seg`);
      rmSync(tmp, { force: true });
    }
    result.segments++;
    log(`${segment.file}: restored`);
  };

  // Sessions first: titles parsed from entries are applied to existing session rows.
  if (manifest.sessions) {
    await withSegment(manifest.sessions, () => {
      const columns = db
        .query<{ name: string }, []>(`SELECT name FROM pragma_table_info('sessions', 'seg')`)
        .all()
        .map((c) => c.name)
        .join(", ");
      result.sessions += db.run(`INSERT OR IGNORE INTO sessions (${columns}) SELECT ${columns} FROM seg.sessions`).changes;
    });
  }

  for (const segment of manifest.segments) {
    await withSegment(segment, () => {
      if (segment.kind === "legacy") {
        result.legacyMessages += db.run(
          `INSERT OR IGNORE INTO messages (uuid, session_id, timestamp, role, text_content, thinking_content, model, cwd)
             SELECT uuid, session_id, timestamp, role, text_content, thinking_content, model, cwd FROM seg.messages`
        ).changes;
        db.run(
          `INSERT OR IGNORE INTO tool_calls (tool_id, message_uuid, session_id, name, input, output, is_error)
             SELECT tool_id, message_uuid, session_id, name, input, output, is_error FROM seg.tool_calls`
        );
      } else if (segment.kind === "sidecars") {
        result.sidecars += db.run(
          `INSERT INTO sidecar_files (rel_path, session_id, size, mtime_ms, content, captured_at)
             SELECT rel_path, session_id, size, mtime_ms, content, captured_at FROM seg.sidecar_files WHERE true
             ON CONFLICT(rel_path) DO UPDATE SET
               size = excluded.size, mtime_ms = excluded.mtime_ms, content = excluded.content, captured_at = excluded.captured_at
             WHERE excluded.captured_at > sidecar_files.captured_at`
        ).changes;
      } else if (segment.kind === "attention") {
        ensureAttentionSchema();
        for (const [table, columns] of Object.entries(ATTENTION_TABLES)) {
          const present = db.query(`SELECT 1 FROM seg.sqlite_master WHERE type = 'table' AND name = ?`).get(table);
          if (!present) continue;
          result.attention += db.run(`INSERT OR IGNORE INTO ${table} (${columns}) SELECT ${columns} FROM seg.${table}`).changes;
        }
      } else if (segment.kind === "entries") {
        // Replay the lines through the normal path, which rebuilds messages, tool calls and titles.
        type Row = { rel_path: string; file_session_id: string; file_agent_id: string | null; byte_offset: number; raw: string };
        let batch: ParsedLine[] = [];
        let current: Row | null = null;
        let position = 0;
        const flush = () => {
          if (!current || batch.length === 0) return;
          const stored = recordLines(
            { relPath: current.rel_path, sessionId: current.file_session_id, agentId: current.file_agent_id },
            batch,
            position,
            { keepFurthest: true }
          );
          result.entries += stored.entries;
          result.messages += stored.messages;
          batch = [];
        };
        const rows = db.query<Row, []>(
          `SELECT rel_path, file_session_id, file_agent_id, byte_offset, raw FROM seg.entries ORDER BY rowid`
        );
        for (const row of rows.all()) {
          if (!current || current.rel_path !== row.rel_path || batch.length >= 5000) {
            flush();
            current = row;
          }
          batch.push(parseLine(row.raw, row.byte_offset));
          position = row.byte_offset + Buffer.byteLength(row.raw, "utf-8") + 1;
        }
        flush();
      }
    });
  }

  db.run(
    `UPDATE sessions SET message_count = (SELECT COUNT(*) FROM messages WHERE messages.session_id = sessions.id AND messages.agent_id IS NULL)`
  );
  return result;
}
