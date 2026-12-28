import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as storage from "./storage.js";
import {
  AttentionSampler,
  HEARTBEAT_MS,
  parseClaudeSessionFile,
  parseFrontmostApp,
  parseHidIdle,
  parseTmuxClients,
  readClaudeSessions,
  recordHookEvent,
  type ClaudeSessionFile,
  type HidSample,
  type TmuxClient,
} from "./attention.js";

let dir: string;

beforeAll(() => {
  storage.closeDatabase();
  dir = mkdtempSync(join(tmpdir(), "recorder-attention-"));
  process.env.CLAUDE_RECORDER_DIR = dir;
});

afterAll(() => {
  storage.closeDatabase();
  delete process.env.CLAUDE_RECORDER_DIR;
  rmSync(dir, { recursive: true, force: true });
});

const line = (fields: (string | number)[]) => fields.join("<|>");

describe("parsing", () => {
  test("tmux clients, with and without focus-events", () => {
    const output = [
      line(["/dev/ttys005", 70941, 1798037551, "attached,focused,UTF-8", 0, "recorder", "@16", 0, "%16", "/Users/x/recorder", "a <|> name"]),
      line(["/dev/ttys006", 70950, 1798037000, "attached,UTF-8", 1, "other", "@2", 3, "%2", "/tmp", "w"]),
      line(["/dev/ttys007", 70951, 1798037001, "attached,focused,UTF-8", 1, "third", "@3", 1, "%3", "/tmp", "w"]),
      "garbage",
      "",
    ].join("\n");
    const clients = parseTmuxClients(output, "/tmp/tmux-1/default");
    expect(clients.length).toBe(3);
    expect(clients[0]).toMatchObject({
      client: "/dev/ttys005",
      clientPid: 70941,
      activity: 1798037551,
      focused: null,
      tmuxSession: "recorder",
      windowId: "@16",
      windowIndex: 0,
      paneId: "%16",
      windowName: "a <|> name",
    });
    expect(clients[1].focused).toBe(false);
    expect(clients[2].focused).toBe(true);
  });

  test("Claude session file", () => {
    const parsed = parseClaudeSessionFile(
      JSON.stringify({ pid: 10829, sessionId: "abc", tmux: "research:@5.%5", status: "idle", statusUpdatedAt: 1797965178665, name: "N" })
    );
    expect(parsed).toEqual({
      pid: 10829,
      sessionId: "abc",
      paneId: "%5",
      status: "idle",
      statusSince: new Date(1797965178665).toISOString(),
      name: "N",
    });
    expect(parseClaudeSessionFile(JSON.stringify({ pid: 1, sessionId: "x" }))?.paneId).toBeNull();
    expect(parseClaudeSessionFile("{not json")).toBeNull();
    expect(parseClaudeSessionFile(JSON.stringify({ sessionId: "x" }))).toBeNull();
  });

  test("session files of dead processes are skipped", () => {
    const sessions = join(dir, "sessions");
    require("fs").mkdirSync(sessions);
    writeFileSync(join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: "live" }));
    writeFileSync(join(sessions, "999999.json"), JSON.stringify({ pid: 999999, sessionId: "dead" }));
    writeFileSync(join(sessions, `${process.pid}.abc.key`), "ignored");
    expect(readClaudeSessions([sessions]).map((s) => s.sessionId)).toEqual(["live"]);
  });

  test("idle time and frontmost app", () => {
    expect(parseHidIdle('    | |     "HIDIdleTime" = 64405607000\n')).toBeCloseTo(64.405607);
    expect(parseHidIdle("nothing")).toBeNull();
    expect(parseFrontmostApp('"iTerm2" ASN:0x0-0x35035: (in front) \n    bundleID=[ NULL ]')).toBe("iTerm2");
    expect(parseFrontmostApp('"LSDisplayName"="Google Chrome"')).toBe("Google Chrome");
    expect(parseFrontmostApp("")).toBeNull();
  });
});

describe("sampler", () => {
  const client = (over: Partial<TmuxClient> = {}): TmuxClient => ({
    socket: "/tmp/tmux-1/default",
    client: "/dev/ttys005",
    clientPid: 1,
    activity: 1000,
    focused: null,
    tmuxSession: "recorder",
    windowId: "@1",
    windowIndex: 0,
    windowName: "w",
    paneId: "%1",
    panePath: "/p",
    ...over,
  });
  const session = (over: Partial<ClaudeSessionFile> = {}): ClaudeSessionFile => ({
    pid: 10,
    sessionId: "sess-1",
    paneId: "%1",
    status: "busy",
    statusSince: null,
    name: "n",
    ...over,
  });

  test("writes rows only on change, heartbeat, detach and stop", () => {
    let clients: TmuxClient[] = [client()];
    let sessions: ClaudeSessionFile[] = [session(), session({ pid: 11, sessionId: "sess-2", paneId: "%2" })];
    let hid: HidSample = { idleSeconds: 500, frontmostApp: "iTerm2", screenLocked: false };
    const sampler = new AttentionSampler({ tmuxClients: () => clients, claudeSessions: () => sessions, hid: () => hid });
    const db = storage.getDatabase();
    const focus = () =>
      db.query<{ reason: string; pane_id: string; session_id: string | null; focused: number | null }, []>(
        `SELECT reason, pane_id, session_id, focused FROM attention_focus ORDER BY id`
      ).all();
    const presence = () =>
      db.query<{ reason: string; source: string; idle_seconds: number }, []>(
        `SELECT reason, source, idle_seconds FROM attention_presence ORDER BY id`
      ).all();
    const states = () =>
      db.query<{ reason: string; session_id: string; status: string | null }, []>(
        `SELECT reason, session_id, status FROM attention_session_state ORDER BY id`
      ).all();

    let now = 2_000_000_000;
    sampler.tick(now);
    expect(focus()).toEqual([{ reason: "start", pane_id: "%1", session_id: "sess-1", focused: null }]);
    expect(presence().map((r) => `${r.source}:${r.reason}`)).toEqual(["tmux:start", "hid:start"]);
    expect(states().map((r) => r.reason)).toEqual(["start", "start"]);

    // Nothing changed: no rows, at either cadence.
    for (let i = 0; i < 10; i++) sampler.tick((now += 2000));
    expect(focus().length).toBe(1);
    expect(presence().length).toBe(2);
    expect(states().length).toBe(2);

    // Switch to the other pane: recorded on the next tick, with that pane's Claude session.
    clients = [client({ windowId: "@2", paneId: "%2" })];
    sampler.tick((now += 2000));
    expect(focus()[1]).toEqual({ reason: "change", pane_id: "%2", session_id: "sess-2", focused: null });

    // A window retitle alone is not a change.
    clients = [client({ windowId: "@2", paneId: "%2", windowName: "new title" })];
    sampler.tick((now += 2000));
    expect(focus().length).toBe(2);

    // Typing in the client, input at the keyboard and a status change show at the next presence sample.
    clients = [client({ windowId: "@2", paneId: "%2", activity: 1500 })];
    hid = { idleSeconds: 1, frontmostApp: "iTerm2", screenLocked: false };
    sessions = [session(), session({ pid: 11, sessionId: "sess-2", paneId: "%2", status: "idle" })];
    sampler.tick((now += 10_000));
    expect(presence().slice(2).map((r) => `${r.source}:${r.reason}`)).toEqual(["tmux:input", "hid:input"]);
    expect(states()[2]).toEqual({ reason: "change", session_id: "sess-2", status: "idle" });

    // Screen locks with no input.
    hid = { idleSeconds: 11, frontmostApp: "loginwindow", screenLocked: true };
    sampler.tick((now += 10_000));
    expect(presence().at(-1)).toMatchObject({ source: "hid", reason: "change" });

    // Terminal focus (focus-events on) is part of the state.
    clients = [client({ windowId: "@2", paneId: "%2", activity: 1500, focused: false })];
    sampler.tick((now += 2000));
    expect(focus().at(-1)).toEqual({ reason: "change", pane_id: "%2", session_id: "sess-2", focused: 0 });

    // Heartbeat after a long quiet stretch.
    hid = { idleSeconds: 400, frontmostApp: "loginwindow", screenLocked: true };
    const before = { focus: focus().length, presence: presence().length };
    sampler.tick((now += HEARTBEAT_MS + 1000));
    expect(focus().at(-1)!.reason).toBe("heartbeat");
    expect(focus().length).toBe(before.focus + 1);
    expect(presence().slice(before.presence).map((r) => `${r.source}:${r.reason}`)).toEqual(["tmux:heartbeat", "hid:heartbeat"]);

    // A session exits, the client detaches.
    sessions = [session()];
    clients = [];
    sampler.tick((now += 10_000));
    expect(states().at(-1)).toEqual({ reason: "gone", session_id: "sess-2", status: null });
    expect(focus().at(-1)).toMatchObject({ reason: "detached", session_id: null });

    // Reattach, then the daemon stops.
    clients = [client()];
    sampler.tick((now += 2000));
    expect(focus().at(-1)).toMatchObject({ reason: "change", session_id: "sess-1" });
    sampler.stop((now += 500));
    expect(focus().at(-1)).toMatchObject({ reason: "stop", session_id: null });
  });

  test("hook events record the pane", () => {
    const saved = { tmux: process.env.TMUX, pane: process.env.TMUX_PANE };
    process.env.TMUX = "/tmp/tmux-1/default,123,4";
    process.env.TMUX_PANE = "%9";
    try {
      recordHookEvent("SessionStart", "sess-9", { source: "startup" });
    } finally {
      if (saved.tmux === undefined) delete process.env.TMUX;
      else process.env.TMUX = saved.tmux;
      if (saved.pane === undefined) delete process.env.TMUX_PANE;
      else process.env.TMUX_PANE = saved.pane;
    }
    const row = storage
      .getDatabase()
      .query(`SELECT event, session_id, tmux_socket, pane_id, detail FROM attention_hook_events`)
      .get();
    expect(row).toEqual({
      event: "SessionStart",
      session_id: "sess-9",
      tmux_socket: "/tmp/tmux-1/default",
      pane_id: "%9",
      detail: '{"source":"startup"}',
    });
  });
});
