#!/usr/bin/env bun
/**
 * Import one session's transcript (with its subagents and sidecar files) into the recorder database.
 * Usage: bun run import-session.ts <transcript_path>
 */

import { ingestSession } from "./ingest.js";
import { canonicalPath } from "./paths.js";
import { getDatabase } from "./storage.js";

const transcriptPath = process.argv[2];

if (!transcriptPath) {
  console.error("Usage: bun run import-session.ts <transcript_path>");
  process.exit(1);
}

getDatabase();
const result = ingestSession(canonicalPath(transcriptPath), { live: false });
console.log(
  `Stored ${result.entries} new line(s), ${result.messages} message(s) read, ${result.sidecars} sidecar file(s)`
);
