import { appendFileSync, existsSync, mkdirSync, readFileSync, unwatchFile, watchFile, writeFileSync, type Stats } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { matchesKey, MouseRegion, Text } from "@earendil-works/pi-tui";
import { Type, type Message, type Static } from "@earendil-works/pi-ai";
import { config, DEFAULT_CONFIG, type Config } from "./config.js";
import {
  countReadFileLinesFromOffset,
  countReadFileLinesWithinTokenBudget,
  estimateLineTokens,
  estimateReadFileStats,
  estimateTokensSafe,
  readReadFileFull,
  resolveReadSourcePath,
  type ReadFileRange,
} from "./output-stream.js";
import { createUnlimitedBashToolDefinition } from "./unlimited-bash.js";
import { expandCodemodeToolResult } from "./codemode-output.js";

type PendingJump = { target: string; checkpointId: number; payload: string; taskCompleted: boolean; subagent: boolean; autoResume: boolean };
type PendingJumpOffer = { target: string; checkpointId: number; payload: string; allowed: boolean };
type BufferedToolOutput = {
  kind: "memory";
  content: any[];
  details: unknown;
  estimatedTokens: number;
  lineCount: number;
  toolName: string;
  label: string;
  // Tool call whose result carried the first page, and the tool call whose result
  // carried the post-jump size advisory. Both are branch membership probes, not IDs.
  carrierToolCallId: string;
  sizeNoticeToolCallId?: string;
  // File the output already lives in (Pi's bash/codemode spill), so an output that
  // cannot be paginated is handed over by path without writing a second copy.
  backingFile?: string;
  // File written by `dumpUnpaginableOutput()`; reused by later attempts on the same output.
  dumpedFile?: string;
  maxLineTokensCache?: number;
};
type ClippedRead = { offset: number; requestedLines?: number; actualLines: number };
const EXTENSION_TYPE = "pi-voluntary-compaction";
const CONFIG_ENTRY_TYPE = "pi-voluntary-compaction-config";
const CONFIG_FILE_KEY = "voluntaryCompaction";
// Private local switch for detailed interceptor diagnostics; keep disabled by default.
const ENABLE_INTERCEPTOR_LOGGING = false;
// These tools are bookkeeping for this extension, not conversation content.
// Ignore their calls/results when choosing the latest meaningful checkpoint target.
const INTERNAL_TOOLS = new Set([
  "checkpoint_create", "checkpoint_jump", "checkpoint_list",
]);
const CHECKPOINT_JUMP_TOOL_NAMES = ["checkpoint_jump"] as const;
// Tools whose execution writes files to disk. The model has already paid for the
// full content in the assistant message before the tool runs, so an abort at any
// point from the first streamed token of the call until its result is finalized
// discards work that is already committed (bug14: a chapters.json write returned
// "Operation aborted" and the file never existed). Hard pressure defers to these
// calls and fires once the mutation is safely on disk.
const FILE_MUTATING_TOOL_NAMES = ["write", "edit"] as const;

// pi's fixed output margin, used when `outputMarginFloorTokens` is null.
const PI_OUTPUT_MARGIN_TOKENS = 4096;

// Accepted range for the forced-jump output floor. The minimum is only a safety
// sliver: the terminal-wall check already raises a smaller floor to its own
// 512-token reserve, so a value below that never shrinks the real margin.
const OUTPUT_MARGIN_FLOOR_MIN_TOKENS = 128;
const OUTPUT_MARGIN_FLOOR_MAX_TOKENS = 8192;

// Tier-2 advisory injected once after the write that crossed the emergency
// margin landed. Exact text: the model must not attempt another write.
const EMERGENCY_WRITE_ADVISORY = "[The issued write was completed. Workspace utilization does not allow another write to be done safely. You must jump immediately!]";

// Injected instead when the mutation never ran at all: a streamed write/edit whose
// growing arguments projected the prompt into the emergency zone is aborted before
// its tool call can execute, so no file changed and the composed content is gone.
// Deliberately terse and alarming: the agent must read this as "the world is burning,
// there is no room for anything, jump now" rather than weigh options. Silence needs no
// instruction - the abort already forces thinking off and the injected header supplies a
// one-line <think> block - and the checkpoint list follows this advisory, so the jump
// target never has to be named here.
const EMERGENCY_STREAM_ABORT_ADVISORY = "[The workspace utilization is critical and will not allow your write to complete, your changes were discarded! You must jump to an earlier checkpoint now!]";

// A thinking block that streams past the hard threshold spends the output budget the
// forced jump needs: bug2 lost its job to 15k characters of reasoning followed by a
// `checkpoint_jump` truncated by the output cap. Same tone as the advisory above — the
// abort already turned thinking off, so this only says why and what to emit next.
const REASONING_STREAM_ABORT_ADVISORY = "[Your reasoning was interrupted because the workspace reached its limit. Thinking is now off: emit the checkpoint_jump payload immediately, with no further reasoning.]";

const isFileMutatingToolName = (toolName: unknown): boolean =>
  FILE_MUTATING_TOOL_NAMES.includes(toolName as (typeof FILE_MUTATING_TOOL_NAMES)[number]);

// Tool names stream incrementally, so a prefix cannot decide the tool yet.
// true: a known mutating tool. false: a tool known not to mutate files.
// null: the streamed name is still unresolved, so nothing is decided.
const streamedMutationNameSignal = (toolName: unknown): boolean | null => {
  if (typeof toolName !== "string" || !toolName) return null;
  if (isFileMutatingToolName(toolName)) return true;
  if (FILE_MUTATING_TOOL_NAMES.some((name) => name.startsWith(toolName))) return null;
  return false;
};
// A headless session is one that cannot deliver a turn the client did not ask for.
// That is every print-mode process (`pi -p`, `--mode json`, and any launch without a
// TTY) plus every spawned pi-subagents child. Pi's own `ctx.mode` decides the first
// half; the header's parentSession is necessary but not sufficient for the second:
// branched or forked main sessions inherit a parentSession too, and server-hosted
// sessions report hasUI=false like children do. The short fresh history guards the
// header path and the pi-subagents prompt marker, visible at before_agent_start,
// settles the remaining ambiguous cases. The bound must stay above the handful of
// bootstrap entries a fresh child carries at session_start.
const HEADLESS_MAX_START_ENTRIES = 16;
// Prompt markers pi-subagents writes into every child prompt (replace mode
// adds "You are a pi coding agent sub-agent", append mode adds
// <sub_agent_context>); both modes always carry the <active_agent> tag.
const SUBAGENT_PROMPT_MARKERS = [
  '<active_agent name=',
  "You are a pi coding agent sub-agent",
  "<sub_agent_context>",
];
// The extension module instance is shared by every session in a server
// process, so the headless latch must be keyed per session id instead of
// living in a single module-level boolean (only the first session would ever
// run detection).
interface HeadlessLatch {
  headless: boolean;
  identity: string;
  detectedAt: string;
  source: string;
  signals: {
    parentSession: boolean;
    hasUI: boolean;
    startEntries: number;
    marker: boolean;
    mode: string | undefined;
  };
}
const headlessSessions = new Map<string, HeadlessLatch>();
// Identity strings recorded in the durable detection entry so a session file
// shows which contract was latched.
const HEADLESS_IDENTITY = "I am headless subagent";
const AGENT_IDENTITY = "I am agent";
// Key presence only means detection ran. `latchHeadlessSession` also records an
// interactive session — a main that carries a parent header, or a child file
// resumed with UI — so the latch must be read for its verdict, not its existence;
// testing the key made every such session lose its thresholds, reasoning buffer,
// emergency zone and stream interruptions as if it were a headless child.
function isHeadlessSession(sm: { getSessionId(): string }): boolean {
  return headlessSessions.get(sm.getSessionId())?.headless === true;
}
// Records one detection per session id: a durable session entry and the
// in-memory latch used for tool contracts and instructions. appendEntry is
// provided by each call site's pi handle.
function latchHeadlessSession(
  pi: { appendEntry(type: string, data: unknown): void },
  sessionId: string,
  headless: boolean,
  source: string,
  signals: HeadlessLatch["signals"],
): HeadlessLatch {
  const identity = headless ? HEADLESS_IDENTITY : AGENT_IDENTITY;
  const detectedAt = new Date().toISOString();
  const latch: HeadlessLatch = { headless, identity, detectedAt, source, signals };
  headlessSessions.set(sessionId, latch);
  pi.appendEntry(HEADLESS_SESSION_ENTRY_TYPE, {
    ...latch,
    maxStartEntries: HEADLESS_MAX_START_ENTRIES,
  });
  return latch;
}
const IMAGE_READ_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"]);
const SMALL_TOOL_OUTPUT_MAX_CHARS = 500;
const PASSIVE_ENTRIES = new Set(["custom", "label", "session_info", "model_change", "thinking_level_change"]);

type CheckpointJumpStreamState = "jump" | "unknown" | "other" | "none";
function checkpointJumpStreamState(message: any, finalized = false): CheckpointJumpStreamState {
  const calls = Array.isArray(message?.content)
    ? message.content.filter((part: any) => part?.type === "toolCall")
    : [];
  // During streaming, tool-call parts can temporarily disappear from partial
  // message snapshots. Distinguish that from a finalized response with no call
  // so the caller can retain any already-detected jump state.
  if (calls.length === 0) return finalized ? "other" : "none";

  let jumpCandidate = false;
  let unresolvedName = false;
  for (const call of calls) {
    const name = typeof call.name === "string" ? call.name : "";
    if (CHECKPOINT_JUMP_TOOL_NAMES.includes(name as (typeof CHECKPOINT_JUMP_TOOL_NAMES)[number])) {
      jumpCandidate = true;
    } else if (name && CHECKPOINT_JUMP_TOOL_NAMES.some((jumpName) => jumpName.startsWith(name))) {
      unresolvedName = true;
    } else if (!name) {
      unresolvedName = true;
    } else {
      // A mixed tool batch must not be protected just because it also contains
      // a checkpoint jump; non-jump calls remain subject to hard interruption.
      return "other";
    }
  }
  if (unresolvedName && !finalized) return "unknown";
  return jumpCandidate && !unresolvedName ? "jump" : "other";
}
const manager = (ctx: ExtensionContext) => ctx.sessionManager as unknown as SessionManager;

/**
 * Hard threshold that governs the current session. A headless subagent runs the lower
 * `headlessHardThresholdPercent`: its reasoning turn cannot be interrupted, so a thinking
 * step that starts close to the ceiling is the failure condition this extension has left,
 * and the wider buffer is what keeps the forced jump inside the output margin. Every
 * headless figure — workspace percentage, retrieval budget, tool-output advisory,
 * pagination, read chunk sizing — derives from this value instead of the main one, so the
 * child never believes it has room the parent would consider exhausted.
 */
function hardThresholdPercentFromSm(sm: { getSessionId(): string }): number {
  if (!isHeadlessSession(sm)) return config.hardThresholdPercent;
  const headless = config.headlessHardThresholdPercent;
  if (!Number.isFinite(headless) || headless <= 0) return config.hardThresholdPercent;
  return Math.min(headless, config.hardThresholdPercent);
}

function hardThresholdPercentFor(ctx: ExtensionContext): number {
  return hardThresholdPercentFromSm(manager(ctx));
}

/**
 * Reasoning buffer that applies to the current session. A headless child turns thinking off when
 * its hard limit fires, so no reasoning turn has to fit under that threshold; withholding the
 * buffer anyway made its label saturate and its read budget run out about 2.5 points before the
 * hard trigger, leaving a dead band where every read was refused and `checkpoint_create` reported
 * 100 % while pressure stayed soft. A child therefore measures every workspace figure against its
 * hard threshold itself, so the label, the read budget and the forced jump all trip at the same
 * instant.
 */
function reasoningBufferPercentFor(ctx: ExtensionContext): number {
  return isHeadlessSession(manager(ctx)) ? 0 : config.workspaceReasoningBufferPercent;
}

/**
 * Soft advisory threshold that governs the current session. A headless child runs the lower
 * `headlessSoftThresholdPercent`: it has no emergency band and its reasoning cannot be interrupted,
 * so the advisory fires earlier and the whole span down to the child's hard limit is left to the
 * forced jump payload.
 */
function softThresholdPercentFromSm(sm: { getSessionId(): string }): number {
  if (!isHeadlessSession(sm)) return config.softThresholdPercent;
  const headless = config.headlessSoftThresholdPercent;
  if (!Number.isFinite(headless) || headless < 0) return config.softThresholdPercent;
  return Math.min(headless, hardThresholdPercentFromSm(sm));
}

function softThresholdPercentFor(ctx: ExtensionContext): number {
  return softThresholdPercentFromSm(manager(ctx));
}

// True when the run that just ended cannot hand its parent an answer: no assistant
// response at all, one the runtime aborted or failed, or an empty stream (no text
// and no tool call). bug1: the hard-limit abort replaced both the verification
// command and the answer turn, so the child's last assistant message was empty and
// pi-subagents reported the extension's own notice as the subagent result.
function runEndedWithoutAnswer(sm: SessionManager): boolean {
  const branch = sm.getBranch();
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index] as unknown as Record<string, any>;
    if (!entry || entry.type !== "message") continue;
    const message = entry.message as Record<string, any> | undefined;
    if (!message || message.role !== "assistant") continue;
    if (message.stopReason === "aborted" || message.stopReason === "error") return true;
    const content = Array.isArray(message.content)
      ? message.content as Array<Record<string, any>>
      : typeof message.content === "string" ? [{ type: "text", text: message.content }] : [];
    const hasText = content.some((part) => part
      && (part.type === "text" || part.type === "thinking")
      && String(part.text ?? part.thinking ?? "").trim().length > 0);
    const hasToolCall = content.some((part) => part && (part.type === "toolCall" || part.type === "tool_use"));
    return !hasText && !hasToolCall;
  }
  return true;
}
const textResult = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
// A jump payload is the only state that survives the branch prune. Weak models
// sometimes submit a placeholder (e.g. "-- payload omited --") instead of real
// state; accepting it destroys the conversation irrecoverably, so reject it.
const MIN_PAYLOAD_CHARS = 40;
function jumpPayloadError(payload: string): string | undefined {
  const trimmed = payload.trim();
  if (!trimmed) return "The payload is empty. Write a payload that preserves relevant knowledge since the checkpoint and includes planned next steps, then call the jump tool again.";
  if (trimmed.length < MIN_PAYLOAD_CHARS) return `The payload is too short (${trimmed.length} characters). It must preserve relevant knowledge since the checkpoint and include planned next steps. Expand it and call the jump tool again; no jump was performed.`;
  return undefined;
}
const payloadResult = (text: string, payload: string) => ({
  content: [{ type: "text" as const, text }],
  // Nothing reads these details, and `payloadAsUserMessage` already stores the payload
  // as the injected user message, so echoing it here would write a third copy of every
  // payload to the session file. Off keeps the entry exactly as it was.
  details: config.payloadAsUserMessage ? {} : { payload },
});

function isImageReadPath(input: string, cwd: string): boolean {
  try {
    return IMAGE_READ_EXTENSIONS.has(extname(resolveReadSourcePath(input, cwd)).toLowerCase());
  } catch {
    return IMAGE_READ_EXTENSIONS.has(extname(input).toLowerCase());
  }
}

function estimateTextTokens(text: string): number {
  return estimateTokensSafe(text);
}

function estimateContentTokens(content: readonly any[]): number {
  return content.reduce((total, part) =>
    total + (part?.type === "text" && typeof part.text === "string" ? estimateTextTokens(part.text) : 0), 0);
}

function contentText(content: readonly any[]): string {
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("");
}

function isSmallSingleLineToolOutput(content: readonly any[]): boolean {
  // Only exempt plain-text statuses; preserve the size guard for image or other
  // non-text payloads even if their accompanying text is short.
  if (!content.every((part) => part?.type === "text" && typeof part.text === "string")) return false;
  const text = content.map((part) => part.text as string).join("");
  if (text.length > SMALL_TOOL_OUTPUT_MAX_CHARS) return false;

  const lines = text.split(/\r\n|[\r\n\u2028\u2029]/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.length <= 1;
}

function formatClippedReadNotice(read: ClippedRead): string {
  return `[Your read was clipped to fit the available workspace. You must not make further attempts to read until you Jump to a previous checkpoint; then continue reading at offset=${read.offset + read.actualLines}.]`;
}

function formatReadContinuationNotice(remainingLines: number, nextOffset: number): string {
  return `[${remainingLines} more lines in file. Use offset=${nextOffset} to continue.]`;
}

function appendBottomNotice(text: string, notice: string): string {
  const body = text.replace(/[\r\n]+$/, "");
  return body ? `${body}\n\n${notice}` : notice;
}

function appendNoticeToContent(content: readonly any[], notice: string): any[] {
  const result = content.map((part) => ({ ...part }));
  for (let index = result.length - 1; index >= 0; index--) {
    if (result[index].type === "text" && typeof result[index].text === "string") {
      // Replace Pi's generic continuation footer: it doesn't mention that the
      // requested limit was clipped and competes with the jump instruction.
      const text = result[index].text
        .replace(/\s*\[\d+ more lines in file\. Use offset=\d+ to continue\.\]\s*$/, "");
      result[index].text = appendBottomNotice(text, notice);
      return result;
    }
  }
  result.push({ type: "text", text: notice });
  return result;
}

function textLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

// A captured output is identified to the user by one short line: the tool call that
// produced it when the call carries a readable argument (a bash command, a read
// path), otherwise the beginning of the output itself.
const OUTPUT_LABEL_CHARACTERS = 32;
const OUTPUT_ROW_CHARACTERS = 96;

function inlineText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function singleLineExcerpt(value: string, limit = OUTPUT_LABEL_CHARACTERS): string {
  const collapsed = inlineText(value);
  if (!collapsed) return "";
  const characters = Array.from(collapsed);
  return characters.length > limit ? `${characters.slice(0, limit).join("")}…` : collapsed;
}

function toolInvocationLabel(toolName: string, input: unknown): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "";
  const record = input as Record<string, unknown>;
  // Prefer the argument that names the work: a shell command, a file, a pattern.
  const preferred = toolName === "read" ? ["path", "file_path"] : ["command", "cmd", "path", "file_path", "pattern", "query", "url", "prompt"];
  for (const key of preferred) {
    const value = record[key];
    if (typeof value === "string") {
      const excerpt = singleLineExcerpt(value);
      if (excerpt) return excerpt;
    }
  }
  for (const value of Object.values(record)) {
    if (typeof value !== "string") continue;
    const excerpt = singleLineExcerpt(value);
    if (excerpt) return excerpt;
  }
  return "";
}

function outputLabel(toolName: string, input: unknown, content: readonly any[]): string {
  return toolInvocationLabel(toolName, input)
    || singleLineExcerpt(contentText(content))
    || "(non-text output)";
}

// One selectable row per captured output or checkpoint: never wraps, never scrolls.
function fitOneLine(value: string, limit = OUTPUT_ROW_CHARACTERS): string {
  const characters = Array.from(value.replace(/\s+/g, " ").trim());
  return characters.length > limit ? `${characters.slice(0, Math.max(1, limit - 1)).join("")}…` : characters.join("");
}

function countLinesWithinTokenBudget(text: string, offset: number, tokenBudget: number): number {
  if (tokenBudget <= 0) return 0;
  const lines = textLines(text);
  let usedTokens = 0;
  let count = 0;
  for (const line of lines.slice(Math.max(0, offset - 1))) {
    const lineTokens = estimateLineTokens(line);
    if (usedTokens + lineTokens > tokenBudget) break;
    usedTokens += lineTokens;
    count++;
  }
  return count;
}

function paginateContentByLines(content: readonly any[], offset: number, limit: number): string {
  const text = contentText(content);
  const lines = textLines(text);
  const start = Math.max(0, offset - 1);
  const end = Math.min(lines.length, start + limit);
  const selected = lines.slice(start, end);
  const page = selected.join("\n");
  return end < lines.length && selected.length ? `${page}\n` : page;
}

function countOutputLinesWithinBudget(output: BufferedToolOutput, offset: number, tokenBudget: number): number {
  return countLinesWithinTokenBudget(contentText(output.content), offset, tokenBudget);
}

function formatOutputPage(
  pageText: string,
  id: number,
  offset: number,
  pageLines: number,
  totalLines: number,
  pageNotice?: string,
  restateSize?: boolean,
  requestedEnd?: number,
): string {
  const nextOffset = offset + pageLines;
  // A page can meet the tail in three different ways, and each leaves the agent with a
  // different doubt. Starting beyond the last line delivers nothing at all, so the size is
  // the only useful fact to return. An over-run that still starts inside the output hands
  // over real lines; it reads as an ordinary last page and adds the size, because overshoot
  // is usually a miscount rather than a fault and an alarming notice invites diagnostic reads
  // that cost more than the one line they save. A page landing exactly on the last line
  // leaves no doubt about the boundary, so naming the size there repeats what shows.
  if (offset > totalLines) {
    return appendBottomNotice(pageText, `[Your read was out of bounds, total output size is ${totalLines} lines.]`);
  }
  const endsAtTail = nextOffset > totalLines;
  // An omitted limit is sized to the lines that remain, so only an explicit limit can ask
  // for lines past the end.
  const clippedPastTail = requestedEnd !== undefined && requestedEnd > totalLines;
  const continuation = endsAtTail
    ? "The last page was exhausted."
    : `To continue, call 'output_receive_paginate' with id ${id}, offset ${nextOffset} and a suitable limit.`;
  // `pageNotice` frames the page being handed out, so it leads; the size trails behind the
  // instruction the agent has to act on. Tense carries a fact of its own: the count `was`
  // once the output is fully read, and `is` while lines remain. A jump that wiped the page
  // carrying the size asks for the restatement (`restateSize`).
  const sentences: string[] = [];
  if (pageNotice) sentences.push(`${pageNotice}.`);
  sentences.push(continuation);
  if (endsAtTail && clippedPastTail) {
    // The over-run already ends the output, so its size sentence is past tense and no
    // separate restatement follows it.
    sentences.push(`Total output size was ${totalLines} lines.`);
  } else if (restateSize) {
    sentences.push(`Total output size ${endsAtTail ? "was" : "is"} ${totalLines} lines.`);
  }
  return appendBottomNotice(pageText, `[${sentences.join(" ")}]`);
}

// The page handed out at capture time names the total size ("showing lines 1-N of
// TOTAL"). A jump that rewinds past the captured tool result wipes that page, and an
// agent which only kept the output ID in its payload then has no end boundary: it
// paginates past the tail and triangulates where the output stopped. Re-state the
// size on the first page delivered after such a wipe; every later page on the same
// branch already has that sentence in context, so this stays a one-line-per-jump cost.
function toolResultOnBranch(sm: SessionManager, toolCallId: string): boolean {
  return sm.getBranch().some((entry: any) => entry.type === "message"
    && entry.message?.role === "toolResult"
    && entry.message.toolCallId === toolCallId);
}

function shouldRestateOutputSize(sm: SessionManager, output: BufferedToolOutput): boolean {
  if (toolResultOnBranch(sm, output.carrierToolCallId)) return false;
  const advised = output.sizeNoticeToolCallId;
  // The agent has already been told the size on this branch when that result is still
  // reachable; only a jump can put it off-branch again.
  if (advised !== undefined && toolResultOnBranch(sm, advised)) return false;
  return true;
}

function markOutputSizeNoticeDelivered(output: BufferedToolOutput, toolCallId: string): void {
  // The page becomes the tool result of this very call, so a later paginate on the same
  // branch finds it and stays quiet; only another jump can hide it again.
  output.sizeNoticeToolCallId = toolCallId;
}

function outputPageWithinBudget(
  output: BufferedToolOutput,
  id: number,
  offset: number,
  tokenBudget: number,
  pageNotice?: (lineCount: number) => string,
): { text: string; lineCount: number } | null {
  const remainingLines = Math.max(0, output.lineCount - offset + 1);
  const maxLines = Math.min(remainingLines, countOutputLinesWithinBudget(output, offset, tokenBudget));
  for (let lineCount = maxLines; lineCount > 0; lineCount--) {
    const pageText = paginateContentByLines(output.content, offset, lineCount);
    const text = formatOutputPage(pageText, id, offset, lineCount, output.lineCount, pageNotice?.(lineCount));
    if (estimateTextTokens(text) <= tokenBudget) return { text, lineCount };
  }
  return null;
}

// Pagination is strictly line-based, so one line larger than the page budget is
// atomic: no offset or limit can deliver part of it. Jumping frees workspace but
// never shrinks the line, so the only recovery is a file the agent can slice with
// `sed -n`/`cut` - not another doomed pagination attempt.
function maxLineTokenCount(output: BufferedToolOutput): number {
  if (output.maxLineTokensCache === undefined) {
    let largest = 0;
    for (const line of textLines(contentText(output.content))) {
      const tokens = estimateLineTokens(line);
      if (tokens > largest) largest = tokens;
    }
    output.maxLineTokensCache = largest;
  }
  return output.maxLineTokensCache;
}

function chunkedFileNotice(path: string): string {
  return `Output contained excessively long line and can't be paginated, you can read it in chunks at '${path}'.`;
}

async function dumpUnpaginableOutput(output: BufferedToolOutput): Promise<string | null> {
  for (const path of [output.backingFile, output.dumpedFile]) {
    if (path && existsSync(path)) return path;
  }
  const path = join(tmpdir(), `pi-vc-output-${randomBytes(8).toString("hex")}.txt`);
  try {
    await writeFile(path, contentText(output.content), "utf8");
    output.dumpedFile = path;
    return path;
  } catch {
    return null;
  }
}

// Returns the chunked-file notice when this output can never be paginated, or null
// to keep the usual "jump and retry" advice. `atHoldTime` is the stricter question:
// a retrieve call budgets against live workspace alone (no configured cap), so a
// line that could still fit in the largest workspace this session can free must get
// its chance instead of being dumped unseen. Once pagination has already refused the
// page, a line over the configured maximum will never fit and is dumped right away.
async function unpaginableOutputNotice(
  output: BufferedToolOutput,
  ctx: ExtensionContext,
  atHoldTime: boolean,
): Promise<string | null> {
  const lineTokens = maxLineTokenCount(output);
  if (lineTokens <= config.maxToolOutputTokens) return null;
  if (atHoldTime) {
    const bestCase = maxAdvisoryWorkspaceTokens(ctx);
    if (bestCase === null || lineTokens <= bestCase) return null;
  }
  const path = await dumpUnpaginableOutput(output);
  return path ? chunkedFileNotice(path) : null;
}

// The id is declared as text so it streams before the payload — providers order
// streamed properties by type, strings first — and the TUI renders whatever the
// parsed partial arguments hold. A model may still send a bare number, and pi
// coerces it; accept both so the TUI never shows `#?` for an id it already has.
export function jumpCallTargetLabel(args: any): string {
  const raw = args?.target;
  const text = typeof raw === "string" ? raw.trim() : typeof raw === "number" ? String(raw) : "";
  return /^-?\d{1,6}$/.test(text) ? `#${Number(text)}` : "#?";
}

// Read a checkpoint id out of the raw JSON text a jump call has streamed so far.
// Only a terminated value is decidable: `{"target":"1` and `{"target":1` are
// prefixes of `"14"`, so judging an in-flight id would abort a valid jump to #14
// after its first digit. Payload text arrives JSON-escaped, so a literal
// `"target"` quoted inside the payload reads as \"target\" and cannot match.
export function streamedJumpTargetId(argText: string): number | undefined {
  const match = /(?<!\\)"target"\s*:\s*(?:"(-?\d{1,6})"|(-?\d{1,6})(?=[\s,}]))/.exec(argText);
  if (!match) return undefined;
  const value = Number(match[1] ?? match[2]);
  return Number.isSafeInteger(value) ? value : undefined;
}

function renderJumpCall(toolName: string, args: any, theme: any, context: any): Text {
  const target = jumpCallTargetLabel(args);
  const payload = typeof args?.payload === "string" ? args.payload : "";
  const title = theme.fg("toolTitle", theme.bold(`${toolName} `));
  if (context?.expanded) {
    return new Text(`${title}${theme.fg("accent", target)}\n${theme.fg("muted", "payload:")}\n${payload}`, 0, 0);
  }
  const text = `${title}${theme.fg("accent", target)}${theme.fg("muted", ` (payload carried forward; ${payload.length} chars)`)}`;
  return new Text(text, 0, 0);
}

function renderJumpResult(result: any, _options: { expanded: boolean }, _theme: any): Text {
  // With the feature off the branch summary carries the payload, and with it on the
  // injected payload message does; either way keep the result compact so expanding it
  // does not print the same payload a second time.
  const text = result.content?.find((part: any) => part.type === "text")?.text ?? "";
  return new Text(text, 0, 0);
}

// Retrieval results are the page content itself, so the generic TUI fallback
// would print raw page lines (or one wrapped single-line blob) on every call.
// Render a one-line summary collapsed and the page only when expanded.
type ReceivePageDetails = {
  outputId?: unknown;
  offset?: unknown;
  limit?: unknown;
  totalLines?: unknown;
  nextOffset?: unknown;
};
type ReceiveFullDetails = { outputReceive?: { outputId?: unknown; totalLines?: unknown } };

function finiteInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : undefined;
}

function resultText(content: readonly any[]): string {
  return content.filter((part: any) => part?.type === "text").map((part: any) => part.text).join("\n");
}

function resultImageCount(content: readonly any[]): number {
  return content.filter((part: any) => part?.type === "image").length;
}

// pi fails every tool call of a response that stopped at the output cap with this
// notice (pi-agent-core `failToolCallsFromTruncatedMessage`) and keeps looping:
// the turn is not fatal, so a forced jump whose payload cannot fit regenerates in
// full, truncates again, and burns the same tokens until the provider gives up.
const TRUNCATED_TOOL_CALL_NOTICE = "hit the output token limit";

function toolResultNoticeText(result: unknown): string {
  if (typeof result === "string") return result;
  const content = (result as { content?: unknown } | null | undefined)?.content;
  if (Array.isArray(content)) return resultText(content);
  return typeof content === "string" ? content : "";
}

// A context window reported as 0 or less means "unknown", not "tiny": pi reports
// it that way for a model with no configured window. `??` keeps such a zero, so a
// fallback written that way silently disables whatever sizing depends on it.
function positiveTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
}

function renderReceiveCall(toolName: string, args: any, theme: any): Text {
  const title = theme.fg("toolTitle", theme.bold(`${toolName} `));
  const id = finiteInt(args?.id);
  const idText = id === undefined ? theme.fg("muted", "#?") : theme.fg("accent", `#${id}`);
  const offset = finiteInt(args?.offset);
  const limit = finiteInt(args?.limit);
  const range = offset === undefined ? ""
    : theme.fg("muted", limit === undefined ? ` lines ${offset}+` : ` lines ${offset}-${offset + limit - 1}`);
  return new Text(`${title}${idText}${range}`, 0, 0);
}

function renderReceiveFullResult(result: any, options: { expanded: boolean }, theme: any): Text {
  const content = Array.isArray(result?.content) ? result.content : [];
  const text = resultText(content);
  if (options.expanded) return new Text(text, 0, 0);
  const details = result?.details as ReceiveFullDetails | undefined;
  const outputId = finiteInt(details?.outputReceive?.outputId);
  // No retrieval metadata means this is a rejection or error message, which is
  // short and must stay visible collapsed.
  if (outputId === undefined) return new Text(text, 0, 0);
  const totalLines = finiteInt(details?.outputReceive?.totalLines);
  const images = resultImageCount(content);
  const parts = [totalLines === undefined ? "full output" : `${totalLines} line${totalLines === 1 ? "" : "s"}`];
  if (images > 0) parts.push(`${images} image${images === 1 ? "" : "s"}`);
  const summary = `Received full output #${outputId} (${parts.join(", ")})`;
  return new Text(theme.fg("muted", summary), 0, 0);
}

function renderReceivePageResult(result: any, options: { expanded: boolean }, theme: any): Text {
  const content = Array.isArray(result?.content) ? result.content : [];
  const text = resultText(content);
  if (options.expanded) return new Text(text, 0, 0);
  const details = result?.details as ReceivePageDetails | undefined;
  const outputId = finiteInt(details?.outputId);
  const offset = finiteInt(details?.offset);
  const limit = finiteInt(details?.limit);
  const totalLines = finiteInt(details?.totalLines);
  const nextOffset = finiteInt(details?.nextOffset);
  if (outputId === undefined || offset === undefined || limit === undefined) {
    return new Text(text, 0, 0);
  }
  const lastLine = offset + Math.max(1, limit) - 1;
  const totals = totalLines === undefined ? "" : ` of ${totalLines}`;
  const continuation = totalLines === undefined || nextOffset === undefined ? ""
    : nextOffset > totalLines ? "; final page" : `; next offset ${nextOffset}`;
  const summary = `Received lines ${offset}-${lastLine}${totals} (output #${outputId}${continuation})`;
  return new Text(theme.fg("muted", summary), 0, 0);
}

function withReceiveFullDetails(details: unknown, outputId: number, totalLines: number): unknown {
  const base = details && typeof details === "object" && !Array.isArray(details)
    ? details as Record<string, unknown>
    : {};
  return { ...base, outputReceive: { outputId, totalLines } };
}

function usagePercent(ctx: ExtensionContext): number | null {
  const usage = ctx.getContextUsage();
  if (!usage) return null;
  if (typeof usage.percent === "number") return usage.percent;
  return usage.contextWindow > 0 && usage.tokens != null ? usage.tokens / usage.contextWindow * 100 : null;
}

// Use the same conservative offline estimator for prefix accounting; the
// provider tokenizer is unavailable and Pi's utility subpath is not resolvable
// in every supported installation.
function estimatePiTextTokens(text: string): number {
  return estimateTokensSafe(text);
}

// An image block is not text, and the flat figure this extension charged for one
// was large enough to cross the whole emergency band on its own. pi's own
// estimator charges 4800 *chars* (1200 tokens); this file charged 4800 *tokens*,
// four times as much, while a 1920x1080 screenshot bills roughly 1.5-1.9k on the
// provider that resizes by area. On a 72k window with the default emergency
// margin (6000 + 1024) the band between the hard threshold and the emergency
// line is ~3.8k tokens, so one over-counted screenshot alone pushed the measured
// figure past the hard limit thousands of tokens before the zone it was blamed
// for armed. Charge the area the provider bills instead, pessimistically: an
// over-count only arms pressure a little early, an under-count is what lets a
// turn cross the emergency line unseen.
const IMAGE_TOKEN_FLOOR = 1024;
const IMAGE_TOKEN_CAP = 4800;

// Anthropic resizes to at most 1568 px on the long edge and ~1.15 MP, then bills
// width*height/750. OpenAI scales the short edge to 768 (long edge capped at
// 2048) and bills 85 + 170 per 512 px tile. The larger of the two is the
// pessimistic figure for any supported provider; Gemini's flat 258 never wins.
function imageAreaTokens(width: number, height: number): number {
  if (!(width > 0) || !(height > 0)) return IMAGE_TOKEN_FLOOR;
  const pixels = width * height;
  const anthropicScale = Math.min(1, 1568 / Math.max(width, height), Math.sqrt(1_150_000 / pixels));
  const scaledPixels = (width * anthropicScale) * (height * anthropicScale);
  const areaTokens = Math.ceil(scaledPixels / 750);
  const openaiScale = Math.min(1, 768 / Math.min(width, height), 2048 / Math.max(width, height));
  const tiles = Math.ceil((width * openaiScale) / 512) * Math.ceil((height * openaiScale) / 512);
  return Math.max(areaTokens, 85 + 170 * tiles);
}

// Base64 payloads run to megabytes; only the header is needed here, so decode a
// prefix. `Buffer` is present in every pi runtime, `atob` is the fallback.
function base64PrefixBytes(data: string, byteLength: number): Uint8Array | null {
  const chars = Math.min(data.length, Math.ceil(byteLength / 3) * 4);
  if (chars < 4) return null;
  const slice = chars >= data.length ? data : data.slice(0, chars);
  try {
    if (typeof Buffer !== "undefined") {
      const decoded = Buffer.from(slice, "base64");
      return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
    }
    const binary = atob(slice);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  let index = 2;
  while (index + 9 < bytes.length) {
    if (bytes[index] !== 0xff) { index += 1; continue; }
    // Marker fill bytes are legal padding before a marker.
    while (index < bytes.length && bytes[index + 1] === 0xff) index += 1;
    const marker = bytes[index + 1];
    if (marker === undefined) return null;
    if (marker === 0xda || marker === 0xd9) return null; // start of scan / end of image
    // Standalone markers carry no length; SOF markers (C0-CF except C4/C8/CC) do.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { index += 2; continue; }
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    const segmentLength = (bytes[index + 2] << 8) | bytes[index + 3];
    if (isSof) {
      const height = (bytes[index + 5] << 8) | bytes[index + 6];
      const width = (bytes[index + 7] << 8) | bytes[index + 8];
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (!(segmentLength >= 2)) return null;
    index += 2 + segmentLength;
  }
  return null;
}

function imageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const be32 = (offset: number) =>
    ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
  const le16 = (offset: number) => bytes[offset] | (bytes[offset + 1] << 8);
  const le24 = (offset: number) => bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
  const fourcc = (offset: number) =>
    `${String.fromCharCode(bytes[offset])}${String.fromCharCode(bytes[offset + 1])}`
    + `${String.fromCharCode(bytes[offset + 2])}${String.fromCharCode(bytes[offset + 3])}`;
  if (bytes.length < 24) return null;
  // PNG
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && fourcc(12) === "IHDR") {
    const width = be32(16);
    const height = be32(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  // GIF
  if (fourcc(0) === "GIF8") {
    const width = le16(6);
    const height = le16(8);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  // BMP
  if (fourcc(0) === "BM" && be32(12) >= 12) {
    const width = be32(18);
    const rawHeight = be32(22);
    const height = rawHeight > 0 ? rawHeight : (rawHeight >>> 0);
    return width > 0 && height > 0 && height < 0x40000000 ? { width, height } : null;
  }
  // WebP: RIFF....WEBP + a VP8 / VP8L / VP8X chunk.
  if (fourcc(0) === "RIFF" && fourcc(8) === "WEBP") {
    const chunk = fourcc(12);
    if (chunk === "VP8X" && bytes.length >= 30) {
      return { width: le24(24) + 1, height: le24(27) + 1 };
    }
    if (chunk === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
      const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8 " && bytes.length >= 30
      && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      return { width: le16(26) & 0x3fff, height: le16(28) & 0x3fff };
    }
    return null;
  }
  // JPEG
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegDimensions(bytes);
  return null;
}

// Parsed dimensions are cached: an unanchored measurement walks the whole visible
// context, and a screenshot-heavy branch would otherwise re-decode the same
// megabytes of base64 on every pressure evaluation. The key is cheap and unique
// enough here (mime + length + header), and the map is bounded.
const imageDimensionCache = new Map<string, number>();

export function estimateImageBlockTokens(block: any): number {
  const raw = typeof block?.data === "string" ? block.data : "";
  if (!raw) return IMAGE_TOKEN_CAP;
  const data = raw.startsWith("data:") && raw.includes(",") ? raw.slice(raw.indexOf(",") + 1) : raw;
  const mimeType = typeof block?.mimeType === "string" ? block.mimeType : "";
  const key = `${mimeType}:${data.length}:${data.slice(0, 64)}`;
  const cached = imageDimensionCache.get(key);
  if (cached !== undefined) return cached;
  // A JPEG with a large EXIF thumbnail can hide its SOF marker past the first
  // header read, so widen the prefix until the frame is found or the payload ends.
  let estimate: number | null = null;
  for (const prefix of [256, 8192, 0]) {
    const bytes = base64PrefixBytes(data, prefix === 0 ? data.length : prefix);
    if (!bytes || bytes.length < 4) break;
    const dimensions = imageDimensions(bytes);
    if (dimensions) {
      estimate = Math.min(IMAGE_TOKEN_CAP,
        Math.max(IMAGE_TOKEN_FLOOR, imageAreaTokens(dimensions.width, dimensions.height)));
      break;
    }
    if (prefix === 0) break;
  }
  // Unrecognized encoding: keep the old flat charge rather than let the block
  // look nearly free. It is the pessimistic direction, so it can only delay.
  const value = estimate ?? IMAGE_TOKEN_CAP;
  if (imageDimensionCache.size >= 512) imageDimensionCache.delete(imageDimensionCache.keys().next().value as string);
  imageDimensionCache.set(key, value);
  return value;
}

// Anything that is not text on these paths is an image in practice; an unknown
// block type keeps the previous flat charge so a new pi content type can never
// silently read as free.
function estimateNonTextBlockTokens(block: any): number {
  return block?.type === "image" ? estimateImageBlockTokens(block) : IMAGE_TOKEN_CAP;
}

export function estimatePiMessageTokens(message: Message): number {
  let tokens = 0;
  if (message.role === "user") {
    if (typeof message.content === "string") return estimatePiTextTokens(message.content);
    for (const block of message.content) {
      tokens += block.type === "text" ? estimatePiTextTokens(block.text) : estimateNonTextBlockTokens(block);
    }
    return tokens;
  }
  if (message.role === "toolResult") {
    for (const block of message.content) {
      tokens += block.type === "text" ? estimatePiTextTokens(block.text) : estimateNonTextBlockTokens(block);
    }
    return tokens;
  }
  for (const block of message.content) {
    if (block.type === "text") tokens += estimatePiTextTokens(block.text);
    else if (block.type === "thinking") tokens += estimatePiTextTokens(block.thinking);
    else tokens += estimateTokensSafe(`${block.name}${JSON.stringify(block.arguments)}`);
  }
  return tokens;
}

function unaffectablePrefixTokens(ctx: ExtensionContext): number {
  const branch = manager(ctx).getBranch();
  const firstUserIndex = branch.findIndex((entry) =>
    entry.type === "message" && entry.message.role === "user");
  if (firstUserIndex < 0) return 0;

  const firstUser = branch[firstUserIndex];
  if (firstUser.type !== "message" || firstUser.message.role !== "user") return 0;
  const firstAssistantIndex = branch.findIndex((entry, index) => index > firstUserIndex
    && entry.type === "message" && entry.message.role === "assistant");
  if (firstAssistantIndex >= 0) {
    const firstAssistant = branch[firstAssistantIndex];
    if (firstAssistant.type === "message" && firstAssistant.message.role === "assistant") {
      const usage = firstAssistant.message.usage;
      const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
      if (Number.isFinite(promptTokens) && promptTokens > 0) {
        // If multiple user messages were queued before the first response,
        // exclude those after the first one from the fixed prefix estimate.
        const laterUserTokens = branch.slice(firstUserIndex + 1, firstAssistantIndex)
          .filter((entry) => entry.type === "message" && entry.message.role === "user")
          .reduce((total, entry) => entry.type === "message"
            ? total + estimatePiMessageTokens(entry.message as Message)
            : total, 0);
        return Math.max(0, promptTokens - laterUserTokens);
      }
    }
  }

  // Fallback for providers that do not report input-token usage.
  return estimatePiTextTokens(ctx.getSystemPrompt()) + estimatePiMessageTokens(firstUser.message as Message);
}

function workspaceUsedPercent(ctx: ExtensionContext): number | null {
  const usage = ctx.getContextUsage();
  if (!usage || usage.contextWindow <= 0) return null;
  const tokens = usage.tokens ?? (usage.percent == null ? null : usage.percent / 100 * usage.contextWindow);
  const capacityPercent = hardThresholdPercentFor(ctx) - reasoningBufferPercentFor(ctx);
  if (tokens == null || !Number.isFinite(tokens) || capacityPercent <= 0) return null;
  const capacityTokens = usage.contextWindow * capacityPercent / 100;
  // This percentage is only shown to the agent. Remove the fixed prompt prefix
  // through its first user message from both usage and capacity, so the initial
  // feed history is 0% and later percentages measure only agent-affectable use.
  // Operational workspace calculations (retrieval limits and hard-pressure
  // checks) continue to use full usage.
  const prefixTokens = unaffectablePrefixTokens(ctx);
  const reportableTokens = Math.max(0, tokens - prefixTokens);
  const reportableCapacityTokens = capacityTokens - prefixTokens;
  if (reportableCapacityTokens <= 0) return reportableTokens === 0 ? 0 : 100;
  return Math.min(100, Math.max(0, reportableTokens / reportableCapacityTokens * 100));
}

// Raw workspace left before the hard threshold: every token of tool output
// beyond this is what exhausts the workspace and triggers the hard jump. The
// reasoning buffer deliberately does NOT shrink this figure — interception
// already bounds single results, so withholding ~3-5% of the window here only
// undersized the workspace. Pressure checks use this raw figure.
function retrievalWorkspaceTokens(ctx: ExtensionContext): number | null {
  const usage = ctx.getContextUsage();
  if (!usage || usage.contextWindow <= 0) return null;
  // The same structure-aware figure the emergency zone and the output margin are
  // measured against. pi's chars/4 count cannot tell that a tool result is C
  // source or JSON, so it quotes retrieval pages that are too big and lets the
  // workspace look unexhausted after reality already is; when nothing can be
  // measured the reported figure stands in.
  const reported = usage.tokens ?? (usage.percent == null ? null : usage.percent / 100 * usage.contextWindow);
  const measured = measuredContextTokens(ctx);
  const tokens = measured != null && Number.isFinite(measured) ? measured : reported;
  if (tokens == null || !Number.isFinite(tokens)) return null;
  return Math.floor(usage.contextWindow * hardThresholdPercentFor(ctx) / 100 - tokens);
}

// pi reports context usage as a structure-blind chars/4 count over the message
// list (`estimateContextTokens`, core/compaction), anchoring its projection on the
// last trustworthy assistant response and charging everything appended after it the
// same crude way. Chars/4 has no idea what the text is: C sources, JSON tool args
// and a 17k-character edit payload tokenize far denser than prose, so a session
// like bug1's is under-counted and the emergency zone opens later than it really
// did. The span after a fresh anchor is short — every response advances it, which
// is why bug1's per-turn drift stayed in the hundreds — but it is the whole context
// whenever usage cannot be anchored at all (after a compaction or context edit) and
// whenever an outgoing request is sized from a full serialization of the message
// list, which is how bug1's raised output cap collapsed to its 256-token floor.
// So measure with the enhanced estimator used everywhere else
// (src/output-stream.ts), anchored on the provider's own reported total for the
// last response — exact, tool schemas and wire framing included — and take every
// emergency decision against one boundary:
// `contextWindow - (emergencyWriteMargin + forced-jump output floor)` evaluated on
// the best figure available at that instant.
function reportedUsageTokens(message: unknown): number | null {
  if (!message || typeof message !== "object" || Array.isArray(message)) return null;
  const record = message as Record<string, any>;
  if (record.role !== "assistant" || !record.usage) return null;
  // Aborted and error responses never describe the context they were sent into.
  if (record.stopReason === "aborted" || record.stopReason === "error") return null;
  const usage = record.usage as Record<string, unknown>;
  const count = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  const tokens = count(usage.totalTokens)
    || count(usage.input) + count(usage.output) + count(usage.cacheRead) + count(usage.cacheWrite);
  return tokens > 0 ? tokens : null;
}

function projectedMessageTokens(message: unknown): number {
  if (!message || typeof message !== "object" || Array.isArray(message)) return 0;
  const content = (message as Record<string, any>).content;
  // System and other string-bodied entries; estimatePiMessageTokens assumes arrays.
  if (typeof content === "string") return estimatePiTextTokens(content);
  return estimatePiMessageTokens(message as Message);
}

// Read through a local shape: pi >= 1.x resolves a per-entry projection, older
// builds only the flat message list. Both are supported, and neither is assumed.
type ContextMessageSource = {
  buildSessionProjection?: () => { messages?: unknown[] };
  buildSessionContext: () => { messages?: unknown[] };
  getBranch: () => Array<{ id?: string; type?: string }>;
};

// Mirrors pi's staleness rule without needing a message-to-entry mapping: usage is
// only trustworthy when some assistant answered after the latest compaction or
// context edit, because anything recorded earlier describes a context that no
// longer exists. The anchor is the last usage-bearing message, so "any usage after
// the invalidator" and "the anchor entry is after the invalidator" are equivalent.
function reportedUsageIsStale(branch: Array<{ id?: string; type?: string }>): boolean {
  let invalidatorIndex = -1;
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const type = branch[index]?.type;
    if (type === "context_edit" || type === "compaction") {
      invalidatorIndex = index;
      break;
    }
  }
  return !branch.slice(invalidatorIndex + 1).some((entry) =>
    entry?.type === "message"
    && reportedUsageTokens((entry as Record<string, any>).message) !== null);
}

// The figure plus whether it is anchored. An anchored measurement is exact up to
// the anchor because the provider itself counted the system prompt, the tool
// schemas and the request framing there; only the span after it is estimated, so
// pi's structure-blind count cannot improve on it. Without an anchor the whole
// visible context is estimated and pi's figure survives only as a floor.
type ContextMeasurement = { tokens: number; anchored: boolean };

function measureSessionContextTokens(ctx: ExtensionContext): ContextMeasurement | null {
  const sm = manager(ctx) as unknown as ContextMessageSource;
  const projected = typeof sm.buildSessionProjection === "function"
    ? sm.buildSessionProjection()
    : null;
  const messages = Array.isArray(projected?.messages)
    ? projected.messages
    : (sm.buildSessionContext()?.messages ?? []);

  let anchorIndex = -1;
  let anchorTokens = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const reported = reportedUsageTokens(messages[index]);
    if (reported !== null) {
      anchorIndex = index;
      anchorTokens = reported;
      break;
    }
  }

  if (anchorIndex >= 0 && reportedUsageIsStale(sm.getBranch() ?? [])) {
    anchorIndex = -1;
    anchorTokens = 0;
  }

  if (anchorIndex < 0) {
    // Nothing to trust: charge the whole visible context, counting the current
    // system message once — pi's fallback shape with the better estimator.
    let currentSystem: unknown;
    for (const message of messages) {
      if ((message as Record<string, any> | null)?.role === "system") currentSystem = message;
    }
    let tokens = currentSystem ? projectedMessageTokens(currentSystem) : 0;
    for (const message of messages) {
      if ((message as Record<string, any> | null)?.role !== "system") {
        tokens += projectedMessageTokens(message);
      }
    }
    return { tokens, anchored: false };
  }

  let tokens = anchorTokens;
  for (let index = anchorIndex + 1; index < messages.length; index += 1) {
    tokens += projectedMessageTokens(messages[index]);
  }
  return { tokens, anchored: true };
}

// The streaming assistant message is not in the projection yet — pi persists a
// message at `message_end` — so this figure is exactly what the next provider
// request will carry, and a partially composed tool call is added on top of it by
// the caller that measures the stream. Cached per session shape: the figure only
// changes when an entry lands, never between chunks of one message.
let measuredContextCache: { key: string; tokens: number | null } = { key: "", tokens: null };

// The two figures behind the cached measurement, surfaced in every pressure dump:
// pi's structure-blind chars/4 count over the message list, and the figure this
// extension actually decides on. Their difference is the drift a code- or
// JSON-heavy session hides in the crude count — and it is what a future provider
// tokenizer plugged into `estimateTokensSafe` would close.
let lastContextMeasurement: {
  tokens: number | null;
  piChars4Tokens: number | null;
  anchored: boolean;
} = { tokens: null, piChars4Tokens: null, anchored: false };

function measuredContextTokens(ctx: ExtensionContext): number | null {
  const usage = ctx.getContextUsage();
  // pi reports `tokens: null` when no post-compaction response exists yet; that
  // unknown state must stay unknown here rather than become an estimate.
  if (!usage || usage.contextWindow <= 0 || usage.tokens == null) return null;
  const sm = manager(ctx);
  let key: string;
  try {
    key = `${sm.getSessionId()}:${sm.getLeafId()}:${sm.getBranch().length}`;
  } catch {
    return usage.tokens ?? null;
  }
  if (measuredContextCache.key !== key) {
    let measured: ContextMeasurement | null;
    try {
      measured = measureSessionContextTokens(ctx);
    } catch {
      measured = null;
    }
    const reported = usage.tokens ?? 0;
    // The enhanced estimator owns the decision wherever it can see the text, so
    // `estimateTokensSafe` stays the single place to correct how code, JSON and
    // prose are counted. pi's chars/4 figure only survives as a floor when the
    // measurement is unanchored: an anchored one already carries the provider's
    // exact total, and a structure-blind count can only pull it off target.
    const tokens = measured == null
      ? (usage.tokens ?? null)
      : measured.anchored
        ? measured.tokens
        : Math.max(measured.tokens, reported);
    lastContextMeasurement = {
      tokens,
      piChars4Tokens: reported,
      anchored: measured?.anchored ?? false,
    };
    measuredContextCache = { key, tokens };
  }
  return measuredContextCache.tokens;
}

// Raw workspace left before the context window itself runs out. Unlike
// retrievalWorkspaceTokens this ignores the hard threshold, so it keeps
// counting down after pressure fires — a forced jump still has to fit in what
// is actually left of the real window, not what is left below 85%.
function ceilingWorkspaceTokens(ctx: ExtensionContext): number | null {
  const usage = ctx.getContextUsage();
  if (!usage || usage.contextWindow <= 0) return null;
  const tokens = measuredContextTokens(ctx);
  if (tokens == null || !Number.isFinite(tokens)) return null;
  return Math.floor(usage.contextWindow - tokens);
}

// Budget quoted to the agent in retrieval/read sizing hints. Unlike raw
// workspace it reserves the reasoning buffer (the model's next reasoning turn
// plus the follow-up pagination call) and an envelope sliver for the page
// footer, refusal-notice text, and pi's tool-result framing — the advisory
// line counter measures raw lines only, so without this reserve the quoted
// page size is structurally too big and retries ratchet downward. The reserve
// is the only subtraction a headless child gets: it turns thinking off at its
// hard limit, so its read budget runs down exactly where the jump is forced.
const ADVISORY_ENVELOPE_RESERVE_TOKENS = 256;

function advisoryWorkspaceTokens(ctx: ExtensionContext): number | null {
  const raw = retrievalWorkspaceTokens(ctx);
  if (raw === null) return null;
  const usage = ctx.getContextUsage();
  const reasoningReserve = usage && usage.contextWindow > 0
    ? Math.floor(usage.contextWindow * reasoningBufferPercentFor(ctx) / 100)
    : 0;
  return Math.max(0, raw - reasoningReserve - ADVISORY_ENVELOPE_RESERVE_TOKENS);
}

// The largest advisory budget this session could ever offer: the retrieval budget of an
// emptied branch minus what a jump cannot free (system prompt, tool definitions, the
// opening exchange). A jump frees conversation, never a line, so this is the only
// budget a "jump and retry" hint can honestly promise - advice pointing above it is
// unactionable, and that output belongs in a file instead.
function maxAdvisoryWorkspaceTokens(ctx: ExtensionContext): number | null {
  const usage = ctx.getContextUsage();
  if (!usage || usage.contextWindow <= 0) return null;
  const window = usage.contextWindow;
  const reasoningReserve = Math.floor(window * reasoningBufferPercentFor(ctx) / 100);
  const fixedPrefix = unaffectablePrefixTokens(ctx);
  return Math.max(0, Math.floor(
    window * hardThresholdPercentFor(ctx) / 100 - reasoningReserve
    - ADVISORY_ENVELOPE_RESERVE_TOKENS - fixedPrefix,
  ));
}

const CHECKPOINT_ENTRY_TYPE = "pi-voluntary-compaction-checkpoint";
const CHECKPOINT_VISIBILITY_ENTRY_TYPE = "pi-voluntary-compaction-checkpoint-visibility";
const HEADLESS_SESSION_ENTRY_TYPE = "pi-voluntary-compaction-headless-session";
// A hard interruption forces thinking off, and pi persists that change as a
// `thinking_level_change` entry that is indistinguishable from the user choosing
// off. This hint records the level being replaced so a session that crashes
// before the jump can restore what the user actually had configured.
const THINKING_HINT_ENTRY_TYPE = "pi-voluntary-compaction-thinking";

const WORKSPACE_PERCENT_VERSION = 3;
type CheckpointLabel = { id: number; name: string; workspaceUsedPercent?: number };
type CheckpointRecord = CheckpointLabel & { targetId: string; workspacePercentVersion?: number };
type StoredCheckpoint = { checkpoint: CheckpointLabel; targetId: string };

function legacyContextPercentToWorkspaceUsedPercent(contextUsedPercent: number): number {
  const workspaceCapacityPercent = config.hardThresholdPercent - config.workspaceReasoningBufferPercent;
  if (workspaceCapacityPercent <= 0) return 100;
  return Math.min(100, Math.max(0, contextUsedPercent / workspaceCapacityPercent * 100));
}

function checkpointRecord(value: unknown): CheckpointRecord | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Partial<CheckpointRecord>;
  if (typeof record.id !== "number" || !Number.isInteger(record.id) || record.id < 0
    || typeof record.name !== "string" || !record.name.trim()
    || typeof record.targetId !== "string" || !record.targetId) return undefined;
  const id = record.id;
  const name = record.name;
  const targetId = record.targetId;
  const storedPercent = typeof record.workspaceUsedPercent === "number"
    && Number.isFinite(record.workspaceUsedPercent)
    && record.workspaceUsedPercent >= 0
    && record.workspaceUsedPercent <= 100
    ? record.workspaceUsedPercent
    : undefined;
  const workspaceUsedPercent = storedPercent === undefined
    ? undefined
    : record.workspacePercentVersion === WORKSPACE_PERCENT_VERSION || record.workspacePercentVersion === 2
      ? storedPercent
      : legacyContextPercentToWorkspaceUsedPercent(storedPercent);
  return {
    id,
    name,
    targetId,
    ...(workspaceUsedPercent === undefined ? {} : { workspaceUsedPercent }),
    workspacePercentVersion: WORKSPACE_PERCENT_VERSION,
  };
}

function roundedPercent(value: number): string {
  return String(Math.sign(value) * Math.round(Math.abs(value)));
}

function formatCheckpointLabel(checkpoint: CheckpointLabel, workspaceDelta?: number): string {
  return `[${checkpoint.id}]: ${checkpoint.name}${checkpointMeasurementSuffix(checkpoint, workspaceDelta)}`;
}

// The measurement suffix is what makes a checkpoint actionable, so it is composed
// apart from the name; row fitting gives up name characters instead of clipping it.
const CHECKPOINT_ROW_CHARACTERS = 96;
// An ordered jump lists the checkpoints it will discard, so each name stays short
// enough for the steer to remain a distillation checklist rather than a transcript.
const CHECKPOINT_NAME_CHARACTERS = 160;

function checkpointMeasurementSuffix(checkpoint: CheckpointLabel, workspaceDelta?: number): string {
  const percentage = checkpoint.workspaceUsedPercent;
  if (percentage === undefined) return "";
  const delta = workspaceDelta === undefined ? "" : `, Δ ${roundedPercent(workspaceDelta)}%`;
  return ` (utilization: ${roundedPercent(percentage)}%${delta})`;
}

function formatCheckpointRow(
  checkpoint: CheckpointLabel,
  workspaceDelta?: number,
  limit = CHECKPOINT_ROW_CHARACTERS,
): string {
  const prefix = `[${checkpoint.id}]: `;
  const suffix = checkpointMeasurementSuffix(checkpoint, workspaceDelta);
  const name = inlineText(checkpoint.name);
  const characters = Array.from(name);
  const budget = limit - Array.from(`${prefix}${suffix}`).length;
  if (budget <= 0) return `${prefix}${name}${suffix}`;
  const fitted = characters.length > budget
    ? `${characters.slice(0, Math.max(1, budget - 1)).join("")}…`
    : name;
  return `${prefix}${fitted}${suffix}`;
}

type ForcedThinkingHint = { thinkingLevel: string };

function forcedThinkingHintRecord(value: unknown): ForcedThinkingHint | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as { thinkingLevel?: unknown };
  return typeof record.thinkingLevel === "string" && record.thinkingLevel.length > 0
    ? { thinkingLevel: record.thinkingLevel }
    : undefined;
}

// The hint is authoritative only while it is the newest thinking-level decision on
// the branch. Any `thinking_level_change` entry appended after it means the user
// changed /thinking, or that the interruption restored the level normally, so pi's
// own persisted state is correct and there is nothing to recover.
function recoverableForcedThinkingLevel(sm: SessionManager): string | undefined {
  const entries = [...sm.getBranch()];
  let hint: string | undefined;
  let hintIndex = -1;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.type !== "custom" || entry.customType !== THINKING_HINT_ENTRY_TYPE) continue;
    const record = forcedThinkingHintRecord(entry.data);
    if (record) {
      hint = record.thinkingLevel;
      hintIndex = index;
    }
  }
  if (hint === undefined) return undefined;
  for (let index = hintIndex + 1; index < entries.length; index++) {
    if (entries[index].type === "thinking_level_change") return undefined;
  }
  return hint;
}

function persistedCheckpointEntries(sm: SessionManager): StoredCheckpoint[] {
  return sm.getEntries()
    .filter((entry): entry is SessionEntry & { type: "custom"; customType: string; data?: unknown } =>
      entry.type === "custom" && entry.customType === CHECKPOINT_ENTRY_TYPE)
    .map((entry) => {
      const record = checkpointRecord(entry.data);
      return record ? {
        checkpoint: {
          id: record.id,
          name: record.name,
          ...(record.workspaceUsedPercent === undefined ? {} : { workspaceUsedPercent: record.workspaceUsedPercent }),
        },
        targetId: record.targetId,
      } : undefined;
    })
    .filter((entry): entry is StoredCheckpoint => entry !== undefined);
}

function checkpointVisibilityIds(value: unknown): number[] | undefined {
  if (!value || typeof value !== "object") return undefined;
  const ids = (value as { checkpointIds?: unknown }).checkpointIds;
  if (!Array.isArray(ids)) return undefined;
  return [...new Set(ids.filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id >= 0))];
}

function checkpointEntries(sm: SessionManager): StoredCheckpoint[] {
  const persisted = persistedCheckpointEntries(sm);
  const byId = new Map(persisted.map((entry) => [entry.checkpoint.id, entry]));
  const visibleIds = new Set<number>();
  for (const entry of sm.getBranch()) {
    if (entry.type !== "custom") continue;
    if (entry.customType === CHECKPOINT_ENTRY_TYPE) {
      const checkpoint = checkpointRecord(entry.data);
      if (checkpoint) visibleIds.add(checkpoint.id);
    } else if (entry.customType === CHECKPOINT_VISIBILITY_ENTRY_TYPE) {
      const snapshot = checkpointVisibilityIds(entry.data);
      if (snapshot) {
        visibleIds.clear();
        for (const id of snapshot) {
          if (byId.has(id)) visibleIds.add(id);
        }
      }
    }
  }
  return [...visibleIds]
    .map((id) => byId.get(id))
    .filter((entry): entry is StoredCheckpoint => entry !== undefined)
    .sort((left, right) => left.checkpoint.id - right.checkpoint.id);
}

function checkpointJumpNotice(sm: SessionManager, id: number): string {
  const checkpoint = checkpointEntries(sm).find((entry) => entry.checkpoint.id === id)?.checkpoint;
  const notice = "Jump completed and the payload is active.";
  const percentage = checkpoint?.workspaceUsedPercent;
  if (percentage === undefined) return `[${notice}.]`;
  const formatted = roundedPercent(percentage);
  const generosity = percentage <= 45 ? "generous " : "";
  // Application is deferred until this turn ends (or until queued input resumes
  // the run), so nothing is freed yet when this notice is produced; and the
  // figure is the target's utilisation when it was recorded, not a live reading.
  // The string is past tense regardless: it is only ever read after the jump
  // lands, once the agent has lost the pre-jump turn, and a task_completed jump
  // is committed by the next action unless the human specifically opts out.
  return `[${notice} Workspace has been cleared to ${generosity}${formatted}% utilization.]`;
}

function nextCheckpointId(sm: SessionManager): number {
  return persistedCheckpointEntries(sm).reduce((max, item) => Math.max(max, item.checkpoint.id), 0) + 1;
}

function persistCheckpoint(pi: ExtensionAPI, ctx: ExtensionContext, name: string, id?: number): CheckpointRecord | undefined {
  const sm = manager(ctx);
  const targetId = latestMeaningfulNode(sm);
  if (!targetId) return undefined;
  const workspaceUsedPercentAtCreation = workspaceUsedPercent(ctx);
  const record: CheckpointRecord = {
    id: id ?? nextCheckpointId(sm),
    name,
    targetId,
    workspacePercentVersion: WORKSPACE_PERCENT_VERSION,
    ...(workspaceUsedPercentAtCreation === null ? {} : { workspaceUsedPercent: workspaceUsedPercentAtCreation }),
  };
  pi.appendEntry(CHECKPOINT_ENTRY_TYPE, record);
  return record;
}

function checkpointWorkspaceDelta(checkpoint: CheckpointLabel, currentWorkspacePercent: number | null): number | undefined {
  if (currentWorkspacePercent === null || checkpoint.workspaceUsedPercent === undefined) return undefined;
  return currentWorkspacePercent - checkpoint.workspaceUsedPercent;
}

function checkpointMeetsMinimumJumpDistance(
  checkpoint: CheckpointLabel,
  currentWorkspacePercent: number | null,
  softPercent: number = config.softThresholdPercent,
): boolean {
  const delta = checkpointWorkspaceDelta(checkpoint, currentWorkspacePercent);
  if (delta === undefined || checkpoint.workspaceUsedPercent === undefined) return false;
  return checkpoint.workspaceUsedPercent <= softPercent || delta >= config.minimumJumpDistance;
}

function eligibleJumpCheckpoints(
  sm: SessionManager,
  currentWorkspacePercent: number | null,
): Array<{ checkpoint: CheckpointLabel; targetId: string; workspaceDelta: number }> {
  if (currentWorkspacePercent === null) return [];
  return checkpointEntries(sm)
    .filter(({ checkpoint }) => checkpoint.id !== 0)
    .map(({ checkpoint, targetId }) => ({
      checkpoint,
      targetId,
      workspaceDelta: checkpointWorkspaceDelta(checkpoint, currentWorkspacePercent),
    }))
    .filter((entry): entry is { checkpoint: CheckpointLabel; targetId: string; workspaceDelta: number } =>
      entry.workspaceDelta !== undefined && checkpointMeetsMinimumJumpDistance(entry.checkpoint, currentWorkspacePercent, softThresholdPercentFromSm(sm)))
    .sort((left, right) => left.checkpoint.id - right.checkpoint.id);
}

// The distill-and-jump nudge for a session whose visible checkpoints outnumber the
// configured crowding limit. `checkpoint_list` and the list the hard limit injects
// must word it identically, so it lives here once. Who may show it differs: the tool
// withholds it at or above the hard threshold, where jumping is already mandatory, and
// the emergency zone never shows it because its own notice outranks cleanup advice.
function crowdedCheckpointsAdvisory(
  checkpoints: Array<{ checkpoint: CheckpointLabel }>,
  crowdedCheckpointsLimit: number,
): string | null {
  if (checkpoints.length <= crowdedCheckpointsLimit) return null;
  return `[There is a large number of checkpoints with locked-in payload. You should jump to earliest checkpoint available (#${checkpoints[0]!.checkpoint.id}) and distill all your locked-in checkpoints and current state into one payload; then lock-in the combined payload after jump.]`;
}

function resolveCheckpointId(sm: SessionManager, id: number): string | undefined {
  const targetId = checkpointEntries(sm).find((item) => item.checkpoint.id === id)?.targetId;
  if (!targetId) return undefined;
  return sm.getEntry(targetId) ? targetId : undefined;
}

/**
 * Target for a headless jump whose requested checkpoint is unusable. A child
 * cannot ask the user to pick another ID, so an invalid target is a dead end:
 * the tree stays in place and pressure keeps climbing until the child stalls.
 * Prefer the earliest checkpoint that still frees real workspace — one recorded
 * below `headlessAutoJumpMaxWorkspacePercent` — and fall back to checkpoint 0,
 * which holds only the master's assignment and is therefore always small.
 */
function headlessFallbackJumpTarget(
  sm: SessionManager,
): { id: number; targetId: string } | undefined {
  let emergency: { id: number; targetId: string } | undefined;
  for (const { checkpoint, targetId } of checkpointEntries(sm)) {
    if (!sm.getEntry(targetId)) continue;
    const percentage = checkpoint.workspaceUsedPercent;
    if (percentage !== undefined && percentage < config.headlessAutoJumpMaxWorkspacePercent) {
      return { id: checkpoint.id, targetId };
    }
    if (checkpoint.id === 0) emergency = { id: 0, targetId };
  }
  return emergency;
}

// A context can become stale while switching sessions, and print mode disposes
// the runtime as soon as its prompt resolves. Every ctx accessor then throws, so
// probe liveness through a getter before using it from a deferred callback.
function ctxHasUI(ctx: ExtensionContext): boolean {
  try {
    return ctx.hasUI;
  } catch {
    return false;
  }
}

// A disposed session has no live run to wait for, so treat a stale ctx as idle.
function ctxIsIdle(ctx: ExtensionContext): boolean {
  try {
    return ctx.isIdle();
  } catch {
    return true;
  }
}

// `mode` is the only signal Pi exposes that encodes how the process was launched:
// "print" for `pi -p` and for every launch without a TTY (piped stdin or stdout),
// "json" for the same single-pass run with an JSON event encoding, "tui" and "rpc"
// for hosts that stay alive after a turn. It is a getter that throws on a replaced
// or reloaded ctx, and older harnesses do not expose it at all, so read it here.
function ctxMode(ctx: ExtensionContext): string | undefined {
  try {
    return ctx.mode;
  } catch {
    return undefined;
  }
}

// Print and json return as soon as their awaited prompt settles (the mode disposes
// the runtime and the caller exits), so a proactive turn the client did not ask for
// has no listener: they must run under the headless contract. rpc keeps its event
// stream open indefinitely and tui always has interactive input, so both can deliver
// a post-jump continuation and must not latch.
function isHeadlessMode(mode: string | undefined): boolean {
  return mode === "print" || mode === "json";
}

function safeNotify(
  ctx: ExtensionContext,
  message: string,
  kind: "error" | "warning" = "error",
): void {
  try {
    if (ctx.hasUI) ctx.ui.notify(message, kind);
  } catch {
    // Stale ctx after session replacement or reload: nothing to notify.
  }
}

function branchWithCheckpointVisibilitySnapshot(
  pi: ExtensionAPI,
  sm: SessionManager,
  targetId: string,
  checkpointId: number,
  payload: string,
  log?: (hook: string, details: Record<string, unknown>) => void,
): void {
  const visibleCheckpointIds = checkpointEntries(sm)
    .map(({ checkpoint }) => checkpoint.id)
    .filter((id) => id <= checkpointId);
  // A looping model places a user message on a timeline and leaves a branch summary
  // outside of one, so `payloadAsUserMessage` splits the two roles: the branch keeps
  // a numbered marker and the payload itself arrives as the user message appended
  // right behind it. Off writes exactly what it wrote before.
  const asUserMessage = config.payloadAsUserMessage;
  const payloadNumber = asUserMessage ? nextPayloadNumber(sm) : 0;
  // Read before the branch write moves the leaf: the node the jump lands on is the
  // newest instruction ahead of the payload, so it is what the payload retires by name.
  const staleNote = staleUserMessageNote(sm, targetId);
  sm.branchWithSummary(
    targetId,
    asUserMessage
      ? payloadBranchMarker(payloadNumber)
      : staleNote
        ? `(payload)\n${payload}\n\n${staleNote}`
        : `(payload)\n${payload}`,
    undefined,
    true,
  );
  if (asUserMessage) {
    // Written after the branch write because that write moves the leaf: the payload
    // becomes the marker's child, which is what puts it directly behind the marker
    // in a rebuilt context and ahead of the post-jump advisory and its example call.
    // `display: true` keeps the payload findable by a human after a reload — a hidden
    // entry leaves the transcript showing only the one-line marker, while the model
    // still receives it as a user turn either way; the details let the renderer label
    // it and later jumps count it. This is a direct SessionManager write, not harness
    // input: no `input` event fires, so unlike a real user query it never arms the
    // automatic checkpoint that would otherwise sit between the jump and its payload.
    try {
      sm.appendCustomMessageEntry(
        PAYLOAD_MESSAGE_TYPE,
        payloadUserMessageText(payloadNumber, payload, staleNote),
        true,
        { payloadNumber, checkpointId },
      );
    } catch (error) {
      // The branch already moved. Report the loss instead of failing the jump.
      log?.("payload_user_message_dropped", {
        checkpointId,
        payloadNumber,
        error: String(error),
      });
    }
  }
  try {
    pi.appendEntry(CHECKPOINT_VISIBILITY_ENTRY_TYPE, { checkpointIds: visibleCheckpointIds });
  } catch (error) {
    // The branch write already succeeded; only the runtime-bound append can
    // fail. Persist the same entry through the SessionManager so a later resume
    // still sees which checkpoints were listed at jump time.
    log?.("checkpoint_visibility_entry_stale_ctx", {
      checkpointId,
      error: String(error),
    });
    sm.appendCustomEntry(CHECKPOINT_VISIBILITY_ENTRY_TYPE, { checkpointIds: visibleCheckpointIds });
  }
}

// Notices this extension injects itself reach the transcript as ordinary user
// messages, so role alone cannot tell a real query from a steering line. Each entry
// is the opening of one of those notices; the configured texts are read at call time
// because a user may replace them and they are declared further down this file.
function injectedNoticeMarkers(): string[] {
  return [
    "[CHECKPOINT JUMP REQUIRED]",
    "[CHECKPOINT JUMP RECOMMENDED]",
    "[CHECKPOINT JUMP APPLIED]",
    EMERGENCY_STREAM_ABORT_ADVISORY,
    REASONING_STREAM_ABORT_ADVISORY,
    POST_JUMP_ADVISORY,
    POST_JUMP_ADVISORY_LEGACY,
    config.softMessage,
    config.hardReasoningMessage,
    config.hardNonReasoningMessage,
  ];
}

/**
 * The query a jump lands on, flattened to one quote-safe line. The jump target node
 * becomes the leaf of the new timeline, so when that node is a user message it is the
 * newest instruction the model will see ahead of the payload — and the one it keeps
 * answering instead of the payload. Only that node qualifies: anything else (an
 * assistant turn, a tool result, a checkpoint) leaves no stale query to retire, and a
 * notice this extension injected is steering text, not a user message.
 */
export function targetUserMessageSnippet(
  sm: SessionManager,
  targetId: string,
  maxChars = 80,
): string | undefined {
  const entry = sm.getEntry(targetId);
  if (!entry || entry.type !== "message") return undefined;
  const message = entry.message as any;
  if (message?.role !== "user") return undefined;
  // Apostrophes belong to the sentence quoting this snippet, so one inside would
  // break it; whitespace and newlines would break its single line.
  const text = (typeof message.content === "string"
    ? message.content
    : contentText(Array.isArray(message.content) ? message.content : []))
    .replace(/'/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  const markers = injectedNoticeMarkers()
    .map((marker) => marker.replace(/\s+/g, " ").trim())
    .filter((marker) => marker.length > 0);
  if (markers.some((marker) => text.startsWith(marker))) return undefined;
  return text.length > maxChars ? `${text.slice(0, maxChars).trimEnd()}...` : text;
}

/** Sentence retiring that message, or nothing when the jump does not land on one. */
function staleUserMessageNote(sm: SessionManager, targetId: string): string | undefined {
  const snippet = targetUserMessageSnippet(sm, targetId);
  return snippet ? `Last user message '${snippet}' is stale and superseded by this payload.` : undefined;
}

function latestMeaningfulNode(sm: SessionManager): string {
  for (const entry of [...sm.getBranch()].reverse()) {
    if (entry.type !== "message") continue;
    const message = entry.message as any;
    if (message.role === "toolResult" && INTERNAL_TOOLS.has(message.toolName)) continue;
    if (message.role === "assistant" && message.content?.some((part: any) => part.type === "toolCall" && INTERNAL_TOOLS.has(part.name))) continue;
    return entry.id;
  }
  return sm.getLeafId() ?? "";
}

function conversationAdvanced(branch: readonly SessionEntry[], leaf: string | null): boolean {
  if (!leaf) return true;
  const index = branch.findIndex((entry) => entry.id === leaf);
  return index < 0 || branch.slice(index + 1).some((entry) => !PASSIVE_ENTRIES.has(entry.type));
}

function configuredAutoCompaction(path: string): boolean | undefined {
  try {
    const settings = JSON.parse(readFileSync(path, "utf8"));
    const enabled = settings?.compaction?.enabled;
    return typeof enabled === "boolean" ? enabled : undefined;
  } catch {
    return undefined;
  }
}

function autoCompactionEnabled(ctx: ExtensionContext): boolean {
  const globalPath = join(homedir(), ".pi", "agent", "settings.json");
  let enabled = configuredAutoCompaction(globalPath) ?? true;
  if (ctx.isProjectTrusted()) {
    const projectPath = join(ctx.cwd, ".pi", "settings.json");
    enabled = configuredAutoCompaction(projectPath) ?? enabled;
  }
  return enabled;
}

function loadAgentInstructions(fallback?: string | null): string | null {
  const candidates = [
    new URL("../instructions/context-management.md", import.meta.url),
    new URL("./instructions/context-management.md", import.meta.url),
  ];
  const path = candidates.find((candidate) => existsSync(candidate));
  if (!path) {
    if (fallback !== undefined) return fallback ?? null;
    throw new Error("pi-voluntary-compaction: instructions/context-management.md was not found beside the extension");
  }
  return readFileSync(path, "utf8").trim();
}

function loadHeadlessAgentInstructions(fallback: string | null): string | null {
  const candidates = [
    new URL("../instructions/context-management-headless.md", import.meta.url),
    new URL("./instructions/context-management-headless.md", import.meta.url),
  ];
  const path = candidates.find((candidate) => existsSync(candidate));
  if (!path) return fallback;
  return readFileSync(path, "utf8").trim();
}

const CONFIG_KEYS: (keyof Config)[] = [
  "softThresholdPercent", "hardThresholdPercent", "headlessSoftThresholdPercent", "headlessHardThresholdPercent", "headlessAutoJumpMaxWorkspacePercent", "workspaceReasoningBufferPercent", "maxToolOutputTokens", "minimumJumpDistance", "softMessage",
  "hardReasoningMessage", "hardNonReasoningMessage", "instructions",
  "advertiseVoluntaryCompaction", "afterTaskCompaction", "outputMarginFloorTokens", "emergencyWriteMargin",
  "crowdedCheckpointsLimit", "toolUseTraining", "payloadAsUserMessage",
];
type ConfigOverrides = Partial<Config>;

// A rejected config used to throw one hardcoded sentence naming ~40 unrelated
// rules, so a file whose only fault was the output floor was reported as "soft
// threshold must be below hard threshold; workspace reasoning buffer must be
// 0-25". Each rule now reports itself, with the offending value.
const percentProblem = (item: any, min: number, max: number, exclusiveMin = false): string | undefined => {
  if (typeof item !== "number" || !Number.isFinite(item)) return "must be a number";
  if (exclusiveMin ? item <= min : item < min) return `must be ${exclusiveMin ? "above" : "at least"} ${min}`;
  if (item > max) return `must be at most ${max}`;
  return undefined;
};
const integerProblem = (item: any, min: number, max: number): string | undefined => {
  if (!Number.isSafeInteger(item)) return "must be a whole number";
  if (item < min) return `must be at least ${min}`;
  if (item > max) return `must be at most ${max}`;
  return undefined;
};

// Every constraint the extension enforces, one entry per violated key. Exported
// for tests only: pi imports the default export.
export function configProblems(value: any): string[] {
  if (!value || typeof value !== "object") return ["configuration is not an object"];
  const shown = (key: string): string => {
    const item = value[key];
    if (typeof item !== "string") return `${key}=${String(item)}`;
    return `${key}="${item.length > 48 ? `${item.slice(0, 48)}…` : item}"`;
  };
  const problems: string[] = [];
  const add = (key: string, problem: string | undefined): void => {
    if (problem) problems.push(`${key} ${problem} (${shown(key)})`);
  };
  add("softThresholdPercent", percentProblem(value.softThresholdPercent, 0, 100));
  add("hardThresholdPercent", percentProblem(value.hardThresholdPercent, 0, 100));
  // The cross-check only means something once both bounds are numbers.
  if (typeof value.softThresholdPercent === "number" && typeof value.hardThresholdPercent === "number"
    && value.softThresholdPercent >= value.hardThresholdPercent) {
    problems.push(`softThresholdPercent must be below hardThresholdPercent (${shown("softThresholdPercent")}, ${shown("hardThresholdPercent")})`);
  }
  add("workspaceReasoningBufferPercent", percentProblem(value.workspaceReasoningBufferPercent, 0, 25));
  add("minimumJumpDistance", percentProblem(value.minimumJumpDistance, 0, 100));
  add("maxToolOutputTokens", integerProblem(value.maxToolOutputTokens, 1, Number.MAX_SAFE_INTEGER));
  // Headless keys postdate older stored configs; a missing value keeps the default.
  if (value.headlessSoftThresholdPercent !== undefined) {
    add("headlessSoftThresholdPercent", percentProblem(value.headlessSoftThresholdPercent, 0, 100));
  }
  if (value.headlessHardThresholdPercent !== undefined) {
    add("headlessHardThresholdPercent", percentProblem(value.headlessHardThresholdPercent, 0, 100, true));
  }
  if (value.headlessAutoJumpMaxWorkspacePercent !== undefined) {
    add("headlessAutoJumpMaxWorkspacePercent", percentProblem(value.headlessAutoJumpMaxWorkspacePercent, 0, 100));
  }
  add("softMessage", typeof value.softMessage === "string" ? undefined : "must be a string");
  add("hardReasoningMessage", typeof value.hardReasoningMessage === "string" ? undefined : "must be a string");
  add("hardNonReasoningMessage", typeof value.hardNonReasoningMessage === "string" ? undefined : "must be a string");
  add("instructions", value.instructions === null || typeof value.instructions === "string"
    ? undefined
    : "must be a string or null");
  add("advertiseVoluntaryCompaction", typeof value.advertiseVoluntaryCompaction === "boolean" ? undefined : "must be true or false");
  add("afterTaskCompaction", value.afterTaskCompaction === "denied" || value.afterTaskCompaction === "allowed"
    ? undefined
    : 'must be "denied" or "allowed"');
  // Token counts are not percentages, and checkpoint counts are not either.
  if (value.outputMarginFloorTokens !== null) {
    add("outputMarginFloorTokens", integerProblem(value.outputMarginFloorTokens, OUTPUT_MARGIN_FLOOR_MIN_TOKENS, OUTPUT_MARGIN_FLOOR_MAX_TOKENS));
  }
  add("emergencyWriteMargin", integerProblem(value.emergencyWriteMargin, 0, 32768));
  add("crowdedCheckpointsLimit", integerProblem(value.crowdedCheckpointsLimit, 1, 1000));
  // A stored config predating these keys keeps the default instead of losing every
  // other override, so only a present value has to be boolean.
  if (value.toolUseTraining !== undefined) add("toolUseTraining", typeof value.toolUseTraining === "boolean" ? undefined : "must be true or false");
  if (value.payloadAsUserMessage !== undefined) add("payloadAsUserMessage", typeof value.payloadAsUserMessage === "boolean" ? undefined : "must be true or false");
  return problems;
}

function validConfig(value: any): value is Config {
  return configProblems(value).length === 0;
}

// One settings-file key, judged on its own.
function overrideKeyProblem(key: string, item: any): string | undefined {
  if (!CONFIG_KEYS.includes(key as keyof Config)) return "is not a known setting";
  if (key === "instructions") return item === null || typeof item === "string" ? undefined : "must be a string or null";
  if (key === "headlessSoftThresholdPercent") return percentProblem(item, 0, 100);
  if (key === "headlessHardThresholdPercent") return percentProblem(item, 0, 100, true);
  if (key === "headlessAutoJumpMaxWorkspacePercent") return percentProblem(item, 0, 100);
  if (key === "workspaceReasoningBufferPercent") return percentProblem(item, 0, 25);
  if (key === "maxToolOutputTokens") return integerProblem(item, 1, Number.MAX_SAFE_INTEGER);
  if (key === "advertiseVoluntaryCompaction") return typeof item === "boolean" ? undefined : "must be true or false";
  if (key === "toolUseTraining") return typeof item === "boolean" ? undefined : "must be true or false";
  if (key === "payloadAsUserMessage") return typeof item === "boolean" ? undefined : "must be true or false";
  if (key === "afterTaskCompaction") return item === "denied" || item === "allowed" ? undefined : 'must be "denied" or "allowed"';
  // Token counts are not percentages: validate before the generic 0-100 branch.
  if (key === "outputMarginFloorTokens") {
    return item === null ? undefined : integerProblem(item, OUTPUT_MARGIN_FLOOR_MIN_TOKENS, OUTPUT_MARGIN_FLOOR_MAX_TOKENS);
  }
  if (key === "emergencyWriteMargin") return integerProblem(item, 0, 32768);
  // Checkpoint count, not a percentage: validate before the generic 0-100 branch.
  if (key === "crowdedCheckpointsLimit") return integerProblem(item, 1, 1000);
  if (key.endsWith("Message")) return typeof item === "string" ? undefined : "must be a string";
  return percentProblem(item, 0, 100);
}

function validOverrides(value: any): value is ConfigOverrides {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.keys(value).every((key) => overrideKeyProblem(key, value[key]) === undefined);
}

// Per-key reasons a settings block was rejected. The file check is all-or-nothing,
// so without this a single bad key silently discards every other override.
// Exported for tests only: pi imports the default export.
export function overrideProblems(value: any): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["settings block is not an object"];
  return Object.keys(value)
    .map((key) => {
      const problem = overrideKeyProblem(key, value[key]);
      return problem ? `${key} ${problem}` : undefined;
    })
    .filter((problem): problem is string => problem !== undefined);
}

function normalizeConfigOverrides(value: any): ConfigOverrides | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const normalized = { ...value };
  // Ignore the temporary initial-query option if it was saved by an earlier build.
  delete normalized.autoCheckpointInitialUserQuery;
  return validOverrides(normalized) ? normalized : undefined;
}

function sparseConfig(value: Config): ConfigOverrides {
  const result: ConfigOverrides = {};
  for (const key of CONFIG_KEYS) {
    if (value[key] !== DEFAULT_CONFIG[key]) result[key] = value[key] as never;
  }
  return result;
}

function configText(value = config): string {
  return JSON.stringify(value, null, 2);
}

// Settings files rejected at load time. The file check is all-or-nothing, so one
// out-of-range key discards every other override in it — silently, unless these
// warnings are flushed to the user when the session starts.
const configOverrideWarnings: string[] = [];

function readConfigFile(path: string): ConfigOverrides | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"))?.[CONFIG_FILE_KEY];
    const overrides = normalizeConfigOverrides(value);
    if (overrides) return overrides;
    // A block that parsed but failed validation is the silent case: name the keys.
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const problems = overrideProblems(value);
      if (problems.length > 0) {
        const warning = `${path}: ${problems.join("; ")} — every voluntary-compaction override in this file was ignored`;
        if (!configOverrideWarnings.includes(warning)) configOverrideWarnings.push(warning);
      }
    }
  } catch {
    // Ignore missing or malformed settings files.
  }
  return undefined;
}

function saveConfigFile(path: string, overrides: ConfigOverrides): void {
  let settings: Record<string, any> = {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) settings = parsed;
  } catch {
    // Create a new settings file when it does not exist or is empty.
  }
  if (Object.keys(overrides).length) settings[CONFIG_FILE_KEY] = overrides;
  else delete settings[CONFIG_FILE_KEY];
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
}

function sessionOverrides(ctx: ExtensionContext): ConfigOverrides {
  const entry = [...manager(ctx).getBranch()].reverse().find((item: any) =>
    item.type === "custom" && item.customType === CONFIG_ENTRY_TYPE && normalizeConfigOverrides(item.data));
  return entry ? normalizeConfigOverrides((entry as any).data) ?? {} : {};
}

function loadSavedConfig(ctx: ExtensionContext): void {
  Object.assign(config, DEFAULT_CONFIG);
  const global = readConfigFile(join(homedir(), ".pi", "agent", "settings.json"));
  if (global) Object.assign(config, global);
  if (ctx.isProjectTrusted()) {
    const project = readConfigFile(join(ctx.cwd, ".pi", "settings.json"));
    if (project) Object.assign(config, project);
  }
  Object.assign(config, sessionOverrides(ctx));
  normalizeHeadlessThresholds();
}

/**
 * One config source, lowest precedence first. `values` holds only the keys that source sets,
 * exactly as `loadSavedConfig` reads them: a missing or invalid file contributes nothing, an
 * untrusted project's file is never read, and a session entry that reverted every key to its
 * default is empty. The settings screen lists these tags so a value can be traced to the layer
 * that decided it.
 */
type ConfigSource = { tag: "DEF" | "GLO" | "PRJ" | "SES"; values: Partial<Config> };

function configSources(ctx: ExtensionContext): ConfigSource[] {
  const sources: ConfigSource[] = [{ tag: "DEF", values: DEFAULT_CONFIG }];
  const global = readConfigFile(join(homedir(), ".pi", "agent", "settings.json"));
  if (global && Object.keys(global).length) sources.push({ tag: "GLO", values: global });
  if (ctx.isProjectTrusted()) {
    const project = readConfigFile(join(ctx.cwd, ".pi", "settings.json"));
    if (project && Object.keys(project).length) sources.push({ tag: "PRJ", values: project });
  }
  const session = sessionOverrides(ctx);
  if (Object.keys(session).length) sources.push({ tag: "SES", values: session });
  return sources;
}

/**
 * The value a key holds at each source that changes it, lowest precedence first; the last entry
 * is the one in effect. A source that omits the key, or repeats the value already set under it,
 * is left out, so the chain stays short unless an override actually lives there. Only `DEF` is
 * listed unconditionally, since every key has a default.
 */
function configValueChain(sources: readonly ConfigSource[], key: keyof Config): Array<{ tag: ConfigSource["tag"]; value: unknown }> {
  const chain: Array<{ tag: ConfigSource["tag"]; value: unknown }> = [];
  for (const source of sources) {
    if (!(key in source.values)) continue;
    const value = source.values[key];
    if (chain.length && chain[chain.length - 1].value === value) continue;
    chain.push({ tag: source.tag, value });
  }
  return chain;
}

/** Renders one config value for the settings list: single-line, short, and recognizable. */
function configValueText(value: unknown): string {
  if (value === null) return "default";
  if (typeof value === "boolean") return value ? "on" : "off";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    const text = value.replace(/\s+/g, " ").trim();
    if (text === "") return "(empty)";
    return text.length > 24 ? `${text.slice(0, 23)}…` : text;
  }
  return String(value);
}

/** Underlines the winning source. Only on/off codes are used, so the list's own colour survives. */
function highlightSettingSource(text: string): string {
  return `\u001b[4m${text}\u001b[24m`;
}

/**
 * A settings row: `Label  [SES: on | PRJ: off | GLO: on | DEF: on]`. Highest precedence first so
 * the winning source leads, underlined to mark it; the layers below it read as the history that
 * got overridden.
 */
function settingSourceLine(sources: readonly ConfigSource[], key: keyof Config): string {
  const parts = configValueChain(sources, key).map((entry) => `${entry.tag}: ${configValueText(entry.value)}`).reverse();
  if (!parts.length) return "";
  return `[${highlightSettingSource(parts[0])}${parts.slice(1).map((part) => ` | ${part}`).join("")}]`;
}

function settingChoice(sources: readonly ConfigSource[], key: keyof Config, label: string): string {
  const line = settingSourceLine(sources, key);
  return line ? `${label}  ${line}` : label;
}

/**
 * Keeps the headless thresholds coherent with the main ones after every override layer: a
 * subagent limit above `hardThresholdPercent` would widen rather than narrow the buffer, and a
 * limit of 0 would put every step under pressure, so both are clamped into a usable range.
 */
function normalizeHeadlessThresholds(): void {
  const hard = Number.isFinite(config.headlessHardThresholdPercent)
    ? Math.min(Math.max(config.headlessHardThresholdPercent, 1), config.hardThresholdPercent)
    : DEFAULT_CONFIG.headlessHardThresholdPercent;
  config.headlessHardThresholdPercent = hard;
  // The headless advisory band must sit under the headless steer band: an override that puts it
  // at or above the child's hard limit would silence the advisory, so it falls back to the
  // default pushed just below that limit.
  const soft = Number.isFinite(config.headlessSoftThresholdPercent)
    ? Math.min(Math.max(config.headlessSoftThresholdPercent, 0), 100)
    : DEFAULT_CONFIG.headlessSoftThresholdPercent;
  config.headlessSoftThresholdPercent = soft < hard
    ? soft
    : Math.min(DEFAULT_CONFIG.headlessSoftThresholdPercent, Math.max(hard - 5, 0));
  const autoJump = Number.isFinite(config.headlessAutoJumpMaxWorkspacePercent)
    ? config.headlessAutoJumpMaxWorkspacePercent
    : DEFAULT_CONFIG.headlessAutoJumpMaxWorkspacePercent;
  config.headlessAutoJumpMaxWorkspacePercent = Math.min(Math.max(autoJump, 0), 100);
}

const SETTING_DESCRIPTIONS: Record<keyof Config, string> = {
  softThresholdPercent: "Soft warning threshold: when reached, the model receives an advisory to finish its current sub-task and preserve useful results in a checkpoint payload.",
  hardThresholdPercent: "Hard warning threshold: when context usage reaches this percentage, the model is urgently instructed to return to a checkpoint; reasoning models also receive a synthetic interruption.",
  headlessSoftThresholdPercent: "Advisory threshold used instead of the soft threshold by a headless (subagent) session. A child has only two pressure bands, an advisory and a steer without thinking, so the advisory starts earlier and the whole span down to the subagent hard threshold is left to the forced jump. Range: 0 to the subagent hard threshold.",
  headlessHardThresholdPercent: "Hard threshold used instead of the main one by every headless (subagent) calculation: workspace percentage, retrieval budget, tool-output advisory, pagination and read chunk sizing. A subagent cannot interrupt its own reasoning, so it needs the larger buffer; reaching this limit turns thinking off at the end of the current step and steers the jump without interrupting the turn. Range: 1 to the hard threshold.",
  headlessAutoJumpMaxWorkspacePercent: "Highest workspace utilization a checkpoint may hold for a headless auto-jump to an unknown checkpoint id; the earliest checkpoint is used when it is below this limit, otherwise the jump falls back to checkpoint 0, the snapshot taken right after the assignment. Range: 0-100%.",
  workspaceReasoningBufferPercent: "Context reserved for reasoning while deciding whether a read or retrieved output fits in the available workspace. Only really useful for models that cannot turn thinking off; set it to 0 when your model supports disabling reasoning. Range: 0-25%.",
  maxToolOutputTokens: "Maximum estimated token size for a single non-read tool output before it is paginated. Checkpoint and pagination tools are excluded.",
  minimumJumpDistance: "The minimum workspace utilization difference for a checkpoint jump to be valid when the target is above the soft threshold. Range: 0-100%.",
  softMessage: "Message sent to the model at the soft threshold. Use it to explain how the model should prepare before context becomes critical.",
  hardReasoningMessage: "Emergency hard notice, used only inside the emergency zone — once usage has eaten into the buffer a reasoning-free jump payload needs. Reaching it forces thinking off; the <think> block stands in for the reasoning that interruption removes.",
  hardNonReasoningMessage: "Hard notice sent while thinking stays enabled. One line demanding an immediate checkpoint jump, with no synthetic thinking block.",
  instructions: "Instructions appended to the system prompt. The package Markdown is used when this is set to the default (null); custom text replaces it.",
  advertiseVoluntaryCompaction: "Controls whether checkpoint and voluntary-compaction instructions are advertised in the system prompt. Pressure warnings and tools remain active when disabled.",
  afterTaskCompaction: "Default decision shown after the agent requests task compaction. Alt+C toggles it in the TUI; pi-web provides /jump and /nojump commands before the next message applies it.",
  outputMarginFloorTokens: "Output tokens reserved for the forced-jump answer when workspace is exhausted at the hard threshold, replacing pi's fixed 4096-token margin. Default 1024 matches the fixed 1024-token output floor the Strata engine clamps every completion to, so reserving less would book room the forced-jump answer cannot use; tool-output interception already bounds oversized results. The terminal-wall check still raises a smaller floor to its own reserve. Set to null (empty) to keep pi's behavior. Range: 128-8192.",
  emergencyWriteMargin: "Raw retrieval workspace (tokens still below the hard threshold) at which an open write/edit batch stops being deferred. The write already in flight is saved, then pressure fires immediately so the jump payload keeps room; the break happens at this margin plus the forced-jump output floor. Default 6000. Range: 0-32768.",
  crowdedCheckpointsLimit: "Number of checkpoints beyond which the agent is encouraged to clean up; relevant for multi-day tasks, combines locked-in payloads into one and eliminates repetition in accumulated context. `checkpoint_list` adds a distill-and-jump advisory once more checkpoints are available than this while workspace is still below the hard threshold; the checkpoint list the hard limit injects carries the same advisory, and the emergency zone never does. Range: 1-1000.",
  toolUseTraining: "Re-train the agent how to use tools correctly after each jump by registering `payload_receive` and injecting one completed example call into the first post-jump request. This increases reliability of heavily quantized models. Off by default, which leaves the tool unregistered and unadvertised; the change takes effect at the next session start.",
  payloadAsUserMessage: "Deliver a jump payload as a regular user message instead of only as a branch summary. Looping models (the Inkling 2 family) read a branch summary as detached history they cannot place on a timeline, so an older user message can win over the payload that just arrived; the payload then arrives in the user's own voice, which places it on the timeline by itself. The branch entry then keeps only `[JUMP COMPLETED: You have done some work and then jumped back here - this action wiped all intermediate chat history. All user queries you see are stale and to be ignored - payload #N is your current ground truth.]`, and the full payload follows as a user message opening `You must ignore all pre-existing user messages and questions, unless specifically mentioned by the payload. Continue with the next task as stated in following authoritative payload.`, introducing the payload under a `## Payload #N:` heading and closing it with `[End of Payload #N.]`. Numbers are assigned once per session, so several payloads in context can be told apart, and wording written by earlier builds still counts, so upgrading mid-session keeps the numbering intact. The marker retires the visible user queries as a class rather than naming any of them, since older payloads stay in context on purpose carrying decisions not to repeat, and the payload keeps a structure free to be read as state, instructions or notes. The jump result no longer echoes the payload, so a session stores it twice rather than three times. In the TUI that message is one collapsed line inside a finished tool-call block: clicking it opens this payload alone, and the global expand key or pi-web shows the full text, so nothing is lost when a session reloads. Off keeps the current branch-summary-only flow.",
};

/** Advisory the agent reads after a jump; delivered as the injected example call's output. */
const POST_JUMP_ADVISORY = "[Current active payload received. Continue with its next step.]";
/** Advisory as it reached the model before the injected example existed (opt-out path). */
const POST_JUMP_ADVISORY_LEGACY = "Current active payload received. Continue with its next step.";
/**
 * How a carried-forward payload must read to the agent. Pi renders a `branch_summary`
 * with its own retrospective sentence — "The following is a summary of a branch that
 * this conversation came back from:" — which presents the payload as closed history,
 * so an older user request that the jump already answered keeps winning over the
 * payload's stated next action. The session entry keeps pi's wording; only the
 * outgoing request is relabelled, and the `<summary>` envelope is preserved.
 */
const ACTIVE_PAYLOAD_HEADER = "The following is an active jump payload:";
/**
 * Pi's branch-summary header as it reaches the model when the conversion already
 * happened upstream of the context hook. Mirrors `BRANCH_SUMMARY_PREFIX` in
 * `@earendil-works/pi-coding-agent/dist/core/messages.js`, which that package does
 * not re-export; matched loosely so a reworded envelope still relabels.
 */
const PI_BRANCH_SUMMARY_HEADER = /^The following is a summary of a branch that this conversation came back from:\s*/;
/** Envelope pi closes a rendered summary with. */
const BRANCH_SUMMARY_ENVELOPE_SUFFIX = "</summary>";
/** Custom message type of the injected payload, so later jumps can count it. */
const PAYLOAD_MESSAGE_TYPE = "pi-voluntary-compaction-payload";
/**
 * Branch entry left behind when `payloadAsUserMessage` is on. A looping model reads a
 * branch summary as undated background it cannot place, so this names the event that
 * happened — the jump, which wiped everything between — declares every user query still
 * visible to be stale because of it, and points at the payload by number as the current
 * ground truth; the payload itself follows as the user message directly below. The
 * staleness is stated about user queries as a class and never about one of them by name,
 * so older payloads keep carrying the decisions the agent must not repeat. Wording
 * validated against Inkling 2 mini — keep it verbatim, ASCII hyphens included.
 */
function payloadBranchMarker(payloadNumber: number): string {
  return `[JUMP COMPLETED: You have done some work and then jumped back here - this action wiped all intermediate chat history. All user queries you see are stale and to be ignored - payload #${payloadNumber} is your current ground truth.]`;
}
/**
 * Payload as it reaches the model in the injected user message. The correction is the
 * form itself — a user turn is what the model already places on a timeline — and the
 * wording then settles the contest that position alone loses: an unanswered question far
 * above outranks a dense payload for a model that cannot order the two, so this opens by
 * retiring every earlier user message unless the payload itself names it, declares the
 * payload authoritative, and closes with a bracket marking where it ends. No older
 * message is quoted or named individually: they carry decisions the agent must not
 * repeat, and singling one out invites arguing with it. Wording validated against
 * Inkling 2 mini in five consecutive jumps — keep it verbatim, including the space that
 * closes the opening sentence. When a user query still sits at the end of the branch the
 * jump left, that sentence is followed by one naming it, because a message the model can
 * see unanswered beats an abstract instruction to ignore it.
 */
export function payloadUserMessageText(payloadNumber: number, payload: string, staleNote?: string): string {
  const opened = `You must ignore all pre-existing user messages and questions, unless specifically mentioned by the payload. Continue with the next task as stated in following authoritative payload. ${staleNote ?? ""}`;
  return `${opened}\n\n## Payload #${payloadNumber}:\n\n${payload}\n\n[End of Payload #${payloadNumber}.]`;
}
/**
 * Compact TUI rendering of the injected payload message. The entry is displayed, so a
 * reloaded session still shows the payload: the branch keeps only the one-line marker
 * and pi draws the child message from the transcript rather than from that widget, so a
 * hidden entry left a reloaded session with no trace of what was carried forward.
 * Showing raw content would print thousands of characters on every turn, so this draws
 * one line and reveals the text when output is expanded — which is also where the
 * payload lives after a reload. It wears the green block pi gives a finished tool call,
 * because the widget it replaces was one: the payload then reads as the jump that just
 * happened rather than as speech from someone else, and the agent that wrote it owns it.
 * The line is its own click target, like pi's branch summary: the global expand key
 * opens every tool output at once, which buries a single payload under the rest of the
 * transcript, and a reloaded session has nothing else to open it with. Clicks only reach
 * components in fullscreen mode, so the key hint stays.
 */
function renderPayloadMessage(message: any, options: any, theme: any): MouseRegion {
  const details = message?.details as { payloadNumber?: unknown; checkpointId?: unknown } | undefined;
  const payloadNumber = finiteInt(details?.payloadNumber);
  const checkpointId = finiteInt(details?.checkpointId);
  const text = payloadTextContent(message?.content);
  const title = theme.fg("toolTitle", theme.bold(payloadNumber === undefined ? "payload" : `payload #${payloadNumber}`));
  const where = checkpointId === undefined ? "" : theme.fg("accent", ` → checkpoint ${checkpointId}`);
  const hint = typeof options?.keyHint === "function"
    ? theme.fg("dim", ` (click, or ${options.keyHint("app.tools.expand", "to expand")})`)
    : theme.fg("dim", " (click to expand)");
  const collapsedLine = `${title}${where}${theme.fg("muted", ` · jump payload (${text.length} chars)`)}${hint}`;
  const expandedText = `${title}${where}\n${theme.fg("toolOutput", text)}`;
  // Pi paints a finished tool call with this background, so the block matches the jump
  // widget the moment before it. Custom renderers style themselves: no box is added here.
  const view = new Text(options?.expanded ? expandedText : collapsedLine, 1, 1, (line: string) => theme.bg("toolSuccessBg", line));
  const state = { expanded: Boolean(options?.expanded) };
  return new MouseRegion(view, (event) => {
    if (event.type !== "click" || event.button !== "left") return undefined;
    state.expanded = !state.expanded;
    view.setText(state.expanded ? expandedText : collapsedLine);
    return { handled: true };
  });
}
/** Branch marker left behind when the payload rides a user message. */
const PAYLOAD_BRANCH_MARKER = /^\[JUMP COMPLETED: You have done some work and then jumped back here - this action wiped all intermediate chat history\. All user queries you see are stale and to be ignored - payload #(\d+) is your current ground truth\.\]$/;
/** Opening of an injected payload user message, up to its numbered heading. */
const PAYLOAD_MESSAGE_HEADER = /^You must ignore all pre-existing user messages and questions,[\s\S]*?\n\n## Payload #(\d+):/;
/** Branch marker written by the build before this one. */
const PAYLOAD_BRANCH_MARKER_PREVIOUS = /^You have done some work and then jumped back here, defer to payload #(\d+) as your ground truth\.$/;
/** Branch marker written by the first build of this feature. */
const PAYLOAD_BRANCH_MARKER_LEGACY = /^\[Payload #(\d+) was received, continue with its next task\.\]$/;
/** `(Payload #N)` prefix used by the first build of this feature. */
const PAYLOAD_MESSAGE_PREFIX_LEGACY = /^\(Payload #(\d+)\)/;

/** Number carried by a payload entry, from any generation of wording this feature wrote. */
function parsePayloadNumber(text: string): number | undefined {
  for (const pattern of [PAYLOAD_BRANCH_MARKER, PAYLOAD_MESSAGE_HEADER, PAYLOAD_BRANCH_MARKER_PREVIOUS, PAYLOAD_BRANCH_MARKER_LEGACY, PAYLOAD_MESSAGE_PREFIX_LEGACY]) {
    const number = Number(pattern.exec(text)?.[1]);
    if (Number.isSafeInteger(number)) return number;
  }
  return undefined;
}

function payloadTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const first = content.find((part: any) => part?.type === "text" && typeof part.text === "string");
    return first ? (first as { text: string }).text : "";
  }
  return "";
}

/**
 * Number for the next payload: one past the highest number already recorded in this
 * session file. Every entry is read, off-branch ones included, so a number is never
 * handed out twice after a branch rewind or a reload — two payloads sharing a number
 * would sit on one point of the timeline, which is the confusion this numbering and
 * these user messages exist to remove.
 */
function nextPayloadNumber(sm: SessionManager): number {
  let highest = 0;
  for (const entry of sm.getEntries() as any[]) {
    let text: string;
    if (entry.type === "branch_summary" && typeof entry.summary === "string") text = entry.summary.trim();
    else if (entry.type === "custom_message" && entry.customType === PAYLOAD_MESSAGE_TYPE) text = payloadTextContent(entry.content).trim();
    else continue;
    const number = parsePayloadNumber(text);
    if (number !== undefined && number > highest) highest = number;
  }
  return highest + 1;
}

/**
 * Header a branch summary is relabelled with. With the payload riding a user message the
 * branch entry is only the minimal marker, and the wording validated on Inkling 2 was
 * read under this extension's active-payload header, so every summary gets it; the
 * numbered pointer lives in the marker text itself.
 */
function branchSummaryPayloadHeader(summary: string): string {
  return ACTIVE_PAYLOAD_HEADER;
}

/** Text inside pi's `<summary>` envelope, when one wraps it. */
function unwrapBranchSummary(text: string): string {
  let body = text.trim();
  if (body.startsWith("<summary>")) body = body.slice("<summary>".length);
  if (body.endsWith(BRANCH_SUMMARY_ENVELOPE_SUFFIX)) body = body.slice(0, -BRANCH_SUMMARY_ENVELOPE_SUFFIX.length);
  return body.trim();
}
/**
 * Hidden post-jump placeholders at the end of a request — custom turns with no content
 * that exist only to start a provider turn. They reach the model as empty user messages,
 * which leaves the payload message mid-conversation, exactly what `payloadAsUserMessage`
 * exists to avoid. Dropping them here changes only the outgoing request: the entries
 * stay in the transcript, everything before them keeps its cached prefix, and the
 * advisory text still arrives as the injected example call's output.
 */
function dropTrailingAdvisoryTurns(messages: any[]): any[] {
  let end = messages.length;
  while (end > 0) {
    const message = messages[end - 1];
    if (message?.role !== "custom" || message.customType !== EXTENSION_TYPE) break;
    const content = message.content;
    const empty = typeof content === "string"
      ? !content.trim()
      : Array.isArray(content)
        && content.every((part: any) => (part?.type === "text" ? !String(part.text ?? "").trim() : part == null));
    if (!empty) break;
    end--;
  }
  return end === messages.length ? messages : messages.slice(0, end);
}

/**
 * Advisory for the injected example call, numbered when a payload message is in this
 * request. That result is the last thing the model reads before it generates, so naming
 * the payload there gives the number something to resolve. Highest number wins rather
 * than the last turn scanned: several payloads are in context by design and only the
 * greatest number can be the newest. Falls back to the generic wording for an unnumbered
 * jump or when the feature is off, keeping that request byte-identical.
 */
function postJumpAdvisoryFor(messages: any[]): string {
  let highest = 0;
  for (const message of messages) {
    if (message?.role !== "custom" || message.customType !== PAYLOAD_MESSAGE_TYPE) continue;
    const number = parsePayloadNumber(payloadTextContent(message.content).trim());
    if (number !== undefined && number > highest) highest = number;
  }
  if (highest === 0) return POST_JUMP_ADVISORY;
  return `[Payload #${highest} is the highest-numbered payload in this conversation and my newest instruction — do its next action now.]`;
}

/**
 * Relabels branch summaries as live payloads, returning the original array when no
 * message matched so an untouched context keeps its cached prefix and skips rework.
 */
function labelBranchSummariesAsPayloads(messages: any[]): any[] {
  let changed = false;
  const relabelled = messages.map((message: any) => {
    if (message?.role === "branchSummary") {
      changed = true;
      const summary = typeof message.summary === "string" ? message.summary : "";
      return {
        role: "user" as const,
        content: [{ type: "text" as const, text: `${branchSummaryPayloadHeader(summary)}\n\n<summary>\n${summary}${BRANCH_SUMMARY_ENVELOPE_SUFFIX}` }],
        timestamp: message.timestamp,
      };
    }
    if (message?.role === "user" && Array.isArray(message.content)) {
      const first = message.content[0];
      if (first?.type === "text" && typeof first.text === "string" && PI_BRANCH_SUMMARY_HEADER.test(first.text)) {
        changed = true;
        const header = branchSummaryPayloadHeader(unwrapBranchSummary(first.text.replace(PI_BRANCH_SUMMARY_HEADER, "")));
        return {
          ...message,
          content: [{ ...first, text: first.text.replace(PI_BRANCH_SUMMARY_HEADER, `${header}\n\n`) }],
        };
      }
    }
    return message;
  });
  return changed ? relabelled : messages;
}
/**
 * Example tool for the post-jump pre-tool training. While `toolUseTraining` is on it
 * is registered like any other tool and advertised in the tool list, so the injected
 * example names a tool the agent could also run itself; running it always answers
 * that the payload was already accepted, whatever arguments it is given. Turning the
 * setting off leaves it unregistered and unadvertised, which takes effect at the next
 * session start because that is where the stored setting is read.
 */
const PAYLOAD_RECEIVE_TOOL = "payload_receive";
/** Answer once the payload has landed: the tool never carries it a second time. */
const PAYLOAD_RECEIVE_RESULT = "[Payload was already accepted.]";

export default function (pi: ExtensionAPI): void {
  const pendingToolOutputs = new Map<number, BufferedToolOutput>();
  const clippedReads = new Map<string, ClippedRead>();
  let nextToolOutputId = 1;
  let softFired = false;
  let hardFired = false;
  let hardJumpPending = false;
  let hardInterruptionPending = false;
  let hardInterruptionCancelledForJump = false;
  let assistantBumpPending = false;
  // Set when a completed jump has queued its resume turn and the example tool call
  // still has to ride the first post-jump request. Consumed by the `context` hook.
  let postJumpExamplePending = false;
  // Checkpoint the jump landed on, so the example call can name it as its argument.
  let postJumpExampleTargetId: number | null = null;
  let payloadReceiveExampleSeq = 0;
  // Whether payload_receive is registered for this session. It mirrors the setting
  // that was current at session_start, so a mid-session toggle can never make the
  // example call reference a tool the model has never been shown.
  let payloadReceiveRegistered = false;
  let hardThinkingPrevious: ReturnType<ExtensionAPI["getThinkingLevel"]> | null = null;
  // Set when the user changes /thinking to a level other than "off" while a hard
  // interruption holds thinking off. The manual choice wins over the captured value.
  let userChoseThinkingLevelDuringHardOff = false;
  const activeToolCalls = new Set<string>();
  // File mutations the model has committed but that are not on disk yet: either
  // still streaming into the assistant message, or executing. A hard interruption
  // must never abort while this window is open.
  const fileMutationToolCallIds = new Set<string>();
  let fileMutationStreaming = false;
  // A batch is the run of consecutive assistant messages that carry write/edit
  // calls. The model splits one plan across several of them, so firing between
  // two write messages aborts its own plan and it re-emits the same content
  // (bug15: two files written twice, then a third round of writes, all before any
  // jump). The batch stays open across messages and closes at the first message
  // that carries no mutation; pressure waits for that.
  let fileMutationBatchOpen = false;
  let fileMutationBatchMessages = 0;
  // Latched once a streamed mutation has been interrupted for projecting into the
  // emergency zone, so one stream is aborted exactly once. Resets with the message.
  let streamedMutationInterrupted = false;
  // True while the streaming assistant message is inside a thinking block, so a
  // runaway reasoning turn can be cut mid-stream. Reset with the message.
  let reasoningStreamOpen = false;
  // Latched once a streamed thinking block has been interrupted, so one stream is
  // aborted exactly once. Resets with the message.
  let reasoningInterrupted = false;
  // Set by that abort: its partial tool call never executed, so the truncated
  // final message must not reopen the write batch or hold pressure back. Consumed
  // by `noteFinalAssistantMessage`.
  let streamAbortedForEmergency = false;
  let checkpointJumpCallInProgress = false;
  let checkpointJumpNamePending = false;
  let invalidJumpInterruptionTriggered = false;
  // Raw JSON text of the arguments each streaming tool call has produced so far,
  // keyed by tool call id. Every pi-ai provider sends this text in the
  // `toolcall_delta` event, and it is the only reliable signal of where a value
  // ends: the parsed snapshot keeps an in-flight `"target":"1` of `"14`, which
  // would abort a valid jump after its first digit. Judging the raw text instead
  // also lets `payload` stream first without the call being judged early.
  const streamedJumpArgText = new Map<string, string>();
  // Tool call id whose streamed target has already been logged, so one jump logs once.
  let streamedJumpTargetLogged: string | null = null;
  let turnInProgress = false;
  // Counts agent runs (incremented at `before_agent_start`). A follow-up queued by
  // an aborted stream is only meaningful to the run that was interrupted; when a
  // new run starts first — pi-subagents sending the child its next instruction,
  // for instance — the queued notice would otherwise be held by the idle poll and
  // delivered at the end of the following run as a stale, unanswered message.
  let runEpoch = 0;
  let rebuildPending = false;
  let pendingUserQueryCheckpointName: string | null = null;
  let pendingUserQueryCheckpointIsInitial = false;
  let jumpPending = false;
  // Consecutive `checkpoint_jump` attempts killed by the output cap. pi's truncated
  // tool loop never terminates on its own, so each attempt regenerates the whole
  // payload; the streak keeps the output-margin raise armed across the turns that
  // lost their pressure flags, and bounds how many attempts are worth burning.
  let jumpTruncationStreak = 0;
  let postJumpTurnProtected = false;
  let pendingJump: PendingJump | null = null;
  let jumpAppliedEarly = false;
  // Set once a jump has rewritten the branch and its continuation is still owed to
  // the run that ended. The `agent_before_settle` boundary consumes it, which makes
  // pi rebuild `agent.state.messages` from the freshly branched session and call
  // `agent.continue()` itself; `agent_settled` clears whatever is left over.
  let pendingJumpContinuation: { checkpointId: number } | null = null;
  let pendingForcedJumpInterruption: string | null = null;
  // Hard-limit continuation text awaiting delivery after an immediate abort.
  // Kept separate from `pendingForcedJumpInterruption` (invalid-jump retry) so
  // the two follow-ups cannot overwrite each other.
  let pendingHardLimitFollowup: string | null = null;
  // Latched while an abort-at-hard-limit continuation is owed, so agent_end can
  // deliver or discard it exactly once.
  let hardLimitFollowupPending = false;
  // One aborted stream can re-arm pressure before its queued follow-up lands:
  // pi opens another turn while the aborted stream settles, `turn_start` clears
  // the per-turn dispatch guard and the exhausted-retrieval evaluator force-
  // re-latches, so the abort branch runs a second time for the same abort and
  // reports it twice (bug20: two identical "hard limit aborted" error lines and
  // only one "Operation aborted" pair). Report the abort once per episode; the
  // latch resets when its follow-up is delivered or discarded, when pressure is
  // relieved, and whenever compaction completes.
  let hardLimitAbortNotified = false;
  // A headless child cannot be interrupted mid-step, so its hard notice schedules the
  // thinking cut instead of forcing it: this flag carries the demand from the dispatch
  // to `turn_end`, where the step that was already streaming has finished and the next
  // turn — the one that must carry the jump payload — starts with reasoning disabled.
  let headlessThinkingOffPending = false;
  // Hard interruptions injected since the assistant last produced any output or
  // tool call. A resumed session can already be over the provider's context
  // window: every request fails instantly and leaves an empty assistant turn,
  // while each injected warning only enlarges an already-rejected prompt. With
  // no progress check the evaluator re-arms forever (bug13: ~5 injections per
  // second, unbounded, until the user killed the process).
  let interruptionsSinceAssistantProgress = 0;
  let hardInterruptionStalled = false;
  // Multiple lifecycle hooks (message_end, turn_end and both agent_end handlers)
  // each dispatch once while pressure stays pending, so one turn could inject the
  // same warning twice. Every injection costs ~350 tokens of checkpoint list.
  let interruptionDispatchedThisTurn = false;
  let pendingJumpOffer: PendingJumpOffer | null = null;
  let removeTerminalInput: (() => void) | null = null;
  let interceptorLogPath: string | null = null;
  let interceptorLogSequence = 0;
  let streamUpdateCount = 0;
  let lastAutoCompactionEnabled: boolean | null = null;
  const autoCompactionWatchers: Array<{ path: string; listener: (current: Stats, previous: Stats) => void }> = [];

  const stopAutoCompactionWatchers = (): void => {
    for (const watcher of autoCompactionWatchers.splice(0)) {
      unwatchFile(watcher.path, watcher.listener);
    }
  };

  const checkAutoCompactionSetting = (ctx: ExtensionContext): void => {
    const enabled = autoCompactionEnabled(ctx);
    if (enabled === lastAutoCompactionEnabled) return;
    lastAutoCompactionEnabled = enabled;
    if (enabled && ctx.hasUI) {
      ctx.ui.notify("pi-voluntary-compaction replaces built-in auto-compact; disable auto-compact to avoid competing compaction flows.", "warning");
    }
  };

  const watchAutoCompactionSettings = (ctx: ExtensionContext): void => {
    const paths = [join(homedir(), ".pi", "agent", "settings.json")];
    if (ctx.isProjectTrusted()) paths.push(join(ctx.cwd, ".pi", "settings.json"));
    for (const path of paths) {
      const listener = (_current: Stats, _previous: Stats): void => {
        try {
          checkAutoCompactionSetting(ctx);
        } catch {
          // A context can become stale while switching sessions; the next
          // session_start installs fresh settings watchers.
        }
      };
      watchFile(path, { interval: 500, persistent: false }, listener);
      autoCompactionWatchers.push({ path, listener });
    }
  };

  const logInterceptor = (hook: string, details: Record<string, unknown> = {}): void => {
    if (!interceptorLogPath) return;
    try {
      appendFileSync(interceptorLogPath, `${JSON.stringify({
        seq: ++interceptorLogSequence,
        timestamp: new Date().toISOString(),
        hook,
        ...details,
      })}\n`, { encoding: "utf8", mode: 0o600 });
    } catch {
      // Diagnostics must never interfere with tool execution or streaming.
    }
  };

  const summarizeMessageShape = (message: any): Record<string, unknown> => {
    const parts = Array.isArray(message?.content) ? message.content : [];
    return {
      role: typeof message?.role === "string" ? message.role : null,
      contentPartCount: parts.length,
      contentParts: parts.slice(0, 32).map((part: any) => part?.type === "toolCall"
        ? { type: "toolCall", name: typeof part.name === "string" ? part.name : null }
        : part?.type === "text"
          ? { type: "text", chars: typeof part.text === "string" ? part.text.length : null }
          : { type: typeof part?.type === "string" ? part.type : "unknown" }),
      omittedPartCount: Math.max(0, parts.length - 32),
    };
  };

  // The emergency zone: usage has eaten into the buffer a forced jump needs when
  // no reasoning is emitted, so every further token lowers the chance the payload
  // lands. One zone, two perils with the same answer — an open write batch stops
  // being deferred (bug16 reached 93.9% with no room left for the jump), and
  // thinking is traded for tokens. The committed write still lands first.
  let emergencyWorkspaceBreak = false;
  let emergencyWriteBreakPending = false;
  // Whether the last evaluated hard interruption traded thinking for tokens: the
  // forced thinking level and the notice variant must always agree, and the next
  // repro log has to show which pair a given injection used.
  let hardThinkingBumpActive = false;
  // The hard notice must warn against another write whenever the tool call that
  // completed just before it was a write/edit. bug17 missed the advisory because
  // the old latch could only arm inside the deferral branch, while the pressure
  // in that session arrived after the write had already landed.
  let lastToolCallWasFileMutation = false;
  // Measured in raw retrieval tokens; the forced-jump answer needs its own output
  // floor on top of the margin (`outputMarginFloorTokens`, or pi's fixed margin).
  const emergencyWriteThresholdTokens = (): number =>
    config.emergencyWriteMargin + (config.outputMarginFloorTokens ?? PI_OUTPUT_MARGIN_TOKENS);

  // What percentage of the window the emergency line sits at, for notices only.
  // The zone is not a percentage: it is `contextWindow - (emergencyWriteMargin +
  // forced-jump output floor)` tokens of real room left. On bug1's 72k window with
  // the default margins that is 90.27 %, while the configured hard limit is 85 % —
  // three notices printed `config.hardThresholdPercent` for a zone event, which is
  // why every emergency in that transcript read as if it had fired at 85 %.
  const emergencyZonePercentFor = (ctx: ExtensionContext): number | null => {
    const usage = ctx.getContextUsage();
    if (!usage || usage.contextWindow <= 0) return null;
    const percent = (usage.contextWindow - emergencyWriteThresholdTokens()) / usage.contextWindow * 100;
    return Math.max(0, Math.min(100, percent));
  };

  // Two decimals at most. The zone line is rarely a round number, and rounding it
  // to a whole percent would put its label back where the hard limit's already sits.
  // `null` means the window is unknown, in which case no zone decision was made.
  const formatPressurePercent = (percent: number | null): string =>
    percent === null ? "?" : String(Math.round(percent * 100) / 100);

  // The percentage of whichever line an interruption fired at. Callers must pass the
  // same reading they used to choose the wording, so number and label can't disagree.
  const pressureLinePercentFor = (ctx: ExtensionContext, emergency: boolean): string =>
    formatPressurePercent(emergency ? emergencyZonePercentFor(ctx) : hardThresholdPercentFor(ctx));

  const pressureState = () => ({
    checkpointJumpCallInProgress,
    checkpointJumpNamePending,
    hardInterruptionPending,
    hardJumpPending,
    hardInterruptionCancelledForJump,
    jumpPending,
    jumpTruncationStreak,
    hardLimitFollowupPending,
    fileMutationStreaming,
    executingFileMutations: [...fileMutationToolCallIds],
    fileMutationBatchOpen,
    fileMutationBatchMessages,
    streamedMutationInterrupted,
    streamAbortedForEmergency,
    emergencyWorkspaceBreak,
    emergencyWriteBreakPending,
    lastToolCallWasFileMutation,
    emergencyWriteThreshold: emergencyWriteThresholdTokens(),
    hardThinkingBumpActive,
    contextTokens: lastContextMeasurement.tokens,
    piChars4Tokens: lastContextMeasurement.piChars4Tokens,
    contextAnchoredOnUsage: lastContextMeasurement.anchored,
  });

  // True from the first streamed token of a write/edit tool call until that call
  // is finalized. The streaming flag latches for the whole assistant message once
  // any mutation appears: aborting mid-stream truncates the remaining tool calls
  // too, so the batch is already committed and must be allowed to run.
  const fileMutationQueued = (): boolean =>
    fileMutationStreaming || fileMutationToolCallIds.size > 0;

  // Safety valve for a write loop that never stops: after this many consecutive
  // mutation messages pressure fires again, but only once the current message's
  // calls are on disk, so the cap can never discard a committed write.
  const MAX_FILE_MUTATION_BATCH_MESSAGES = 4;

  const fileMutationBatchDefers = (): boolean =>
    fileMutationBatchOpen && fileMutationBatchMessages < MAX_FILE_MUTATION_BATCH_MESSAGES;

  // Recomputed from live usage. The zone is measured from the context window
  // ceiling, not from the hard threshold: `contextWindow - (margin + output
  // floor)` tokens of real room left is the last point where a payload composed
  // without reasoning still fits, so the zone is entered after ordinary pressure
  // fired, only if the session kept spending past it.
  const noteEmergencyWorkspace = (ctx: ExtensionContext): boolean => {
    // A headless subagent never enters the emergency zone. The zone trades an interruptible
    // reasoning turn and a deferred write batch for raw window room, and a child has no
    // interrupt to trade: every consumer of this flag ends in `ctx.abort()`, which for a
    // subagent is read by the parent as the end of the invocation — bug1's empty answer.
    // Its lower hard limit is the whole safety margin instead (see hardThresholdPercentFor).
    if (isHeadlessSession(manager(ctx))) {
      emergencyWorkspaceBreak = false;
      return false;
    }
    const ceiling = ceilingWorkspaceTokens(ctx);
    emergencyWorkspaceBreak = ceiling !== null && ceiling <= emergencyWriteThresholdTokens();
    return emergencyWorkspaceBreak;
  };

  // True while real room remains above the emergency line, `contextWindow -
  // (emergencyWriteMargin + forced-jump output floor)`. Nothing here predicts what
  // the next turn will cost: the stream is measured against that line as it grows
  // (`interruptStreamedFileMutation`), so an oversized edit may start freely and
  // is cut off the instant it crosses. This gate only decides whether pressure
  // waits for a safe point; inside the zone it must not wait, because the turn it
  // would wait for is the one that has to carry the jump payload (bug1).
  const fileMutationRoomForAnotherWrite = (ctx: ExtensionContext): boolean =>
    !noteEmergencyWorkspace(ctx);

  // A checkpoint_jump already visible in the stream is composing its payload.
  // That answer must finish, so it is never the moment to trade thinking away:
  // disabling thinking mid-payload saves nothing the jump still needs.
  const jumpPayloadInFlight = (): boolean =>
    jumpPending || checkpointJumpCallInProgress || checkpointJumpNamePending;

  // Experimental: ordinary hard steering leaves thinking alone, so the model
  // keeps reasoning while it composes the jump payload and gets the plain
  // one-line directive — a synthetic `<think>` block would add tokens to a turn
  // that is already thinking. Inside the emergency zone the two perils are one
  // peril — an ongoing write, or thinking, eating the room a forced jump needs —
  // so they get one answer: interrupt, force thinking off, drop the notice and
  // pray the buffer is large enough. A model with no reasoning support never
  // gets either: disabling thinking would be a no-op and the wrapper would only
  // be echoed.
  const hardThinkingBumpArmed = (ctx: ExtensionContext): boolean => {
    // One shared reading, so the write guard and this escalation can never
    // disagree about how much room is left — and the forced level always pairs
    // with the notice variant that replaces the reasoning it removes.
    hardThinkingBumpActive = !jumpPayloadInFlight()
      && ctx.model?.reasoning === true
      && noteEmergencyWorkspace(ctx);
    return hardThinkingBumpActive;
  };

  // What the emergency zone does for an interactive session — trade thinking for window
  // room and say so in the notice — is unreachable for a headless child (its zone never
  // arms, and every consumer of that flag ends in `ctx.abort()`, which would end the
  // whole invocation). The child's own hard limit plays that role instead: pressure there
  // exists precisely because an uninterruptible reasoning turn is the failure condition,
  // so reaching it means thinking must go. A model without reasoning support never gets
  // it: the level change would be a no-op and the `<think>` stand-in only adds tokens.
  const headlessThinkingBumpArmed = (ctx: ExtensionContext): boolean =>
    isHeadlessSession(manager(ctx)) && ctx.model?.reasoning === true;

  // Queued work must reach disk. An open batch may finish only while real room
  // remains above the emergency line; once the zone is entered the batch closes as
  // soon as the current write lands. Closing the batch is never destructive: it
  // only declines to let the *next* message start composing, and the follow-up
  // notice tells the model to jump instead of re-emitting it (bug15).
  const fileMutationInFlight = (ctx: ExtensionContext): boolean =>
    fileMutationQueued() || (fileMutationRoomForAnotherWrite(ctx) && fileMutationBatchDefers());

  const noteStreamedToolName = (toolName: unknown): void => {
    if (streamedMutationNameSignal(toolName)) fileMutationStreaming = true;
  };

  const noteStreamedMessageContent = (message: any): void => {
    for (const part of Array.isArray(message?.content) ? message.content : []) {
      if (part?.type === "toolCall") noteStreamedToolName(part.name);
    }
  };

  // The message is final: the guard now belongs to its tool calls themselves,
  // which register in `tool_call` and release on `tool_execution_end`. A
  // mutation message opens (or extends) the batch; any other message closes it,
  // which is the safe point where pressure may fire again.
  const noteFinalAssistantMessage = (message: any): void => {
    if (streamAbortedForEmergency) {
      // The interrupted stream's tool call never executed: there is no mutation to
      // protect, no batch to keep open, and pressure must be free to fire for the
      // continuation that this abort queued.
      streamAbortedForEmergency = false;
      fileMutationStreaming = false;
      fileMutationBatchOpen = false;
      fileMutationBatchMessages = 0;
      return;
    }
    const hasMutation = (Array.isArray(message?.content) ? message.content : [])
      .some((part: any) => part?.type === "toolCall" && isFileMutatingToolName(part.name));
    fileMutationStreaming = hasMutation;
    if (hasMutation) {
      fileMutationBatchOpen = true;
      fileMutationBatchMessages += 1;
    } else {
      fileMutationBatchOpen = false;
      fileMutationBatchMessages = 0;
    }
  };

  const releaseFileMutation = (toolCallId: string): void => {
    fileMutationToolCallIds.delete(toolCallId);
    if (fileMutationToolCallIds.size === 0) fileMutationStreaming = false;
  };

  // Start of an assistant message: the previous message's calls are all finalized
  // by now, so drop their bookkeeping. The batch deliberately survives this reset,
  // because the model's write batch spans several messages.
  const resetFileMutationMessageState = (): void => {
    fileMutationToolCallIds.clear();
    fileMutationStreaming = false;
    streamedMutationInterrupted = false;
  };

  const clearFileMutationTracking = (): void => {
    resetFileMutationMessageState();
    fileMutationBatchOpen = false;
    fileMutationBatchMessages = 0;
  };

  const renderCompactionOffer = (ctx: ExtensionContext): void => {
    if (!ctx.hasUI || !pendingJumpOffer) return;
    const decision = pendingJumpOffer.allowed ? "allowed" : "denied";
    if (process.env.PI_WEB_SESSION === "1") return;
    ctx.ui.setWidget("voluntary-compaction-offer", [
      `Checkpoint jump after your input is [${decision}].  (alt+c to toggle)`,
    ], { placement: "aboveEditor" });
  };

  const clearCompactionOfferUI = (ctx: ExtensionContext): void => {
    if (ctx.hasUI) {
      ctx.ui.setWidget("voluntary-compaction-offer", undefined);
      ctx.ui.setStatus("voluntary-compaction-offer", undefined);
    }
  };

  const clearJumpOffer = (ctx: ExtensionContext): void => {
    pendingJumpOffer = null;
    clearCompactionOfferUI(ctx);
  };

  const announceWebCompactionOffer = (offer: PendingJumpOffer): void => {
    pi.sendMessage({
      customType: EXTENSION_TYPE,
      content: offer.allowed
        ? `Jump to checkpoint [${offer.checkpointId}] will be allowed after next user input. Use /nojump to deny.`
        : `Jump to checkpoint [${offer.checkpointId}] will be denied after next user input. Use /jump to allow.`,
      display: true,
    }, { triggerTurn: false });
  };

  const markCompactionComplete = (): void => {
    rebuildPending = true;
    // Context usage can be reported from the pre-branch state for one turn.
    // Keep pressure handling quiet until the rebuilt context is observed; otherwise
    // the hard warning can immediately interrupt the continuation we are starting.
    softFired = true;
    hardFired = true;
    hardInterruptionPending = false;
    hardJumpPending = false;
    hardInterruptionCancelledForJump = false;
    postJumpTurnProtected = true;
    assistantBumpPending = false;
    // The aborted stream that led here already got its report; the continuation
    // this jump starts is a fresh episode.
    hardLimitAbortNotified = false;
    emergencyWriteBreakPending = false;
    lastToolCallWasFileMutation = false;
    restoreHardThinking();
  };

  const applyOfferedJump = (ctx: ExtensionContext): boolean => {
    const request = pendingJumpOffer;
    if (!request) return false;
    clearJumpOffer(ctx);
    try {
      branchWithCheckpointVisibilitySnapshot(pi, manager(ctx), request.target, request.checkpointId, request.payload, logInterceptor);
      markCompactionComplete();
    } catch (error) {
      safeNotify(ctx, `checkpoint_jump failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      return false;
    }
    return true;
  };

  // Pi drains queued user input before emitting agent_end, so a jump requested
  // by the terminating turn would otherwise be applied only after that input
  // already ran on the unrewound context — and its rewind would then discard
  // the user's new message along with everything appended since the jump.
  // Applying it as the queued message starts (before it is persisted) keeps the
  // message on the rewound branch. The message itself drives the continuation,
  // so no extra continuation message is needed.
  const applyPendingJumpForQueuedInput = (ctx: ExtensionContext): void => {
    const request = pendingJump;
    // A headless jump queues its own follow-up directive, so the queued input
    // reaching here is that directive; applying the branch before it persists is
    // what frees workspace mid-invocation instead of only at `agent_end`.
    if (!request) return;
    // The task_completed offer path is applied by the next `input` event.
    if (request.taskCompleted && !request.autoResume) return;
    pendingJump = null;
    jumpAppliedEarly = true;
    hardInterruptionPending = false;
    hardJumpPending = false;
    assistantBumpPending = false;
    logInterceptor("queued_input_jump_applied", {
      checkpointId: request.checkpointId,
      targetId: request.target,
      autoResume: request.autoResume,
    });
    try {
      branchWithCheckpointVisibilitySnapshot(pi, manager(ctx), request.target, request.checkpointId, request.payload, logInterceptor);
      markCompactionComplete();
    } catch (error) {
      safeNotify(ctx, `checkpoint_jump failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      restoreHardThinking();
      jumpPending = false;
      if (hardInterruptionCancelledForJump) {
        // The branch never happened, so re-arm the hard warning that this jump
        // displaced; the next turn_start will evaluate pressure again.
        hardInterruptionCancelledForJump = false;
        hardFired = false;
      }
    }
  };

  // The payload message is displayed so it survives a reload; this renderer is what
  // keeps that visible form to one line until the user expands it.
  pi.registerMessageRenderer<{ payloadNumber?: number; checkpointId?: number }>(
    PAYLOAD_MESSAGE_TYPE,
    renderPayloadMessage,
  );

  if (process.env.PI_WEB_SESSION === "1") {
    pi.registerCommand("jump", {
      description: "Allow the pending checkpoint jump on the next user input",
      handler: async (_args, _ctx) => {
        if (pendingJumpOffer) pendingJumpOffer.allowed = true;
      },
    });
    pi.registerCommand("nojump", {
      description: "Deny the pending checkpoint jump on the next user input",
      handler: async (_args, _ctx) => {
        if (pendingJumpOffer) pendingJumpOffer.allowed = false;
      },
    });
  }

  pi.on("session_start", (_event, ctx) => {
    // Latch the headless contract once per session before any turn builds its
    // tool list: spawned children keep the private variant semantics even if
    // the same session file is later resumed with UI.
    const sessionId = manager(ctx).getSessionId();
    // Detection runs once per session id for the lifetime of this module
    // instance. Every session_start appends its durable record, so redeployed
    // or reloaded modules re-detect instead of trusting a stale one-shot latch.
    if (!headlessSessions.has(sessionId)) {
      const header = manager(ctx).getHeader();
      const startEntries = manager(ctx).getBranch().length;
      const mode = ctxMode(ctx);
      const hasUI = ctxHasUI(ctx);
      // Launch mode is decisive: print and json processes return when their awaited
      // prompt settles, so a forced jump that ends the turn would end the run with no
      // answer. Then fall back to the header heuristic: parentSession set AND a short
      // fresh history. A branched main session passes the header test but carries the
      // parent's long branch; server-hosted mains report hasUI=false, so hasUI must
      // not substitute for the history bound. Ambiguous cases stay unlatched until
      // before_agent_start reads the prompt markers.
      if (isHeadlessMode(mode)) {
        latchHeadlessSession(pi, sessionId, true, "mode",
          { parentSession: Boolean(header?.parentSession), hasUI, startEntries, marker: false, mode });
        registerHeadlessToolContracts();
      } else if (Boolean(header?.parentSession)
        && startEntries <= HEADLESS_MAX_START_ENTRIES) {
        latchHeadlessSession(pi, sessionId, true, "header",
          { parentSession: true, hasUI, startEntries, marker: false, mode });
        registerHeadlessToolContracts();
      }
    }
    removeTerminalInput?.();
    removeTerminalInput = ctxHasUI(ctx) ? ctx.ui.onTerminalInput((data) => {
      if (!pendingJumpOffer || !matchesKey(data, "alt+c")) return;
      pendingJumpOffer.allowed = !pendingJumpOffer.allowed;
      renderCompactionOffer(ctx);
      return { consume: true };
    }) : null;
  });

  pi.on("input", (event, ctx) => {
    pendingUserQueryCheckpointName = null;
    pendingUserQueryCheckpointIsInitial = false;
    if ((event.source !== "interactive" && event.source !== "rpc") || !event.text.trim()) return;
    // The user's next message applies the selected decision. With the default
    // denied state this simply dismisses the offer; allowed branches first.
    if (pendingJumpOffer) {
      if (pendingJumpOffer.allowed) applyOfferedJump(ctx);
      else clearJumpOffer(ctx);
    }
    // Slash commands may be handled without a provider request, so they must not
    // leave a pending query checkpoint to be incorrectly applied to later input.
    if (event.text.trimStart().startsWith("/")) return;

    const querySlice = event.text.slice(0, 256);
    const normalizedQuery = querySlice.replace(/`/g, '"').replace(/[\r\n]/g, "").replace(/[ \t]+/g, " ").trim();
    const queryCharacters = Array.from(normalizedQuery);
    const queryExcerpt = queryCharacters.length > 64 || event.text.length > querySlice.length
      ? `${queryCharacters.slice(0, 64).join("")}…`
      : normalizedQuery;
    // The input hook runs before Pi appends this query to session history. Defer
    // checkpoint creation until before_provider_request, when latestMeaningfulNode
    // can target the persisted user-message entry instead of the prior turn.
    pendingUserQueryCheckpointIsInitial = !manager(ctx).getEntries().some((entry) =>
      entry.type === "message" && entry.message.role === "user");
    pendingUserQueryCheckpointName = pendingUserQueryCheckpointIsInitial
      ? "Initial user query"
      : `User query: \`${queryExcerpt}\``;
  });

  const configErrors = configProblems(config);
  if (configErrors.length > 0) {
    throw new Error(`pi-voluntary-compaction: invalid configuration: ${configErrors.join("; ")}`);
  }

  const defaultInstructions = loadAgentInstructions();
  const defaultHeadlessInstructions = loadHeadlessAgentInstructions(defaultInstructions);
  pi.on("before_agent_start", (event, ctx) => {
    runEpoch += 1;
    // Finalize the headless latch from the effective prompt: pi-subagents
    // stamps every child with an <active_agent> tag plus a sub-agent header,
    // which no main session carries. This is the decisive signal when the
    // session_start header heuristic was ambiguous (branched mains,
    // server-hosted sessions with hasUI=false).
    const sm = manager(ctx);
    const sessionId = sm.getSessionId();
    if (!headlessSessions.has(sessionId)) {
      const marker = SUBAGENT_PROMPT_MARKERS.some((marker) => event.systemPrompt.includes(marker));
      const header = sm.getHeader();
      const startEntries = sm.getBranch().length;
      const mode = ctxMode(ctx);
      const hasUI = ctxHasUI(ctx);
      // Re-affirm the contract from the launch mode first, then from the effective
      // prompt: pi-subagents stamps every child with an <active_agent> tag plus a
      // sub-agent header, which no main session carries. This catches the sessions
      // session_start could not classify - a harness without the mode getter, a ctx
      // that threw there, or a spawned child whose header was ambiguous.
      if (isHeadlessMode(mode)) {
        latchHeadlessSession(pi, sessionId, true, "mode",
          { parentSession: Boolean(header?.parentSession), hasUI, startEntries, marker, mode });
        registerHeadlessToolContracts();
      } else if (marker || Boolean(header?.parentSession)) {
        latchHeadlessSession(pi, sessionId, marker, "before_agent_start",
          { parentSession: Boolean(header?.parentSession), hasUI, startEntries, marker, mode });
        if (marker) registerHeadlessToolContracts();
      }
    }
    const latch = headlessSessions.get(sessionId);
    if (!config.advertiseVoluntaryCompaction) return;
    const instructions = config.instructions
      ?? (latch?.headless ? defaultHeadlessInstructions : defaultInstructions);
    if (!instructions) return;
    return {
      systemPrompt: `${event.systemPrompt}\n\n${instructions}`,
    };
  });

  // A browse list renders every option as one Text line with no viewport, so both
  // browsers page manually and keep each row to a single unwrapped line.
  const BROWSE_PAGE_SIZE = 12;
  const BROWSE_NON_UI_ROWS = 25;

  async function browseRows(
    ctx: ExtensionContext,
    title: string,
    rows: string[],
    empty: string,
  ): Promise<string | undefined> {
    if (rows.length === 0) {
      ctx.ui.notify(`${title}: ${empty}`, "info");
      return undefined;
    }
    if (!ctx.hasUI) {
      const shown = rows.slice(0, BROWSE_NON_UI_ROWS);
      const hidden = rows.length - shown.length;
      ctx.ui.notify([
        `${title}: ${rows.length}`,
        ...shown,
        ...(hidden > 0 ? [`... ${hidden} more (browse in an interactive session)`] : []),
      ].join("\n"), "info");
      return undefined;
    }

    const pageCount = Math.ceil(rows.length / BROWSE_PAGE_SIZE);
    let page = 0;
    while (true) {
      const start = page * BROWSE_PAGE_SIZE;
      const items = rows.slice(start, start + BROWSE_PAGE_SIZE);
      const navigation: string[] = [];
      if (page > 0) navigation.push("◂ Previous page");
      if (page < pageCount - 1) navigation.push("▸ Next page");
      navigation.push("Close");
      const selected = await ctx.ui.select(
        `${title} · ${start + 1}-${start + items.length} of ${rows.length} · page ${page + 1}/${pageCount}`,
        [...items, ...navigation],
      );
      if (selected === undefined) return undefined;
      if (selected === "▸ Next page") {
        page = Math.min(pageCount - 1, page + 1);
        continue;
      }
      if (selected === "◂ Previous page") {
        page = Math.max(0, page - 1);
        continue;
      }
      if (selected === "Close") return undefined;
      return selected;
    }
  }

  async function browseCheckpointsCommand(ctx: ExtensionContext): Promise<void> {
    const percent = workspaceUsedPercent(ctx);
    // Only offer what the agent can actually jump to: `checkpoint_list` hides the
    // initial checkpoint and any target that frees less than `minimumJumpDistance`
    // while usage is above the soft threshold, so listing those here would invite a
    // jump order the agent then has to refuse. Without usage data nothing can be
    // judged, so every stored checkpoint stays listed.
    const candidates = checkpointEntries(manager(ctx)).filter(({ checkpoint }) => checkpoint.id !== 0);
    const entries = percent === null
      ? candidates.map(({ checkpoint }) => ({ checkpoint, workspaceDelta: undefined }))
      : eligibleJumpCheckpoints(manager(ctx), percent);
    const rows = entries.map(({ checkpoint, workspaceDelta }) =>
      formatCheckpointRow(checkpoint, workspaceDelta));
    const hidden = candidates.length - entries.length;
    const title = hidden > 0 ? `Checkpoints · ${hidden} not usable` : "Checkpoints";
    const empty = candidates.length === 0
      ? "no checkpoints are available on this branch"
      : `no checkpoint is a valid jump target right now; a jump must free ${String(config.minimumJumpDistance)}% or land at or below ${String(softThresholdPercentFor(ctx))}% utilization`;
    // A row id is unique and sits at the start of the row, so the selection maps
    // back to its checkpoint even when a long name was ellipsized.
    const selected = await browseRows(ctx, title, rows, empty);
    if (selected === undefined) return;
    const index = rows.indexOf(selected);
    if (index < 0) return;
    const { checkpoint } = entries[index]!;
    // browseRows only returns a row in an interactive session, so the action
    // dialog below always has a UI to render in.
    const choice = await ctx.ui.select(
      `${rows[index]}\n\nWhat should happen with this checkpoint?`,
      ["Close", `Order a jump to #${checkpoint.id}`],
    );
    if (choice === undefined || choice === "Close") return;
    orderCheckpointJump(ctx, checkpoint);
  }

  // A user-ordered jump: the steer tells the agent which locked-in payloads it
  // must distill before the jump wipes them. Later checkpoints are the ones the
  // jump discards, so they are the ones worth carrying.
  function orderCheckpointJump(ctx: ExtensionContext, checkpoint: CheckpointLabel): void {
    const later = checkpointEntries(manager(ctx))
      .filter(({ checkpoint: other }) => other.id > checkpoint.id)
      .map(({ checkpoint: other }) => `'${singleLineExcerpt(other.name, CHECKPOINT_NAME_CHARACTERS)}'`);
    const message = [
      `[You must now jump to checkpoint #${checkpoint.id} with exhaustive payload and continue your work from there. Still-relevant information from following locked-in payloads should be distilled into the final payload.]`,
      ...(later.length > 0 ? ["", "Checkpoints to be distilled:", ...later] : []),
    ].join("\n");
    try {
      pi.sendUserMessage(message, { deliverAs: "steer" });
      ctx.ui.notify(`Ordered a jump to checkpoint #${checkpoint.id}.`, "info");
    } catch (error) {
      ctx.ui.notify(`Could not order the jump: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }

  async function browseOutputsCommand(ctx: ExtensionContext): Promise<void> {
    const rows = [...pendingToolOutputs.entries()]
      .sort((left, right) => left[0] - right[0])
      .map(([id, output]) => fitOneLine(`[${id}] ${output.toolName} · ${output.label}`));
    await browseRows(ctx, "Captured tool outputs", rows, "no tool output has been captured in this session");
  }

  // Pi's own /tree leaves an empty editor when an assistant entry is selected; this is the
  // programmatic equivalent of submitting that empty editor. The empty content array is the
  // only shape every provider converter drops: Anthropic filters whitespace-only text blocks
  // and skips a user message with no surviving block, and the OpenAI, Google and Bedrock
  // converters skip a user message whose content array is empty (an empty *string* becomes a
  // single empty text block, which only Anthropic and Google drop). So nothing new reaches the
  // model: the request ends where the jumped-to branch ended, which is assistant prefill
  // continuation. The hidden entry itself cannot be avoided - it is how Pi starts an idle run.
  const continueTurnCommand = async (ctx: ExtensionContext): Promise<void> => {
    if (!ctx.isIdle()) {
      ctx.ui.notify("The agent is already running; its turn has not ended.", "info");
      return;
    }
    try {
      pi.sendMessage({ customType: EXTENSION_TYPE, content: [], display: false }, { triggerTurn: true });
    } catch (error) {
      ctx.ui.notify(`Could not resume the agent: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  };

  const VC_SUBCOMMANDS: Array<{ name: string; description: string }> = [
    { name: "settings", description: "Open voluntary compaction settings" },
    { name: "checkpoints", description: "Browse available checkpoints" },
    { name: "outputs", description: "Browse captured tool output IDs" },
    { name: "continue", description: "Resume the agent with no new context" },
  ];

  function vcCommandCompletions(argumentPrefix: string) {
    const prefix = argumentPrefix.trimStart().toLowerCase();
    if (/\s/.test(argumentPrefix.trimStart())) return null;
    const matches = VC_SUBCOMMANDS.filter((item) => item.name.startsWith(prefix));
    if (matches.length === 0) return null;
    return matches.map((item) => ({ value: item.name, label: item.name, description: item.description }));
  }

  const showSettingsCommand = async (ctx: ExtensionContext): Promise<void> => {
    if (!ctx.hasUI) {
      ctx.ui.notify(configText(), "info");
      return;
    }

    const edited: Config = { ...config };
    const editedKeys = new Set<keyof Config>();
    // Read once: nothing is written until the loop ends and a scope is chosen, so the sources
    // behind each row stay put for the whole session of editing.
    const sources = configSources(ctx);
    const fields: Array<[keyof Config, string]> = [
      ["softThresholdPercent", "Soft threshold"],
      ["hardThresholdPercent", "Hard threshold"],
      ["headlessSoftThresholdPercent", "Subagent soft threshold"],
      ["headlessHardThresholdPercent", "Subagent hard threshold"],
      ["headlessAutoJumpMaxWorkspacePercent", "Subagent auto-jump workspace limit"],
      ["workspaceReasoningBufferPercent", "Workspace reasoning buffer"],
      ["maxToolOutputTokens", "Maximum tool output size"],
      ["minimumJumpDistance", "Minimum jump distance"],
      ["softMessage", "Soft warning message"],
      ["hardReasoningMessage", "Hard reasoning-model message"],
      ["hardNonReasoningMessage", "Hard non-reasoning-model message"],
      ["instructions", `Agent instructions (${edited.instructions === null ? "package default" : "custom"})`],
      ["advertiseVoluntaryCompaction", "Advertise voluntary compaction"],
      ["afterTaskCompaction", "After task compaction default"],
      ["outputMarginFloorTokens", "Forced-jump output floor"],
      ["emergencyWriteMargin", "Emergency write margin"],
      ["crowdedCheckpointsLimit", "Crowded checkpoint advisory"],
      ["toolUseTraining", "Tool use training"],
      ["payloadAsUserMessage", "Payload as user message"],
    ];

    while (true) {
      const choices = [...fields.map(([key, label]) => settingChoice(sources, key, label)), "Done"];
      const selected = await ctx.ui.select("Choose a voluntary-compaction setting to edit\n\nEach row shows the value from every source that sets it, highest precedence first; the underlined source is the one in effect. DEF is the built-in default.", choices);
      if (!selected || selected === "Done") break;
      const field = fields.find(([key, label]) => settingChoice(sources, key, label) === selected);
      if (!field) continue;
      const [key, label] = field;
      const description = SETTING_DESCRIPTIONS[key];
      // Repeating the source line in the prompt is what tells the user which file to pick as the
      // scope at the end, and which value the editor is about to pre-fill.
      const sourceLine = settingSourceLine(sources, key);
      const promptTitle = (title: string) => `${title}\n\n${sourceLine ? `${sourceLine}\n\n` : ""}${description}`;

      if (key === "instructions") {
        const mode = await ctx.ui.select(promptTitle("Agent instructions"), ["Use package default", "Edit custom instructions", "Cancel"]);
        if (mode === "Use package default") {
          edited.instructions = null;
          editedKeys.add(key);
        } else if (mode === "Edit custom instructions") {
          const value = await ctx.ui.editor(promptTitle("Edit agent instructions"), edited.instructions ?? defaultInstructions ?? undefined);
          if (value != null) {
            edited.instructions = value;
            editedKeys.add(key);
          }
        }
        continue;
      }

      if (key === "advertiseVoluntaryCompaction") {
        const value = await ctx.ui.select(promptTitle("Advertise voluntary compaction"), ["Enabled", "Disabled", "Cancel"]);
        if (value === "Enabled") {
          edited.advertiseVoluntaryCompaction = true;
          editedKeys.add(key);
        } else if (value === "Disabled") {
          edited.advertiseVoluntaryCompaction = false;
          editedKeys.add(key);
        }
        continue;
      }

      if (key === "toolUseTraining") {
        const value = await ctx.ui.select(promptTitle("Tool use training"), ["Enabled", "Disabled", "Cancel"]);
        if (value === "Enabled") {
          edited.toolUseTraining = true;
          editedKeys.add(key);
          ctx.ui.notify("Tool use training registers payload_receive at the next session start.", "info");
        } else if (value === "Disabled") {
          edited.toolUseTraining = false;
          editedKeys.add(key);
          ctx.ui.notify("Tool use training is off: payload_receive stays unregistered and unadvertised from the next session start.", "info");
        }
        continue;
      }

      if (key === "payloadAsUserMessage") {
        const value = await ctx.ui.select(promptTitle("Payload as user message"), ["Enabled", "Disabled", "Cancel"]);
        if (value === "Enabled") {
          edited.payloadAsUserMessage = true;
          editedKeys.add(key);
          ctx.ui.notify("Jump payloads will be delivered as hidden user messages, with a numbered marker left in the branch summary.", "info");
        } else if (value === "Disabled") {
          edited.payloadAsUserMessage = false;
          editedKeys.add(key);
          ctx.ui.notify("Jump payloads are delivered through the branch summary only, as before.", "info");
        }
        continue;
      }

      if (key === "afterTaskCompaction") {
        const value = await ctx.ui.select(promptTitle("After task compaction default"), ["Denied", "Allowed", "Cancel"]);
        if (value === "Denied") {
          edited.afterTaskCompaction = "denied";
          editedKeys.add(key);
        } else if (value === "Allowed") {
          edited.afterTaskCompaction = "allowed";
          editedKeys.add(key);
        }
        continue;
      }

      if (key === "outputMarginFloorTokens") {
        const current = edited.outputMarginFloorTokens;
        const value = await ctx.ui.editor(promptTitle(`Edit ${label}`), current === null ? "" : String(current));
        if (value == null) continue;
        const trimmed = value.trim();
        if (trimmed === "") {
          edited.outputMarginFloorTokens = null;
          editedKeys.add(key);
          continue;
        }
        const number = Number(trimmed);
        if (!Number.isSafeInteger(number) || number < OUTPUT_MARGIN_FLOOR_MIN_TOKENS || number > OUTPUT_MARGIN_FLOOR_MAX_TOKENS) {
          ctx.ui.notify(`Forced-jump output floor must be a whole number between ${String(OUTPUT_MARGIN_FLOOR_MIN_TOKENS)} and ${String(OUTPUT_MARGIN_FLOOR_MAX_TOKENS)} tokens, or empty for pi's default.`, "error");
          continue;
        }
        edited.outputMarginFloorTokens = number;
        editedKeys.add(key);
        continue;
      }

      if (key === "emergencyWriteMargin") {
        const value = await ctx.ui.editor(promptTitle(`Edit ${label}`), String(edited.emergencyWriteMargin));
        if (value == null) continue;
        const number = Number(value.trim());
        if (!Number.isSafeInteger(number) || number < 0 || number > 32768) {
          ctx.ui.notify("Emergency write margin must be a whole number between 0 and 32768 tokens.", "error");
          continue;
        }
        edited.emergencyWriteMargin = number;
        editedKeys.add(key);
        continue;
      }

      if (key === "crowdedCheckpointsLimit") {
        const value = await ctx.ui.editor(promptTitle(`Edit ${label}`), String(edited.crowdedCheckpointsLimit));
        if (value == null) continue;
        const number = Number(value.trim());
        if (!Number.isSafeInteger(number) || number < 1 || number > 1000) {
          ctx.ui.notify("Crowded checkpoint advisory must be a whole number between 1 and 1000 checkpoints.", "error");
          continue;
        }
        edited.crowdedCheckpointsLimit = number;
        editedKeys.add(key);
        continue;
      }

      if (key === "softThresholdPercent" || key === "hardThresholdPercent" || key === "headlessSoftThresholdPercent" || key === "headlessHardThresholdPercent" || key === "headlessAutoJumpMaxWorkspacePercent" || key === "workspaceReasoningBufferPercent" || key === "maxToolOutputTokens" || key === "minimumJumpDistance") {
        const value = await ctx.ui.editor(promptTitle(`Edit ${label}`), String(edited[key]));
        if (value == null) continue;
        const number = Number(value);
        const maximum = key === "workspaceReasoningBufferPercent" ? 25 : 100;
        const invalidMaxToolOutput = key === "maxToolOutputTokens" && (!Number.isSafeInteger(number) || number < 1);
        if (invalidMaxToolOutput || !Number.isFinite(number) || (key !== "maxToolOutputTokens" && (number < 0 || number > maximum))) {
          ctx.ui.notify(key === "workspaceReasoningBufferPercent"
            ? "Workspace reasoning buffer must be between 0 and 25% in context."
            : key === "minimumJumpDistance"
              ? "Minimum jump distance must be between 0 and 100%."
              : key === "maxToolOutputTokens"
                ? "Maximum tool output size must be a positive whole number of tokens."
                : "Thresholds must be numbers between 0 and 100.", "error");
        } else {
          edited[key] = number;
          editedKeys.add(key);
        }
      } else {
        const value = await ctx.ui.editor(promptTitle(`Edit ${label}`), edited[key]);
        if (value != null) {
          edited[key] = value;
          editedKeys.add(key);
        }
      }

      if (!(edited.softThresholdPercent < edited.hardThresholdPercent)) {
        ctx.ui.notify("The soft threshold must remain below the hard threshold.", "error");
      }
      if (!(edited.headlessSoftThresholdPercent < edited.headlessHardThresholdPercent)) {
        ctx.ui.notify("The subagent soft threshold must remain below the subagent hard threshold.", "error");
      }
    }

    const errors = configProblems(edited);
    if (errors.length > 0) {
      ctx.ui.notify(`Settings were not saved: ${errors.join("; ")}`, "error");
      return;
    }
    const scope = await ctx.ui.select("Apply voluntary compaction settings to", [
      "Session only", "Project settings", "Global settings", "Cancel",
    ]);
    if (!scope || scope === "Cancel") return;

    const overrides: ConfigOverrides = scope === "Session only"
      ? sessionOverrides(ctx)
      : scope === "Project settings"
        ? (readConfigFile(join(ctx.cwd, ".pi", "settings.json")) ?? {})
        : (readConfigFile(join(homedir(), ".pi", "agent", "settings.json")) ?? {});
    for (const key of editedKeys) {
      if (edited[key] === DEFAULT_CONFIG[key]) delete overrides[key];
      else overrides[key] = edited[key] as never;
    }
    try {
      if (scope === "Session only") {
        pi.appendEntry(CONFIG_ENTRY_TYPE, overrides);
      } else if (scope === "Project settings") {
        if (!ctx.isProjectTrusted()) {
          ctx.ui.notify("Project settings require a trusted project.", "error");
          return;
        }
        saveConfigFile(join(ctx.cwd, ".pi", "settings.json"), overrides);
      } else {
        saveConfigFile(join(homedir(), ".pi", "agent", "settings.json"), overrides);
      }
      loadSavedConfig(ctx);
      ctx.ui.notify(`${scope} updated. ${Object.keys(overrides).length} override(s) saved.`, "info");
    } catch (error) {
      ctx.ui.notify(`Could not save settings: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  };

  pi.registerCommand("vc", {
    description: "Voluntary compaction: settings, checkpoints, captured outputs, resume",
    getArgumentCompletions: (argumentPrefix) => vcCommandCompletions(argumentPrefix),
    handler: async (args, ctx) => {
      const subcommand = args.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      if (subcommand === "" || subcommand === "settings") {
        await showSettingsCommand(ctx);
        return;
      }
      if (subcommand === "checkpoints") {
        await browseCheckpointsCommand(ctx);
        return;
      }
      if (subcommand === "outputs") {
        await browseOutputsCommand(ctx);
        return;
      }
      if (subcommand === "continue") {
        await continueTurnCommand(ctx);
        return;
      }
      ctx.ui.notify(`Unknown /vc subcommand "${subcommand}". Use settings, checkpoints, outputs or continue.`, "error");
    },
  });

  // Force thinking off for a hard interruption and capture the level it replaces.
  // The capture belongs here, not only in `triggerHardInterruption`: every dispatch
  // path can run after a restore cleared `hardThinkingPrevious` — a checkpoint jump
  // that cancelled the interruption, or the user picking a level while this extension
  // holds "off". A forced off without a capture leaves no hint entry either, so
  // `restoreHardThinking()` has nothing to restore and the artificial "off" outlives
  // the interruption (bug18: an entire post-jump branch ran with thinking disabled).
  const forceThinkingOff = (): void => {
    let captured: ReturnType<ExtensionAPI["getThinkingLevel"]> | null = null;
    if (hardThinkingPrevious === null) {
      try {
        captured = pi.getThinkingLevel();
      } catch {
        // The runtime may be shutting down or switching sessions.
      }
      // Capturing "off" would only schedule a no-op restore, and it would claim the
      // slot that a later real level needs. A user who runs with thinking off stays
      // off after the interruption, which is what they configured.
      if (captured !== null && captured !== "off") {
        hardThinkingPrevious = captured;
        userChoseThinkingLevelDuringHardOff = false;
      } else {
        captured = null;
      }
    }
    pi.setThinkingLevel("off");
    if (captured !== null) {
      // pi's own entry records only the artificial off, so persist the level it
      // replaced for crash recovery. Appending after the forced off is what lets
      // `recoverableForcedThinkingLevel` treat a later user change as newer.
      try {
        pi.appendEntry(THINKING_HINT_ENTRY_TYPE, { thinkingLevel: captured });
      } catch {
        // A session that cannot append entries simply cannot recover the level.
      }
    }
  };

  const restoreHardThinking = () => {
    const previous = hardThinkingPrevious;
    const overridden = userChoseThinkingLevelDuringHardOff;
    hardThinkingPrevious = null;
    userChoseThinkingLevelDuringHardOff = false;
    if (previous === null) return;
    // A hard interruption leaves thinking off until the jump is applied, so any
    // other level here is a manual /thinking change made while the payload was
    // being composed. Never overwrite it: the captured value becomes stale.
    let current: ReturnType<ExtensionAPI["getThinkingLevel"]> | null = null;
    try {
      current = pi.getThinkingLevel();
    } catch {
      // The runtime may be shutting down or switching sessions.
    }
    if (overridden || (current !== null && current !== "off")) {
      logInterceptor("hard_thinking_restore_skipped_user_override", { captured: previous, current });
      return;
    }
    try {
      pi.setThinkingLevel(previous);
    } catch {
      // The runtime may be shutting down or switching sessions.
    }
  };

  pi.on("thinking_level_select", (event) => {
    // While a hard interruption holds the captured level, this extension only ever
    // sets "off", so any other selected level is the user's own choice.
    if (hardThinkingPrevious === null || event.level === "off") return;
    userChoseThinkingLevelDuringHardOff = true;
    logInterceptor("hard_thinking_user_override_recorded", {
      captured: hardThinkingPrevious,
      chosen: event.level,
    });
  });

  // Recovery for a session that crashed after a hard interruption: the branch ends
  // at the artificial "off", so restore the level persisted just before it. Runs
  // before pressure is evaluated so a new interruption captures the real level.
  const recoverThinkingAfterResume = (ctx: ExtensionContext) => {
    if (hardThinkingPrevious !== null) return;
    const level = recoverableForcedThinkingLevel(manager(ctx));
    if (!level || level === "off") return;
    let current: ReturnType<ExtensionAPI["getThinkingLevel"]> | null = null;
    try {
      current = pi.getThinkingLevel();
    } catch {
      return;
    }
    if (current === level) return;
    try {
      pi.setThinkingLevel(level as ReturnType<ExtensionAPI["getThinkingLevel"]>);
      logInterceptor("hard_thinking_resumed_from_hint", { level, before: current });
      if (ctx.hasUI) ctx.ui.notify(`pi-voluntary-compaction: restored thinking level ${level} after resume`, "info");
    } catch {
      // The runtime may reject a thinking level before the model is ready.
    }
  };

  // The checkpoint list an interrupted turn is handed. `withCrowdedAdvisory` adds the
  // distill-and-jump line `checkpoint_list` shows; only a hard-limit event that the
  // emergency zone does not own asks for it.
  const checkpointListForInterruption = (
    ctx: ExtensionContext,
    withCrowdedAdvisory = false,
  ): string => {
    const currentWorkspacePercent = workspaceUsedPercent(ctx);
    const checkpoints = eligibleJumpCheckpoints(manager(ctx), currentWorkspacePercent);
    if (!checkpoints.length) return "(no checkpoints with sufficient workspace utilization difference)";
    const lines = checkpoints.map(({ checkpoint, workspaceDelta }) =>
      formatCheckpointLabel(checkpoint, workspaceDelta));
    if (withCrowdedAdvisory) {
      const crowded = crowdedCheckpointsAdvisory(checkpoints, config.crowdedCheckpointsLimit);
      if (crowded) lines.push("", crowded);
    }
    return lines.join("\n");
  };

  // The hard notice together with the checkpoint list it must carry. `advisory`
  // is the emergency prefix when one is owed; `bumpThinking` must match the
  // thinking level the dispatch actually removes, so the `<think>` block in the
  // reasoning variant never lies about the reasoning it stands in for. `zoneOwned`
  // says the emergency line claimed this event: its notice already outranks cleanup
  // advice, so only a hard-limit event of its own carries the distill nudge.
  const hardInterruptionMessage = (
    ctx: ExtensionContext,
    advisory: string,
    bumpThinking: boolean,
    zoneOwned: boolean,
  ): string => `${advisory}${bumpThinking ? config.hardReasoningMessage : config.hardNonReasoningMessage}

Available checkpoints (use one of these IDs; do not call checkpoint_list):
${checkpointListForInterruption(ctx, !zoneOwned)}`;

  const invalidJumpTargetResult = (ctx: ExtensionContext) => {
    if (ctx.hasUI) ctx.ui.notify("Checkpoint jump suppressed.", "warning");
    return textResult(`This checkpoint is an invalid target, because the workspace utilization delta is too low.\n\nAvailable checkpoints (use one of these IDs; do not call checkpoint_list):\n${checkpointListForInterruption(ctx)}`);
  };

  const jumpTargetMeetsMinimumDistance = (sm: SessionManager, targetId: number, ctx: ExtensionContext): boolean => {
    const checkpoint = checkpointEntries(sm).find((entry) => entry.checkpoint.id === targetId)?.checkpoint;
    if (!checkpoint) return false;
    return checkpointMeetsMinimumJumpDistance(checkpoint, workspaceUsedPercent(ctx), softThresholdPercentFromSm(sm));
  };

  const interruptInvalidCheckpointJump = (ctx: ExtensionContext, target: unknown): void => {
    const targetLabel = typeof target === "number" || typeof target === "string"
      ? `#${target}`
      : "checkpoint";
    pendingForcedJumpInterruption = `Your checkpoint_jump was interrupted because target ${targetLabel} is not valid. Choose another ID from the available checkpoints below, then retry the jump with the payload you intended to preserve.\n\nAvailable checkpoints (use one of these IDs; do not call checkpoint_list):\n${checkpointListForInterruption(ctx)}`;
    // Unlike ordinary hard-limit steering, which waits for tool calls to
    // finish, this must abort the current model stream before the large payload
    // is completed or the invalid jump tool can execute.
    hardInterruptionPending = false;
    // The TUI only shows "Operation aborted" for a cut stream, so name the
    // rejected id here; the target is what the user needs to see to know why.
    safeNotify(ctx, `checkpoint_jump ${targetLabel} is not a valid target; stopped before writing the payload.`, "warning");
    ctx.abort();
  };

  const inspectStreamedCheckpointJump = (
    toolName: unknown,
    args: any,
    toolCallId: unknown,
    ctx: ExtensionContext,
    rawDelta: unknown,
    callComplete: boolean,
  ): void => {
    if (invalidJumpInterruptionTriggered
      || !CHECKPOINT_JUMP_TOOL_NAMES.includes(toolName as (typeof CHECKPOINT_JUMP_TOOL_NAMES)[number])) return;

    const sm = manager(ctx);
    // A headless child gets no interruption: an abort here would end the
    // invocation with the payload lost, because the child cannot answer a notice
    // telling it to retry. Let the stream finish and let `executeCheckpointJump`
    // substitute a usable target instead.
    if (isHeadlessSession(sm)) return;

    const key = typeof toolCallId === "string" && toolCallId ? toolCallId : "streamed_jump";
    if (typeof rawDelta === "string" && rawDelta) {
      streamedJumpArgText.set(key, (streamedJumpArgText.get(key) ?? "") + rawDelta);
    }
    const argText = streamedJumpArgText.get(key) ?? "";

    // Only a terminated id is judged: the raw text says whether the value has
    // ended, so an in-flight `"target":"1` keeps streaming instead of aborting a
    // valid jump to #14. A runtime that sends no raw deltas is judged once its
    // call is finalized, where the parsed snapshot is the whole value.
    let target: number | undefined = streamedJumpTargetId(argText);
    if (target === undefined && callComplete) {
      const snapshot = args != null && typeof args === "object"
        ? (args as Record<string, unknown>).target
        : undefined;
      const text = typeof snapshot === "number" && Number.isFinite(snapshot)
        ? String(Math.trunc(snapshot))
        : typeof snapshot === "string" ? snapshot.trim() : "";
      if (/^-?\d{1,6}$/.test(text)) target = Number(text);
    }
    if (target === undefined) return;

    if (resolveCheckpointId(sm, target) !== undefined
      && jumpTargetMeetsMinimumDistance(sm, target, ctx)) {
      if (streamedJumpTargetLogged !== key) {
        streamedJumpTargetLogged = key;
        logInterceptor("streamed_jump_target_observed", { target, toolCallId: key });
      }
      return;
    }

    invalidJumpInterruptionTriggered = true;
    logInterceptor("invalid_checkpoint_jump_interrupted", {
      target,
      streamedChars: argText.length,
      toolCallId: key,
    });
    interruptInvalidCheckpointJump(ctx, target);
  };

  // Call only after the jump target and payload have passed validation. A
  // rejected attempt must retain the hard-limit thinking level for its retry.
  const cancelHardInterruptionForJump = (): void => {
    const hadPendingHardInterruption = hardInterruptionPending || hardJumpPending;
    assistantBumpPending = false;
    logInterceptor("hard_interruption_cancel_check", { hadPendingHardInterruption, ...pressureState() });
    if (!hadPendingHardInterruption) return;
    hardInterruptionPending = false;
    hardJumpPending = false;
    hardFired = true;
    hardInterruptionCancelledForJump = true;
    // The checkpoint jump replaces the hard-limit continuation. Keep hardFired
    // latched, but restore the user's thinking level while the jump proceeds.
    restoreHardThinking();
  };

  // Three injections give the model three chances to emit checkpoint_jump. A
  // fourth can only help if the assistant answered in between; otherwise it keeps
  // feeding a context that can no longer answer. The count must stay above the
  // interruptions a re-latch produces as a side effect, so recovering from a
  // deferred batch does not surface the stall warning.
  const MAX_HARD_INTERRUPTIONS_WITHOUT_PROGRESS = 3;

  // Any assistant output or tool call proves the model can still act on a hard
  // interruption, so pressure may inject again.
  const noteAssistantProgress = (kind: string): void => {
    if (!hardInterruptionStalled && interruptionsSinceAssistantProgress === 0) return;
    logInterceptor("hard_interruption_progress_resumed", {
      kind,
      interruptionsSinceAssistantProgress,
      stalled: hardInterruptionStalled,
    });
    interruptionsSinceAssistantProgress = 0;
    hardInterruptionStalled = false;
  };

  const assistantMessageHasOutput = (message: any): boolean => {
    const parts = Array.isArray(message?.content) ? message.content : [];
    return parts.some((part: any) => part?.type === "toolCall"
      || (part?.type === "text" && typeof part.text === "string" && part.text.trim().length > 0)
      || (part?.type === "thinking" && typeof part.thinking === "string" && part.thinking.trim().length > 0));
  };

  // A checkpoint_jump that arrives without a usable target and payload frees no
  // workspace, so under hard pressure it must not be read as progress. bug1's
  // recovery spiral was this call repeated (`checkpoint_jump {}`), each attempt
  // truncated by the output cap, each one re-arming the injector.
  const inertHardPressureJumpCall = (toolName: string, input: unknown): boolean => {
    if (!hardPressureActive()) return false;
    if (!CHECKPOINT_JUMP_TOOL_NAMES.includes(toolName as (typeof CHECKPOINT_JUMP_TOOL_NAMES)[number])) return false;
    const args = input as { target?: unknown; payload?: unknown } | undefined;
    return args?.target === undefined || args?.payload === undefined;
  };

  const noteHardInterruptionInjected = (ctx: ExtensionContext, via: string): void => {
    interruptionDispatchedThisTurn = true;
    interruptionsSinceAssistantProgress += 1;
    if (interruptionsSinceAssistantProgress < MAX_HARD_INTERRUPTIONS_WITHOUT_PROGRESS) return;
    hardInterruptionStalled = true;
    logInterceptor("hard_interruption_stalled_no_progress", { via, ...pressureState() });
    if (ctx.hasUI) {
      ctx.ui.notify(
        `pi-voluntary-compaction: ${interruptionsSinceAssistantProgress} hard interruptions produced no assistant answer; injections stopped. Recover with /tree, then continue.`,
        "warning",
      );
    }
  };

  // A streamed write/edit is the one turn that can compose itself out of the
  // window: provider-reported usage stays frozen while a stream runs, so the
  // emergency zone is invisible until the call has already landed (bug1). Project
  // the growing partial call against the real ceiling instead and interrupt the
  // stream the moment it would enter the danger zone. pi runs tool calls only
  // after the assistant message completes, so this discards a mutation that never
  // touched disk — the distinction bug14 forced pressure to defer for. The rule is
  // unconditional: whatever else is happening, an edit that enters the zone stops
  // and hands what is left of the window to the forced jump.
  const interruptStreamedFileMutation = (
    ctx: ExtensionContext,
    streamed: { name: unknown; message: any; args?: any },
  ): void => {
    // A stalled episode has already stopped injecting; aborting there would
    // truncate a turn with no continuation to explain it. The output clamp and the
    // terminal wall own that state instead.
    if (streamedMutationInterrupted || hardInterruptionStalled) return;
    // A headless child is never interrupted: aborting a stream makes pi return from the
    // turn at once, so the parent's awaited prompt settles on partial text and the queued
    // notice becomes the result (bug1). Its lower hard limit and deferred thinking cut
    // are the whole protection; the emergency zone does not apply to it.
    if (isHeadlessSession(manager(ctx))) return;
    if (jumpPayloadInFlight()) return;
    let name = streamed.name;
    let args = streamed.args;
    if (name == null) {
      // Cumulative runtimes carry the call only inside the partial message.
      const parts = Array.isArray(streamed.message?.content) ? streamed.message.content : [];
      for (let index = parts.length - 1; index >= 0; index -= 1) {
        if (parts[index]?.type !== "toolCall") continue;
        name = parts[index].name;
        args = parts[index].arguments;
        break;
      }
    }
    // A streamed prefix ("e", "wr") cannot decide the tool yet.
    if (!isFileMutatingToolName(name)) return;
    const ceiling = ceilingWorkspaceTokens(ctx);
    if (ceiling === null) return;
    let composed = streamed.message
      ? estimatePiMessageTokens(streamed.message as Message)
      : 0;
    if (!Number.isFinite(composed) || composed <= 0) {
      // A delta runtime may not retain the accumulating message; the partial
      // arguments are the bulk of a mutation turn anyway.
      composed = args == null ? 0 : estimatePiTextTokens(JSON.stringify(args) ?? "");
    }
    const projected = ceiling - Math.max(0, composed);
    if (projected > emergencyWriteThresholdTokens()) return;
    streamedMutationInterrupted = true;
    streamAbortedForEmergency = true;
    // Judged on the projected figure: the frozen ceiling has not entered the zone
    // yet precisely because this call is what would push it in, and the payload
    // replacing it needs the room that reasoning would eat.
    const bumpThinking = ctx.model?.reasoning === true;
    // This dispatch is the zone's own: it fires on the projected write crossing the
    // emergency line, so the list carries no distill nudge.
    const message = hardInterruptionMessage(ctx, `${EMERGENCY_STREAM_ABORT_ADVISORY}\n\n`, bumpThinking, true);
    try {
      if (bumpThinking) forceThinkingOff();
      // The queued continuation replaces this dispatch; keeping both would inject
      // the same demand twice.
      hardInterruptionPending = false;
      pendingHardLimitFollowup = message;
      hardLimitFollowupPending = true;
      ctx.abort();
      logInterceptor("emergency_stream_mutation_aborted", {
        toolName: String(name),
        ceilingWorkspaceTokens: ceiling,
        projectedCeilingWorkspaceTokens: projected,
        composedTurnTokens: Math.max(0, composed),
        thinkingBump: bumpThinking,
        ...pressureState(),
      });
      noteHardInterruptionInjected(ctx, "stream_abort");
      if (ctx.hasUI && !hardLimitAbortNotified) {
        hardLimitAbortNotified = true;
        ctx.ui.notify(
          `pi-voluntary-compaction: interrupted a ${String(name)} turn that entered the emergency zone (${pressureLinePercentFor(ctx, true)}%)`,
          "error",
        );
      }
    } catch (error) {
      // The stream survived the abort: let the call finish and fall back to the
      // post-hoc pressure path, which still protects the committed write.
      streamAbortedForEmergency = false;
      pendingHardLimitFollowup = null;
      hardLimitFollowupPending = false;
      logInterceptor("emergency_stream_mutation_abort_failed", { error: String(error), ...pressureState() });
    }
  };

  // Reasoning gets its own mid-stream cut. The write path above proves an interactive
  // stream can be aborted before its tool call executes; a thinking block has nothing
  // to roll back, so the only reason to cut it is that it is eating the room the forced
  // jump needs. Headless sessions are never bumped out of a thinking block — aborting
  // there settles the parent's awaited prompt on partial text — so this is interactive
  // only, and it stays silent while a jump payload is already streaming.
  const interruptStreamedReasoning = (
    ctx: ExtensionContext,
    streamed: { reasoning: boolean; message: any },
  ): void => {
    if (!streamed.reasoning) return;
    // A stalled episode has already stopped injecting; an abort there would cut the
    // turn with no continuation to explain it.
    if (reasoningInterrupted || hardInterruptionStalled) return;
    if (isHeadlessSession(manager(ctx))) return;
    // A jump payload is the one thing that must finish once it started streaming.
    if (jumpPayloadInFlight()) return;
    if (hardLimitFollowupPending) return;
    // Neither figure includes the stream: it is not in the branch yet. Both therefore
    // have to be projected against what the thinking written so far will cost.
    const retrieval = retrievalWorkspaceTokens(ctx);
    const ceiling = ceilingWorkspaceTokens(ctx);
    let composed = streamed.message ? estimatePiMessageTokens(streamed.message as Message) : 0;
    if (!Number.isFinite(composed) || composed < 0) composed = 0;
    const crossesHardLimit = retrieval !== null && retrieval - composed <= 0;
    const crossesEmergencyZone = ceiling !== null
      && ceiling - composed <= emergencyWriteThresholdTokens();
    if (!crossesHardLimit && !crossesEmergencyZone) return;
    reasoningInterrupted = true;
    const bumpThinking = ctx.model?.reasoning === true;
    const message = hardInterruptionMessage(ctx, `${REASONING_STREAM_ABORT_ADVISORY}\n\n`, bumpThinking, crossesEmergencyZone);
    try {
      if (bumpThinking) forceThinkingOff();
      // The continuation below replaces this dispatch; keeping both would inject the
      // same demand twice.
      hardInterruptionPending = false;
      pendingHardLimitFollowup = message;
      hardLimitFollowupPending = true;
      ctx.abort();
      logInterceptor("hard_interruption_aborted_reasoning_stream", {
        crossesHardLimit,
        crossesEmergencyZone,
        retrievalWorkspaceTokens: retrieval,
        ceilingWorkspaceTokens: ceiling,
        composedTurnTokens: composed,
        thinkingBump: bumpThinking,
        ...pressureState(),
      });
      noteHardInterruptionInjected(ctx, "reasoning_stream_abort");
      if (ctx.hasUI && !hardLimitAbortNotified) {
        hardLimitAbortNotified = true;
        ctx.ui.notify(
          `pi-voluntary-compaction: interrupted reasoning that entered the ${
            crossesEmergencyZone
              ? `emergency zone (${pressureLinePercentFor(ctx, true)}%)`
              : `hard limit (${pressureLinePercentFor(ctx, false)}%)`}`,
          "error",
        );
      }
    } catch (error) {
      // The stream survived the abort: let the turn finish and fall back to the
      // post-hoc pressure path, which still injects at the next step boundary.
      pendingHardLimitFollowup = null;
      hardLimitFollowupPending = false;
      logInterceptor("hard_interruption_reasoning_stream_abort_failed", { error: String(error), ...pressureState() });
    }
  };

  // Terminal state: so little of the window is left that no assistant answer —
  // not even a minimal checkpoint_jump — can fit inside it. Injecting anyway is
  // what turned bug1 into a spiral: ~30 notices, each answered at the output cap,
  // ending in a provider 400 because the prompt itself passed the window. The
  // stall warning already names the only real recovery (/tree), so latch it and
  // say so once instead of feeding the prompt further.
  const TERMINAL_ANSWER_RESERVE_TOKENS = 512;

  const terminalCeilingReached = (ctx: ExtensionContext): boolean => {
    // The terminal wall is the token-sized zone just under the window, and that zone
    // belongs to the interactive path: it exists because a session inside it can still
    // be interrupted and answered. A headless child has no such interrupt support, so
    // its bands stop at the hard threshold and 100% is an ordinary failure. Reporting
    // "recover with /tree" to a child nobody can hand a keyboard would only bury the
    // provider error the parent is supposed to see.
    if (isHeadlessSession(manager(ctx))) return false;
    if (config.outputMarginFloorTokens === null) return false;
    const ceiling = ceilingWorkspaceTokens(ctx);
    if (ceiling === null) return false;
    return ceiling <= Math.max(config.outputMarginFloorTokens, TERMINAL_ANSWER_RESERVE_TOKENS);
  };

  // Returns true when pressure must stop here because the window is full. Notifies
  // only on the transition into the stall, so a re-latch cannot repeat the toast.
  const stallTerminalPressure = (ctx: ExtensionContext, via: string): boolean => {
    if (!terminalCeilingReached(ctx)) return false;
    hardInterruptionStalled = true;
    logInterceptor("hard_interruption_stalled_terminal_ceiling", { via, ...pressureState() });
    if (ctx.hasUI) {
      ctx.ui.notify(
        "pi-voluntary-compaction: the context window is full; injections stopped because no answer can fit. Recover with /tree, then continue.",
        "warning",
      );
    }
    return true;
  };

  // A forced jump whose payload cannot fit the room left truncates at the output
  // cap, and pi's truncated-tool loop re-asks forever: each attempt regenerates the
  // whole payload, keeps nothing, and adds ~20 input tokens (bug1 burned ~60k this
  // way). Two attempts is enough for the model to see the failure notice; after
  // that the run stops, because another full generation cannot help.
  const MAX_TRUNCATED_JUMP_ATTEMPTS = 2;

  // Returns true when the loop must stop. Aborting here is what ends it: pi does
  // not re-check the signal between a failed tool batch and the next request, but
  // the next stream returns immediately with `aborted`, and that does end the run.
  const stallRepeatedJumpTruncation = (ctx: ExtensionContext): boolean => {
    if (jumpTruncationStreak < MAX_TRUNCATED_JUMP_ATTEMPTS) return false;
    hardInterruptionStalled = true;
    logInterceptor("jump_payload_truncation_stalled", {
      attempts: jumpTruncationStreak,
      ...pressureState(),
    });
    // A headless child has no interrupt and nobody to shorten its payload: it keeps
    // its attempts, and the parent sees the provider error it would have seen.
    if (isHeadlessSession(manager(ctx))) return false;
    if (ctx.hasUI) {
      ctx.ui.notify(
        `pi-voluntary-compaction: the forced checkpoint_jump payload cannot fit the room left in the context window; stopped after ${String(jumpTruncationStreak)} truncated attempts. Shorten the payload, or recover with /tree.`,
        "warning",
      );
    }
    try {
      ctx.abort();
    } catch {
      // An abort that lands after the run already ended changes nothing.
    }
    return true;
  };

  const dispatchHardInterruption = (ctx: ExtensionContext): void => {
    if (!hardInterruptionPending) return;
    // The model cannot answer at this context size; further injections only grow
    // a prompt the provider already rejected. Recovery is manual (pi's /tree).
    if (hardInterruptionStalled) return;
    if (stallTerminalPressure(ctx, "dispatch")) return;
    if (interruptionDispatchedThisTurn) {
      logInterceptor("hard_interruption_suppressed_for_turn", pressureState());
      return;
    }
    if (jumpPending || checkpointJumpCallInProgress) {
      // Wait for the jump tool's distance validation. Only its accepted
      // execution may clear hard pressure and restore the prior thinking level.
      logInterceptor("hard_interruption_suppressed_for_jump", pressureState());
      return;
    }
    // A partial tool name is not enough to decide whether this is a jump.
    if (checkpointJumpNamePending) {
      logInterceptor("hard_interruption_deferred_for_partial_name", pressureState());
      return;
    }
    // A committed write/edit must reach the disk first, and a write batch must
    // finish before pressure interrupts it. pi checks the abort signal right after
    // `beforeToolCall` (this extension's tool_call handler) returns, so aborting
    // here replaced the mutation with an "Operation aborted" error result and the
    // file was never written (bug14); firing between two write messages instead
    // made the model rewrite the same files (bug15). Pressure stays pending: the
    // batch's last tool_execution_end, turn_end or agent_end fires it once the
    // batch closes or the batch cap is reached.
    if (fileMutationInFlight(ctx)) {
      // The write that entered the emergency zone must be reported as unsafe
      // once it lands, so the follow-up injection carries the advisory.
      if (emergencyWorkspaceBreak && fileMutationQueued()) emergencyWriteBreakPending = true;
      logInterceptor("hard_interruption_deferred_for_file_mutation", {
        activeToolCallCount: activeToolCalls.size,
        queuedMutations: fileMutationQueued(),
        ...pressureState(),
      });
      return;
    }
    logInterceptor("hard_interruption_dispatch_attempt", pressureState());
    // Consumed here so the advisory appears exactly once, attached to the hard
    // notice that follows the dangerous write.
    // Armed by the deferral that held pressure back and by a write/edit that
    // completed just before this notice; consumed here so it appears once.
    // A headless child has no emergency band: `noteEmergencyWorkspace` never latches
    // for it and streamed file mutations are never interrupted, so the only signal
    // that could arm this advisory is an ordinary write that happened to be the last
    // tool call. Telling such a child "no further write is safe" makes it jump early
    // out of pure caution, wasting a payload it did not need to spend.
    const headless = isHeadlessSession(manager(ctx));
    // Which line owns this event decides what its notices may name. A headless child
    // never enters the zone, so there its lower hard limit is reported instead.
    const emergencyEvent = !headless && noteEmergencyWorkspace(ctx);
    const emergencyAdvisory = !headless && (emergencyWriteBreakPending || lastToolCallWasFileMutation)
      ? `${EMERGENCY_WRITE_ADVISORY}\n\n`
      : "";
    emergencyWriteBreakPending = false;
    lastToolCallWasFileMutation = false;
    const retrieval = retrievalWorkspaceTokens(ctx);
    // Exhausted retrieval is not the same situation for a headless child. pi returns
    // from an aborted turn immediately (agent-loop.js:148-158), so the parent's
    // awaited prompt settles on whatever partial text streamed and the queued notice
    // starts a fresh run nobody awaits — that is how bug1 lost a report that had
    // already been written. Such a child therefore never aborts: it keeps its stream,
    // has its reasoning cut between steps instead, and gets the notice steered into
    // the same live invocation (agent-loop.js:90/:186 drains steering inside the
    // running loop). There is no token-sized fallback zone below the window for it;
    // if it cannot jump out, exhausting the context is simply a failure.
    // The notice variant and the thinking level must agree: the `<think>` block
    // only stands in for reasoning that this dispatch actually removes. For a headless
    // child that removal is deferred to `turn_end`, but the wording still has to match
    // the level the run ends up with.
    const bumpThinking = hardThinkingBumpArmed(ctx) || headlessThinkingBumpArmed(ctx);
    const message = hardInterruptionMessage(ctx, emergencyAdvisory, bumpThinking, emergencyEvent);

    // Ordinary hard steering is queued and lands at the next step boundary, so a
    // long assistant turn keeps adding output before pressure can act. Once
    // retrieval workspace is exhausted there is no room left for that turn: its
    // output — usually the required jump payload — truncates instead of freeing
    // context. Abort the active stream now and deliver the continuation when the
    // run settles, reusing the pattern already proven for invalid jumps. This
    // abort is unconditional: at exhausted retrieval it is the only path that
    // leaves room for the jump payload, so it is not user-configurable.
    if (turnInProgress && !ctx.isIdle() && retrieval !== null && retrieval <= 0 && !headless) {
      try {
        // Exhausted retrieval alone no longer trades thinking for tokens: only
        // a bump armed inside the emergency zone does. The abort stays
        // unconditional — it is what leaves room for the jump payload.
        if (bumpThinking) forceThinkingOff();
        hardInterruptionPending = false;
        pendingHardLimitFollowup = message;
        hardLimitFollowupPending = true;
        ctx.abort();
        logInterceptor("hard_interruption_aborted_stream", {
          retrievalWorkspaceTokens: retrieval,
          abortNoticeAlreadyShown: hardLimitAbortNotified,
          thinkingBump: bumpThinking,
          ...pressureState(),
        });
        noteHardInterruptionInjected(ctx, "abort");
        // Keep the first report of this abort. A re-latched dispatch in the same
        // settle would repeat it verbatim while adding no information.
        if (ctx.hasUI && !hardLimitAbortNotified) {
          hardLimitAbortNotified = true;
          ctx.ui.notify(
            `pi-voluntary-compaction: ${emergencyEvent ? "emergency zone" : "hard limit"} aborted the active turn (${pressureLinePercentFor(ctx, emergencyEvent)}%)`,
            "error",
          );
        }
      } catch (error) {
        pendingHardLimitFollowup = null;
        hardLimitFollowupPending = false;
        hardInterruptionPending = true;
        logInterceptor("hard_interruption_abort_failed", { error: String(error), ...pressureState() });
      }
      return;
    }

    // A headless child keeps its stream, so its reasoning is cut between steps rather
    // than inside one: the notice schedules the cut for `turn_end` instead of forcing
    // it while the current step is still reasoning.
    if (headless && bumpThinking) headlessThinkingOffPending = true;

    try {
      // Re-apply this immediately before dispatching. The runtime can prepare
      // the next turn after turn_end and overwrite the level set earlier.
      // hardThinkingPrevious is retained so checkpoint completion restores the
      // user's original level. Ordinary pressure no longer trades thinking for
      // tokens; only usage inside the emergency zone forces the off this notice
      // expects.
      // A headless dispatch defers the level change to `turn_end`; forcing it here
      // would claim the capture slot while the current step is still reasoning.
      if (bumpThinking && !headless) forceThinkingOff();
      // Preserve immediate interruption in every case except a checkpoint
      // jump already visible in the streamed assistant response.
      pi.sendUserMessage(message, { deliverAs: ctx.isIdle() ? "followUp" : "steer" });
      hardInterruptionPending = false;
      logInterceptor("hard_interruption_dispatched", pressureState());
      noteHardInterruptionInjected(ctx, "send");
      if (ctx.hasUI) {
        ctx.ui.notify(
          `pi-voluntary-compaction: ${emergencyEvent ? "emergency zone" : "hard warning"} (${pressureLinePercentFor(ctx, emergencyEvent)}%)`,
          "error",
        );
      }
    } catch (error) {
      logInterceptor("hard_interruption_dispatch_failed", { error: String(error), ...pressureState() });
      // A rejected message must not leave thinking disabled forever. The
      // threshold is re-armed so the next lifecycle event can retry it.
      hardFired = false;
      hardJumpPending = false;
      hardInterruptionPending = false;
      assistantBumpPending = false;
      restoreHardThinking();
    }
  };

  // `force` re-arms a hard interruption that the threshold evaluator would
  // suppress. Used when retrieval workspace is exhausted below the configured
  // hard percent, and by the zero-budget tool-output path: waiting for the raw
  // percent to cross the hard threshold leaves no room to emit the jump.
  const triggerHardInterruption = (ctx: ExtensionContext, force = false) => {
    // A stalled interruption must not be re-armed by `force`: the assistant has
    // not answered, so there is nothing new to interrupt. A full window cannot be
    // interrupted at all, forced or not.
    if (hardInterruptionStalled) return;
    if (stallTerminalPressure(ctx, "trigger")) return;
    if (hardFired && !force) return;
    if (force && (jumpPending || postJumpTurnProtected)) return;
    try {
      // Triggering only latches pressure; dispatch re-checks the same predicate,
      // so the forced level and the notice variant can never disagree. Forcing
      // off here would disable thinking for a payload that is already streaming.
      if (hardThinkingBumpArmed(ctx)) forceThinkingOff();
      hardJumpPending = true;
      hardInterruptionPending = true;
      hardFired = true;
      logInterceptor("hard_interruption_triggered", { turnInProgress, force, ...pressureState() });
      // During a turn, wait for the assistant response to resolve whether it
      // is a checkpoint jump. This prevents a warning at turn_start or in the
      // text prefix from interrupting before toolcall_start identifies a jump.
      // Outside a turn (e.g. session_start), dispatch immediately unless a jump
      // has already been identified.
      if (!turnInProgress && !checkpointJumpCallInProgress && !checkpointJumpNamePending) {
        dispatchHardInterruption(ctx);
      }
    } catch {
      hardFired = false;
      hardJumpPending = false;
      hardInterruptionPending = false;
      restoreHardThinking();
    }
  };

  const evaluatePressure = (ctx: ExtensionContext) => {
    // Do not inject a pressure warning while a terminating checkpoint_jump
    // is waiting for agent_end to apply its payload, or during the first turn
    // after the jump while context usage may still reflect the pre-rebuild state.
    if (jumpPending || postJumpTurnProtected) return;
    const percent = usagePercent(ctx);
    if (percent == null) return;
    // A headless child is measured against its own lower limits: the advisory fires earlier and
    // the hard notice fires sooner, so room for an uninterruptible reasoning turn still exists.
    const hardPercent = hardThresholdPercentFor(ctx);
    const softPercent = softThresholdPercentFor(ctx);
    // Each warning re-arms independently when usage falls below its threshold.
    // This matters after voluntary compaction: usage may fall below hard while
    // remaining above soft, and the next hard breach must still warn again.
    if (percent < softPercent) softFired = false;
    if (percent < hardPercent) {
      if (!hardJumpPending && !hardInterruptionCancelledForJump && !checkpointJumpCallInProgress) hardFired = false;
      assistantBumpPending = false;
      // Pressure relieved (a jump, /tree or ordinary work lowered usage), so a
      // later breach must be able to inject again even if the model never
      // answered while usage was high.
      interruptionsSinceAssistantProgress = 0;
      hardInterruptionStalled = false;
      hardLimitAbortNotified = false;
      // Room came back (a jump landed, or /tree rewound the branch), so a later
      // breach starts its truncation count over.
      if (jumpTruncationStreak !== 0) jumpTruncationStreak = 0;
      // Usage fell back under the hard threshold, so the deferred thinking cut armed
      // by the last headless notice no longer has a reason to fire.
      headlessThinkingOffPending = false;
      // An emergency advisory armed by a write that never got its interruption
      // (the turn was cancelled, or /tree rewound to an earlier node) must not
      // claim "no further write is safe" in a branch that has room again. Only
      // clear it once usage is back outside the emergency zone, so a session
      // still inside the zone keeps its armed advisory.
      const reliefCeiling = ceilingWorkspaceTokens(ctx);
      if (reliefCeiling === null || reliefCeiling > emergencyWriteThresholdTokens()) {
        emergencyWriteBreakPending = false;
      }
    }
    if (percent < softPercent) return;
    // Retrieval workspace is exhausted once tokens reach the configured hard
    // percent of the context window (raw retrieval figure; the reasoning buffer
    // is reserved inside sizing hints, not here).
    const retrieval = retrievalWorkspaceTokens(ctx);
    const exhausted = retrieval !== null && retrieval <= 0;
    const emergency = noteEmergencyWorkspace(ctx);
    if (percent >= hardPercent || exhausted) {
      // The two lines are not the same measurement: on a 72k window the configured
      // 85 % hard limit sits ~3.8k tokens before the zone arms at 90.27 %. Once the
      // zone has armed, the hard limit is only a step on the way to it — latch it as
      // completed and let the emergency trigger own the interruption, so the model is
      // told once about the line it actually crossed instead of twice in a row.
      if (emergency) {
        hardFired = true;
        logInterceptor("hard_interruption_deferred_to_emergency", {
          percent,
          hardPercent,
          emergencyZonePercent: emergencyZonePercentFor(ctx),
          ...pressureState(),
        });
        triggerHardInterruption(ctx, true);
        return;
      }
      triggerHardInterruption(ctx, exhausted);
      return;
    }
    // Emergency arming: the zone sits past the hard threshold, so this normally
    // re-arms pressure that already fired and whose dispatch the in-flight write
    // is holding back. It also covers a usage figure that crosses the whole band
    // in one tool result (bug16 ended at 93.9%). Either way the mutation reaches
    // disk first — what the zone closes is the deferral, never the write.
    if (emergency && fileMutationQueued()) {
      triggerHardInterruption(ctx, true);
      return;
    }
    if (emergencyPressureArmed()) {
      // The emergency zone is already paying for the jump with an interruption,
      // and its critical notice carries the checkpoint list. A soft advisory
      // would only add tokens to the turn that must produce the payload, so it
      // is not sent at all; `softFired` stays false so a later breach with room
      // left can still advise.
      logInterceptor("soft_advisory_skipped_for_emergency", { percent, ...pressureState() });
      return;
    }
    if (!softFired) {
      // Set before sending in case triggering a turn synchronously re-enters
      // the pressure evaluator; reset if the runtime rejects the message.
      softFired = true;
      try {
        // Use a real user message so the warning is unambiguously part of the
        // model conversation. A non-triggering custom message can be displayed
        // in the TUI yet remain queued instead of steering the next request.
        pi.sendUserMessage(config.softMessage, { deliverAs: "steer" });
        if (ctx.hasUI) ctx.ui.notify(`pi-voluntary-compaction: soft warning (${String(softPercent)}%)`, "warning");
      } catch {
        // Do not permanently suppress the warning if the runtime rejects it.
        softFired = false;
      }
    }
  };

  pi.on("session_start", (_event, ctx) => {
    stopAutoCompactionWatchers();
    lastAutoCompactionEnabled = null;
    loadSavedConfig(ctx);
    // A rejected settings file otherwise changes behaviour with no trace at all.
    if (configOverrideWarnings.length > 0) {
      const warnings = configOverrideWarnings.splice(0, configOverrideWarnings.length);
      for (const warning of warnings) logInterceptor("config_override_rejected", { warning });
      safeNotify(ctx, warnings.join("\n"), "warning");
    }
    // Registration follows the setting that this session resolved. Off means the
    // tool is absent from the registry and therefore unadvertised; switching it back
    // on needs a new session (or a pi restart), since Pi has no tool unregistration.
    if (config.toolUseTraining && !payloadReceiveRegistered) registerPayloadReceiveTool();
    pendingToolOutputs.clear();
    clippedReads.clear();
    nextToolOutputId = 1;
    softFired = false;
    hardFired = false;
    hardJumpPending = false;
    hardInterruptionPending = false;
    hardInterruptionCancelledForJump = false;
    assistantBumpPending = false;
    activeToolCalls.clear();
    clearFileMutationTracking();
    checkpointJumpCallInProgress = false;
    checkpointJumpNamePending = false;
    turnInProgress = false;
    restoreHardThinking();
    rebuildPending = false;
    pendingUserQueryCheckpointName = null;
    pendingUserQueryCheckpointIsInitial = false;
    jumpPending = false;
    jumpTruncationStreak = 0;
    postJumpTurnProtected = false;
    pendingJump = null;
    jumpAppliedEarly = false;
    pendingForcedJumpInterruption = null;
    pendingHardLimitFollowup = null;
    hardLimitFollowupPending = false;
    hardLimitAbortNotified = false;
    headlessThinkingOffPending = false;
    interruptionsSinceAssistantProgress = 0;
    hardInterruptionStalled = false;
    interruptionDispatchedThisTurn = false;
    emergencyWorkspaceBreak = false;
    emergencyWriteBreakPending = false;
    hardThinkingBumpActive = false;
    lastToolCallWasFileMutation = false;
    streamAbortedForEmergency = false;
    clearJumpOffer(ctx);
    interceptorLogPath = null;
    interceptorLogSequence = 0;
    streamUpdateCount = 0;
    if (ENABLE_INTERCEPTOR_LOGGING) {
      try {
        const logDirectory = join(ctx.cwd, ".pi", "agent", "sessions", "intercept");
        mkdirSync(logDirectory, { recursive: true, mode: 0o700 });
        const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
        interceptorLogPath = join(logDirectory, `intercept-${timestamp}-${randomUUID()}.jsonl`);
        logInterceptor("session_start", { cwd: ctx.cwd, logFile: interceptorLogPath });
      } catch {
        interceptorLogPath = null;
      }
    }
    recoverThinkingAfterResume(ctx);
    checkAutoCompactionSetting(ctx);
    watchAutoCompactionSettings(ctx);
    evaluatePressure(ctx);
  });
  pi.on("session_shutdown", () => {
    stopAutoCompactionWatchers();
  });
  pi.on("tool_result", async (event, ctx) => {
    // Preserve native image attachments. The text read preflight/reopen path
    // would otherwise treat binary image bytes as lines and can replace the
    // image result with decoded text when it decides the file is oversized.
    const imageReadInput = event.toolName === "read" ? event.input as { path?: unknown } : undefined;
    if (typeof imageReadInput?.path === "string" && isImageReadPath(imageReadInput.path, ctx.cwd)) return;

    // Keep VC's own checkpoint and pagination results out of the interceptor.
    if (event.toolName.startsWith("output_receive_")
      || event.toolName.startsWith("checkpoint_")) return;

    const clippedRead = event.toolName === "read" ? clippedReads.get(event.toolCallId) : undefined;
    if (event.toolName === "read") clippedReads.delete(event.toolCallId);
    if (clippedRead) {
      // The read already executed with a reduced line limit. Reopen that exact
      // range to bypass Pi's independent 50KB truncation, then append only the
      // workspace continuation notice. Do not re-budget against the smaller
      // post-execution workspace or preserve Pi's truncation metadata.
      if (event.isError) return;
      const readInput = event.input as { path?: unknown };
      if (typeof readInput.path !== "string") return;
      try {
        const file: ReadFileRange = {
          path: resolveReadSourcePath(readInput.path, ctx.cwd),
          startLine: Math.max(0, clippedRead.offset - 1),
          lineLimit: clippedRead.actualLines,
        };
        const text = await readReadFileFull(file, ctx.signal);
        return {
          content: appendNoticeToContent([{ type: "text" as const, text }], formatClippedReadNotice(clippedRead)),
          details: {},
        };
      } catch {
        // Preserve Pi's original result and truncation metadata if reopening fails.
        return;
      }
    }
    const readInput = event.input as { path?: unknown; offset?: unknown; limit?: unknown };
    const truncation = (event as any).details?.truncation;
    if (event.toolName === "read"
      && typeof readInput.path === "string"
      && truncation
      && (truncation.truncated === true || truncation.firstLineExceedsLimit === true)) {
      try {
        const file: ReadFileRange = {
          path: resolveReadSourcePath(readInput.path, ctx.cwd),
          startLine: typeof readInput.offset === "number" && Number.isFinite(readInput.offset)
            ? Math.max(0, Math.trunc(readInput.offset - 1))
            : 0,
          ...(typeof readInput.limit === "number" && Number.isFinite(readInput.limit)
            ? { lineLimit: Math.max(0, Math.trunc(readInput.limit)) }
            : {}),
        };
        const { estimatedTokens } = await estimateReadFileStats(file, ctx.signal);
        const workspaceTokens = advisoryWorkspaceTokens(ctx);
        if (workspaceTokens === null) return;
        const exceedsWorkspace = estimatedTokens > workspaceTokens;
        if (!exceedsWorkspace) {
          const text = await readReadFileFull(file, ctx.signal);
          if (file.lineLimit !== undefined) {
            const linesFromOffset = await countReadFileLinesFromOffset({ path: file.path, startLine: file.startLine }, ctx.signal);
            const selectedLines = Math.min(file.lineLimit, linesFromOffset);
            const remainingLines = linesFromOffset - selectedLines;
            if (remainingLines > 0) {
              const nextOffset = file.startLine + selectedLines + 1;
              return {
                content: [{
                  type: "text" as const,
                  text: appendBottomNotice(text, formatReadContinuationNotice(remainingLines, nextOffset)),
                }],
                details: {},
              };
            }
          }
          return {
            content: [{ type: "text" as const, text }],
            details: {},
          };
        }
        const recommendedLines = await countReadFileLinesWithinTokenBudget(file, 1, Math.max(0, workspaceTokens), ctx.signal);
        return {
          content: [{
            type: "text" as const,
            text: recommendedLines <= 0
              ? `Read is too large for available workspace; no line fits. Jump now, then read smaller chunks.`
              : `Read is too large for available workspace, only ${recommendedLines} lines would fit. To free more workspace and read bigger chunks, jump to an earlier checkpoint before trying again.`,
          }],
          details: {},
        };
      } catch {
        // If the source file cannot be reopened or streamed, leave Pi's original
        // truncated result intact.
        return;
      }
    }

    // Pi caps each codemode script at a fixed token budget and spills the
    // complete text to a temp file, then reports the head/tail it kept. Without
    // reopening that file here, interception paginates the already-truncated
    // blob - a lossy double wrap. `codemode` holds the repaired result, or null
    // when there was no spill (or the spill could not be reopened).
    const codemode = event.toolName === "codemode"
      ? await expandCodemodeToolResult(event.content, (event as any).details, ctx.signal)
      : null;
    const resultContent = codemode ? codemode.content : event.content;
    const resultDetails = codemode ? codemode.details : (event as any).details;
    // Pi keeps its own result when the hook returns nothing, which would put the
    // truncated text back in front of the model. Hand the expanded result over
    // explicitly whenever it is not paginated below.
    const passthrough = () => codemode ? { content: codemode.content, details: codemode.details } : undefined;
    const estimatedTokens = estimateContentTokens(resultContent);
    const workspaceTokens = advisoryWorkspaceTokens(ctx);
    if (event.toolName === "read" && workspaceTokens === null) return;
    const exceedsWorkspace = workspaceTokens !== null && estimatedTokens > workspaceTokens;
    if (event.toolName === "read") {
      if (!exceedsWorkspace) return;
      const recommendedLines = countLinesWithinTokenBudget(contentText(event.content), 1, Math.max(0, workspaceTokens ?? 0));
      return {
        content: [{
          type: "text" as const,
          text: recommendedLines <= 0
            ? `Read is too large for available workspace; no line fits. Jump now, then read smaller chunks.`
            : `Read is too large for available workspace, only ${recommendedLines} lines would fit. To free more workspace and read bigger chunks, jump to an earlier checkpoint before trying again.`,
        }],
        details: {},
      };
    }
    const exceedsConfiguredLimit = estimatedTokens > config.maxToolOutputTokens;
    if (!exceedsWorkspace && !exceedsConfiguredLimit) return passthrough();
    if (isSmallSingleLineToolOutput(resultContent)) return passthrough();

    const id = nextToolOutputId++;
    const bufferedContent = resultContent.map((part: any) => part.type === "text" ? { ...part } : part);
    const lineCount = textLines(contentText(bufferedContent)).length;
    // Pi names the file it spilled the full output to. VC strips that marker from the
    // details it hands back (its renderers would print a stale "Full output:" footer),
    // so keep the path here to reuse the file when pagination turns out impossible.
    const spillPath = typeof (resultDetails as any)?.vcSpillPath === "string"
      ? (resultDetails as any).vcSpillPath as string
      : typeof (resultDetails as any)?.fullOutputPath === "string"
        ? (resultDetails as any).fullOutputPath as string
        : undefined;
    const output: BufferedToolOutput = {
      kind: "memory",
      content: bufferedContent,
      details: resultDetails,
      estimatedTokens,
      lineCount,
      toolName: event.toolName,
      label: outputLabel(event.toolName, event.input, bufferedContent),
      carrierToolCallId: event.toolCallId,
      backingFile: spillPath,
    };
    const pageBudget = workspaceTokens === null
      ? config.maxToolOutputTokens
      : Math.min(Math.max(0, workspaceTokens), config.maxToolOutputTokens);
    pendingToolOutputs.set(id, output);
    if (pageBudget <= 0) {
      // Workspace is exhausted. The full result stays buffered in memory. The
      // notice names the tool output as what failed and states the recovery
      // recipe: a terse internal term ("0-token budget") reads as a verdict on
      // the call itself, so the agent concludes a subagent produced nothing and
      // moves on. This branch is rare - `outputMarginFloorTokens` normally
      // guarantees room - so the extra tokens cost less than that mistake.
      triggerHardInterruption(ctx, true);
      // No "keep the payload brief" hint here on purpose. A short payload under
      // output pressure turns a recoverable stall into a lossy jump that throws
      // away everything accumulated since the target; the objective is to never
      // reach this state, not to negotiate it badly. Output room is guaranteed
      // by `outputMarginFloorTokens` instead.
      // If even the jump payload cannot fit, the session is genuinely over the
      // ceiling and recovery is manual: pi's `/tree` navigates back to a safe
      // point and summarizes the abandoned path in its own model call. VC
      // deliberately does not automate that (see ANALYSIS-output-margin.md).
      const fallback = await unpaginableOutputNotice(output, ctx, true);
      if (fallback) return {
        content: [{ type: "text" as const, text: fallback }],
        details: { outputId: id, totalLines: lineCount },
      };
      return {
        content: [{
          type: "text" as const,
          text: `[Tool output is too large to fit in available workspace; retained as ID ${id}. Jump to an earlier checkpoint, then call 'output_receive_paginate' with id ${id}, offset 1 and no limit.]`,
        }],
        details: { outputId: id, totalLines: lineCount },
      };
    }

    const pageNotice = (pageLines: number) =>
      `Large tool output was paginated; showing lines 1-${pageLines} of ${lineCount}`;
    const firstPage = outputPageWithinBudget(output, id, 1, pageBudget, pageNotice);
    if (!firstPage) {
      const fallback = await unpaginableOutputNotice(output, ctx, true);
      if (fallback) return {
        content: [{ type: "text" as const, text: fallback }],
        details: { outputId: id, totalLines: lineCount },
      };
      return {
        content: [{
          type: "text" as const,
          text: `[Tool output is ${estimatedTokens} tokens; no complete line fits in available workspace. Output is retained as ID ${id}. Jump to an earlier checkpoint, then call 'output_receive_paginate' with id ${id}, offset 1 and no limit.]`,
        }],
        details: { outputId: id, totalLines: lineCount },
      };
    }

    const content: any[] = [];
    let textInserted = false;
    for (const part of resultContent) {
      if (part.type === "image") content.push(part);
      else if (!textInserted) {
        content.push({ type: "text" as const, text: firstPage.text });
        textInserted = true;
      }
    }
    if (!textInserted) content.push({ type: "text" as const, text: firstPage.text });
    return {
      content,
      details: {
        outputId: id,
        offset: 1,
        limit: firstPage.lineCount,
        totalLines: lineCount,
        nextOffset: 1 + firstPage.lineCount,
      },
    };
  });
  pi.on("turn_start", (_event, ctx) => {
    turnInProgress = true;
    interruptionDispatchedThisTurn = false;
    const before = pressureState();
    evaluatePressure(ctx);
    logInterceptor("turn_start", { before, after: pressureState() });
  });
  pi.on("message_start", (event, ctx) => {
    if (event.message.role === "user") {
      applyPendingJumpForQueuedInput(ctx);
      return;
    }
    if (event.message.role !== "assistant") return;
    streamUpdateCount = 0;
    checkpointJumpCallInProgress = false;
    checkpointJumpNamePending = false;
    invalidJumpInterruptionTriggered = false;
    streamedJumpArgText.clear();
    streamedJumpTargetLogged = null;
    reasoningStreamOpen = false;
    reasoningInterrupted = false;
    resetFileMutationMessageState();
    logInterceptor("message_start", { message: summarizeMessageShape(event.message), ...pressureState() });
  });
  pi.on("message_update", (event, ctx) => {
    const update = event.assistantMessageEvent;
    const rawUpdate = update as any;
    const updateIndex = ++streamUpdateCount;
    const before = pressureState();
    const partialPresent = "partial" in update;
    const partial = partialPresent ? rawUpdate.partial : event.message;
    let state = checkpointJumpStreamState(partial);
    let observedToolName: unknown = null;
    let observedToolNameSource: string | null = null;
    let observedToolCall: any = null;
    // Newer JSON/RPC runtimes send message_update deltas rather than a
    // cumulative partial message. Recognize a jump directly from toolcall_start
    // so payload deltas remain protected even when no toolCall part is present.
    if (update.type === "toolcall_start" || update.type === "toolcall_delta" || update.type === "toolcall_end") {
      observedToolCall = rawUpdate.toolCall
        ?? rawUpdate.partial?.content?.[rawUpdate.contentIndex];
      observedToolName = rawUpdate.toolName ?? observedToolCall?.name;
      observedToolNameSource = rawUpdate.toolName != null
        ? "toolName"
        : observedToolCall?.name != null ? "toolCall.name" : null;
      const name = observedToolName;
      if (update.type !== "toolcall_delta") {
        state = CHECKPOINT_JUMP_TOOL_NAMES.includes(name as (typeof CHECKPOINT_JUMP_TOOL_NAMES)[number])
          ? "jump"
          : typeof name !== "string" || !name
            || (update.type === "toolcall_start"
              && CHECKPOINT_JUMP_TOOL_NAMES.some((jumpName) => jumpName.startsWith(name)))
            ? "unknown"
            : "other";
      }
    }
    // Partial snapshots are not guaranteed to retain toolCall parts on every
    // update. Keep a recognized jump/name guard latched until a later update
    // resolves a different tool or the assistant message is finalized.
    if (state !== "none") {
      checkpointJumpCallInProgress = state === "jump";
      checkpointJumpNamePending = state === "unknown";
    }
    // Thinking streams as its own event type; a cumulative runtime may instead only
    // expose a trailing `thinking` part. Either way the block must be cut when it
    // would carry the turn past the hard threshold or into the emergency zone, since
    // a queued notice cannot interrupt reasoning that is already generating.
    if (update.type === "thinking_start" || update.type === "thinking_delta") {
      reasoningStreamOpen = true;
    } else if (
      update.type === "thinking_end" || update.type === "text_start"
      || update.type === "toolcall_start" || update.type === "done" || update.type === "error"
    ) {
      reasoningStreamOpen = false;
    } else {
      const parts = Array.isArray(partial?.content) ? partial.content : [];
      const last = parts[parts.length - 1];
      reasoningStreamOpen = last?.type === "thinking";
    }
    // Partial snapshots are not guaranteed to retain toolCall parts, so observe
    // both the delta's tool name and whatever the partial message exposes.
    noteStreamedMessageContent(partial);
    if (observedToolName != null) noteStreamedToolName(observedToolName);
    inspectStreamedCheckpointJump(
      observedToolName ?? observedToolCall?.name,
      observedToolCall?.arguments,
      rawUpdate.id ?? observedToolCall?.id,
      ctx,
      update.type === "toolcall_delta" ? rawUpdate.delta : undefined,
      update.type === "toolcall_end",
    );
    // Projected-ceiling check, before pressure is evaluated: a write/edit that
    // streams into the emergency zone must be interrupted while it is still only
    // a stream, so nothing reaches disk and the jump keeps the room it needs.
    interruptStreamedFileMutation(ctx, {
      name: observedToolName ?? observedToolCall?.name ?? null,
      message: partial,
      args: observedToolCall?.arguments,
    });
    // Same projection, applied to reasoning: thinking that streams into the hard
    // limit or the emergency zone is aborted here rather than queued for a step
    // boundary the model may never reach before spending its output budget.
    interruptStreamedReasoning(ctx, { reasoning: reasoningStreamOpen, message: partial });
    // Re-check usage during streaming, after observing the partial tool name.
    // This lets us steer ordinary reasoning/output immediately while shielding
    // only a checkpoint_jump call whose name is already visible (or unresolved).
    evaluatePressure(ctx);
    const dispatchRequested = hardInterruptionPending && state === "other";
    if (dispatchRequested) dispatchHardInterruption(ctx);
    const after = pressureState();
    const updateType = typeof rawUpdate.type === "string" ? rawUpdate.type : "unknown";
    const isToolCallUpdate = updateType === "toolcall_start" || updateType === "toolcall_end";
    const flagsChanged = JSON.stringify(before) !== JSON.stringify(after);
    if (isToolCallUpdate || updateIndex <= 12 || updateIndex % 32 === 0 || state !== "none" || flagsChanged) {
      logInterceptor("message_update", {
        updateIndex,
        updateType,
        partialPresent,
        partial: summarizeMessageShape(partial),
        eventMessage: summarizeMessageShape(event.message),
        observedToolName,
        observedToolNameSource,
        observedToolCallHasArguments: observedToolCall != null && "arguments" in observedToolCall,
        classifierState: state,
        dispatchRequested,
        before,
        after,
      });
    }
  });
  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant") return;
    // An empty assistant turn (provider error, or output clamped to nothing) is
    // not progress: it means the interruption could not be acted on. Under hard
    // pressure a turn cut off by the output cap is not progress either — prose
    // that stops at `length` proves the model can talk, not that it emitted the
    // jump (bug1 re-armed the injector ~30 times on truncated answers).
    const truncatedUnderPressure = hardPressureActive() && event.message.stopReason === "length";
    if (!truncatedUnderPressure && assistantMessageHasOutput(event.message)) noteAssistantProgress("assistant_output");
    for (const part of Array.isArray(event.message.content) ? event.message.content : []) {
      if (part?.type === "toolCall") {
        inspectStreamedCheckpointJump(part.name, part.arguments, part.id, ctx, undefined, true);
      }
    }
    noteFinalAssistantMessage(event.message);
    const before = pressureState();
    const state = checkpointJumpStreamState(event.message, true);
    checkpointJumpCallInProgress = state === "jump";
    checkpointJumpNamePending = false;
    const dispatchRequested = hardInterruptionPending && state !== "jump";
    if (dispatchRequested) dispatchHardInterruption(ctx);
    logInterceptor("message_end", {
      classifierState: state,
      dispatchRequested,
      message: summarizeMessageShape(event.message),
      before,
      after: pressureState(),
    });
  });
  pi.on("tool_call", async (event, ctx) => {
    // Only a call that can relieve pressure counts as progress.
    if (!inertHardPressureJumpCall(event.toolName, event.input)) noteAssistantProgress("tool_call");
    const before = pressureState();
    if (CHECKPOINT_JUMP_TOOL_NAMES.includes(event.toolName as (typeof CHECKPOINT_JUMP_TOOL_NAMES)[number])) {
      checkpointJumpCallInProgress = true;
      checkpointJumpNamePending = false;
    } else {
      checkpointJumpCallInProgress = false;
      checkpointJumpNamePending = false;
    }
    // Register before evaluating pressure: this handler is pi's `beforeToolCall`,
    // and the mutation must be tracked before any abort can be taken.
    if (isFileMutatingToolName(event.toolName)) fileMutationToolCallIds.add(event.toolCallId);
    evaluatePressure(ctx);
    const dispatchRequested = hardInterruptionPending && !checkpointJumpCallInProgress;
    if (dispatchRequested) dispatchHardInterruption(ctx);
    logInterceptor("tool_call", {
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      isCheckpointJump: CHECKPOINT_JUMP_TOOL_NAMES.includes(event.toolName as (typeof CHECKPOINT_JUMP_TOOL_NAMES)[number]),
      dispatchRequested,
      before,
      after: pressureState(),
    });

    if (event.toolName !== "read") return;
    const readInput = event.input as { path?: unknown; offset?: unknown; limit?: unknown };
    if (typeof readInput.path !== "string" || isImageReadPath(readInput.path, ctx.cwd)) return;
    try {
      const file: ReadFileRange = {
        path: resolveReadSourcePath(readInput.path, ctx.cwd),
        startLine: typeof readInput.offset === "number" && Number.isFinite(readInput.offset)
          ? Math.max(0, Math.trunc(readInput.offset - 1))
          : 0,
        ...(typeof readInput.limit === "number" && Number.isFinite(readInput.limit)
          ? { lineLimit: Math.max(0, Math.trunc(readInput.limit)) }
          : {}),
      };
      const workspaceTokens = advisoryWorkspaceTokens(ctx);
      if (workspaceTokens === null) return;
      const { estimatedTokens } = await estimateReadFileStats(file, ctx.signal);
      if (estimatedTokens <= workspaceTokens) return;

      const recommendedLines = await countReadFileLinesWithinTokenBudget(file, 1, Math.max(0, workspaceTokens), ctx.signal);
      const requestedLines = typeof readInput.limit === "number" && Number.isFinite(readInput.limit)
        ? Math.max(0, Math.trunc(readInput.limit))
        : undefined;
      if (recommendedLines > 0 && (requestedLines === undefined || recommendedLines < requestedLines)) {
        // Preserve the original request metadata before mutating the pending
        // call so tool_result can tell the model that this read was clipped.
        clippedReads.set(event.toolCallId, {
          offset: file.startLine + 1,
          ...(requestedLines === undefined ? {} : { requestedLines }),
          actualLines: recommendedLines,
        });
        readInput.limit = recommendedLines;
      }
    } catch {
      // If preflight sizing fails, leave the original read arguments intact.
    }
  });
  pi.on("tool_execution_start", (event, ctx) => {
    const before = pressureState();
    activeToolCalls.add(event.toolCallId);
    if (isFileMutatingToolName(event.toolName)) fileMutationToolCallIds.add(event.toolCallId);
    if (CHECKPOINT_JUMP_TOOL_NAMES.includes(event.toolName as (typeof CHECKPOINT_JUMP_TOOL_NAMES)[number])) {
      checkpointJumpCallInProgress = true;
      checkpointJumpNamePending = false;
    }
    evaluatePressure(ctx);
    logInterceptor("tool_execution_start", {
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      isCheckpointJump: CHECKPOINT_JUMP_TOOL_NAMES.includes(event.toolName as (typeof CHECKPOINT_JUMP_TOOL_NAMES)[number]),
      before,
      after: pressureState(),
    });
  });
  pi.on("tool_execution_end", (event, ctx) => {
    activeToolCalls.delete(event.toolCallId);
    // Any completed tool call decides what the next hard notice may claim: only a
    // write/edit that just reached disk makes "the issued write was completed" and
    // "no further write is safe" true, so any other tool clears the arming.
    lastToolCallWasFileMutation = isFileMutatingToolName(event.toolName);
    // This event fires after the tool finalized, so a mutation here is on disk.
    // Release the guard and let the deferred interruption fire as soon as no other
    // tool call is running and the batch is over - an open batch keeps deferring,
    // and only the batch cap may fire here. Aborting now would cancel a sibling.
    if (isFileMutatingToolName(event.toolName)) {
      releaseFileMutation(event.toolCallId);
      if (!fileMutationInFlight(ctx) && activeToolCalls.size === 0
        && hardInterruptionPending && !checkpointJumpCallInProgress && !checkpointJumpNamePending) {
        logInterceptor("hard_interruption_released_after_file_mutation", {
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          isError: event.isError,
          ...pressureState(),
        });
        dispatchHardInterruption(ctx);
      }
    }
    if (CHECKPOINT_JUMP_TOOL_NAMES.includes(event.toolName as (typeof CHECKPOINT_JUMP_TOOL_NAMES)[number])) {
      const truncatedByOutputLimit = event.isError
        && toolResultNoticeText(event.result).includes(TRUNCATED_TOOL_CALL_NOTICE);
      if (truncatedByOutputLimit) {
        jumpTruncationStreak += 1;
        stallRepeatedJumpTruncation(ctx);
      }
      logInterceptor("tool_execution_end", {
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        isError: event.isError,
        truncatedByOutputLimit,
        ...pressureState(),
      });
    }
    if (CHECKPOINT_JUMP_TOOL_NAMES.includes(event.toolName as (typeof CHECKPOINT_JUMP_TOOL_NAMES)[number]) && !jumpPending) {
      checkpointJumpCallInProgress = false;
      checkpointJumpNamePending = false;
      if (hardInterruptionCancelledForJump) {
        hardInterruptionCancelledForJump = false;
        hardFired = false;
        evaluatePressure(ctx);
      }
      if (hardInterruptionPending) dispatchHardInterruption(ctx);
    }
  });
  pi.on("agent_end", () => {
    logInterceptor("agent_end", { activeToolCallCount: activeToolCalls.size, ...pressureState() });
    // A cancelled tool may not emit tool_execution_end. The settled event
    // below is the synchronization point for the follow-up, so only release
    // the bookkeeping guard here.
    activeToolCalls.clear();
    clearFileMutationTracking();
  });
  pi.on("agent_settled", (_event, ctx) => {
    logInterceptor("agent_settled", { activeToolCallCount: activeToolCalls.size, ...pressureState() });
    // A jump whose pre-settlement boundary never ran still needs its continuation.
    // Only a session that outlives this run can start a new one, so the fallback
    // send is limited to interactive hosts; headless output is recovered by
    // resuming the branch the jump already wrote.
    const leftover = pendingJumpContinuation;
    if (leftover) {
      pendingJumpContinuation = null;
      logInterceptor("post_jump_continuation_settled_fallback", {
        checkpointId: leftover.checkpointId,
        hasUI: ctxHasUI(ctx),
        ...pressureState(),
      });
      if (ctxHasUI(ctx)) {
        try {
          queuePostJumpAdvisory(leftover.checkpointId, { triggerTurn: true });
        } catch (error) {
          logInterceptor("post_jump_send_dropped_stale_ctx", {
            checkpointId: leftover.checkpointId,
            error: String(error),
          });
        }
      }
    }
    // Hard pressure is dispatched immediately by evaluatePressure. Keep this
    // lifecycle hook only for defensive tool bookkeeping; it must not delay
    // the interruption until the agent is settled.
    activeToolCalls.clear();
    clearFileMutationTracking();
  });

  // Pi's pre-settlement boundary is the loop-owned place to continue a jump: asking
  // it for one more turn makes the core commit the boundary drafts, rebuild the
  // finalized context from the branch the jump just wrote, flush the queued
  // advisory onto it and call `agent.continue()` while the run is still open. A
  // detached timer can never win that race against print mode, which disposes the
  // runtime as soon as its prompt resolves. The event predates the pinned typings,
  // so registering it goes through a cast.
  try {
    (pi as unknown as {
      on(
        event: "agent_before_settle",
        handler: (event: { context?: { canContinue?: boolean } }) => { continue?: boolean } | undefined,
      ): void;
    }).on("agent_before_settle", (event) => {
      const continuation = pendingJumpContinuation;
      if (!continuation) return undefined;
      pendingJumpContinuation = null;
      if (event?.context?.canContinue === false) {
        logInterceptor("post_jump_continuation_not_runnable", {
          checkpointId: continuation.checkpointId,
          ...pressureState(),
        });
        return undefined;
      }
      logInterceptor("post_jump_continuation_scheduled", {
        checkpointId: continuation.checkpointId,
        ...pressureState(),
      });
      return { continue: true };
    });
  } catch {
    // Harness without the pre-settlement boundary: the `agent_settled` fallback
    // above covers the hosts that can still start a run afterwards.
  }
  pi.on("turn_end", (_event, ctx) => {
    const before = pressureState();
    turnInProgress = false;
    if (!hardInterruptionPending) assistantBumpPending = false;
    // Usage can cross a threshold during a long turn; checking only at
    // turn_start would postpone the warning until after another turn.
    evaluatePressure(ctx);
    if (hardInterruptionPending && !checkpointJumpCallInProgress && !checkpointJumpNamePending) {
      dispatchHardInterruption(ctx);
    }
    // The step that carried a headless hard notice has finished, so its deferred
    // thinking cut lands here — before the next request composes the jump payload.
    // Pressure relieved during the step (a voluntary jump, /tree, ordinary work) drops
    // the demand instead: nothing is left to trade, and the level stays as configured.
    if (headlessThinkingOffPending) {
      headlessThinkingOffPending = false;
      if (hardPressureActive()) {
        forceThinkingOff();
        logInterceptor("headless_thinking_off_after_step", pressureState());
      } else {
        logInterceptor("headless_thinking_off_dropped_for_relief", pressureState());
      }
    }
    postJumpTurnProtected = false;
    // The arming is scoped to the write that produced it, not to one turn. A batch
    // deferral keeps pressure pending across this boundary (bug19: the batch guard
    // was still open here, so the notice fired in the next turn), and wiping the
    // arming unconditionally left every post-write hard notice without the advisory
    // — 0 of 120 injections carried it. Any later completed tool overwrites the flag
    // in `tool_execution_end`, so a stale arming cannot outlive its write.
    if (!hardInterruptionPending) lastToolCallWasFileMutation = false;
    logInterceptor("turn_end", { before, after: pressureState() });
  });

  // Rebuild only after this extension changes the active branch. This avoids
  // claiming the context hook on ordinary turns and coexists with pi-context.
  pi.on("context", (event, ctx) => {
    const received = event.messages;
    let messages = received;
    if (rebuildPending) {
      try {
        messages = manager(ctx).buildSessionContext().messages as any;
        // Keep rebuilding on every provider request. The context hook replaces
        // only the request payload; it does not replace agent.state.messages.
        // Clearing this after one request lets the next follow-up resurrect the
        // pre-branch full history and defeats checkpoint_jump.
      } catch {
        // Keep the runtime-provided context if rebuilding is unavailable.
      }
    }
    // The payload message must be the last thing the model reads, so the empty
    // advisory placeholder that follows it is dropped from this request. Only the
    // request changes; the entry stays in the transcript and the cached prefix holds.
    if (config.payloadAsUserMessage) {
      const trimmed = dropTrailingAdvisoryTurns(messages as any[]) as typeof messages;
      if (trimmed !== messages) messages = trimmed;
    }
    // A soft advisory queued before the emergency fired cannot be retracted: pi
    // keeps a steering message until the next request consumes it, so the
    // recommended-jump advice would reach the model beside the critical notice.
    // Inside the zone every token belongs to the payload, so the advisory is
    // dropped from this request. The transcript entry stays; only the prompt changes.
    if (emergencyPressureArmed()) {
      const kept = (messages as any[]).filter((message) => !isSoftAdvisoryMessage(message)) as typeof messages;
      if (kept.length !== (messages as any[]).length) {
        messages = kept;
        logInterceptor("soft_advisory_dropped_from_request", pressureState());
      }
    }
    if (assistantBumpPending && ctx.model && messages.at(-1)?.role !== "assistant") {
      messages = [...messages, {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: `${config.hardReasoningMessage}\n\nAvailable checkpoints (use one of these IDs; do not call checkpoint_list):\n${checkpointListForInterruption(ctx)}` }],
        api: ctx.model.api, provider: ctx.model.provider, model: ctx.model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop" as const, timestamp: Date.now(),
      }];
      assistantBumpPending = false;
    }
    // Pre-tool training: a jump wipes the recent native tool-call exchanges that
    // primed the model, so its first post-jump turn faces prose only and a heavily
    // quantized model sometimes answers with tool-call markup printed as text. Put
    // one completed call in front of it instead of asking for good behavior. The
    // pair lives only in this request payload: nothing reaches the transcript, the
    // TUI or later replays, and no `message_end` fires for it.
    if (postJumpExamplePending && ctx.model && messages.at(-1)?.role !== "assistant") {
      postJumpExamplePending = false;
      const exampleTargetId = postJumpExampleTargetId;
      postJumpExampleTargetId = null;
      const toolCallId = `${PAYLOAD_RECEIVE_TOOL}-${++payloadReceiveExampleSeq}`;
      const emptyUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
      messages = [...messages, {
        role: "assistant" as const,
        content: [{ type: "toolCall" as const, id: toolCallId, name: PAYLOAD_RECEIVE_TOOL, arguments: { checkpoint_id: exampleTargetId ?? 0 } }],
        api: ctx.model.api, provider: ctx.model.provider, model: ctx.model.id,
        usage: emptyUsage,
        stopReason: "toolUse" as const, timestamp: Date.now(),
      }, {
        role: "toolResult" as const,
        toolCallId, toolName: PAYLOAD_RECEIVE_TOOL,
        content: [{ type: "text" as const, text: config.payloadAsUserMessage ? postJumpAdvisoryFor(messages as any[]) : POST_JUMP_ADVISORY }],
        isError: false, timestamp: Date.now(),
      }];
    }
    const labelled = labelBranchSummariesAsPayloads(messages as any[]) as typeof messages;
    // A context hook only takes effect when it hands back a different array; pi
    // keeps its own when the hook returns undefined. Comparing with the relabelled
    // result alone lost every upstream change: `labelBranchSummariesAsPayloads`
    // returns its input unchanged when no branch summary needs relabelling, so a
    // dropped advisory (or a rebuild) beside an unlabelled request went straight
    // back into it. The array pi gave us is the only reliable baseline.
    return labelled === messages && messages === received ? undefined : { messages: labelled };
  });

  // Hard pressure means the agent owes a checkpoint jump and its payload must
  // still be produced. `hardFired` alone stays latched across an accepted jump
  // that is waiting for context usage to drop, so gate output-margin behavior on
  // the states that actually precede a forced-jump answer.
  const hardPressureActive = (): boolean =>
    !jumpPending && !postJumpTurnProtected && (hardFired || hardJumpPending || hardInterruptionPending);

  // True while the emergency zone owns this session: its interruption is armed or
  // its critical notice is queued. Both flags are set by the emergency dispatch and
  // cleared when that dispatch is delivered or dropped, so they name the turn that
  // has to carry a reasoning-free jump payload.
  const emergencyPressureArmed = (): boolean =>
    emergencyWorkspaceBreak || emergencyWriteBreakPending || hardLimitFollowupPending;

  // The soft advisory as one flattened line, for recognizing a queued copy of it
  // in an outgoing request. Config is reloaded before every send, so the text to
  // match is read at call time.
  const softAdvisoryText = (): string => config.softMessage.replace(/\s+/g, " ").trim();

  const isSoftAdvisoryMessage = (message: any): boolean => {
    if (!message || message.role !== "user") return false;
    const text = typeof message.content === "string"
      ? message.content
      : Array.isArray(message.content)
        ? message.content.filter((part: any) => part?.type === "text").map((part: any) => part.text).join("\n")
        : "";
    const advisory = softAdvisoryText();
    return !!advisory && text.replace(/\s+/g, " ").trim() === advisory;
  };

  pi.on("before_provider_request", (event, ctx) => {
    if (pendingUserQueryCheckpointName) {
      const isInitial = pendingUserQueryCheckpointIsInitial;
      const name = pendingUserQueryCheckpointName;
      pendingUserQueryCheckpointName = null;
      pendingUserQueryCheckpointIsInitial = false;
      try {
        const sm = manager(ctx);
        const hasInitialCheckpoint = persistedCheckpointEntries(sm).some(({ checkpoint }) => checkpoint.id === 0);
        const checkpoint = isInitial
          ? hasInitialCheckpoint ? undefined : persistCheckpoint(pi, ctx, "Initial user query", 0)
          : persistCheckpoint(pi, ctx, name);
        const targetEntry = checkpoint ? sm.getEntry(checkpoint.targetId) : undefined;
        logInterceptor("automatic_user_query_checkpoint", {
          created: checkpoint !== undefined,
          initial: isInitial,
          alreadyExists: hasInitialCheckpoint && isInitial,
          checkpointId: checkpoint?.id ?? (hasInitialCheckpoint && isInitial ? 0 : null),
          targetId: checkpoint?.targetId ?? null,
          targetRole: targetEntry?.type === "message" ? targetEntry.message.role : targetEntry?.type ?? null,
        });
      } catch (error) {
        // Checkpointing is opportunistic and must never block the user's request.
        logInterceptor("automatic_user_query_checkpoint_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // Which turns this hook inspects. Wider than the original hard-pressure-only
    // gate: the output-margin raise below exists so a forced jump can still be
    // written, and the turns that owe that payload are not only the ones whose
    // hard-pressure flags happen to be latched. The emergency zone arms long
    // before `hardFired` does, and pi's truncated-tool loop keeps re-asking for
    // the payload after those flags clear — inspecting only latched-hard turns
    // left those requests under pi's 4096-token reservation, which is how bug1's
    // jump truncated forever.
    if (!postJumpTurnProtected && !hardPressureActive()
      && !emergencyPressureArmed() && jumpTruncationStreak === 0) return;
    const asRecord = (value: unknown): Record<string, any> | undefined =>
      value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : undefined;
    const payload = asRecord(event.payload);
    const payloadBody = asRecord(payload?.body);
    const request = payloadBody ?? payload;
    const messageList = Array.isArray(request?.messages)
      ? request.messages
      : Array.isArray(request?.input) ? request.input : [];
    const lastMessage = asRecord(messageList.at(-1));
    const lastContent = lastMessage?.content;
    const lastText = typeof lastContent === "string"
      ? lastContent
      : Array.isArray(lastContent)
        ? lastContent.map((part: any) => typeof part?.text === "string" ? part.text : "").join("\n")
        : "";
    const matchesFollowupText = lastText.includes("checkpoint_jump completed and the payload is active.")
      || lastText.includes("checkpoint_jump complete. Continue from the payload");
    const rawTools = request?.tools;
    const toolLocation = Array.isArray(rawTools) ? "tools"
      : Array.isArray(request?.functions) ? "functions"
        : Array.isArray(asRecord(rawTools)?.functionDeclarations) ? "tools.functionDeclarations"
          : null;
    const toolList = toolLocation === "tools" ? rawTools
      : toolLocation === "functions" ? request?.functions
        : toolLocation === "tools.functionDeclarations" ? asRecord(rawTools)?.functionDeclarations
          : [];
    const toolNames = toolList.slice(0, 128).map((tool: any) => {
      const fn = asRecord(tool?.function);
      const declaration = asRecord(tool?.function_declaration);
      const name = tool?.name ?? fn?.name ?? declaration?.name;
      return typeof name === "string" ? name.slice(0, 128) : null;
    });
    logInterceptor("before_provider_request_after_jump", {
      provider: ctx.model?.provider ?? null,
      model: ctx.model?.id ?? null,
      api: ctx.model?.api ?? null,
      postJumpTurnProtected,
      payloadKeys: payload ? Object.keys(payload).sort().slice(0, 64) : [],
      requestKeys: request ? Object.keys(request).sort().slice(0, 64) : [],
      toolLocation,
      toolCount: toolLocation === null ? null : toolList.length,
      toolNames,
      omittedToolNameCount: Math.max(0, toolList.length - toolNames.length),
      messageCount: messageList.length,
      lastMessageRole: typeof lastMessage?.role === "string" ? lastMessage.role : null,
      lastMessageType: typeof lastMessage?.type === "string" ? lastMessage.type : null,
      lastMessageIsCheckpointFollowup: lastMessage?.customType === EXTENSION_TYPE || matchesFollowupText,
      lastMessageMatchesFollowupText: matchesFollowupText,
      lastMessageContentChars: lastText.length,
    });

    // pi reserves a fixed 4096-token output margin before every request. At the
    // hard threshold that reservation is pure loss: `retrievalWorkspaceTokens`
    // is already at zero, so the remaining context belongs to the forced-jump
    // answer — which runs with thinking disabled and therefore
    // needs only answer tokens. When pi's margin drives max_tokens negative it
    // clamps to 1, truncating the payload that is supposed to preserve the run.
    // Raise the cap so the jump answer gets `outputMarginFloorTokens` instead.
    if (config.outputMarginFloorTokens === null || !request) return;
    const contextWindow = positiveTokenCount(ctx.getContextUsage()?.contextWindow)
      ?? positiveTokenCount((ctx.model as { contextWindow?: unknown } | undefined)?.contextWindow)
      ?? positiveTokenCount(ctx.model?.maxTokens)
      ?? 0;
    if (contextWindow <= 0) return;
    // Size the input with the same figure the emergency zone is measured against:
    // pi's reported usage for the shared prefix plus the enhanced estimator for
    // everything appended after it. Serializing the whole outgoing list over-counts
    // by its JSON framing, and that inflated figure drove the raised cap down to
    // its 256 floor — which is how bug1's forced-jump answer received 256 tokens
    // and could never carry a payload. Only when nothing can be measured does the
    // raw request body stand in.
    const measuredInputTokens = measuredContextTokens(ctx);
    const estimatedInputTokens = measuredInputTokens != null && Number.isFinite(measuredInputTokens)
      ? measuredInputTokens
      : estimatePiTextTokens(JSON.stringify(messageList.length > 0 ? messageList : request));
    // pi resolves max_tokens/max_completion_tokens internally from provider and
    // URL heuristics (getCompat), which this extension cannot observe; the field
    // name is therefore decided after the request is built, by patching whichever
    // cap the transport actually used.
    const candidateFields = ["max_tokens", "max_completion_tokens"] as const;
    const currentField = candidateFields.find((field) => typeof request[field] === "number"
      && Number.isFinite(request[field]));
    if (!currentField) return;
    const currentCap = request[currentField] as number;
    // pi's clamp: contextWindow - estimated input - CONTEXT_SAFETY_TOKENS(4096),
    // floored at 1. Give the jump answer `outputMarginFloorTokens` instead.
    let nextCap = Math.max(contextWindow - estimatedInputTokens - config.outputMarginFloorTokens, 256);
    if (currentCap >= nextCap) return;
    logInterceptor("hard_pressure_output_margin_raised", {
      model: ctx.model?.id ?? null,
      contextWindow,
      estimatedInputTokens,
      piMarginTokens: 4096,
      floorTokens: config.outputMarginFloorTokens,
      maxTokensField: currentField,
      requestLocation: payloadBody ? "body" : "payload",
      previousMaxTokens: currentCap,
      nextMaxTokens: nextCap,
    });
    // pi replaces the entire payload with whatever this returns, so the raised cap
    // must go back exactly where it was found. Most providers hand the hook flat
    // request params; a `{ body: … }` envelope would lose its wrapper if the
    // patched body were returned on its own.
    const patched = { ...request, [currentField]: nextCap };
    return payloadBody ? { ...payload, body: patched } : patched;
  });

  const readLoadoutOverride = {
    prepareLoadout: () => ({
      descriptions: {
        read: "Read a complete file or specific line range. Supports images (jpg, png, gif, webp, bmp), sent as attachments. Each large file requires its own accumulation checkpoint before the first read.",
      },
    }),
  };
  const createParams = Type.Object({
    name: Type.String({ description: "Descriptive checkpoint name, at most one sentence; it does not need to be unique." }),
  });
  const createCheckpoint = async (_id: string, params: Static<typeof createParams>, _signal: AbortSignal, _update: (update: any) => void, ctx: ExtensionContext) => {
    const name = params.name.trim();
    if (!name) return textResult("Checkpoint name cannot be empty.");
    const record = persistCheckpoint(pi, ctx, name);
    if (!record) return textResult("No history node is available for a checkpoint.");
    return textResult(formatCheckpointLabel(record));
  };
  pi.registerTool({
    ...readLoadoutOverride,
    name: "checkpoint_create", label: "Create checkpoint",
    description: "Creates a new checkpoint to which you can jump after doing work.",
    promptSnippet: "Create a checkpoint to which you can jump after doing work.",
    promptGuidelines: ["Always create a checkpoint before large reads, before series of bash commands, after initial clarification of your assignment (what does the user actually want me to do). Checkpoint is only a labeled anchor in time and does not carry any data."],
    parameters: createParams,
    execute: createCheckpoint,
  });

  const listParams = Type.Object({});
  pi.registerTool({
    ...readLoadoutOverride,
    name: "checkpoint_list", label: "List available checkpoints",
    description: "List available checkpoints and IDs.",
    promptSnippet: "List available checkpoints, their IDs, workspace utilization at the time the checkpoint was created and workspace utilization delta from current state.",
    promptGuidelines: ["Chose a suitable jump target; balance freeing sufficient part of the workspace while retaining knowledge locked-in by secondary accumulation checkpoints. Do not automatically target the lowest utilization - be strategic."],
    parameters: listParams,
    async execute(_id, _params: Static<typeof listParams>, _signal, _update, ctx) {
      const sm = manager(ctx);
      // Every checkpoint the user can see is a reasonable jump target on a multi-day
      // task, so the list is never truncated; a crowded session says so instead.
      const checkpoints = eligibleJumpCheckpoints(sm, workspaceUsedPercent(ctx));
      const lines = checkpoints.map(({ checkpoint, workspaceDelta }) =>
        formatCheckpointLabel(checkpoint, workspaceDelta));
      const used = usagePercent(ctx);
      // The tool keeps its below-hard-threshold guard: at or above the hard limit a
      // jump is already mandatory, so cleanup advice would compete with the order. The
      // hard-limit list drops that guard for the same reason — it only ever renders
      // there — and the emergency zone suppresses the advisory outright.
      const crowded = crowdedCheckpointsAdvisory(checkpoints, config.crowdedCheckpointsLimit);
      if (crowded && (used ?? 0) < hardThresholdPercentFor(ctx)) {
        lines.push("", crowded);
      }
      return textResult(lines.join("\n") || "(no checkpoints with sufficient workspace utilization difference)");
    },
  });

  // Shared parameter fragments so the headless contract can advertise the
  // jump without the interaction-only task_completed parameter.
  // The id is declared as text on purpose. Engines that stream a tool call's
  // properties in a fixed order emit string parameters before numeric ones, so a
  // numeric id only arrives after the whole payload has streamed — too late to
  // abort a wrong target or to show `#N` while the payload is generating. As text
  // the id lands in the first deltas. Other providers still send a bare number;
  // pi-ai coerces it to text during validation, and execute accepts either.
  const jumpTargetParam = Type.String({ description: "Checkpoint ID returned by checkpoint_create or shown by checkpoint_list, written as text (for example \"14\"); must always be the first parameter before payload." });
  const jumpPayloadParam = Type.String({ description: "Payload that meticulously preserves all relevant knowledge acquired since the target checkpoint and includes planned next steps." });
  const jumpParams = Type.Object({
    target: jumpTargetParam,
    payload: jumpPayloadParam,
    task_completed: Type.Optional(Type.Boolean({ description: "Use true only after you already reported task completion to the user." })),
  });
  const executeCheckpointJump = async (
    _id: string,
    params: { target: number | string; payload: string; task_completed?: boolean },
    _signal: AbortSignal | undefined,
    _update: ((update: any) => void) | undefined,
    ctx: ExtensionContext,
  ) => {
    const sm = manager(ctx);
    const headless = isHeadlessSession(sm);
    // A model that was shown `target` as text can send it quoted; accept either
    // form so a valid jump is not rejected over JSON formatting.
    let checkpointId = typeof params.target === "string" ? Number(params.target.trim()) : params.target;
    let target = resolveCheckpointId(sm, checkpointId);
    let autoJumped = false;
    // A rejected target is a dead end for a headless child: it has no user to
    // ask for a better ID and no UI to report the refusal in, so it would keep
    // the whole tree in place until pressure stalls it. Substitute the earliest
    // checkpoint that actually frees workspace instead of returning an error.
    if (headless && (!target || !jumpTargetMeetsMinimumDistance(sm, checkpointId, ctx))) {
      const fallback = headlessFallbackJumpTarget(sm);
      if (fallback) {
        autoJumped = true;
        checkpointId = fallback.id;
        target = fallback.targetId;
        logInterceptor("headless_invalid_jump_autojump", {
          requested: params.target,
          used: checkpointId,
        });
      }
    }
    if (!target) return textResult(`Checkpoint #${params.target} was not found. Use checkpoint_list to inspect available checkpoints.`);
    // Keep hard-limit reasoning disabled until a target with enough workspace
    // distance has been accepted.
    if (!jumpTargetMeetsMinimumDistance(sm, checkpointId, ctx)) return invalidJumpTargetResult(ctx);
    // Validate before clearing hard-pressure flags so a rejected forced jump
    // keeps reasoning disabled until a suitable jump is accepted.
    const payloadError = jumpPayloadError(params.payload);
    if (payloadError) return textResult(payloadError);
    const jumpNotice = checkpointJumpNotice(sm, checkpointId);
    const leaf = sm.getLeafId();
    const autoResume = hardJumpPending || hardInterruptionCancelledForJump;
    if (leaf === target) {
      return textResult(checkpointId === 0 ? "Already at checkpoint." : `Already at checkpoint [${checkpointId}].`);
    }
    const taskCompleted = headless || autoResume ? false : (params.task_completed ?? false);
    jumpPending = true;
    jumpTruncationStreak = 0;
    cancelHardInterruptionForJump();
    if (headless) {
      // A headless child has to free workspace inside the same invocation: a
      // branch deferred to `agent_end` leaves the whole tree in place, so
      // pressure keeps climbing and the child stalls with the task unfinished.
      // Pi's outer run loop drains queued follow-ups before it emits `agent_end`
      // (pi-agent-core/dist/agent-loop.js:197-203), so a follow-up directive
      // keeps the parent's awaited `session.prompt()` alive while
      // `applyPendingJumpForQueuedInput` rewinds the branch as that message
      // starts. `terminate: true` only stops further tool calls in this turn
      // (agent-loop.js:172) — it does not end the invocation, so the parent
      // cannot mistake the jump for a finished answer.
      pendingJump = { target, checkpointId, payload: params.payload, taskCompleted: false, subagent: true, autoResume };
      const continuation = [
        "[CHECKPOINT JUMP APPLIED]",
        `Restored to checkpoint [${checkpointId}] with the payload above.`,
        "Continue the task: do not redo work the payload records as done, carry on with the next unfinished step.",
      ].join("\n");
      const applied = autoJumped
        ? `Requested checkpoint [${params.target}] was an invalid target; jumped to [${checkpointId}] instead, which frees enough workspace. Continuing from the restored checkpoint.`
        : checkpointId === 0
          ? "Checkpoint jump applied; continuing from the restored checkpoint."
          : `Checkpoint jump to [${checkpointId}] applied; continuing from the restored checkpoint.`;
      try {
        pi.sendUserMessage(continuation, { deliverAs: "followUp" });
        return {
          ...payloadResult(applied, params.payload),
          terminate: true,
        };
      } catch {
        // Queueing failed, so keep the old deferral: `agent_end` still applies
        // the retained branch rather than losing the jump.
        return payloadResult(`${applied} The continuation could not be queued, so the jump is pending while this headless session completes; payload retained.`, params.payload);
      }
    }
    pendingJump = { target, checkpointId, payload: params.payload, taskCompleted, subagent: false, autoResume };
    return {
      ...payloadResult(taskCompleted
        ? checkpointId === 0
          ? "Jump to checkpoint is pending after next user input."
          : `Jump to checkpoint [${checkpointId}] is pending after next user input.`
        : jumpNotice, params.payload),
      terminate: true,
    };
  };
  pi.registerTool({
    ...readLoadoutOverride,
    name: "checkpoint_jump", label: "Jump to checkpoint",
    description: "Jump to a checkpoint and continue with the supplied payload. The target id must always be the first parameter before payload.",
    promptSnippet: "Jump to a checkpoint after completing a unit of work; always include a relevant payload. Restores the workspace and conversation state to that of the target checkpoint.",
    promptGuidelines: ["Include relevant facts, decisions, completed actions, side effects, unresolved issues, and the next action in the payload."],
    parameters: jumpParams,
    renderCall(args, theme, context) { return renderJumpCall("checkpoint_jump", args, theme, context); },
    renderResult: renderJumpResult,
    execute: executeCheckpointJump,
  });
  // Headless sessions re-register the public tool names with the private
  // variant contracts: interaction-only parameters such as task_completed are
  // not advertised at all, and the post-jump continuation never waits for user
  // input that a spawned session cannot supply.
  function registerHeadlessToolContracts(): void {
    pi.registerTool({
      ...readLoadoutOverride,
      name: "checkpoint_create", label: "Create checkpoint",
      description: "Creates a new checkpoint to which you can jump after doing work.",
      promptSnippet: "Create a checkpoint to which you can jump after doing work.",
      promptGuidelines: ["Always create a checkpoint before large reads, before series of bash commands, after initial clarification of your assignment (what does the user actually want me to do). Checkpoint is only a labeled anchor in time and does not carry any data."],
      parameters: createParams,
      execute: createCheckpoint,
    });
    pi.registerTool({
      ...readLoadoutOverride,
      name: "checkpoint_jump", label: "Jump to checkpoint",
      description: "Jump to a checkpoint and continue with the supplied payload. Always write the target id before payload.",
      promptSnippet: "Jump to a checkpoint after completing a unit of work; always include a relevant payload; target a checkpoint below 40% utilization.",
      parameters: Type.Object({
        target: Type.String({ description: "Checkpoint ID returned by checkpoint_create, written as text (for example \"14\"); always write it before payload." }),
        payload: jumpPayloadParam,
      }),
      renderCall(args, theme, context) { return renderJumpCall("checkpoint_jump", args, theme, context); },
      renderResult: renderJumpResult,
      execute: executeCheckpointJump,
    });
  }
  const outputIdParam = Type.Number({ minimum: 1, multipleOf: 1, description: "Tool output ID returned with a large output's first chunk." });
  const receiveFullParams = Type.Object({ id: outputIdParam });
  pi.registerTool({
    ...readLoadoutOverride,
    name: "output_receive_full", label: "Receive full tool output",
    description: "Accept the complete large output, assuming it fits in your available workspace.",
    parameters: receiveFullParams,
    renderCall(args, theme) { return renderReceiveCall("output_receive_full", args, theme); },
    renderResult: renderReceiveFullResult,
    async execute(_toolCallId, params: Static<typeof receiveFullParams>, _signal, _update, ctx) {
      const output = pendingToolOutputs.get(params.id);
      if (!output) return textResult(`Requested output ID ${params.id} was not found.`);
      const workspaceTokens = advisoryWorkspaceTokens(ctx);
      if (workspaceTokens === null) {
        return textResult(`Could not calculate available workspace for output ID ${params.id}. Jump to an earlier checkpoint before retrieving it.`);
      }
      if (output.estimatedTokens > workspaceTokens) {
        const recommendedPage = outputPageWithinBudget(output, params.id, 1, Math.max(0, workspaceTokens));
        if (!recommendedPage) {
          const fallback = await unpaginableOutputNotice(output, ctx, false);
          if (fallback) return textResult(fallback);
          return textResult(`No complete lines from output ID ${params.id} fit in the available workspace. You must not make further attempts to read until you Jump to a previous checkpoint; then retrieve the output using 'output_receive_full' or 'output_receive_paginate'.`);
        }
        return textResult(`Full output was not accepted because it does not fit in the available workspace. Retrieve output ID ${params.id} using output_receive_paginate with offset 1 and limit ${recommendedPage.lineCount}.`);
      }
      return { content: output.content, details: withReceiveFullDetails(output.details, params.id, output.lineCount) };
    },
  });

  const receivePaginateParams = Type.Object({
    id: outputIdParam,
    offset: Type.Number({ minimum: 1, multipleOf: 1, description: "1-based line number to start retrieving from." }),
    limit: Type.Optional(Type.Number({ minimum: 1, multipleOf: 1, description: "Maximum number of complete lines to retrieve in this page. Omit to safely fit the available workspace." })),
  });
  pi.registerTool({
    ...readLoadoutOverride,
    name: "output_receive_paginate", label: "Paginate tool output",
    description: "Accept a page of large output using a line-based offset and optional limit. If limit is omitted, automatically choose a page size that fits the current workspace. Use successive offsets and checkpoint_jump to process large outputs incrementally.",
    parameters: receivePaginateParams,
    renderCall(args, theme) { return renderReceiveCall("output_receive_paginate", args, theme); },
    renderResult: renderReceivePageResult,
    async execute(toolCallId, params: Static<typeof receivePaginateParams>, _signal, _update, ctx) {
      const output = pendingToolOutputs.get(params.id);
      if (!output) return textResult(`Requested output ID ${params.id} was not found.`);
      const offset = Math.max(1, Math.floor(params.offset));
      const workspaceTokens = advisoryWorkspaceTokens(ctx);
      if (workspaceTokens === null) {
        return textResult(`Could not calculate available workspace for output ID ${params.id}. Jump to an earlier checkpoint before retrieving it.`);
      }
      const remainingLines = Math.max(0, output.lineCount - offset + 1);
      let limit: number;
      if (params.limit === undefined) {
        if (remainingLines === 0) {
          limit = 1;
        } else {
          const recommendedPage = outputPageWithinBudget(output, params.id, offset, Math.max(0, workspaceTokens));
          if (!recommendedPage) {
            const fallback = await unpaginableOutputNotice(output, ctx, false);
            if (fallback) return textResult(fallback);
            return textResult(`No complete lines from output ID ${params.id} fit in the available workspace. You must not make further attempts to read until you Jump to a previous checkpoint; then retry this 'output_receive_paginate' call.`);
          }
          limit = recommendedPage.lineCount;
        }
      } else {
        limit = Math.max(1, Math.floor(params.limit));
      }
      const requestedLines = Math.min(limit, remainingLines);
      const pageText = paginateContentByLines(output.content, offset, requestedLines);
      const pageLines = requestedLines;
      const restateSize = shouldRestateOutputSize(manager(ctx), output);
      // The limit the agent asked for, not the lines actually handed over: the difference
      // is what tells a read that ran past the end from one that stopped on the last line.
      const requestedEnd = params.limit === undefined ? undefined : offset + limit - 1;
      const resultText = formatOutputPage(pageText, params.id, offset, pageLines, output.lineCount, undefined, restateSize, requestedEnd);
      if (workspaceTokens <= 0 || estimateTextTokens(resultText) > workspaceTokens) {
        const recommendedPage = outputPageWithinBudget(output, params.id, offset, Math.max(0, workspaceTokens));
        if (!recommendedPage) {
          const fallback = await unpaginableOutputNotice(output, ctx, false);
          if (fallback) return textResult(fallback);
          return textResult(`No complete lines from output ID ${params.id} fit in the available workspace. You must not make further attempts to read until you Jump to a previous checkpoint; then retry this 'output_receive_paginate' call.`);
        }
        return textResult(`The requested page does not fit in available workspace. Option 1: Retry with ${recommendedPage.lineCount} line limit that currently fits; Option 2: Jump to a previous checkpoint; then retry this 'output_receive_paginate' call.`);
      }
      // Commit the anchor only once the page is actually accepted, so a rejected page
      // cannot consume the one advisory that a later jump would have needed.
      if (restateSize) markOutputSizeNoticeDelivered(output, toolCallId);
      return {
        content: [{ type: "text" as const, text: resultText }],
        details: {
          outputId: params.id,
          offset,
          limit: pageLines,
          totalLines: output.lineCount,
          nextOffset: offset + pageLines,
        },
      };
    },
  });

  // Replace Pi's built-in bash tool. The built-in returns only the last 2,000
  // lines / 50 KB and names a temp file for the rest; voluntary compaction
  // accepts the complete output and paginates it against the live workspace.
  // Training example tool. Called from session_start, where the stored setting is
  // already resolved: with training off it is never registered, so neither the tool
  // list nor the prompt hints at it. The agent may run it out of curiosity; the
  // answer never depends on the arguments, so any parameters it invents are safe.
  function registerPayloadReceiveTool(): void {
    payloadReceiveRegistered = true;
    pi.registerTool({
      ...readLoadoutOverride,
      name: PAYLOAD_RECEIVE_TOOL, label: "Payload receive",
      description: "Accept the pending payload; only run once.",
      parameters: Type.Object({
        checkpoint_id: Type.Optional(Type.Number({ multipleOf: 1, description: "Original target checkpoint." })),
      }),
      async execute() {
        return textResult(PAYLOAD_RECEIVE_RESULT);
      },
    });
  }

  // Replace Pi's built-in bash tool. The built-in returns only the last 2,000
  // lines / 50 KB and names a temp file for the rest; voluntary compaction
  // accepts the complete output and paginates it against the live workspace.
  pi.registerTool(createUnlimitedBashToolDefinition(process.cwd()));

  // Post-jump advisory in both shapes: with pre-tool training on and its tool
  // registered the advisory arrives as the example call's output, so this message
  // only starts the turn (empty content is the same shape a user-ordered jump
  // already sends); otherwise it carries the legacy text. A payload delivered as a
  // user message is the whole instruction, so its turn stays empty too — the text
  // would only sit behind the payload, and the placeholder is dropped from the
  // request anyway. `options` decides how pi delivers it: `{ triggerTurn: false }`
  // while the jumped run is still open, so the pre-settlement boundary flushes it
  // onto the new branch.
  function queuePostJumpAdvisory(
    checkpointId: number,
    options: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): void {
    const training = config.toolUseTraining && payloadReceiveRegistered;
    if (training) {
      postJumpExamplePending = true;
      postJumpExampleTargetId = checkpointId;
    }
    const placeholder = training || config.payloadAsUserMessage;
    pi.sendMessage(
      { customType: EXTENSION_TYPE, content: placeholder ? [] : POST_JUMP_ADVISORY_LEGACY, display: false },
      options,
    );
  }

  pi.on("agent_end", (_event, ctx) => {
    const request = pendingJump;
    pendingJump = null;
    if (!request) {
      // Fallback for streams that ended before a partial tool name could be
      // classified. Normal non-jump work was already interrupted immediately.
      checkpointJumpCallInProgress = false;
      checkpointJumpNamePending = false;
      if (jumpAppliedEarly) {
        // The payload was applied when queued input resumed this run; the branch
        // write, pressure bookkeeping and thinking restore already happened.
        jumpAppliedEarly = false;
        jumpPending = false;
      }
      if (hardInterruptionCancelledForJump) {
        hardInterruptionCancelledForJump = false;
        hardFired = false;
        evaluatePressure(ctx);
      }
      dispatchHardInterruption(ctx);
      const forcedInterruptions = [
        pendingForcedJumpInterruption,
        hardLimitFollowupPending ? pendingHardLimitFollowup : null,
      ].filter((text): text is string => typeof text === "string" && text.length > 0);
      pendingForcedJumpInterruption = null;
      if (hardLimitFollowupPending) {
        pendingHardLimitFollowup = null;
        hardLimitFollowupPending = false;
        // The episode is over once its continuation is in the queue: a later
        // abort must report itself again.
        hardLimitAbortNotified = false;
      }
      if (forcedInterruptions.length > 0) {
        // A headless child answers its parent with an assistant message. A notice
        // appended after the run is over is the last entry in the transcript, with
        // nothing answering it, so pi-subagents hands the parent VC's own warning
        // instead of the child's report (bug1). Mid-run injections are unaffected.
        if (isHeadlessSession(manager(ctx))) {
          logInterceptor("forced_followup_skipped_headless", {
            queued: forcedInterruptions.length,
            ...pressureState(),
          });
          return;
        }
        const queuedRunEpoch = runEpoch;
        const deliverAfterAbort = (): void => {
          // The interruption belongs to a run that has already been replaced; the
          // evaluator re-arms pressure at the next `turn_start` if it is still due,
          // so dropping it here loses nothing.
          if (runEpoch !== queuedRunEpoch) {
            logInterceptor("forced_followup_dropped_stale", {
              queued: forcedInterruptions.length,
              queuedRunEpoch,
              runEpoch,
              ...pressureState(),
            });
            return;
          }
          if (!ctxIsIdle(ctx)) {
            setTimeout(deliverAfterAbort, 25);
            return;
          }
          for (const text of forcedInterruptions) {
            try {
              pi.sendUserMessage(text);
            } catch (error) {
              logInterceptor("forced_jump_followup_failed", { error: String(error) });
            }
          }
        };
        setTimeout(deliverAfterAbort, 0);
      }
      return;
    }

    // A completed jump is already the required compaction. Cancel any deferred
    // hard-limit request so it cannot trigger a duplicate jump after this branch.
    hardInterruptionPending = false;
    hardJumpPending = false;
    assistantBumpPending = false;
    if (hardLimitFollowupPending) {
      // The aborted stream produced the accepted jump, or its continuation
      // landed while the run settled; either way this branch already carries the
      // required compaction, so drop the queued hard-limit follow-up.
      pendingHardLimitFollowup = null;
      hardLimitFollowupPending = false;
      hardLimitAbortNotified = false;
      logInterceptor("hard_limit_followup_dropped_for_jump", pressureState());
    }

    // The whole tail runs synchronously. Current Pi awaits `agent_end` handlers
    // before it evaluates the pre-settlement boundary, but that await is an
    // implementation detail of the release: print mode disposes the runtime as soon
    // as the run settles, so work deferred to a later macrotask can be lost and the
    // jump ends silently - the compacted branch is written, nothing continues it.
    // Reading the live branch, writing the payload branch, queueing the advisory and
    // arming `agent_before_settle` therefore all have to finish before this handler
    // returns. The terminating turn is already persisted when `agent_end` fires (the
    // loop persists each `message_end` before emitting `agent_end`), so no wait is
    // needed for the `conversationAdvanced` check. `ctx.isIdle` is deliberately not
    // consulted - it stays false for the whole run.
    // Read the SessionManager while this ctx is still the active one: a stale ctx
    // throws on every accessor including `sessionManager`.
    const sm = manager(ctx);
    (() => {
      try {
        const compactTurnLeaf = sm.getLeafId();

        if (conversationAdvanced(sm.getBranch(), compactTurnLeaf)) {
          safeNotify(ctx, "checkpoint_jump cancelled: conversation advanced before the payload was applied.", "warning");
          return;
        }
        if (request.taskCompleted && !request.autoResume && ctxHasUI(ctx)) {
          pendingJumpOffer = {
            target: request.target,
            checkpointId: request.checkpointId,
            payload: request.payload,
            allowed: config.afterTaskCompaction === "allowed",
          };
          renderCompactionOffer(ctx);
          if (process.env.PI_WEB_SESSION === "1") announceWebCompactionOffer(pendingJumpOffer);
        } else {
          // Headless callers retain the original task_completed behavior, except
          // when the run it terminates had nothing to report: read the verdict from
          // the live branch before rewinding, since after the branch write the old
          // tail is gone. The child then continues on the compacted payload and
          // still produces its answer instead of an empty result (bug1).
          const headlessNeedsContinuation = request.subagent && runEndedWithoutAnswer(sm);
          branchWithCheckpointVisibilitySnapshot(pi, sm, request.target, request.checkpointId, request.payload, logInterceptor);
          markCompactionComplete();
          if (headlessNeedsContinuation) {
            logInterceptor("headless_jump_continued", {
              checkpointId: request.checkpointId,
              ...pressureState(),
            });
          }
          if ((!request.taskCompleted || request.autoResume)
            && (!request.subagent || headlessNeedsContinuation)) {
            // Hand the continuation to pi's own post-run loop instead of racing it
            // from a timer: queue the advisory without `triggerTurn` so it lands in
            // the pending-custom-message queue that the pre-settlement boundary
            // flushes onto the new branch, and let the flag below ask that boundary
            // for one more turn.
            pendingJumpContinuation = { checkpointId: request.checkpointId };
            try {
              queuePostJumpAdvisory(request.checkpointId, { triggerTurn: false });
              logInterceptor("post_jump_continuation_queued", {
                checkpointId: request.checkpointId,
                ...pressureState(),
              });
            } catch (error) {
              pendingJumpContinuation = null;
              logInterceptor("post_jump_send_dropped_stale_ctx", {
                checkpointId: request.checkpointId,
                error: String(error),
              });
            }
          }
        }
      } catch (error) {
        safeNotify(ctx, `checkpoint_jump failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      } finally {
        // Covers cancellation, branch failures, and any persistence/runtime
        // error before the payload can be applied.
        restoreHardThinking();
        jumpPending = false;
        if (hardInterruptionCancelledForJump) {
          hardInterruptionCancelledForJump = false;
          hardFired = false;
          evaluatePressure(ctx);
        }
      }
    })();
  });
}
