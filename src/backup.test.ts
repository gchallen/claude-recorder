import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Database } from "bun:sqlite";

// Each test file gets its own data directory (set in beforeAll, since test files share a process).
const ROOT = mkdtempSync(join(tmpdir(), "claude-recorder-backup-"));

const SESSION = "aaaaaaaa-2222-3333-4444-555555555555";
const PROJECT = join(ROOT, "projects", "-Users-test-project");
const TRANSCRIPT = join(PROJECT, `${SESSION}.jsonl`);
const DEST = join(ROOT, "dest");

let backup: typeof import("./backup.js");
let ingestSession: typeof import("./ingest.js").ingestSession;
let storage: typeof import("./storage.js");
let config: typeof import("./recorder-config.js");
let db: Database;

function message(type: "user" | "assistant", uuid: string, content: unknown): string {
  return (
    JSON.stringify({
      type,
      uuid,
      sessionId: SESSION,
      timestamp: "2026-12-01T10:00:00.000Z",
      cwd: "/Users/test/project",
      version: "3.0.0",
      gitBranch: "main",
      message: { role: type, content },
    }) + "\n"
  );
}

const count = (database: Database, sql: string) => database.query<{ n: number }, []>(sql).get()!.n;
const segments = () => readdirSync(backup.backupSetDir(DEST)).filter((f) => f.endsWith(".sqlite.gz")).sort();

beforeAll(async () => {
  mkdirSync(PROJECT, { recursive: true });
  mkdirSync(DEST, { recursive: true });
  storage = await import("./storage.js");
  storage.closeDatabase();
  process.env.CLAUDE_RECORDER_DIR = join(ROOT, "data");
  ({ ingestSession } = await import("./ingest.js"));
  backup = await import("./backup.js");
  config = await import("./recorder-config.js");
  db = storage.getDatabase();

  // A message from before the recorder kept every line: no entries row behind it.
  db.run(
    `INSERT INTO sessions (id, slug, project_path, working_dir, start_time, message_count) VALUES ('old-session', 'old', '/p', '/w', '2026-01-01T00:00:00.000Z', 1)`
  );
  db.run(
    `INSERT INTO messages (uuid, session_id, timestamp, role, text_content) VALUES ('legacy-1', 'old-session', '2026-01-01T00:00:00.000Z', 'user', 'an old prompt')`
  );
  db.run(
    `INSERT INTO tool_calls (tool_id, message_uuid, session_id, name, input) VALUES ('toolu_legacy', 'legacy-1', 'old-session', 'Bash', '{}')`
  );

  writeFileSync(
    TRANSCRIPT,
    message("user", "u1", "list the files") +
      message("assistant", "a1", [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }]) +
      message("user", "u2", [{ type: "tool_result", tool_use_id: "toolu_1", content: "a.txt" }]) +
      JSON.stringify({ type: "custom-title", customTitle: "Backed Up", sessionId: SESSION }) + "\n"
  );
  mkdirSync(join(PROJECT, SESSION, "tool-results"), { recursive: true });
  writeFileSync(join(PROJECT, SESSION, "tool-results", "big.txt"), "version one");
  ingestSession(TRANSCRIPT, { live: true });
});

afterAll(() => {
  storage.closeDatabase();
  delete process.env.CLAUDE_RECORDER_DIR;
  rmSync(ROOT, { recursive: true, force: true });
});

describe("backup", () => {
  test("refuses a destination that is not there instead of creating it", async () => {
    const missing = join(ROOT, "not-mounted");
    await expect(backup.runBackup(missing)).rejects.toThrow(/not found/);
    expect(existsSync(missing)).toBe(false);
    expect(backup.readBackupState().lastError).toMatch(/not found/);
  });

  test("first run backs up everything", async () => {
    const result = await backup.runBackup(DEST);
    expect(segments()).toEqual([
      "entries-0000000001-0000000004.sqlite.gz",
      "legacy-0000000001-0000000004.sqlite.gz",
      "sessions.sqlite.gz",
      "sidecars-0000000001-0000000001.sqlite.gz",
    ]);
    expect(result.rows).toBe(4 + 1 + 1 + 2);
    expect(backup.readBackupState().lastError).toBeNull();
    expect(readdirSync(backup.backupSetDir(DEST)).some((f) => f.endsWith(".partial"))).toBe(false);
  });

  test("a run with nothing new writes no new segments", async () => {
    const before = segments();
    const result = await backup.runBackup(DEST);
    expect(segments()).toEqual(before);
    expect(result.rows).toBe(2); // the sessions table, rewritten every run
  });

  test("later runs add only what is new, including a rewritten sidecar file", async () => {
    appendFileSync(TRANSCRIPT, message("user", "u3", "one more prompt"));
    await Bun.sleep(5);
    writeFileSync(join(PROJECT, SESSION, "tool-results", "big.txt"), "version two, longer");
    ingestSession(TRANSCRIPT, { live: true });

    await backup.runBackup(DEST);
    const added = segments();
    expect(added).toContain("entries-0000000005-0000000005.sqlite.gz");
    expect(added.filter((f) => f.startsWith("sidecars-changed-"))).toHaveLength(1);
    expect(added.filter((f) => f.startsWith("legacy-"))).toHaveLength(1);
  });

  test("will not continue a backup set that belongs to another database", async () => {
    const other = join(ROOT, "other-dest");
    mkdirSync(backup.backupSetDir(other), { recursive: true });
    const manifest = JSON.parse(readFileSync(join(backup.backupSetDir(DEST), "manifest.json"), "utf-8"));
    writeFileSync(join(backup.backupSetDir(other), "manifest.json"), JSON.stringify({ ...manifest, dbId: "someone-else" }));
    await expect(backup.runBackup(other)).rejects.toThrow(/different database/);
  });

  test("restoring into an empty database reproduces the original", async () => {
    const setDir = backup.backupSetDir(DEST);
    // A second process with its own data directory, as a real restore would be.
    const restoredDir = join(ROOT, "restored");
    const script = join(ROOT, "restore.ts");
    writeFileSync(
      script,
      `import { restoreBackup } from ${JSON.stringify(join(import.meta.dir, "backup.ts"))};
       console.log(JSON.stringify(await restoreBackup(${JSON.stringify(setDir)})));`
    );
    const run = Bun.spawnSync(["bun", "run", script], { env: { ...process.env, CLAUDE_RECORDER_DIR: restoredDir } });
    expect(run.exitCode).toBe(0);

    const restored = new Database(join(restoredDir, "recorder.db"), { readonly: true });
    const same = (sql: string) => expect(restored.query(sql).all()).toEqual(db.query(sql).all());

    same(`SELECT byte_offset, line_hash, session_id, agent_id, type, uuid, timestamp, raw FROM entries ORDER BY byte_offset`);
    same(`SELECT uuid, session_id, role, text_content, parent_uuid, agent_id, git_branch FROM messages ORDER BY uuid`);
    same(`SELECT tool_id, message_uuid, name, input, output, is_error FROM tool_calls ORDER BY tool_id`);
    same(`SELECT rel_path, size, CAST(content AS TEXT) content FROM sidecar_files`);
    same(`SELECT id, slug, title, message_count FROM sessions ORDER BY id`);
    same(`SELECT rel_path, session_id, agent_id, byte_position FROM transcript_files`);
    expect(count(restored, `SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH 'prompt'`)).toBe(2);
    expect(restored.query(`SELECT CAST(content AS TEXT) c FROM sidecar_files`).get()).toEqual({ c: "version two, longer" });
    restored.close();
  });

  test("restore rejects a damaged segment", async () => {
    const setDir = backup.backupSetDir(DEST);
    const victim = join(setDir, "entries-0000000001-0000000004.sqlite.gz");
    const original = readFileSync(victim);
    writeFileSync(victim, Buffer.concat([original.subarray(0, original.length - 4), Buffer.from("oops")]));
    await expect(backup.restoreBackup(setDir)).rejects.toThrow(/damaged/);
    writeFileSync(victim, original);
  });
});

describe("backup schedule", () => {
  const hour = 3600_000;
  const now = Date.parse("2026-12-22T12:00:00Z");
  const ago = (hours: number) => new Date(now - hours * hour).toISOString();

  test("is due when there has never been a backup", () => {
    expect(backup.backupDue(24, now, {})).toBe(true);
  });

  test("is not due until the interval has passed", () => {
    expect(backup.backupDue(24, now, { lastSuccessAt: ago(23), lastAttemptAt: ago(23) })).toBe(false);
    expect(backup.backupDue(24, now, { lastSuccessAt: ago(25), lastAttemptAt: ago(25) })).toBe(true);
    expect(backup.backupDue(168, now, { lastSuccessAt: ago(25), lastAttemptAt: ago(25) })).toBe(false);
  });

  test("a failed attempt is retried after an hour, not immediately", () => {
    expect(backup.backupDue(24, now, { lastSuccessAt: ago(30), lastAttemptAt: ago(0.5) })).toBe(false);
    expect(backup.backupDue(24, now, { lastSuccessAt: ago(30), lastAttemptAt: ago(1.5) })).toBe(true);
  });

  test("reads the interval setting", () => {
    expect(config.parseInterval(undefined)).toBe(24);
    expect(config.parseInterval("daily")).toBe(24);
    expect(config.parseInterval("weekly")).toBe(168);
    expect(config.parseInterval(6)).toBe(6);
    expect(config.parseInterval("often")).toBeNull();
    expect(config.parseInterval(0)).toBeNull();
  });
});
