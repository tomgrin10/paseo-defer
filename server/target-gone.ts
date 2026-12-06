/**
 * What "the target session no longer exists" looks like, in one place.
 *
 * The daemon words it differently per call: `fetch_agent` answers null, while
 * calls that need a loaded agent throw `Unknown agent '<id>'` (from
 * `requireAgent`), and other paths say "Agent not found" or that the agent is
 * archived. Every caller classifies with this one function so a new wording is
 * added here once, and every gone target settles with the same plain reason.
 */
export const TARGET_GONE = "The target session is gone.";

const GONE_SHAPES = [
  /\bunknown agent\b/i,
  /\bagent\b[^.]*\bnot found\b/i,
  /\bno such (agent|session)\b/i,
  /\b(agent|session)\b[^.]*\barchived\b/i,
];

/** True when an error means the agent the call targeted does not exist (or was archived). */
export function isTargetGoneError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return GONE_SHAPES.some((shape) => shape.test(message));
}
