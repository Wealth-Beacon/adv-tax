import type { Agent } from "./agent.ts";
import type { ToolDef } from "./tool-types.ts";

/** The release build's stand-in for dev-tools.ts: a release has no development tools. */
export function devTools(_agent: Agent): ToolDef[] {
  return [];
}
