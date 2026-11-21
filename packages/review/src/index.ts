// The review itself, behind the CLI: the one-run review (runReviewCore),
// the conversation with the reviewer, the reviewer drivers, and the scan and
// graph steps every command shares. Private to this repository; the CLI
// bundle inlines it.
export { checkoutsDir } from "./checkouts.js";
export { DELIVER_LINES, deliverRanges, parseAnswer, redactSnapshot } from "./conversation.js";
export { buildGraphRun, buildHotSpots, nothingToReviewLine, ruleCoverage, scanChange, wholeRepoLenses } from "./pipeline.js";
export type { GraphHost, GraphRun, PipelineResult, ScanHost } from "./pipeline.js";
export { redactStored, redactWith } from "./redact.js";
export { lfsPaths } from "./snapshot.js";
export { reviewChange, reviewerOrder, runReviewCore } from "./review-change.js";
export type { ResolvedTarget, ReviewCoreResult, ReviewDeps, ReviewEvent, ReviewInputs, Snapshot, SnapshotMaker } from "./review-change.js";
export { DEPTH_ENV, REVIEWER_NAMES, STREAMS_ENV, TIMED_OUT, findOnPath, hostAgent, killGroup, spawnGroup, streamLog } from "./agents/driver.js";
export type { Detected, ReviewerDriver, ReviewerSession, StreamLog, Turn } from "./agents/driver.js";
export { CLAUDE_EFFORTS, CLAUDE_EFFORT_ENV, claudeArgs, claudeDriver, claudeEffort, reviewerEnv } from "./agents/claude.js";
export { CODEX_EFFORT_ENV, CODEX_TESTED, PROBE_REFUSED, codexArgs, codexEffort, codexRollout, codexDriver, codexEnv, codexVersion, detectCodex, olderThanTested, probeSandbox, probeVerdict } from "./agents/codex.js";
export { AGENT_FILE, AGY_AGENT, AGY_MODEL, AGY_MODEL_ENV, AGY_TESTED, agyArgs, agyCheck, agyConfigDir, agyEnv, agyModel, agyOlderThanTested, agySettings, agyStream, agyVersion, antigravityDriver, detectAntigravity, initEntries, locationNote } from "./agents/antigravity.js";
export { CURSOR_NOT_ENABLED, cursorDriver } from "./agents/cursor.js";
export { classify } from "./agents/trace.js";
export type { OwnFiles, ToolCall } from "./agents/trace.js";
export { claudeHome, claudeStateFile, codexHome } from "./agents/homes.js";
export { agentReviewer, reviewerContract } from "./reviewer.js";
export type { AgentReviewer, AuthorizeRequest, Budget, Disposition, Message, ModelRequest, ModelResponse, ModelReviewer, ModelUsage, ResultFinding, ReviewChangeInput, ReviewChangeOptions, Reviewer, ReviewResult, ReviewStatus, ToolCallRequest, ToolDefinition, ToolParameter } from "./reviewer.js";
export { usageTotals } from "./usage.js";
export type { CallRecord, ModelPurpose, ModelReviewEvidence, ReviewerRole, ToolLogEntry, UsageTotals } from "./usage.js";
export type { CorrectionRound } from "./conversation.js";
export { agentRoundCall, meterSession } from "./agent-usage.js";
export { modelRecord, modelReport, reviewRender } from "./model-record.js";
export { mergeFindings } from "./second.js";
export { MODEL_SYSTEM, callModel, modelSession, modelToolEntry } from "./model-loop.js";
export type { ModelCaller, ModelSession } from "./model-loop.js";
export { TOOL_DEFINITIONS, TOOL_NAMES, TOOL_REPLY_BYTES, runTool } from "./tools/index.js";
export type { ToolBox, ToolOutcome } from "./tools/index.js";
export { admitted } from "./scopes.js";
export type { Admit } from "./scopes.js";
export { NEIGHBOURHOOD_BLOCK_BYTES, NEIGHBOURHOOD_MAX_BYTES, NEIGHBOURHOOD_TIME_MS, buildNeighbourhood, renderNeighbourhoodBlock } from "./neighbourhood.js";
export type { Neighbourhood, NeighbourhoodSite, NeighbourhoodSymbol } from "./neighbourhood.js";
export { MissingObjects, materialize, materializedSnapshots, scopedBaseReader, snapshotInventory } from "./materialize.js";
export type { Materialized, MaterializedFile, SkippedEntry } from "./materialize.js";
export { decideIncremental, deltaChange, reviewChanges } from "./incremental.js";
export type { IncrementalDecision, ReviewScope } from "./incremental.js";
export { serverScope } from "./scoped.js";
export type { ScopedParts, ServerScope } from "./scoped.js";

export { GROUP_DIFF_BYTES, MAX_UNIT_DIFF_BYTES, MAX_BRIEF_BYTES, obligations, hunkRefs, unitsOf } from "./units.js";
export { checkEvidence, checkFindAnswer, checkVerifyAnswer } from "./evidence-check.js";
export { FINDERS_CONCURRENCY, VERIFIERS_CONCURRENCY, runStagedReview } from "./stages.js";
export type { StagedArgs, StagedResult, StagedSession, StagedSessionRecord } from "./stages.js";
