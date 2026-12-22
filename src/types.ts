// Content blocks in assistant messages
export type ContentBlock =
  | { type: "thinking"; thinking: string }
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string | unknown; is_error?: boolean }
  | { type: "image"; source?: unknown };

// A single entry in the transcript JSONL file
export interface TranscriptEntry {
  // Claude Code keeps adding line types; only user/assistant are parsed into
  // messages, but every line is archived verbatim in the entries table.
  type: string;
  uuid: string;
  agentId?: string;
  parentUuid: string | null;
  sessionId: string;
  timestamp: string;
  cwd: string;
  version: string;
  gitBranch: string;
  slug: string;
  isSidechain?: boolean;
  userType?: string;
  message: {
    role: "user" | "assistant";
    content: string | ContentBlock[];
    model?: string;
    id?: string;
    usage?: unknown;
  };
  thinkingMetadata?: {
    level: string;
    disabled: boolean;
    triggers?: unknown[];
  };
  todos?: unknown[];
}

// Parsed message for storage
export interface ParsedMessage {
  uuid: string;
  sessionId: string;
  timestamp: Date;
  role: "user" | "assistant";
  textContent: string;
  thinkingContent: string | null;
  toolCalls: ParsedToolCall[];
  model: string | null;
  cwd: string;
  parentUuid?: string | null;
  isSidechain?: boolean;
  /** Set for messages from a subagent transcript; null/undefined for the main conversation. */
  agentId?: string | null;
  gitBranch?: string | null;
  /** message.usage as JSON (token counts), assistant messages only. */
  usage?: string | null;
}

export interface ParsedToolCall {
  id: string;
  name: string;
  input: string;
  output: string | null;
  isError?: boolean | null;
}

/** A tool_result block, which arrives in a later user line than its tool_use. */
export interface ParsedToolResult {
  toolUseId: string;
  output: string;
  isError: boolean;
}

/** One complete transcript line: the verbatim text plus whatever was parsed from it. */
export interface ParsedLine {
  /** Byte offset of the line within its file. */
  offset: number;
  raw: string;
  /** The line's `type`, or "malformed" when it is not a JSON object. */
  type: string;
  uuid: string | null;
  sessionId: string | null;
  agentId: string | null;
  timestamp: string | null;
  message: ParsedMessage | null;
  toolResults: ParsedToolResult[];
  title: { kind: "custom" | "ai"; title: string } | null;
}

// Session metadata
export interface Session {
  id: string;
  slug: string;
  projectPath: string;
  workingDir: string;
  startTime: Date;
  endTime: Date | null;
  messageCount: number;
  version: string;
  lastActivity?: Date;
}

// Hook input from Claude Code
export interface HookInput {
  session_id: string;
  transcript_path: string;
  cwd?: string;
  source?: string;
  reason?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_response?: unknown;
}

// Project configuration (.claude-recorder.json)
export interface ProjectConfig {
  sessionExport?: SessionExportConfig;
}

export interface SessionExportConfig {
  enabled: boolean;
  outputDir: string;
  fileNamePattern: string;
}
