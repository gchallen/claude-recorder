import { readFileSync } from "fs";
import type {
  TranscriptEntry,
  ParsedLine,
  ParsedMessage,
  ParsedToolCall,
  ParsedToolResult,
  ContentBlock,
} from "./types.js";

const NEWLINE = 0x0a;

/**
 * Parse every complete (newline-terminated) line in `buffer`.
 *
 * A trailing partial line is left alone: Claude Code may be mid-write, and
 * consuming it would both lose that line and start the next read mid-line.
 * `consumed` is the number of bytes covered by the returned lines, so the
 * caller's next read starts at `baseOffset + consumed`.
 */
export function parseTranscriptBuffer(
  buffer: Buffer,
  baseOffset = 0
): { lines: ParsedLine[]; consumed: number } {
  const lines: ParsedLine[] = [];
  let start = 0;

  while (start < buffer.length) {
    const end = buffer.indexOf(NEWLINE, start);
    if (end === -1) break;
    const raw = buffer.toString("utf-8", start, end);
    if (raw.trim().length > 0) {
      lines.push(parseLine(raw, baseOffset + start));
    }
    start = end + 1;
  }

  return { lines, consumed: start };
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function parseLine(raw: string, offset: number): ParsedLine {
  const line: ParsedLine = {
    offset,
    raw,
    type: "malformed",
    uuid: null,
    sessionId: null,
    agentId: null,
    timestamp: null,
    message: null,
    toolResults: [],
    title: null,
  };

  let entry: TranscriptEntry & Record<string, unknown>;
  try {
    entry = JSON.parse(raw);
  } catch {
    return line;
  }
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    return line;
  }

  line.type = str(entry.type) ?? "unknown";
  line.uuid = str(entry.uuid);
  line.sessionId = str(entry.sessionId);
  line.agentId = str(entry.agentId);
  line.timestamp = str(entry.timestamp);

  if (line.type === "custom-title" && str(entry.customTitle)) {
    line.title = { kind: "custom", title: entry.customTitle as string };
  } else if (line.type === "ai-title" && str(entry.aiTitle)) {
    line.title = { kind: "ai", title: entry.aiTitle as string };
  }

  if ((line.type === "user" || line.type === "assistant") && entry.message) {
    try {
      line.message = parseEntry(entry, line.toolResults);
    } catch {
      // Unexpected shape: the raw line is still archived.
    }
  }

  return line;
}

/** Flatten a tool_result's content to text. Images stay in the archived raw line. */
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (block && typeof block === "object") {
          if (block.type === "text" && typeof block.text === "string") return block.text;
          if (block.type === "image") return "[image]";
        }
        return JSON.stringify(block);
      })
      .join("\n");
  }
  return JSON.stringify(content);
}

function parseEntry(
  entry: TranscriptEntry,
  toolResults: ParsedToolResult[]
): ParsedMessage | null {
  if (!entry.uuid || !entry.sessionId || !entry.timestamp) return null;
  const timestamp = new Date(entry.timestamp);
  if (isNaN(timestamp.getTime())) return null;

  const role = entry.message.role ?? (entry.type as "user" | "assistant");
  let textContent = "";
  let thinkingContent: string | null = null;
  const toolCalls: ParsedToolCall[] = [];

  if (typeof entry.message.content === "string") {
    // Typed user prompts have string content
    textContent = entry.message.content;
  } else if (Array.isArray(entry.message.content)) {
    for (const block of entry.message.content as ContentBlock[]) {
      switch (block?.type) {
        case "text":
          textContent += (textContent ? "\n" : "") + block.text;
          break;
        case "thinking":
          thinkingContent =
            (thinkingContent ? thinkingContent + "\n" : "") + block.thinking;
          break;
        case "tool_use":
          toolCalls.push({
            id: block.id,
            name: block.name,
            input: JSON.stringify(block.input, null, 2),
            output: null,
          });
          break;
        case "tool_result":
          // Results come back in a user line, after the assistant line that made the call.
          toolResults.push({
            toolUseId: block.tool_use_id,
            output: toolResultText(block.content),
            isError: block.is_error === true,
          });
          break;
      }
    }
  }

  return {
    uuid: entry.uuid,
    sessionId: entry.sessionId,
    timestamp,
    role,
    textContent,
    thinkingContent,
    toolCalls,
    model: entry.message.model ?? null,
    cwd: entry.cwd,
    parentUuid: entry.parentUuid ?? null,
    isSidechain: entry.isSidechain === true,
    agentId: entry.agentId ?? null,
    gitBranch: entry.gitBranch || null,
    usage: entry.message.usage ? JSON.stringify(entry.message.usage) : null,
  };
}

export function parseTranscriptFile(filePath: string): ParsedMessage[] {
  return parseTranscriptContent(readFileSync(filePath, "utf-8"));
}

/**
 * Parse a whole transcript into messages, pairing each tool call with its
 * result. Storage does its own pairing (results usually arrive in a later
 * read than their call); this is for callers that have the full text.
 */
export function parseTranscriptContent(content: string): ParsedMessage[] {
  const text = content.endsWith("\n") ? content : content + "\n";
  const { lines } = parseTranscriptBuffer(Buffer.from(text, "utf-8"));

  const results = new Map<string, ParsedToolResult>();
  for (const line of lines) {
    for (const result of line.toolResults) results.set(result.toolUseId, result);
  }

  const messages: ParsedMessage[] = [];
  for (const line of lines) {
    if (!line.message) continue;
    for (const call of line.message.toolCalls) {
      const result = results.get(call.id);
      if (result) {
        call.output = result.output;
        call.isError = result.isError;
      }
    }
    messages.push(line.message);
  }
  return messages;
}
