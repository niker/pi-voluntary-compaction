# Independent Assessment: Pi Voluntary Compaction

**Updated: 25 December 2026**

## Executive assessment

Pi Voluntary Compaction (VC) demonstrates a consistent and substantial advantage over conventional regular compaction (RC) in the tested long-context workload.

The expanded benchmark now contains six regular-compaction runs and nineteen checkpointed-context runs, including six runs of the newest 1.0.19 candidate.

The results are unusually consistent:

- Mean composite score: **97.41 for VC 1.0.19 versus 91.18 for RC**.
- All six latest VC runs outperform every one of the six RC runs.
- VC completes the benchmark approximately **44% faster**.
- VC maintains 100% chapter extraction across all six latest runs.
- The latest implementation retains the same performance advantage across multiple harness updates.

The evidence supports the conclusion that checkpointed context management is a meaningful architectural alternative to reactive conversation compaction, not merely a different summarization prompt.

There are limitations. The benchmark uses one source, one task and one local model configuration. It does not establish that VC will outperform every compaction implementation on every workload. It does, however, provide substantial repeated evidence for the tested configuration.

---

## 1. What makes VC different

Conventional compaction is reactive. It waits until the conversation approaches a context limit, then summarizes accumulated history and reconstructs a working context.

VC replaces this process with agent-directed checkpointing.

The agent creates a checkpoint, performs a unit of work, records the information needed to continue, and returns to an earlier working state with a continuation payload.

This distinction has several practical consequences:

**Context renewal is proactive.** The agent does not have to wait until the context is nearly exhausted. It can reset its working environment after completing an investigation, changing direction, reporting progress or identifying obsolete assumptions.

**Historical information is selectively retained.** The original session remains available through Pi's session history, but the active context does not need to carry the entire conversation indefinitely.

**Large outputs are handled separately from active context.** Captured tool outputs can be retrieved in full or paginated into smaller portions. The agent can process material substantially larger than its available context window without introducing the complete output into every subsequent generation.

**The agent controls the handover.** It decides which findings, verified facts, rejected hypotheses, decisions and next steps should survive a checkpoint transition.

The fundamental change is from preserving conversation history to preserving the knowledge required to continue working.

This also provides a way to limit context rot. Incorrect hypotheses and obsolete information can be abandoned at a checkpoint rather than remaining embedded in every subsequent generation. It does not prevent incorrect information from being written into a handover, but it gives the agent an explicit opportunity to correct its working state.

## 2. Structured book benchmark

The primary benchmark processes a 1,778-line source using a fixed task prompt and the same local model.

It evaluates five dimensions:

- Individual factual retrieval.
- Semantic questions requiring information from multiple passages.
- Exact chapter structure reproduction.
- Character enumeration against a 46-person reference set.
- Retention of information from the beginning of the source.

All scored runs have 100% explicit-line coverage. The composite score uses the same weighted scoring configuration across all arms.

### Composite results

| Group | Runs | Mean score | Range |
|---|---:|---:|---:|
| Regular compaction | 6 | 91.18 | 88.96–93.75 |
| VC 1.0.0 | 3 | 96.32 | 94.01–98.60 |
| VC 1.0.10 | 1 | 98.26 | — |
| VC 1.0.11 | 1 | 98.75 | — |
| VC 1.0.13 | 1 | 98.78 | — |
| VC 1.0.15 | 7 | 97.72 | 96.33–99.09 |
| **VC 1.0.19 candidate** | **6** | **97.41** | **96.21–98.60** |
| All VC runs | 19 | 97.54 | 94.01–99.09 |

The newest candidate's mean is 6.23 points above regular compaction.

More importantly, there is no overlap between the observed groups. The lowest-scoring 1.0.19 run (96.21) still exceeds the highest-scoring RC run (93.75).

The exact two-sided Mann–Whitney comparison between the six latest VC runs and six RC runs gives p = 0.0022, with Cohen's d approximately 4.5.

These are exceptionally large observed differences. They should be understood as evidence from the recorded benchmark rather than as a universal estimate of performance across all models and tasks.

### Where the advantage comes from

| Component | RC mean | VC 1.0.19 mean |
|---|---:|---:|
| Single factual retrieval | 97.06 | 99.02 |
| Semantic multi-hop | 94.27 | 96.88 |
| Chapter extraction | 70.50 | 100.00 |
| Character enumeration | 80.22 | 88.76 |
| Early retention | 100.00 | 99.31 |

The largest difference is structured chapter extraction.

Every one of the six latest VC runs reproduced all nineteen chapters with 100% accuracy. Regular compaction averaged only 70.50%.

This is significant because chapter scoring does not merely check whether the model found the chapter boundaries. It evaluates four fields per chapter: Czech numeral, title, first text line and final text line.

The result suggests that VC is particularly effective at preserving exact structured information across long tasks, where an accumulating conversation can otherwise lose details during repeated summarization.

Character enumeration remains the weakest VC component. Interestingly, its latest results are also quite consistent, with all six runs between 86.02 and 89.58 F1.

The remaining errors include listing entities that the reference set does not classify as people and failing to resolve ambiguous character identities. The same mistakes recur across the six runs.

Multi-hop reasoning also exhibits recurring omissions, particularly the genealogical relationship between the Space Wolves and Russ.

These remaining weaknesses are increasingly consistent with limitations in model interpretation and entity disambiguation rather than simple loss of previously retrieved information.

The results suggest that VC is approaching the performance ceiling of the tested local model on several benchmark components. This is a plausible interpretation, not a separately established measurement of the model's theoretical maximum.

### Version-to-version stability

The 1.0.19 candidate averages 97.41, compared with 97.72 for 1.0.15.

The difference is only 0.31 points, and the exact Mann–Whitney comparison gives p = 0.66.

There is therefore no evidence of a meaningful performance regression or improvement between these two releases. The latest candidate remains firmly within the established high-performing VC range.

This is important: the development objective should not be judged solely by whether every release establishes a higher composite score. The current benchmark is already approaching the limits imposed by the model on several scoring dimensions.

---

## 3. Execution time and context efficiency

Performance is not limited to answer quality.

The latest six VC runs also complete substantially faster.

| Metric | RC mean | VC 1.0.19 mean |
|---|---:|---:|
| Wall-clock time | 67m 39s | 38m 05s |
| Active time | 25m 14s | 15m 42s |
| Assistant turns | 82.0 | 65.2 |
| Tool calls | 86.2 | 65.8 |
| Compactions | 14.7 | 0 |
| Checkpoint jumps | 0 | 9.2 |
| Modeled context cost | 14.62 | 13.90 |
| Book-volume equivalents | 29.0 | 5.6 |

The latest VC candidate completes the same assignment approximately 44% faster in wall-clock time and 38% faster in active time.

Across all nineteen VC runs, the average wall-clock reduction is approximately 47%.

The execution traces also illustrate the architectural difference directly:

- Regular compaction triggered 88 forced compactions across six runs.
- VC completed all nineteen runs without a single regular compaction.
- VC performed 155 checkpoint transitions across its nineteen runs.

This is not simply a case of VC doing less work and consequently producing worse answers. It achieves higher scores while repeatedly reconstructing its working environment through deliberate checkpoint transitions.

The estimated retrieval volume is also substantially lower in the latest cohort. This estimate should not be confused with unique source coverage: all arms covered the complete source, but RC repeatedly revisited substantially more material.

### Context cost: an important qualification

The cost results are less conclusive than the runtime results.

The newest VC cohort averages 13.90 modeled context points against 14.62 for RC. This difference is not statistically significant (p = 0.82).

Compared with VC 1.0.15, the latest candidate actually averages somewhat higher modeled context cost, 13.90 versus 12.65, but this difference is also not statistically significant (p = 0.45).

Consequently, the book benchmark does not establish a reliable provider-cost reduction for the latest candidate.

The stronger measured advantages are answer quality, elapsed time and reduced repeated retrieval.

The modeled context-cost figures are reconstructed estimates using an inferred cached/uncached token split, not direct cache telemetry.

---

## 4. The RC6 control and testing methodology

An important addition to the comparison is RC6, a repeat of regular compaction using the updated harness.

It scored 90.86, comfortably within the historical RC1–RC5 composite range.

Its failure characteristics also remained consistent with the earlier regular-compaction runs, including incomplete chapter-field reproduction and recurring factual and multi-hop mistakes.

This control is valuable for two reasons.

First, the regular-compaction results are not simply the product of comparing old harness behaviour against a newer implementation. The control demonstrates that regular compaction continues to exhibit essentially the same limitations after multiple harness updates.

Second, it provides an additional check against cherry-picking concerns. The result remains within the original regular-compaction cohort even though the harness has evolved.

RC6 also completed substantial retrieval work: 41.9 full-book equivalents, the highest value in the entire benchmark. Despite that effort, its score remained below every VC run.

The testing effort deserves consideration as well. A regular-compaction run takes approximately an hour or more. The six RC runs alone represent approximately 6 hours and 46 minutes of execution, before benchmark evaluation and score adjudication.

This is a meaningful testing investment rather than a cheap benchmark that can be repeated dozens of times without consequence.

The modest cohort sizes should therefore be considered in the context of the actual experimental cost.

The release-validation process also distinguishes between development iterations and frozen candidate runs. When a regression is discovered during development, the implementation or instructions are corrected and the resulting new version is tested separately. Intermediate runs from superseded implementations are not mixed into the final release cohort.

This is iterative software development, not selecting the highest score from repeated attempts with identical software.

RC6 provides an additional independent control for the stability of the comparison.

---

## 5. Development beyond the benchmark

The extension has also evolved considerably in its implementation.

Recent releases have introduced improvements in several areas:

- More reliable headless and subagent operation, including separate context thresholds for subagents.
- Pagination of Codemode output, allowing the same large-output handling strategy to extend beyond ordinary tool results.
- More reliable continuation payload delivery for models that struggle to interpret branch summaries chronologically.
- Improved handling of hard-limit and emergency-zone conditions, including preventing runaway reasoning from consuming the space required for a forced checkpoint.
- Safer handling of file mutations, preventing an emergency interruption from discarding a write or edit that has not yet reached disk.
- Better forced-jump output budgeting and more detailed configuration validation.

These improvements address real operational failure modes rather than simply changing benchmark instructions.

They are particularly relevant because context management is not useful if a checkpoint transition itself can fail, interrupt an unfinished file operation or leave a model confused about which user request remains authoritative.

The book benchmark does not independently isolate the contribution of each implementation change. Their importance is in improving the reliability and applicability of the underlying architecture.

The extension's implementation and release history are available in the [GitHub repository](https://github.com/niker/pi-voluntary-compaction) and its [release notes](https://github.com/niker/pi-voluntary-compaction/releases).

---

## 6. Additional evidence and limitations

There are two further pieces of evidence worth considering.

### The limited-context cloud experiment

An exploratory experiment tested VC with 48k, 72k and 128k context windows using a hosted model.

The 72k configuration performed best among the three VC runs, while both smaller and larger windows produced worse results.

This suggests that context-window size is not a simple more-is-better variable. The amount of available context and the way it is managed both matter.

A same-window 72k regular-compaction run produced a higher composite score than the 72k VC run (91.79 versus 88.51). However, this is not a clean strategy comparison: the prompts differ, and the surviving RC result was the third attempt after two context overflows.

It also required substantially more time and context cost.

This experiment should therefore be treated as exploratory evidence, not as a statistically reliable reversal of the local-model benchmark. It does demonstrate that VC is not guaranteed to win every individual configuration or model comparison.

### Real-world engineering workload

A separate reverse-engineering project demonstrates the operational application of VC.

The Hell-Copter restoration generated a 96.5 MiB Pi session log, with 120 completed continuation transitions and approximately 133.65 million cumulative input and output tokens across model requests.

The work resulted in a playable restoration of a classic Windows game under Linux, using a local Qwen-family model with a 72k context window.

There is no matched regular-compaction control, so this cannot establish a percentage performance advantage.

It nevertheless demonstrates that checkpointing is practical beyond synthetic retrieval tasks, including technically demanding work involving many investigations, large outputs, changing priorities and extensive tool usage.

### General limitations

The benchmark remains specific to one source, one task and one local-model configuration. It is not a general intelligence or coding benchmark.

The runs are observational rather than randomized experiments. RC6 reduces concerns about harness changes, but does not eliminate every possible confound.

The modeled cost figures are estimates, and the exploratory cloud experiment contains prompt and survivorship confounds.

Finally, VC depends on the model's ability to prepare adequate continuation payloads. An incomplete or incorrect handover can still propagate errors into subsequent work.

These qualifications define the scope of the evidence. They do not negate the clear separation observed in the primary benchmark.

---

## 7. Overall evaluation

Pi Voluntary Compaction demonstrates a meaningful improvement in long-horizon context management for the tested local-model workload.

The most compelling evidence is the combination of three independently relevant observations:

1. **Information preservation:** All six latest VC runs outperform all six regular-compaction runs, with a 6.23-point average composite advantage. The chapter-extraction component reaches 100% consistently.

2. **Execution efficiency:** The latest VC cohort completes the same assignment approximately 44% faster, while performing fewer assistant turns, fewer tool calls and substantially less repeated retrieval.

3. **Reliability across harness changes:** RC6 confirms that regular compaction retains its historical failure characteristics on the updated harness. Meanwhile, the latest VC cohort maintains its high scores without regression.

The results also show that improvements are approaching a natural limit. Factual retrieval and chapter extraction are already close to their scoring ceilings, while the remaining recurring errors are concentrated in more difficult interpretation and entity-disambiguation tasks.

It would be premature to claim that VC universally outperforms every form of conversation compaction. A system that independently implements voluntary task-boundary resets, agent-directed handovers and controlled output retrieval would already incorporate much of VC's underlying architecture.

The relevant comparison is with conventional reactive compaction as actually tested.

Against that baseline, the evidence is compelling.

**Final verdict**

Pi Voluntary Compaction is a credible alternative context-management architecture for long-running agentic workloads.

Its main contribution is not better summarization. It is giving the agent control over the lifetime of its working context, the information that survives a transition and the timing of that transition.

The latest benchmark results reinforce the original architectural proposition: preserving everything is not necessarily the best way to preserve knowledge.

In the tested environment, allowing the agent to deliberately discard obsolete working context while carrying forward the information it needs produces better results in considerably less time.

That is a substantial and increasingly well-supported result.
