#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync, mkdirSync, readdirSync, unlinkSync } from "fs";
import { homedir } from "os";
import { join, dirname } from "path";
import { getDatabase, upsertSession, endSession } from "./storage.js";
import { getSessionMetadata, ingestSession } from "./ingest.js";
import { backupDue } from "./backup.js";
import { attentionEnabled, loadBackupConfig } from "./recorder-config.js";
import { AttentionSampler, TMUX_INTERVAL_MS } from "./attention.js";
import { spawn } from "child_process";
import { countOrphanedSessions, repairOrphanedSessions } from "./repair.js";
import { canonicalPath } from "./paths.js";

const RUN_DIR = join(process.env.CLAUDE_RECORDER_DIR || join(homedir(), ".claude-recorder"), "run");
const SESSIONS_DIR = join(RUN_DIR, "sessions");
const PID_FILE = join(RUN_DIR, "watcher.pid");
const POLL_INTERVAL_MS = 5000; // 5 seconds

interface WatchedSession {
  sessionId: string;
  transcriptPath: string;
  projectPath: string;
}

// Currently watched sessions
const watchedSessions = new Map<string, WatchedSession>();

const LOG_DIR = join(process.env.CLAUDE_RECORDER_DIR || join(homedir(), ".claude-recorder"), "logs");
const DAEMON_LOG = join(LOG_DIR, "daemon.log");
const MAX_LOG_BYTES = 10 * 1024 * 1024;

// The daemon is started detached with no stderr, so it keeps its own log file (one previous file is kept).
function log(message: string): void {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.error(line);
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    if (existsSync(DAEMON_LOG) && statSync(DAEMON_LOG).size > MAX_LOG_BYTES) {
      renameSync(DAEMON_LOG, DAEMON_LOG + ".1");
    }
    appendFileSync(DAEMON_LOG, line + "\n");
  } catch {
    // Logging must never stop the daemon.
  }
}

function processTranscript(session: WatchedSession): void {
  // Key everything by the canonical path so the same transcript reached through
  // different CLAUDE_CONFIG_DIR symlinks is read once.
  session.transcriptPath = canonicalPath(session.transcriptPath);

  try {
    const result = ingestSession(session.transcriptPath, { live: true });
    if (result.entries > 0 || result.sidecars > 0) {
      log(
        `[${session.sessionId.slice(0, 8)}] Stored ${result.entries} line(s), ${result.messages} message(s), ${result.sidecars} sidecar file(s)`
      );
    }
  } catch (err) {
    // One bad session must not stop the daemon; the position did not move, so it is retried.
    log(`[${session.sessionId.slice(0, 8)}] Error processing transcript: ${err}`);
  }
}

let backupRunning = false;
let backupConfigError: string | null = null;

/**
 * Start a backup when one is due. It runs as a separate process so a slow
 * destination never holds up recording, and a failure there cannot take the
 * daemon down.
 */
function maybeStartBackup(): void {
  if (backupRunning) return;

  let config;
  try {
    config = loadBackupConfig();
    backupConfigError = null;
  } catch (err) {
    // Say it once, not every poll.
    const message = String(err instanceof Error ? err.message : err);
    if (message !== backupConfigError) log(`Backup config error: ${message}`);
    backupConfigError = message;
    return;
  }
  if (!config || !backupDue(config.intervalHours)) return;

  // A compiled binary re-invokes itself; in development, run the CLI through bun.
  const isCompiled = import.meta.path.startsWith("/$bunfs/");
  const [command, args] = isCompiled
    ? [process.execPath, ["backup"]]
    : ["bun", ["run", join(dirname(import.meta.path), "index.ts"), "backup"]];

  log(`Starting backup to ${config.dir}`);
  backupRunning = true;
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout?.on("data", (chunk) => (output += chunk));
  child.stderr?.on("data", (chunk) => (output += chunk));
  child.on("error", (err) => {
    backupRunning = false;
    log(`Backup could not start: ${err}`);
  });
  child.on("exit", (code) => {
    backupRunning = false;
    const lastLine = output.trim().split("\n").pop() ?? "";
    log(code === 0 ? `Backup finished: ${lastLine}` : `Backup FAILED (exit ${code}): ${lastLine}`);
  });
}

function scanForSessions(): void {
  if (!existsSync(SESSIONS_DIR)) {
    return;
  }

  const files = readdirSync(SESSIONS_DIR);
  const activeSessionIds = new Set<string>();

  // Check for new sessions
  for (const file of files) {
    const sessionId = file;
    activeSessionIds.add(sessionId);

    if (!watchedSessions.has(sessionId)) {
      // New session to watch
      const sessionFile = join(SESSIONS_DIR, file);
      try {
        const transcriptPath = canonicalPath(readFileSync(sessionFile, "utf-8").trim());

        if (!existsSync(transcriptPath)) {
          log(`[${sessionId.slice(0, 8)}] Transcript not found: ${transcriptPath}`);
          continue;
        }

        const metadata = getSessionMetadata(transcriptPath);
        if (metadata) {
          upsertSession(
            metadata.sessionId,
            metadata.slug,
            metadata.projectPath,
            metadata.workingDir,
            new Date(),
            metadata.version,
            transcriptPath
          );
        }

        const session: WatchedSession = {
          sessionId,
          transcriptPath,
          projectPath: metadata?.projectPath ?? dirname(transcriptPath),
        };

        watchedSessions.set(sessionId, session);
        log(`[${sessionId.slice(0, 8)}] Now watching: ${transcriptPath}`);

        // Initial processing
        processTranscript(session);
      } catch (err) {
        log(`[${sessionId.slice(0, 8)}] Error reading session file: ${err}`);
      }
    }
  }

  // Check for ended sessions
  for (const [sessionId, session] of watchedSessions) {
    if (!activeSessionIds.has(sessionId)) {
      // Session ended, do final processing
      log(`[${sessionId.slice(0, 8)}] Session ended, finalizing`);
      processTranscript(session);
      endSession(sessionId, new Date());
      watchedSessions.delete(sessionId);
    }
  }
}

function writePidFile(): void {
  if (!existsSync(RUN_DIR)) {
    mkdirSync(RUN_DIR, { recursive: true });
  }
  writeFileSync(PID_FILE, process.pid.toString());
}

function removePidFile(): void {
  if (existsSync(PID_FILE)) {
    try {
      unlinkSync(PID_FILE);
    } catch {
      // Ignore
    }
  }
}

export function isDaemonRunning(): boolean {
  if (!existsSync(PID_FILE)) {
    return false;
  }

  try {
    const pid = parseInt(readFileSync(PID_FILE, "utf-8").trim());
    process.kill(pid, 0); // Check if running
    return true;
  } catch {
    // Process not running, clean up stale PID file
    try {
      unlinkSync(PID_FILE);
    } catch {
      // Ignore
    }
    return false;
  }
}

export function getDaemonPid(): number | null {
  if (!existsSync(PID_FILE)) {
    return null;
  }

  try {
    const pid = parseInt(readFileSync(PID_FILE, "utf-8").trim());
    process.kill(pid, 0); // Check if running
    return pid;
  } catch {
    return null;
  }
}

export function registerSession(sessionId: string, transcriptPath: string): void {
  if (!existsSync(SESSIONS_DIR)) {
    mkdirSync(SESSIONS_DIR, { recursive: true });
  }
  const sessionFile = join(SESSIONS_DIR, sessionId);
  writeFileSync(sessionFile, canonicalPath(transcriptPath));
}

export function unregisterSession(sessionId: string): void {
  const sessionFile = join(SESSIONS_DIR, sessionId);
  if (existsSync(sessionFile)) {
    try {
      unlinkSync(sessionFile);
    } catch {
      // Ignore
    }
  }
}

export function getRegisteredSessions(): string[] {
  if (!existsSync(SESSIONS_DIR)) {
    return [];
  }
  return readdirSync(SESSIONS_DIR);
}

export function startDaemon(): void {
  if (isDaemonRunning()) {
    log("Daemon already running");
    return;
  }

  log("Starting watcher daemon");

  // Initialize database
  getDatabase();

  // Repair any orphaned sessions from prior runs
  const orphanCount = countOrphanedSessions();
  if (orphanCount > 0) {
    log(`Found ${orphanCount} orphaned session(s), repairing...`);
    const result = repairOrphanedSessions((msg) => log(msg));
    log(`Repaired ${result.repaired} session(s)`);
  }

  writePidFile();

  // Initial scan
  scanForSessions();

  // Poll for changes
  const pollInterval = setInterval(() => {
    // Scan for new/ended sessions
    scanForSessions();

    // Process all watched sessions
    for (const session of watchedSessions.values()) {
      processTranscript(session);
    }

    maybeStartBackup();
  }, POLL_INTERVAL_MS);

  // Attention logging runs on its own, faster clock; a failure there must never stop recording.
  let sampler: AttentionSampler | null = null;
  let attentionError: string | null = null;
  const attentionTick = () => {
    try {
      if (!attentionEnabled()) {
        sampler?.stop();
        sampler = null;
        return;
      }
      sampler ??= new AttentionSampler();
      sampler.tick();
      attentionError = null;
    } catch (err) {
      const message = String(err instanceof Error ? err.message : err);
      if (message !== attentionError) log(`Attention sampling error: ${message}`);
      attentionError = message;
    }
  };
  attentionTick();
  const attentionInterval = setInterval(attentionTick, TMUX_INTERVAL_MS);

  // Handle shutdown signals
  const shutdown = () => {
    log("Shutting down daemon");
    clearInterval(pollInterval);
    clearInterval(attentionInterval);
    try {
      sampler?.stop();
    } catch {
      // Shutting down regardless.
    }

    // Final processing for all sessions
    for (const session of watchedSessions.values()) {
      processTranscript(session);
      endSession(session.sessionId, new Date());
    }

    removePidFile();
    log("Daemon stopped");
    process.exit(0);
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGHUP", shutdown);

  log(`Daemon running (PID ${process.pid}). Watching ${watchedSessions.size} session(s).`);
}

export function stopDaemon(): boolean {
  const pid = getDaemonPid();
  if (!pid) {
    return false;
  }

  try {
    process.kill(pid, "SIGTERM");
    return true;
  } catch {
    removePidFile();
    return false;
  }
}

// CLI mode
if (import.meta.main) {
  const args = process.argv.slice(2);

  if (args[0] === "stop") {
    const stopped = stopDaemon();
    console.log(stopped ? "Daemon stopped" : "Daemon not running");
    process.exit(stopped ? 0 : 1);
  }

  if (args[0] === "status") {
    const pid = getDaemonPid();
    if (pid) {
      console.log(`Daemon running (PID ${pid})`);
      const sessions = getRegisteredSessions();
      console.log(`Watching ${sessions.length} session(s)`);
    } else {
      console.log("Daemon not running");
    }
    process.exit(0);
  }

  // Default: start daemon
  startDaemon();
}
