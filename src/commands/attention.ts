import chalk from "chalk";
import { getDatabase } from "../storage.js";
import { ensureAttentionSchema, readClaudeSessions, sampleHid, sampleTmuxClients } from "../attention.js";
import { attentionEnabled } from "../recorder-config.js";

const time = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString() : "-");
const short = (id: string | null) => (id ? id.slice(0, 8) : "-");

/** A live reading plus the latest stored rows, to check that attention logging sees what it should. */
export function attentionCommand(options: { limit: number }): void {
  console.log(chalk.bold("\nAttention Logging\n"));
  if (!attentionEnabled()) console.log(chalk.yellow("Off in config.json; showing a live reading only.\n"));

  const sessions = readClaudeSessions();
  const byPane = new Map(sessions.filter((s) => s.paneId).map((s) => [s.paneId!, s]));

  console.log(chalk.cyan("Now, tmux clients:"));
  const clients = sampleTmuxClients();
  if (clients.length === 0) console.log(chalk.gray("  none attached"));
  for (const c of clients) {
    const session = byPane.get(c.paneId);
    const idle = c.activity === null ? "?" : `${Math.max(0, Math.round(Date.now() / 1000 - c.activity))}s`;
    const focus = c.focused === null ? chalk.yellow("focus unknown (tmux focus-events off)") : c.focused ? "focused" : "not focused";
    console.log(
      `  ${c.client} → ${chalk.white(c.tmuxSession)} ${c.paneId} ${chalk.gray(
        session ? `Claude ${short(session.sessionId)} (${session.status ?? "?"})` : "no Claude session"
      )}, last input ${idle} ago, ${focus}`
    );
  }

  const hid = sampleHid();
  console.log(chalk.cyan("\nNow, this machine:"));
  console.log(
    `  keyboard/mouse idle ${hid.idleSeconds === null ? "?" : Math.round(hid.idleSeconds) + "s"}, front app ${
      hid.frontmostApp ?? "?"
    }, screen ${hid.screenLocked === null ? "?" : hid.screenLocked ? "locked" : "unlocked"}`
  );
  console.log(chalk.cyan(`\nNow, Claude sessions: ${sessions.length}`));

  ensureAttentionSchema();
  const db = getDatabase();
  const limit = options.limit;

  console.log(chalk.cyan("\nRecent focus rows:"));
  const focus = db
    .query<Record<string, string | number | null>, [number]>(
      `SELECT timestamp, reason, client, tmux_session, pane_id, session_id, focused FROM attention_focus ORDER BY id DESC LIMIT ?`
    )
    .all(limit);
  for (const r of focus.reverse()) {
    console.log(
      `  ${time(r.timestamp as string)} ${String(r.reason).padEnd(9)} ${r.client} ${r.tmux_session} ${r.pane_id} Claude ${short(
        r.session_id as string | null
      )} focused=${r.focused ?? "?"}`
    );
  }

  console.log(chalk.cyan("\nRecent presence rows:"));
  const presence = db
    .query<Record<string, string | number | null>, [number]>(
      `SELECT timestamp, reason, source, client, idle_seconds, frontmost_app, screen_locked FROM attention_presence ORDER BY id DESC LIMIT ?`
    )
    .all(limit);
  for (const r of presence.reverse()) {
    const where = r.source === "hid" ? `hid front=${r.frontmost_app ?? "?"} locked=${r.screen_locked ?? "?"}` : `tmux ${r.client}`;
    console.log(`  ${time(r.timestamp as string)} ${String(r.reason).padEnd(9)} ${where} idle=${r.idle_seconds ?? "?"}s`);
  }

  console.log(chalk.cyan("\nRecent session state rows:"));
  const states = db
    .query<Record<string, string | number | null>, [number]>(
      `SELECT timestamp, reason, session_id, pane_id, status FROM attention_session_state ORDER BY id DESC LIMIT ?`
    )
    .all(limit);
  for (const r of states.reverse()) {
    console.log(`  ${time(r.timestamp as string)} ${String(r.reason).padEnd(9)} ${short(r.session_id as string)} ${r.pane_id ?? "-"} ${r.status ?? "-"}`);
  }

  const counts = ["attention_focus", "attention_presence", "attention_session_state", "attention_hook_events"]
    .map((t) => `${t} ${db.query<{ n: number }, []>(`SELECT COUNT(*) n FROM ${t}`).get()!.n}`)
    .join(", ");
  console.log(chalk.gray(`\nRows: ${counts}\n`));
}
