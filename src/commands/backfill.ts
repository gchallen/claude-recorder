import { existsSync } from "fs";
import { findTranscripts, ingestSession } from "../ingest.js";
import { canonicalPath, claudeProjectsDir } from "../paths.js";
import { getDatabase } from "../storage.js";

/**
 * Read every transcript under the given projects roots into the database:
 * all lines, subagent transcripts, tool outputs and sidecar files. Reads only
 * what is not already stored, so it is safe to re-run and to interrupt.
 */
export function backfillCommand(roots: string[]): void {
  getDatabase();
  const live = claudeProjectsDir();
  const targets = roots.length > 0 ? roots.map(canonicalPath) : [live];

  let entries = 0;
  let messages = 0;
  let sidecars = 0;
  let failed = 0;

  for (const root of targets) {
    if (!existsSync(root)) {
      console.error(`Not found: ${root}`);
      failed++;
      continue;
    }
    const transcripts = findTranscripts(root);
    console.log(`${root}: ${transcripts.length} transcript(s)`);

    transcripts.forEach((path, index) => {
      try {
        const result = ingestSession(path, { live: root === live });
        entries += result.entries;
        messages += result.messages;
        sidecars += result.sidecars;
        if (result.entries > 0 || result.sidecars > 0) {
          console.log(
            `  [${index + 1}/${transcripts.length}] ${path.slice(root.length + 1)}: ${result.entries} line(s), ${result.messages} message(s), ${result.sidecars} sidecar file(s)`
          );
        }
      } catch (err) {
        failed++;
        console.error(`  Error reading ${path}: ${err}`);
      }
    });
  }

  console.log(`\nStored ${entries} new line(s), ${messages} message(s) read, ${sidecars} sidecar file(s).`);
  if (failed > 0) {
    console.log(`${failed} failure(s); see above.`);
    process.exitCode = 1;
  }
}
