# Claude Recorder

Records all Claude Code CLI activity for personal review and analytics. Captures prompts, responses, tool calls, and metadata in a searchable SQLite database.

## Requirements

- Claude Code CLI

## Installation

### Download Pre-built Binary (Recommended)

1. Download the binary for your platform from [GitHub Releases](https://github.com/gchallen/claude-recorder/releases/latest):
   - macOS Apple Silicon: `recorder-macos-arm64`
   - macOS Intel: `recorder-macos-x64`
   - Linux x64: `recorder-linux-x64`
   - Linux ARM64: `recorder-linux-arm64`
   - Windows: `recorder-windows-x64.exe`

2. On macOS, remove the quarantine attribute (required for unsigned binaries):
   ```bash
   xattr -d com.apple.quarantine recorder-macos-arm64
   ```

3. Run the install command:
   ```bash
   chmod +x recorder-macos-arm64  # make executable (macOS/Linux)
   ./recorder-macos-arm64 install
   ```

   This will:
   - Copy the binary to `~/.local/bin/record-claude`
   - Add `~/.local/bin` to your PATH if needed
   - Configure Claude Code hooks in `~/.claude/settings.json`

4. Restart your terminal and Claude Code to activate recording.

### Build from Source

Requires [Bun](https://bun.sh/) runtime.

```bash
git clone git@github.com:gchallen/claude-recorder.git ~/claude/recorder
cd ~/claude/recorder
bun install
bun run build:local
./dist/recorder install
```

### Development Mode

If you prefer to run from source:

1. Clone the repository:
   ```bash
   git clone git@github.com:gchallen/claude-recorder.git ~/claude/recorder
   cd ~/claude/recorder
   bun install
   ```

2. Add hooks to your Claude Code settings (`~/.claude/settings.json`):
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

### Import Existing Sessions

To read in sessions that are already on disk (or to fill in what an older version of the recorder did not store):
```bash
record-claude backfill                      # the live projects directory
record-claude backfill /path/to/projects    # another copy, e.g. restored from a backup
```

`backfill` only reads what is not already stored, so it is safe to re-run or interrupt. Claude Code deletes transcripts after `cleanupPeriodDays` (30 by default), so anything not read by then is gone.

## Usage

### With Standalone Binary

```bash
# Check recorder status
record-claude status

# List recent sessions
record-claude list

# Show a session (by index, short ID, or full ID)
record-claude show 0              # most recent
record-claude show 505bfd04       # by short ID

# Search across all sessions
record-claude search "your query"

# Export a session to markdown
record-claude export 0 -o session.md

# View statistics
record-claude stats

# Uninstall (removes hooks, optionally removes data)
record-claude uninstall
record-claude uninstall --all     # also removes recorded data
```

### With Bun (Development Mode)

```bash
bun status                              # Check daemon status
bun cli list                            # List sessions
bun cli show 0                          # Show most recent session
bun cli search "query"                  # Search sessions
bun cli export 0 -o session.md          # Export session
bun cli stats                           # View statistics
```

## Data Storage

- Database: `~/.claude-recorder/recorder.db`
- Watcher PID files: `~/.claude-recorder/run/`
- Hook logs: `~/.claude-recorder/logs/hooks.log`
- Daemon log: `~/.claude-recorder/logs/daemon.log`
- Settings: `~/.claude-recorder/config.json` (optional; see Backups)

## What Is Stored

Everything Claude Code writes for a session:

- `entries`: every transcript line verbatim (all line types, main and subagent transcripts). This is the lossless record; query it with SQLite's JSON functions, e.g. `json_extract(raw, '$.message.usage')`.
- `messages` and `tool_calls`: user and assistant messages parsed out of `entries`, with tool inputs and outputs, token usage, `parent_uuid`, `git_branch`, and `agent_id` (set for subagent messages, `NULL` for the main conversation).
- `sidecar_files`: the files beside a transcript, stored as blobs: `tool-results/` (large tool outputs, images, PDFs), `custom-title.json`, `subagents/*.meta.json`.

Storing everything is not small: expect the database to grow by about as much as the transcripts themselves.

## Backups

Claude Code deletes its transcripts after 30 days, so the database becomes the only copy. To have the daemon back it up automatically, create `~/.claude-recorder/config.json`:

```json
{
  "backup": {
    "dir": "/Volumes/storage/claude-recorder",
    "interval": "daily"
  }
}
```

- `dir` is any directory: a network mount, or a folder synced by Box or Google Drive. It must already exist; if it is missing (an unmounted volume) the backup fails and says so instead of writing somewhere else. Each machine writes to its own subdirectory, so several can share one `dir`.
- `interval` is `"daily"` (the default), `"weekly"`, or a number of hours. A failed backup is retried hourly.
- Backups are incremental: each run writes only what was recorded since the last one, as gzipped SQLite files, plus a `manifest.json` listing them with their hashes. Every file is read back and checked after it is written.
- `record-claude status` shows when the last backup ran and whether the last attempt failed. The daemon logs to `~/.claude-recorder/logs/daemon.log`.

```bash
record-claude backup                 # back up now, to the configured directory
record-claude backup --dir <dir>     # back up now, somewhere else
record-claude restore <dir>/<host>   # load a backup set into the database
```

A backup holds everything the recorder stores, including tool outputs, so treat the destination as private.

## Attention Logging

The daemon also records which Claude session is in front of you and whether you are there, so later analysis can tell "read the plan, then answered" from "came back from another tab and answered". It stores metadata only, never screen or message content, and writes a row only when something changes (plus a heartbeat every five minutes):

- **Focus** (`attention_focus`): for each attached tmux client, the session, window and pane it shows and the Claude session running there, sampled every 2 seconds.
- **Presence** (`attention_presence`): when input was last seen, from each tmux client (this works over SSH) and from this Mac's own keyboard and mouse, with the frontmost app and whether the screen is locked.
- **Session state** (`attention_session_state`): each running Claude session's status (busy, idle, ...) as Claude Code reports it.
- **Hook events** (`attention_hook_events`): session start and end, with the tmux pane.

`record-claude attention` shows a live reading and the latest rows. To record whether the terminal window itself has focus, add `set -g focus-events on` to `~/.tmux.conf`; without it the `focused` column is empty. To turn attention logging off, put `{ "attention": { "enabled": false } }` in `~/.claude-recorder/config.json`.

## How It Works

1. Claude Code fires `SessionStart` hook → registers session, starts daemon if needed
2. Single daemon monitors all active sessions in `~/.claude/projects/<project>/<session>.jsonl` (`CLAUDE_CONFIG_DIR` is honored, and transcript paths are canonicalized through symlinks so several config dirs can share one `projects/`)
3. Daemon stores every new transcript line, parses messages and tool calls (with their outputs) into SQLite with FTS5, and does the same for the session's subagent transcripts and sidecar files
4. Claude Code fires `SessionEnd` hook → unregisters session, daemon finalizes it

## Troubleshooting

### Orphaned Sessions

If sessions appear in search results but can't be shown or exported, their metadata may be missing from the database. This can happen if the watcher daemon wasn't running or crashed during a session. To repair:

```bash
record-claude repair
```

This scans for orphaned messages, locates their transcript files, and recreates missing session rows. The daemon also runs this check automatically on startup.

## Uninstalling

To remove Claude Recorder:

```bash
record-claude uninstall        # Remove hooks and binary
record-claude uninstall --all  # Also remove all recorded data
```

Or manually:
1. Remove hooks from `~/.claude/settings.json`
2. Delete `~/.local/bin/record-claude`
3. Optionally delete `~/.claude-recorder/`
