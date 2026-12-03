export interface Output {
  text: string;
  isError: boolean;
  /** Diagnostics for tests and measurements (market rounds, timings). Never sent to the model: only `text` is. */
  meta?: Record<string, unknown>;
}

export interface ToolDef {
  name: string;
  title?: string | undefined;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, boolean>;
  run: (args: Record<string, unknown>) => Promise<Output>;
}

export const jsonOutput = (value: unknown, isError = false): Output => ({ text: JSON.stringify(value, null, 2), isError });
