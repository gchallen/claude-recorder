import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Database } from "bun:sqlite";

// Each test file gets its own data directory (set in beforeAll, since test files share a process).
const ROOT = mkdtempSync(join(tmpdir(), "claude-recorder-ingest-"));

const SESSION = "11111111-2222-3333-4444-555555555555";
const PROJECTS = join(ROOT, "projects");
const PROJECT = join(PROJECTS, "-Users-test-project");
const TRANSCRIPT = join(PROJECT, `${SESSION}.jsonl`);
const SESSION_DIR = join(PROJECT, SESSION);

let ingestSession: typeof import("./ingest.js").ingestSession;
let storage: typeof import("./storage.js");
let db: Database;

function line(type: string, fields: Record<string, unknown>): string {
  return JSON.stringify({ type, sessionId: SESSION, ...fields }) + "\n";
}

function message(
  type: "user" | "assistant",
  uuid: string,
  content: unknown,
  extras: Record<string, unknown> = {}
): string {
  return line(type, {
    uuid,
    parentUuid: "parent-of-" + uuid,
    timestamp: "2026-12-01T10:00:00.000Z",
    cwd: "/Users/test/project",
    version: "3.0.0",
    gitBranch: "main",
    isSidechain: false,
    message: {
      role: type,
      content,
      ...(type === "assistant"
        ? { model: "claude-fable-5-2", usage: { input_tokens: 5, output_tokens: 7 } }
        : {}),
    },
    ...extras,
  });
}

const toolUse = (id: string) => [{ type: "tool_use", id, name: "Bash", input: { command: "ls" } }];
const toolResult = (id: string, content: unknown, isError = false) => [
  { type: "tool_result", tool_use_id: id, content, is_error: isError },
];

function count(sql: string, ...params: string[]): number {
  return db.query<{ n: number }, string[]>(sql).get(...params)!.n;
}

beforeAll(async () => {
  mkdirSync(PROJECT, { recursive: true });
  storage = await import("./storage.js");
  storage.closeDatabase();
  process.env.CLAUDE_RECORDER_DIR = join(ROOT, "data");
  ({ ingestSession } = await import("./ingest.js"));
  db = storage.getDatabase();
});

afterAll(() => {
  storage.closeDatabase();
  delete process.env.CLAUDE_RECORDER_DIR;
  rmSync(ROOT, { recursive: true, force: true });
});

describe("ingestSession", () => {
  test("stores a tool output that arrives in a later read than its call", () => {
    writeFileSync(
      TRANSCRIPT,
      message("user", "u1", "list the files") + message("assistant", "a1", toolUse("toolu_1"))
    );
    ingestSession(TRANSCRIPT, { live: true });

    const before = db
      .query<{ output: string | null }, []>(`SELECT output FROM tool_calls WHERE tool_id = 'toolu_1'`)
      .get();
    expect(before?.output).toBeNull();

    appendFileSync(TRANSCRIPT, message("user", "u2", toolResult("toolu_1", "a.txt\nb.txt")));
    ingestSession(TRANSCRIPT, { live: true });

    const after = db
      .query<{ output: string | null; is_error: number | null }, []>(
        `SELECT output, is_error FROM tool_calls WHERE tool_id = 'toolu_1'`
      )
      .get();
    expect(after?.output).toBe("a.txt\nb.txt");
    expect(after?.is_error).toBe(0);
  });

  test("flattens block-array tool results and records errors", () => {
    appendFileSync(
      TRANSCRIPT,
      message("assistant", "a2", toolUse("toolu_2")) +
        message(
          "user",
          "u3",
          toolResult("toolu_2", [{ type: "text", text: "boom" }, { type: "image", source: {} }], true)
        )
    );
    ingestSession(TRANSCRIPT, { live: true });

    const row = db
      .query<{ output: string; is_error: number }, []>(
        `SELECT output, is_error FROM tool_calls WHERE tool_id = 'toolu_2'`
      )
      .get();
    expect(row?.output).toBe("boom\n[image]");
    expect(row?.is_error).toBe(1);
  });

  test("stores message fields beyond the text", () => {
    const row = db
      .query<
        { parent_uuid: string; is_sidechain: number; agent_id: string | null; git_branch: string; usage: string },
        []
      >(`SELECT parent_uuid, is_sidechain, agent_id, git_branch, usage FROM messages WHERE uuid = 'a1'`)
      .get()!;
    expect(row.parent_uuid).toBe("parent-of-a1");
    expect(row.is_sidechain).toBe(0);
    expect(row.agent_id).toBeNull();
    expect(row.git_branch).toBe("main");
    expect(JSON.parse(row.usage)).toEqual({ input_tokens: 5, output_tokens: 7 });
  });

  test("archives every line type verbatim, including malformed lines", () => {
    const system = line("system", { uuid: "s1", subtype: "turn_duration", durationMs: 12 });
    const apiRequest = line("api-request", { id: "req_1", params: { model: "claude-fable-5-2" } });
    appendFileSync(TRANSCRIPT, system + apiRequest + "{not json}\n");
    ingestSession(TRANSCRIPT, { live: true });

    const raw = db.query<{ raw: string }, []>(`SELECT raw FROM entries WHERE type = 'system'`).get();
    expect(raw?.raw + "\n").toBe(system);
    expect(count(`SELECT COUNT(*) n FROM entries WHERE type = 'api-request'`)).toBe(1);
    expect(count(`SELECT COUNT(*) n FROM entries WHERE type = 'malformed'`)).toBe(1);
    // Every line written so far is in the archive.
    expect(count(`SELECT COUNT(*) n FROM entries`)).toBe(8);
  });

  test("leaves a half-written line for the next read instead of losing it", () => {
    const whole = message("user", "u4", "a prompt that is still being written");
    const cut = Math.floor(whole.length / 2);

    appendFileSync(TRANSCRIPT, whole.slice(0, cut));
    ingestSession(TRANSCRIPT, { live: true });
    expect(count(`SELECT COUNT(*) n FROM messages WHERE uuid = 'u4'`)).toBe(0);
    expect(count(`SELECT COUNT(*) n FROM entries WHERE type = 'malformed'`)).toBe(1);

    appendFileSync(TRANSCRIPT, whole.slice(cut));
    ingestSession(TRANSCRIPT, { live: true });
    expect(count(`SELECT COUNT(*) n FROM messages WHERE uuid = 'u4'`)).toBe(1);
  });

  test("records subagent transcripts without mixing them into the main conversation", () => {
    mkdirSync(join(SESSION_DIR, "subagents"), { recursive: true });
    const agent = { agentId: "abc123", isSidechain: true };
    writeFileSync(
      join(SESSION_DIR, "subagents", "agent-abc123.jsonl"),
      message("user", "sub-u1", "do the subtask", agent) +
        message("assistant", "sub-a1", toolUse("toolu_sub"), agent) +
        message("user", "sub-u2", toolResult("toolu_sub", "sub output"), agent)
    );
    const mainBefore = storage.getSessionMessages(SESSION).length;
    const result = ingestSession(TRANSCRIPT, { live: true });

    expect(result.messages).toBe(3);
    expect(count(`SELECT COUNT(*) n FROM messages WHERE agent_id = 'abc123' AND is_sidechain = 1`)).toBe(3);
    expect(count(`SELECT COUNT(*) n FROM entries WHERE agent_id = 'abc123'`)).toBe(3);
    expect(
      db.query<{ output: string }, []>(`SELECT output FROM tool_calls WHERE tool_id = 'toolu_sub'`).get()?.output
    ).toBe("sub output");

    expect(storage.getSessionMessages(SESSION)).toHaveLength(mainBefore);
    expect(storage.getSession(SESSION)?.messageCount).toBe(mainBefore);
  });

  test("captures sidecar files and re-captures them when they change", () => {
    mkdirSync(join(SESSION_DIR, "tool-results"), { recursive: true });
    const big = join(SESSION_DIR, "tool-results", "toolu_big.txt");
    writeFileSync(big, "large output");
    writeFileSync(join(SESSION_DIR, "custom-title.json"), JSON.stringify({ customTitle: "My Title" }));
    writeFileSync(join(SESSION_DIR, "tool-results", "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));

    expect(ingestSession(TRANSCRIPT, { live: true }).sidecars).toBe(3);
    expect(ingestSession(TRANSCRIPT, { live: true }).sidecars).toBe(0);

    const stored = db
      .query<{ content: Uint8Array }, [string]>(`SELECT content FROM sidecar_files WHERE rel_path = ?`)
      .get(`-Users-test-project/${SESSION}/tool-results/toolu_big.txt`);
    expect(Buffer.from(stored!.content).toString()).toBe("large output");
    const png = db
      .query<{ content: Uint8Array }, []>(`SELECT content FROM sidecar_files WHERE rel_path LIKE '%shot.png'`)
      .get();
    expect([...png!.content]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);

    writeFileSync(big, "large output, now longer");
    expect(ingestSession(TRANSCRIPT, { live: true }).sidecars).toBe(1);
  });

  test("sets the session title, preferring one the user chose", () => {
    appendFileSync(TRANSCRIPT, line("ai-title", { aiTitle: "Generated" }));
    ingestSession(TRANSCRIPT, { live: true });
    const title = () =>
      db.query<{ title: string }, [string]>(`SELECT title FROM sessions WHERE id = ?`).get(SESSION)?.title;
    expect(title()).toBe("Generated");

    appendFileSync(TRANSCRIPT, line("custom-title", { customTitle: "Chosen" }) + line("ai-title", { aiTitle: "Newer" }));
    ingestSession(TRANSCRIPT, { live: true });
    expect(title()).toBe("Chosen");
  });

  test("a backup copy of the same session adds nothing new", () => {
    const backupProject = join(ROOT, "backup", "projects", "-Users-test-project");
    mkdirSync(backupProject, { recursive: true });
    const backup = join(backupProject, `${SESSION}.jsonl`);
    // An older, shorter copy: the first two lines only.
    writeFileSync(backup, message("user", "u1", "list the files") + message("assistant", "a1", toolUse("toolu_1")));

    const entriesBefore = count(`SELECT COUNT(*) n FROM entries`);
    const result = ingestSession(backup, { live: false });
    expect(result.entries).toBe(0);
    expect(count(`SELECT COUNT(*) n FROM entries`)).toBe(entriesBefore);
  });

  test("re-reads a live transcript that was rewritten shorter", () => {
    const entriesBefore = count(`SELECT COUNT(*) n FROM entries`);
    writeFileSync(TRANSCRIPT, message("user", "rewritten-1", "a different first line"));
    const result = ingestSession(TRANSCRIPT, { live: true });
    expect(result.entries).toBe(1);
    expect(count(`SELECT COUNT(*) n FROM entries`)).toBe(entriesBefore + 1);
  });

  test("upgrading fills in outputs and columns for rows stored by the old recorder", () => {
    const old = "99999999-2222-3333-4444-555555555555";
    const path = join(PROJECT, `${old}.jsonl`);
    const at = (uuid: string, content: unknown, type: "user" | "assistant") =>
      message(type, uuid, content).replaceAll(SESSION, old);
    writeFileSync(
      path,
      at("old-a1", toolUse("toolu_old"), "assistant") + at("old-u1", toolResult("toolu_old", "old output"), "user")
    );
    // What the previous version left behind: rows with no output and no new columns.
    db.run(
      `INSERT INTO messages (uuid, session_id, timestamp, role, text_content) VALUES ('old-a1', ?, '2026-12-01T10:00:00.000Z', 'assistant', '')`,
      [old]
    );
    db.run(
      `INSERT INTO tool_calls (tool_id, message_uuid, session_id, name, input) VALUES ('toolu_old', 'old-a1', ?, 'Bash', '{}')`,
      [old]
    );

    ingestSession(path, { live: true });

    expect(count(`SELECT COUNT(*) n FROM messages WHERE uuid = 'old-a1'`)).toBe(1);
    expect(count(`SELECT COUNT(*) n FROM tool_calls WHERE tool_id = 'toolu_old'`)).toBe(1);
    expect(
      db.query<{ output: string }, []>(`SELECT output FROM tool_calls WHERE tool_id = 'toolu_old'`).get()?.output
    ).toBe("old output");
    expect(
      db.query<{ git_branch: string }, []>(`SELECT git_branch FROM messages WHERE uuid = 'old-a1'`).get()?.git_branch
    ).toBe("main");
  });
});
