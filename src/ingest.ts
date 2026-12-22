import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from "fs";
import { basename, dirname, join, relative } from "path";
import { parseTranscriptBuffer } from "./parser.js";
import {
  getSession,
  getSidecarStamp,
  getTranscriptPosition,
  recordLines,
  upsertSession,
  upsertSidecarFile,
} from "./storage.js";
import type { TranscriptEntry } from "./types.js";

/**
 * Reading a session off disk into the database.
 *
 * A session is its main transcript `<projects>/<project>/<session>.jsonl`
 * plus a sibling directory `<projects>/<project>/<session>/` holding subagent
 * transcripts (`subagents/agent-*.jsonl`) and sidecar files (`tool-results/`,
 * `custom-title.json`, `subagents/*.meta.json`, ...). Everything is keyed by
 * its path relative to `<projects>`, so the same session read from the live
 * directory and from a backup copy is stored once.
 */

// Read at most this much of a file per pass, so one huge transcript cannot hold the write lock for long.
const MAX_READ_BYTES = 64 * 1024 * 1024;

export interface IngestOptions {
  /**
   * A live file that got shorter was rewritten, so it is re-read from the
   * start. A backup copy that is shorter than what is stored is just older,
   * and is skipped.
   */
  live: boolean;
}

export interface IngestResult {
  entries: number;
  messages: number;
  sidecars: number;
}

export interface SessionMetadata {
  sessionId: string;
  slug: string;
  projectPath: string;
  workingDir: string;
  version: string;
  startTime: Date;
}

export function getSessionMetadata(transcriptPath: string): SessionMetadata | null {
  if (!existsSync(transcriptPath)) return null;

  const content = readFileSync(transcriptPath, "utf-8");
  const lines = content.trim().split("\n");

  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as TranscriptEntry;
      if (entry.type === "user" || entry.type === "assistant") {
        const projectPath = dirname(transcriptPath);
        const startTime = new Date(entry.timestamp);
        return {
          sessionId: entry.sessionId,
          slug: entry.slug || projectPath.split("/").pop() || "unknown",
          projectPath,
          workingDir: entry.cwd,
          version: entry.version,
          startTime: isNaN(startTime.getTime()) ? new Date() : startTime,
        };
      }
    } catch {
      continue;
    }
  }
  return null;
}

/** Read new complete lines from one transcript file. Returns what was stored. */
function ingestTranscriptFile(
  absPath: string,
  relPath: string,
  sessionId: string,
  agentId: string | null,
  options: IngestOptions
): { entries: number; messages: number } {
  const total = { entries: 0, messages: 0 };
  let fd: number;
  try {
    fd = openSync(absPath, "r");
  } catch {
    return total;
  }

  try {
    for (;;) {
      const size = fstatSync(fd).size;
      let position = getTranscriptPosition(relPath);
      if (size < position) {
        if (!options.live) return total;
        position = 0;
      }
      if (size === position) return total;

      const length = Math.min(size - position, MAX_READ_BYTES);
      const buffer = Buffer.allocUnsafe(length);
      const bytesRead = readSync(fd, buffer, 0, length, position);
      const { lines, consumed } = parseTranscriptBuffer(buffer.subarray(0, bytesRead), position);

      if (consumed === 0) {
        // No complete line yet. A single line longer than the read cap is the
        // only case where waiting will not help; read that one in full.
        if (bytesRead < MAX_READ_BYTES) return total;
        const rest = Buffer.allocUnsafe(size - position);
        const restRead = readSync(fd, rest, 0, rest.length, position);
        const whole = parseTranscriptBuffer(rest.subarray(0, restRead), position);
        if (whole.consumed === 0) return total;
        const stored = recordLines({ relPath, sessionId, agentId }, whole.lines, position + whole.consumed);
        total.entries += stored.entries;
        total.messages += stored.messages;
        return total;
      }

      const stored = recordLines({ relPath, sessionId, agentId }, lines, position + consumed);
      total.entries += stored.entries;
      total.messages += stored.messages;
      if (position + consumed >= size) return total;
    }
  } finally {
    closeSync(fd);
  }
}

// Sidecar files already captured, by relPath → "size:mtime". Saves a query per file per poll.
const sidecarStamps = new Map<string, string>();

function ingestSidecarFile(absPath: string, relPath: string, sessionId: string): boolean {
  let stat;
  try {
    stat = statSync(absPath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;

  const mtimeMs = Math.floor(stat.mtimeMs);
  const stamp = `${stat.size}:${mtimeMs}`;
  if (sidecarStamps.get(relPath) === stamp) return false;

  const stored = getSidecarStamp(relPath);
  if (stored && stored.size === stat.size && stored.mtimeMs === mtimeMs) {
    sidecarStamps.set(relPath, stamp);
    return false;
  }

  let content: Buffer;
  try {
    content = readFileSync(absPath);
  } catch {
    return false;
  }
  upsertSidecarFile(relPath, sessionId, content.length, mtimeMs, content);
  sidecarStamps.set(relPath, stamp);
  return true;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const path = join(dir, name);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (stat.isDirectory()) walkFiles(path, out);
    else if (stat.isFile()) out.push(path);
  }
  return out;
}

function ensureSessionRow(sessionId: string, transcriptPath: string): void {
  if (getSession(sessionId)) return;
  const metadata = getSessionMetadata(transcriptPath);
  if (!metadata) return;
  upsertSession(
    sessionId,
    metadata.slug,
    metadata.projectPath,
    metadata.workingDir,
    metadata.startTime,
    metadata.version,
    transcriptPath
  );
}

/**
 * Bring the database up to date with one session: its main transcript, its
 * subagent transcripts, and its sidecar files. Safe to call repeatedly; each
 * call reads only what was appended since the last.
 */
export function ingestSession(transcriptPath: string, options: IngestOptions): IngestResult {
  const result: IngestResult = { entries: 0, messages: 0, sidecars: 0 };
  const name = basename(transcriptPath, ".jsonl");
  const projectDir = dirname(transcriptPath);
  const projectsRoot = dirname(projectDir);
  const rel = (path: string) => relative(projectsRoot, path);

  // Older Claude Code versions wrote subagent transcripts beside the main one as agent-<id>.jsonl.
  if (name.startsWith("agent-")) {
    const parent = getSessionMetadata(transcriptPath)?.sessionId ?? name;
    const legacy = ingestTranscriptFile(transcriptPath, rel(transcriptPath), parent, name.slice(6), options);
    return { ...legacy, sidecars: 0 };
  }

  const sessionId = name;
  if (existsSync(transcriptPath)) {
    ensureSessionRow(sessionId, transcriptPath);
    const main = ingestTranscriptFile(transcriptPath, rel(transcriptPath), sessionId, null, options);
    result.entries += main.entries;
    result.messages += main.messages;
  }

  for (const path of walkFiles(join(projectDir, sessionId))) {
    if (path.endsWith(".jsonl")) {
      const agentId = basename(path, ".jsonl").replace(/^agent-/, "");
      const sub = ingestTranscriptFile(path, rel(path), sessionId, agentId, options);
      result.entries += sub.entries;
      result.messages += sub.messages;
    } else if (ingestSidecarFile(path, rel(path), sessionId)) {
      result.sidecars++;
    }
  }

  return result;
}

/** Every main transcript under a projects root (`<root>/<project>/<session>.jsonl`). */
export function findTranscripts(projectsRoot: string): string[] {
  const transcripts: string[] = [];
  let projects: string[];
  try {
    projects = readdirSync(projectsRoot);
  } catch {
    return transcripts;
  }
  for (const project of projects) {
    const projectPath = join(projectsRoot, project);
    let files: string[];
    try {
      if (!statSync(projectPath).isDirectory()) continue;
      files = readdirSync(projectPath);
    } catch {
      continue;
    }
    for (const file of files) {
      if (file.endsWith(".jsonl")) transcripts.push(join(projectPath, file));
    }
  }
  return transcripts;
}
