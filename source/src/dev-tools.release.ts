import type { Agent } from "./agent.ts";
import type { Config } from "./config.ts";
import type { ToolDef } from "./tool-types.ts";

/** The release build's stand-in for dev-tools.ts: a release has no development tools. */
export function devTools(_agent: Agent): ToolDef[] {
  return [];
}

/** A release uses the config from the environment (config.ts). */
export function devConfig(): Config | undefined {
  return undefined;
}

/** A release serves only its own tools. */
export function devServer(_agent: Agent): { name: string; instructions: string; tools: ToolDef[] } | undefined {
  return undefined;
}
