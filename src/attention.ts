import { spawnSync } from "child_process";
import { existsSync, readdirSync, readFileSync } from "fs";
import { homedir, hostname, userInfo } from "os";
import { dirname, join } from "path";
import { getDatabase } from "./storage.js";

/**
 * Attention logging: which Claude session is in front of the user, and whether
 * the user is there. Metadata only, never screen or message content.
 *
 * The daemon samples and writes a row only when something changed, plus a
 * heartbeat, so the tables stay small and every row is append-only:
 *
 * - `attention_focus`: per tmux client, the session/window/pane it shows and
 *   the Claude session running in that pane. A state holds from its row until
 *   the client's next row; a gap longer than the heartbeat means the daemon
 *   was not running.
 * - `attention_presence`: when input was last seen, from the machine's own
 *   keyboard and mouse (`hid`) and from each tmux client (`tmux`, which also
 *   covers a client attached over SSH), with the frontmost app and lock state.
 * - `attention_session_state`: each Claude session's own status (busy, idle,
 *   waiting, ...) as Claude Code reports it in `<config dir>/sessions/<pid>.json`.
 * - `attention_hook_events`: SessionStart/SessionEnd with the tmux pane the
 *   session runs in.
 */

export const TMUX_INTERVAL_MS = 2000;
export const PRESENCE_INTERVAL_MS = 10_000;
export const HEARTBEAT_MS = 5 * 60_000;

const SEP = "<|>";
const CLIENT_FORMAT = [
  "#{client_tty}",
  "#{client_pid}",
  "#{client_activity}",
  "#{client_flags}",
  "#{focus-events}",
  "#{session_name}",
  "#{window_id}",
  "#{window_index}",
  "#{pane_id}",
  "#{pane_current_path}",
  "#{window_name}",
].join(SEP);

export function host(): string {
  return hostname().replace(/\.local$/, "");
}

export interface TmuxClient {
  socket: string;
  client: string;
  clientPid: number | null;
  /** Epoch seconds of the client's last input. */
  activity: number | null;
  /** Whether the terminal showing this client has focus; null when tmux's focus-events option is off (every client then reports focused). */
  focused: boolean | null;
  tmuxSession: string;
  windowId: string;
  windowIndex: number | null;
  windowName: string;
  paneId: string;
  panePath: string;
}

export function parseTmuxClients(output: string, socket: string): TmuxClient[] {
  const clients: TmuxClient[] = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const f = line.split(SEP);
    if (f.length < 11) continue;
    const num = (s: string) => (/^\d+$/.test(s) ? parseInt(s) : null);
    const focusEvents = f[4] === "1" || f[4] === "on";
    clients.push({
      socket,
      client: f[0],
      clientPid: num(f[1]),
      activity: num(f[2]),
      focused: focusEvents ? f[3].split(",").includes("focused") : null,
      tmuxSession: f[5],
      windowId: f[6],
      windowIndex: num(f[7]),
      paneId: f[8],
      panePath: f[9],
      windowName: f.slice(10).join(SEP),
    });
  }
  return clients;
}

export interface ClaudeSessionFile {
  pid: number;
  sessionId: string;
  paneId: string | null;
  status: string | null;
  statusSince: string | null;
  name: string | null;
}

/** One `<config dir>/sessions/<pid>.json`, which Claude Code keeps for each running session. The format is not documented, so nothing in it is assumed. */
export function parseClaudeSessionFile(text: string): ClaudeSessionFile | null {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data.pid !== "number" || typeof data.sessionId !== "string") return null;
  // "tmux": "<session>:@<window>.%<pane>"
  const pane = typeof data.tmux === "string" ? data.tmux.match(/\.(%\d+)$/)?.[1] ?? null : null;
  return {
    pid: data.pid,
    sessionId: data.sessionId,
    paneId: pane,
    status: typeof data.status === "string" ? data.status : null,
    statusSince: typeof data.statusUpdatedAt === "number" ? new Date(data.statusUpdatedAt).toISOString() : null,
    name: typeof data.name === "string" ? data.name : null,
  };
}

/** Where running sessions describe themselves: this config dir, and sibling `~/.claude*` dirs for other accounts. */
export function claudeSessionDirs(): string[] {
  const dirs = new Set<string>();
  if (process.env.CLAUDE_CONFIG_DIR) dirs.add(join(process.env.CLAUDE_CONFIG_DIR, "sessions"));
  try {
    for (const name of readdirSync(homedir())) {
      if (name === ".claude" || name.startsWith(".claude-")) dirs.add(join(homedir(), name, "sessions"));
    }
  } catch {
    // No readable home directory: nothing to add.
  }
  return [...dirs].filter((d) => existsSync(d));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readClaudeSessions(dirs = claudeSessionDirs()): ClaudeSessionFile[] {
  const sessions: ClaudeSessionFile[] = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^\d+\.json$/.test(name)) continue;
      try {
        const session = parseClaudeSessionFile(readFileSync(join(dir, name), "utf-8"));
        // A crashed session leaves its file behind.
        if (session && isAlive(session.pid)) sessions.push(session);
      } catch {
        // Removed between listing and reading.
      }
    }
  }
  return sessions;
}

function run(command: string, args: string[]): string | null {
  try {
    const result = spawnSync(command, args, { encoding: "utf-8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
    return result.status === 0 ? result.stdout : null;
  } catch {
    return null;
  }
}

let tmuxBinary: string | null | undefined;
function findTmux(): string | null {
  if (tmuxBinary !== undefined) return tmuxBinary;
  const dirs = [...(process.env.PATH ?? "").split(":"), "/opt/homebrew/bin", "/opt/local/bin", "/usr/local/bin", "/usr/bin"];
  tmuxBinary = dirs.filter(Boolean).map((d) => join(d, "tmux")).find((p) => existsSync(p)) ?? null;
  return tmuxBinary;
}

/** Every tmux server socket of this user: the one the daemon was started under and those in the default directory. */
function tmuxSockets(): string[] {
  const sockets = new Set<string>();
  const dirs = new Set<string>();
  if (process.env.TMUX) dirs.add(dirname(process.env.TMUX.split(",")[0]));
  const uid = userInfo().uid;
  for (const base of [process.env.TMUX_TMPDIR, "/private/tmp", "/tmp"]) {
    if (base) dirs.add(join(base, `tmux-${uid}`));
  }
  for (const dir of dirs) {
    try {
      for (const name of readdirSync(dir)) sockets.add(join(dir, name));
    } catch {
      // No tmux server has run from here.
    }
  }
  // /tmp is a symlink to /private/tmp on macOS; keep one of each socket name.
  const seen = new Set<string>();
  return [...sockets].filter((s) => {
    const key = s.replace(/^\/private\/tmp\//, "/tmp/");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function sampleTmuxClients(): TmuxClient[] {
  const tmux = findTmux();
  if (!tmux) return [];
  const clients: TmuxClient[] = [];
  for (const socket of tmuxSockets()) {
    const output = run(tmux, ["-S", socket, "list-clients", "-F", CLIENT_FORMAT]);
    if (output) clients.push(...parseTmuxClients(output, socket));
  }
  return clients;
}

export interface HidSample {
  idleSeconds: number | null;
  frontmostApp: string | null;
  screenLocked: boolean | null;
}

export function parseHidIdle(ioregOutput: string): number | null {
  const match = ioregOutput.match(/"HIDIdleTime"\s*=\s*(\d+)/);
  return match ? Number(match[1]) / 1e9 : null;
}

/** `lsappinfo info` output: either `"LSDisplayName"="iTerm2"` or a block starting `"iTerm2" ASN:...`. */
export function parseFrontmostApp(output: string): string | null {
  return output.match(/"(?:LSDisplayName|name)"\s*=\s*"([^"]*)"/)?.[1] ?? output.match(/^\s*"([^"]+)"\s+ASN/m)?.[1] ?? null;
}

/** This machine's own keyboard, mouse and screen (macOS). It says nothing about a user who is connected from another machine. */
export function sampleHid(): HidSample {
  if (process.platform !== "darwin") return { idleSeconds: null, frontmostApp: null, screenLocked: null };

  const idle = run("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-d", "4"]);
  const asn = run("/usr/bin/lsappinfo", ["front"])?.trim();
  const front = asn ? run("/usr/bin/lsappinfo", ["info", "-only", "name", asn]) : null;
  const root = run("/usr/sbin/ioreg", ["-n", "Root", "-d", "1", "-a"]);
  return {
    idleSeconds: idle ? parseHidIdle(idle) : null,
    frontmostApp: front ? parseFrontmostApp(front) : null,
    // The key is only present while the screen is locked.
    screenLocked: root ? /CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(root) : null,
  };
}

export function ensureAttentionSchema(): void {
  getDatabase().exec(`
    CREATE TABLE IF NOT EXISTS attention_focus (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      host TEXT NOT NULL,
      reason TEXT NOT NULL,          -- start | change | heartbeat | detached | stop
      client TEXT NOT NULL,          -- the tmux client's tty
      client_pid INTEGER,
      tmux_socket TEXT,
      tmux_session TEXT,
      window_id TEXT,
      window_index INTEGER,
      window_name TEXT,
      pane_id TEXT,
      pane_path TEXT,
      session_id TEXT,               -- the Claude session running in that pane, if any
      focused INTEGER                -- terminal focus; NULL when tmux focus-events is off
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_attention_focus_unique ON attention_focus(timestamp, host, client);
    CREATE INDEX IF NOT EXISTS idx_attention_focus_session ON attention_focus(session_id, timestamp);

    CREATE TABLE IF NOT EXISTS attention_presence (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      host TEXT NOT NULL,
      reason TEXT NOT NULL,          -- start | input | change | heartbeat
      source TEXT NOT NULL,          -- hid (this machine's keyboard and mouse) | tmux (one client)
      client TEXT NOT NULL DEFAULT '',
      last_input_at TEXT,
      idle_seconds REAL,
      frontmost_app TEXT,            -- hid only
      screen_locked INTEGER          -- hid only
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_attention_presence_unique ON attention_presence(timestamp, host, source, client);

    CREATE TABLE IF NOT EXISTS attention_session_state (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      host TEXT NOT NULL,
      reason TEXT NOT NULL,          -- start | change | gone
      session_id TEXT NOT NULL,
      pid INTEGER NOT NULL,
      pane_id TEXT,
      status TEXT,
      status_since TEXT,
      name TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_attention_session_state_unique ON attention_session_state(timestamp, host, session_id, pid);
    CREATE INDEX IF NOT EXISTS idx_attention_session_state_session ON attention_session_state(session_id, timestamp);

    CREATE TABLE IF NOT EXISTS attention_hook_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      host TEXT NOT NULL,
      event TEXT NOT NULL,
      session_id TEXT NOT NULL,
      tmux_socket TEXT,
      pane_id TEXT,
      detail TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_attention_hook_events_unique ON attention_hook_events(timestamp, host, event, session_id);
  `);
}

/** Tables and their columns (without id), for backup and restore. */
export const ATTENTION_TABLES: Record<string, string> = {
  attention_focus:
    "timestamp, host, reason, client, client_pid, tmux_socket, tmux_session, window_id, window_index, window_name, pane_id, pane_path, session_id, focused",
  attention_presence: "timestamp, host, reason, source, client, last_input_at, idle_seconds, frontmost_app, screen_locked",
  attention_session_state: "timestamp, host, reason, session_id, pid, pane_id, status, status_since, name",
  attention_hook_events: "timestamp, host, event, session_id, tmux_socket, pane_id, detail",
};

/** Called from a Claude Code hook, inside the session's own tmux pane. */
export function recordHookEvent(event: string, sessionId: string, detail?: Record<string, unknown>): void {
  ensureAttentionSchema();
  getDatabase().run(
    `INSERT OR IGNORE INTO attention_hook_events (timestamp, host, event, session_id, tmux_socket, pane_id, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      new Date().toISOString(),
      host(),
      event,
      sessionId,
      process.env.TMUX?.split(",")[0] ?? null,
      process.env.TMUX_PANE ?? null,
      detail ? JSON.stringify(detail) : null,
    ]
  );
}

export interface AttentionSources {
  tmuxClients: () => TmuxClient[];
  claudeSessions: () => ClaudeSessionFile[];
  hid: () => HidSample;
}

const liveSources: AttentionSources = { tmuxClients: sampleTmuxClients, claudeSessions: readClaudeSessions, hid: sampleHid };

const bool = (value: boolean | null) => (value === null ? null : value ? 1 : 0);

export class AttentionSampler {
  private focus = new Map<string, { key: string; at: number; client: TmuxClient }>();
  private tmuxInput = new Map<string, { activity: number | null; at: number }>();
  private hid: { key: string; at: number; sampledAt: number } | null = null;
  private sessions = new Map<string, { key: string; session: ClaudeSessionFile }>();
  private paneSessions = new Map<string, string>();
  private lastPresenceAt = 0;
  private started = false;

  constructor(private sources: AttentionSources = liveSources) {
    ensureAttentionSchema();
  }

  /** Call every TMUX_INTERVAL_MS. Focus is sampled each time, presence and session states every PRESENCE_INTERVAL_MS. */
  tick(now = Date.now()): void {
    const first = !this.started;
    this.started = true;
    const presenceDue = first || now - this.lastPresenceAt >= PRESENCE_INTERVAL_MS;
    const db = getDatabase();
    const clients = this.sources.tmuxClients();

    db.transaction(() => {
      // Session states first: a focus row names the Claude session in its pane.
      if (presenceDue) this.sampleSessions(now, first);
      this.sampleFocus(clients, now, first);
      if (presenceDue) {
        this.samplePresence(clients, now, first);
        this.lastPresenceAt = now;
      }
    })();
  }

  /** Mark the end of observation, so the last states are not read as lasting until the next start. */
  stop(now = Date.now()): void {
    const db = getDatabase();
    const timestamp = new Date(now).toISOString();
    db.transaction(() => {
      for (const { client } of this.focus.values()) this.writeFocus(timestamp, "stop", client);
    })();
    this.focus.clear();
  }

  private sampleSessions(now: number, first: boolean): void {
    const db = getDatabase();
    const timestamp = new Date(now).toISOString();
    const insert = db.prepare(
      `INSERT OR IGNORE INTO attention_session_state (timestamp, host, reason, session_id, pid, pane_id, status, status_since, name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const seen = new Set<string>();
    this.paneSessions.clear();

    for (const session of this.sources.claudeSessions()) {
      const id = `${session.pid}:${session.sessionId}`;
      seen.add(id);
      if (session.paneId) this.paneSessions.set(session.paneId, session.sessionId);
      const key = [session.paneId, session.status, session.statusSince, session.name].join("|");
      if (this.sessions.get(id)?.key === key) continue;
      const reason = first || !this.sessions.has(id) ? "start" : "change";
      this.sessions.set(id, { key, session });
      insert.run(timestamp, host(), reason, session.sessionId, session.pid, session.paneId, session.status, session.statusSince, session.name);
    }

    for (const [id, { session }] of this.sessions) {
      if (seen.has(id)) continue;
      this.sessions.delete(id);
      insert.run(timestamp, host(), "gone", session.sessionId, session.pid, session.paneId, null, null, session.name);
    }
  }

  private writeFocus(timestamp: string, reason: string, c: TmuxClient): void {
    getDatabase().run(
      `INSERT OR IGNORE INTO attention_focus
         (timestamp, host, reason, client, client_pid, tmux_socket, tmux_session, window_id, window_index, window_name, pane_id, pane_path, session_id, focused)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        timestamp,
        host(),
        reason,
        c.client,
        c.clientPid,
        c.socket,
        c.tmuxSession,
        c.windowId,
        c.windowIndex,
        c.windowName,
        c.paneId,
        c.panePath,
        reason === "detached" || reason === "stop" ? null : this.paneSessions.get(c.paneId) ?? null,
        bool(c.focused),
      ]
    );
  }

  private sampleFocus(clients: TmuxClient[], now: number, first: boolean): void {
    const timestamp = new Date(now).toISOString();
    const seen = new Set<string>();

    for (const c of clients) {
      const id = `${c.socket}|${c.client}`;
      seen.add(id);
      // The window name is left out: Claude Code retitles its window constantly.
      const key = [c.tmuxSession, c.windowId, c.paneId, c.focused, this.paneSessions.get(c.paneId) ?? ""].join("|");
      const previous = this.focus.get(id);
      if (previous && previous.key === key && now - previous.at < HEARTBEAT_MS) {
        previous.client = c;
        continue;
      }
      const reason = !previous ? (first ? "start" : "change") : previous.key === key ? "heartbeat" : "change";
      this.focus.set(id, { key, at: now, client: c });
      this.writeFocus(timestamp, reason, c);
    }

    for (const [id, { client }] of this.focus) {
      if (seen.has(id)) continue;
      this.focus.delete(id);
      this.tmuxInput.delete(id);
      this.writeFocus(timestamp, "detached", client);
    }
  }

  private samplePresence(clients: TmuxClient[], now: number, first: boolean): void {
    const db = getDatabase();
    const timestamp = new Date(now).toISOString();
    const insert = db.prepare(
      `INSERT OR IGNORE INTO attention_presence
         (timestamp, host, reason, source, client, last_input_at, idle_seconds, frontmost_app, screen_locked)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const c of clients) {
      const id = `${c.socket}|${c.client}`;
      const previous = this.tmuxInput.get(id);
      const input = !previous || previous.activity !== c.activity;
      if (!input && now - previous.at < HEARTBEAT_MS) continue;
      const reason = !previous ? (first ? "start" : "change") : input ? "input" : "heartbeat";
      this.tmuxInput.set(id, { activity: c.activity, at: now });
      insert.run(
        timestamp,
        host(),
        reason,
        "tmux",
        c.client,
        c.activity === null ? null : new Date(c.activity * 1000).toISOString(),
        c.activity === null ? null : Math.max(0, Math.round(now / 1000 - c.activity)),
        null,
        null
      );
    }

    const hid = this.sources.hid();
    if (hid.idleSeconds === null && hid.frontmostApp === null && hid.screenLocked === null) return;
    const key = `${hid.frontmostApp}|${hid.screenLocked}`;
    // Input happened if the idle clock is younger than the time since the last sample.
    const input = hid.idleSeconds !== null && this.hid !== null && hid.idleSeconds * 1000 < now - this.hid.sampledAt;
    const changed = !this.hid || this.hid.key !== key;
    if (this.hid && !input && !changed && now - this.hid.at < HEARTBEAT_MS) {
      this.hid.sampledAt = now;
      return;
    }
    const reason = !this.hid ? "start" : input ? "input" : changed ? "change" : "heartbeat";
    this.hid = { key, at: now, sampledAt: now };
    insert.run(
      timestamp,
      host(),
      reason,
      "hid",
      "",
      hid.idleSeconds === null ? null : new Date(now - hid.idleSeconds * 1000).toISOString(),
      hid.idleSeconds === null ? null : Math.round(hid.idleSeconds * 10) / 10,
      hid.frontmostApp,
      bool(hid.screenLocked)
    );
  }
}
