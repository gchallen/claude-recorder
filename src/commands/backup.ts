import chalk from "chalk";
import { restoreBackup, runBackup } from "../backup.js";
import { configPath, loadBackupConfig } from "../recorder-config.js";

export async function backupCommand(options: { dir?: string }): Promise<void> {
  let dir = options.dir;
  try {
    dir ??= loadBackupConfig()?.dir;
  } catch (err) {
    console.error(chalk.red(`Bad config in ${configPath()}: ${err instanceof Error ? err.message : err}`));
    process.exit(1);
  }
  if (!dir) {
    console.error(`No backup directory. Pass --dir, or set backup.dir in ${configPath()}.`);
    process.exit(1);
  }

  try {
    const result = await runBackup(dir, (message) => console.log(`  ${message}`));
    if (result.segments <= 1 && result.rows === 0) {
      console.log(`Nothing new to back up in ${result.dir}.`);
    } else {
      console.log(
        `Backed up ${result.rows} row(s) in ${result.segments} segment(s), ${(result.bytes / 1048576).toFixed(1)} MB, to ${result.dir}`
      );
    }
  } catch (err) {
    console.error(chalk.red(`Backup failed: ${err instanceof Error ? err.message : err}`));
    process.exit(1);
  }
}

export async function restoreCommand(setDir: string): Promise<void> {
  try {
    const result = await restoreBackup(setDir, (message) => console.log(`  ${message}`));
    console.log(
      `Restored ${result.segments} segment(s): ${result.entries} line(s), ${result.messages} message(s) parsed, ` +
        `${result.legacyMessages} older message(s), ${result.sidecars} sidecar file(s), ${result.sessions} session(s), ${result.attention} attention row(s).`
    );
  } catch (err) {
    console.error(chalk.red(`Restore failed: ${err instanceof Error ? err.message : err}`));
    process.exit(1);
  }
}
