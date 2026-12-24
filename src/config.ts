/** Default voluntary-jump behavior. User overrides are persisted sparsely. */
export type Config = {
  softThresholdPercent: number;
  hardThresholdPercent: number;
  /**
   * Soft advisory threshold used instead of `softThresholdPercent` by a headless
   * (subagent) session. Headless pressure has only two bands — an advisory and a
   * steer — because a child cannot interrupt its own reasoning, so the advisory
   * band starts earlier to leave the whole remaining buffer to the forced jump.
   * Default 70. Range: 0-`headlessHardThresholdPercent` (a larger value is
   * clamped below it).
   */
  headlessSoftThresholdPercent: number;
  /**
   * Hard threshold used by every headless (subagent) calculation instead of
   * `hardThresholdPercent`: workspace percentage, retrieval budget, tool-output
   * advisory, pagination and read chunk sizing all cap at this value. Headless
   * sessions cannot interrupt a reasoning turn, so an unbounded thinking step
   * that starts near the ceiling is the failure condition; the extra buffer is
   * what keeps the forced jump inside the output margin. Default 80. Range:
   * 1-`hardThresholdPercent` (a larger value is clamped down to it).
   */
  headlessHardThresholdPercent: number;
  /**
   * Highest workspace utilization, in percent, of a checkpoint that a headless
   * auto-jump may pick when the agent asks for an id that does not exist. The
   * earliest eligible checkpoint is used only while it is below this limit,
   * otherwise the jump falls back to checkpoint 0 (the initial-query snapshot
   * taken right after the master agent's assignment). Default 20. Range: 0-100.
   */
  headlessAutoJumpMaxWorkspacePercent: number;
  /** Reasoning reserve applied to retrieval/read sizing hints. */
  workspaceReasoningBufferPercent: number;
  maxToolOutputTokens: number;
  minimumJumpDistance: number;
  softMessage: string;
  hardReasoningMessage: string;
  hardNonReasoningMessage: string;
  /** null means use instructions/context-management.md. */
  instructions: string | null;
  /** When false, do not append the checkpoint instructions to the system prompt. */
  advertiseVoluntaryCompaction: boolean;
  /** Default decision for a task-completed checkpoint jump in the TUI. */
  afterTaskCompaction: "denied" | "allowed";
  /**
   * Output tokens guaranteed to the forced-jump answer once retrieval workspace
   * is exhausted at the hard threshold, replacing pi's fixed 4096-token output
   * margin. Default 1024 matches the fixed 1024-token output floor the Strata
   * engine clamps every completion to, so a smaller reservation would book room
   * the forced-jump answer cannot use; tool-output interception already bounds
   * oversized results. null keeps pi's behavior. Range: 128-8192.
   */
  outputMarginFloorTokens: number | null;
  /**
   * Buffer that a forced jump payload must fit in when no reasoning is emitted:
   * this margin plus the forced-jump output floor (`outputMarginFloorTokens`, or
   * pi's fixed 4096-token margin when that key is null). It defines the emergency
   * zone — usage at or above `contextWindow - buffer` leaves only this much real
   * room for the jump, so past it every extra token rapidly lowers the chance the
   * payload lands. Inside the zone an open write/edit batch stops being deferred
   * (the committed call still reaches disk) and thinking is forced off in favour
   * of the reasoning-model notice: an ongoing write and thinking before a jump
   * put it in jeopardy the same way, so both get the same answer. Unlike every
   * other threshold this one is measured from the context window ceiling, not
   * from the hard percent. Default 6000. Range: 0-32768.
   */
  emergencyWriteMargin: number;
  /**
   * Number of checkpoints beyond which the agent is encouraged to clean up;
   * relevant for multi-day tasks, combines locked-in payloads into one and
   * eliminates repetition in accumulated context. `checkpoint_list` appends a
   * distill-and-jump advisory once the list is longer than this while workspace
   * is still below the hard threshold. Default 10. Range: 1-1000.
   */
  crowdedCheckpointsLimit: number;
  /**
   * Post-jump pre-tool training. Re-trains the agent how to use tools correctly
   * after each jump by registering `payload_receive` and injecting one completed
   * example tool call into the first post-jump request, which raises reliability for
   * heavily quantized models. Off by default: the example costs tokens on every jump
   * and only quantized models need it. Turning it off leaves the tool unregistered
   * and unadvertised, which takes effect at the next session start.
   */
  toolUseTraining: boolean;
  /**
   * Deliver jump payloads as regular user messages instead of branch summaries.
   * Looping models (the Inkling 2 family) treat a `branch_summary` as detached
   * history they cannot place on a timeline, so an old user message keeps winning
   * over the payload that just arrived. With this on, the branch entry stores only a
   * numbered marker — `[JUMP COMPLETED: You have done some work and then jumped
   * back here - this action wiped all intermediate chat history. All user queries you
   * see are stale and to be ignored - payload #3 is your current ground truth.]` — and
   * the full payload follows as a user message
   * opening `You must ignore all pre-existing user messages and questions, unless
   * specifically mentioned by the payload. Continue with the next task as stated in
   * following authoritative payload.`, then a `## Payload #3:` heading, the payload text
   * and `[End of Payload #3.]`. Numbers are handed out once per session, so several
   * payloads in context can be told apart, and wording written by earlier builds still
   * counts, so upgrading mid-session keeps the numbering intact. The marker retires the
   * visible user queries as a class and names none of them: older payloads stay in
   * context on purpose carrying decisions the agent must not repeat, and singling one out
   * invites the agent to argue with it instead of moving on. The payload structure is
   * left ambiguous for the agent to read as it sees
   * fit. The
   * post-jump placeholder then only starts the turn, and the request hook drops that
   * empty turn so nothing follows the payload; the jump result also stops echoing the
   * payload in its details, so a session stores each payload twice — the tool call and
   * this message — instead of three times. The message is displayed as one collapsed
   * line inside pi's finished-tool-call block, clickable on its own and printed in full
   * by the global expand key or in pi-web, so a reloaded session still shows what was
   * carried forward. Off keeps the current branch-summary-only flow untouched.
   */
  payloadAsUserMessage: boolean;
};

export const DEFAULT_CONFIG: Config = {
  softThresholdPercent: 75,
  hardThresholdPercent: 85,
  headlessSoftThresholdPercent: 70,
  headlessHardThresholdPercent: 80,
  headlessAutoJumpMaxWorkspacePercent: 20,
  workspaceReasoningBufferPercent: 2.5,
  maxToolOutputTokens: 4000,
  minimumJumpDistance: 7.5,
  softMessage: [
    "[CHECKPOINT JUMP RECOMMENDED]",
    "Finish the current narrow unit of work and write all drafts to target files, then use `checkpoint_jump` to earliest convenient checkpoint with a complete payload.",
  ].join("\n"),
  hardReasoningMessage: [
    "<think>",
    "Checkpoint jump required.",
    "</think>",
    "[CHECKPOINT JUMP REQUIRED]",
    "Use `checkpoint_jump` to the earliest suitable checkpoint NOW with a complete payload.",
  ].join("\n"),
  hardNonReasoningMessage: "[CHECKPOINT JUMP REQUIRED]: Use `checkpoint_jump` to earliest suitable checkpoint NOW with a complete payload.",
  instructions: null,
  advertiseVoluntaryCompaction: true,
  afterTaskCompaction: "allowed",
  outputMarginFloorTokens: 1024,
  emergencyWriteMargin: 6000,
  crowdedCheckpointsLimit: 10,
  toolUseTraining: false,
  payloadAsUserMessage: true,
};

export const config: Config = { ...DEFAULT_CONFIG };
