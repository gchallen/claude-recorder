import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { dataDir } from "./storage.js";

/**
 * Recorder-wide settings, in `~/.claude-recorder/config.json`:
 *
 *   { "backup": { "dir": "/Volumes/storage/claude-recorder", "interval": "daily" } }
 *
 * `interval` is "daily", "weekly", or a number of hours. Backups are off until `dir` is set.
 * Attention logging is on unless `{ "attention": { "enabled": false } }`.
 */
export function configPath(): string {
  return join(dataDir(), "config.json");
}

export interface BackupConfig {
  dir: string;
  intervalHours: number;
}

export function parseInterval(value: unknown): number | null {
  if (value === undefined || value === null || value === "daily") return 24;
  if (value === "weekly") return 24 * 7;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  return null;
}

/** The backup settings, or null when backups are not configured. Throws on a config that is present but wrong. */
export function loadBackupConfig(): BackupConfig | null {
  if (!existsSync(configPath())) return null;
  const config = JSON.parse(readFileSync(configPath(), "utf-8"));
  const backup = config?.backup;
  if (!backup || typeof backup.dir !== "string" || backup.dir.length === 0) return null;

  const intervalHours = parseInterval(backup.interval);
  if (intervalHours === null) {
    throw new Error(`backup.interval must be "daily", "weekly" or a number of hours, got ${JSON.stringify(backup.interval)}`);
  }
  return { dir: backup.dir, intervalHours };
}

/** Attention logging is on by default; a config that cannot be read leaves it on. */
export function attentionEnabled(): boolean {
  try {
    if (!existsSync(configPath())) return true;
    return JSON.parse(readFileSync(configPath(), "utf-8"))?.attention?.enabled !== false;
  } catch {
    return true;
  }
}
