# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Claude Recorder captures all Claude Code CLI activity by hooking into SessionStart/SessionEnd events, running a background watcher that monitors transcript JSONL files, and storing parsed data in SQLite for search and analytics.

## Commands

### Development Mode (via Bun)

```bash
bun start               # Start the watcher daemon
bun stop                # Stop the watcher daemon
bun status              # Check daemon status and quick stats
bun cli <command>       # Run CLI commands (see below)
bun run import <path>   # Import a single transcript file
bun run src/import-all.ts  # Import all existing sessions

bun test                # Run all tests
bun test src/parser.test.ts  # Run a single test file
```

### Standalone Binary

After building (`bun run build:local`) and installing (`./dist/recorder install`):

```bash
record-claude status              # Check daemon status
record-claude list [-l <limit>]   # List recent sessions
record-claude show <session>      # Show session (by ID, short ID, or index)
record-claude search <query>      # Full-text search across sessions
record-claude export <session>    # Export session to markdown or JSON
record-claude stats               # Show recording statistics
record-claude backfill [dirs...]  # Read everything on disk that is not stored yet
record-claude install             # Install binary and configure hooks
record-claude uninstall [--all]   # Remove hooks and optionally data
```

### CLI Commands

```bash
record-claude list [-l <limit>]              # List recent sessions
record-claude show <session> [-t] [--thinking]  # Show session (by ID, short ID, or index 0=most recent)
record-claude search <query> [-l <limit>]    # Full-text search across sessions
record-claude export <session> [-f md|json] [-o file]  # Export session
record-claude stats                          # Show recording statistics
record-claude backfill [projectsDirs...]     # Read all transcripts not yet stored (default: live projects dir; also accepts backup copies)
record-claude cleanup                        # Remove stale PID files
record-claude install-hook                   # Install pre-commit hook for auto-export
record-claude uninstall-hook                 # Remove pre-commit hook
record-claude hook session-start             # Handle SessionStart hook (internal)
record-claude hook session-end               # Handle SessionEnd hook (internal)
record-claude install                        # Install binary and configure Claude Code hooks
record-claude uninstall [--all]              # Remove hooks and optionally delete data
```

## Architecture

**Data Flow:**
1. Claude Code fires `SessionStart` hook → registers session, starts daemon if not running
2. Single daemon monitors all active sessions in `~/.claude/projects/<project>/<session>.jsonl` (`CLAUDE_CONFIG_DIR` is honored, and transcript paths are canonicalized through symlinks so several config dirs can share one `projects/`)
3. `ingestSession` reads newly appended complete lines from the main transcript, every `<session>/**/*.jsonl` subagent transcript, and the sidecar files in `<session>/`; every line is stored verbatim and user/assistant lines are also parsed into messages/tool calls
4. Claude Code fires `SessionEnd` hook → unregisters session, daemon finalizes it

**Key Components:**
- `src/hooks/` - Hook scripts for development mode (receive JSON via stdin with `session_id`, `transcript_path`)
- `src/commands/hook.ts` - Hook handlers for standalone binary mode
- `src/commands/install.ts` - Install command: copies binary to `~/.local/bin`, configures PATH, sets up Claude Code hooks
- `src/commands/uninstall.ts` - Uninstall command: removes hooks, binary, and optionally data
- `src/watcher.ts` - Single daemon process that monitors all transcript files, uses `~/.claude-recorder/run/watcher.pid` and session registration in `~/.claude-recorder/run/sessions/`
- `src/ingest.ts` - Reads a session off disk (main transcript, subagent transcripts, sidecar files) incrementally; shared by the daemon and `backfill`
- `src/parser.ts` - Parses Claude Code's JSONL transcript format (handles user messages, assistant content blocks, tool calls and results); only consumes newline-terminated lines, so a half-written line is left for the next read
- `src/storage.ts` - SQLite layer with FTS5 full-text search, stores in `~/.claude-recorder/recorder.db`
- `src/commands/` - CLI commands (list, show, search, export, stats, status, install-hook, hook, install, uninstall)
- `src/config.ts` - Project configuration loading from `.claude-recorder.json`
- `src/session-export.ts` - Shared markdown formatting and session export to project directories
- `src/skills/` - Slash command implementations (save-session)

**Transcript Format:** Each JSONL line has a `type`. `user` and `assistant` lines have `uuid`, `sessionId`, `timestamp`, `message.content` (string for typed prompts, otherwise ContentBlock[]: text/thinking/tool_use in assistant lines, tool_result in the *following user line*). There are many other line types (system, attachment, api-request, custom-title, ...) and Claude Code keeps adding more; all are archived, none are assumed. Subagent lines carry the parent's `sessionId` plus `agentId` and `isSidechain: true`.

**Database Schema:** `entries` is the lossless record; `messages` and `tool_calls` are parsed from it.
- `sessions` - Session metadata (id, slug, title, project_path, working_dir, timestamps, transcript_path); `message_count` counts the main conversation only
- `entries` - Every transcript line verbatim (file_id, byte_offset, session_id, agent_id, type, uuid, timestamp, raw)
- `transcript_files` - One row per transcript file, keyed by path relative to the projects root (so backup copies dedupe), with the read position
- `messages` - Parsed messages (uuid, session_id, role, text_content, thinking_content, model, parent_uuid, is_sidechain, agent_id, git_branch, usage); `agent_id IS NULL` is the main conversation
- `tool_calls` - Tool invocations (tool_id, message_uuid, name, input, output, is_error); output is filled in by an UPDATE when the result line arrives
- `sidecar_files` - Files beside the transcript as blobs (tool-results/, custom-title.json, subagents/*.meta.json)
- `messages_fts` - FTS5 virtual table for full-text search on message content
- `file_positions` - Legacy read positions, no longer written (positions live in `transcript_files`)

Set `CLAUDE_RECORDER_DIR` to use a database somewhere other than `~/.claude-recorder` (tests, trial runs on a copy).

## Configuration

### Claude Code Hooks

For standalone binary (configured by `record-claude install`):
```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          { "type": "command", "command": "~/.local/bin/record-claude hook session-start", "timeout": 5000 }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          { "type": "command", "command": "~/.local/bin/record-claude hook session-end", "timeout": 5000 }
        ]
      }
    ]
  }
}
```

For development mode (manual configuration):
```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          { "type": "command", "command": "bun run ~/claude/recorder/src/hooks/session-start.ts" }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          { "type": "command", "command": "bun run ~/claude/recorder/src/hooks/session-end.ts" }
        ]
      }
    ]
  }
}
```

The watcher stores PID files and logs in `~/.claude-recorder/`.

### Project Session Export

To auto-export sessions to a project directory, create `.claude-recorder.json` in the project root:

```json
{
  "sessionExport": {
    "enabled": true,
    "outputDir": ".claude-sessions",
    "fileNamePattern": "{datetime}-{slug}"
  }
}
```

**Pattern variables:** `{date}`, `{datetime}`, `{slug}`, `{sessionId}`, `{shortId}`

**Export triggers:**
- **Pre-commit hook:** Run `record-claude install-hook` to auto-export before each git commit
- **Skill command:** Use `/save-session` in Claude Code to manually export the current session

## Building

```bash
bun run build:local    # Build standalone binary to dist/recorder
bun run build          # Build multi-platform binaries (via scripts/build.ts)
```

## Git Workflow

- Do not push to remote without explicit permission from the user.
