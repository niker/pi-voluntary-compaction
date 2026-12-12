/**
 * Removes Pi's built-in output limit from the `codemode` tool result.
 *
 * Pi runs each codemode script under a fixed token budget (10,000 tokens by
 * default, only changeable with a per-script `// @options:` line). When the
 * script's combined text exceeds it, Pi keeps the head and tail, writes the
 * complete text to `/tmp/pi-codemode-*.txt`, and appends a
 * `[Full output: <path> (read with offset/limit)]` footer. Voluntary
 * compaction then intercepts that already-truncated blob and paginates it, so
 * the agent is told "paginated, N lines" about content that was already
 * destroyed - a lossy double wrap.
 *
 * Unlike `bash`, codemode's tool definition is not exported from the package
 * root, so it cannot be replaced the way `unlimited-bash.ts` replaces the
 * shell tool. The result is repaired in the `tool_result` hook instead: when
 * Pi reports a spill (`details.fullOutputPath`), the complete text is reopened
 * from that file and substituted for the truncated block before the generic
 * interception measures and paginates it.
 */

import { readFile, stat } from "node:fs/promises";
import { formatSize } from "@earendil-works/pi-coding-agent";

/**
 * Safety cap for reopening the spill file. Output above it cannot be paginated,
 * so the truncated block becomes a notice naming the file instead of leaving
 * Pi's head/tail in place.
 */
const MAX_FULL_OUTPUT_BYTES = 64 * 1024 * 1024;

/** First line of the block Pi substitutes for truncated text items. */
const TRUNCATION_PREFIX = "Warning: truncated output (original token count:";

type ContentPart = { type: string; text?: string };

// `any[]` matches the content shape other tool_result rewrites hand back; the
// harness types differ between releases and reject a narrower structural type.
export type ExpandedCodemodeResult = { content: any[]; details: any };

/** The spill file: its size always, its text only when under the cap. */
type Spill = { path: string; size: number; text: string | null };

/** Read the complete script output from Pi's spill file, or null when unavailable. */
async function readSpill(path: string, signal?: AbortSignal): Promise<Spill | null> {
  let size: number;
  try {
    const info = await stat(path);
    if (!info.isFile()) return null;
    size = info.size;
  } catch {
    // Unreadable or vanished: keep Pi's own result rather than lose it.
    return null;
  }
  // Over the cap the file stays exactly as Pi wrote it - it is the only
  // complete copy, and the notice below points at it.
  if (size > MAX_FULL_OUTPUT_BYTES) return { path, size, text: null };
  try {
    return { path, size, text: await readFile(path, signal ? { encoding: "utf8", signal } : "utf8") };
  } catch {
    // Unreadable, vanished or aborted: keep Pi's own result rather than lose it.
    return null;
  }
}

/**
 * What replaces the truncated block when the output is too big to reopen and
 * paginate: path and size, no body. Pi's kept head/tail would otherwise read as
 * the whole script output.
 */
function tooLargeNotice(spill: Spill): string {
  return `Output was too large for pagination (${formatSize(spill.size)}), you can read it in chunks at '${spill.path}'.`;
}

/** Whether a text part is the truncated block Pi wrote in place of the full output. */
function isTruncatedBlock(part: ContentPart): boolean {
  return part.type === "text" && typeof part.text === "string" && part.text.startsWith(TRUNCATION_PREFIX);
}

/**
 * Replace Pi's truncated codemode block with the complete output, or return
 * null when the result carries no spill to reopen. The header ("Script
 * completed", wall time) and any image parts are left untouched: Pi spills the
 * combined text only, so the file is exactly what the truncated block replaced.
 */
export async function expandCodemodeToolResult(
  content: unknown,
  details: unknown,
  signal?: AbortSignal,
): Promise<ExpandedCodemodeResult | null> {
  const path = (details as any)?.fullOutputPath;
  if (typeof path !== "string" || !path) return null;
  const parts = Array.isArray(content) ? content as ContentPart[] : null;
  if (!parts) return null;
  const index = parts.findIndex(isTruncatedBlock);
  if (index === -1) return null;

  const spill = await readSpill(path, signal);
  if (!spill) return null;

  // The content is complete now (or replaced by a notice naming the file), so
  // drop the spill marker that makes the TUI report the result as truncated.
  // The path travels on under a VC-private key, which lets the pagination layer
  // reuse that file instead of writing a second copy when it cannot serve a page.
  const stripSpill = (value: unknown): any => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return { vcSpillPath: path };
    const { fullOutputPath: _fullOutputPath, ...remaining } = value as Record<string, unknown>;
    return { ...remaining, vcSpillPath: path };
  };

  if (spill.text === null) {
    const replaced: any[] = parts.map((part, i) =>
      i === index ? { type: "text" as const, text: tooLargeNotice(spill) } : part);
    return { content: replaced, details: stripSpill(details) };
  }

  const fullText = spill.text;
  const expanded: any[] = parts.map((part, i) =>
    i === index ? { type: "text" as const, text: fullText.length ? fullText : "(no output)" } : part);

  return { content: expanded, details: stripSpill(details) };
}
