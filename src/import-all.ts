#!/usr/bin/env bun
/**
 * Import all existing transcripts from <config dir>/projects/ (honors CLAUDE_CONFIG_DIR).
 * Same as `record-claude backfill`.
 */

import { backfillCommand } from "./commands/backfill.js";

backfillCommand(process.argv.slice(2));
