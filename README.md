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

## What Is Stored

Everything Claude Code writes for a session:

- `entries`: every transcript line verbatim (all line types, main and subagent transcripts). This is the lossless record; query it with SQLite's JSON functions, e.g. `json_extract(raw, '$.message.usage')`.
- `messages` and `tool_calls`: user and assistant messages parsed out of `entries`, with tool inputs and outputs, token usage, `parent_uuid`, `git_branch`, and `agent_id` (set for subagent messages, `NULL` for the main conversation).
- `sidecar_files`: the files beside a transcript, stored as blobs: `tool-results/` (large tool outputs, images, PDFs), `custom-title.json`, `subagents/*.meta.json`.

Storing everything is not small: expect the database to grow by about as much as the transcripts themselves.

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
