import { format } from "node:util";

type Sink = { write(chunk: string | Uint8Array): unknown };

/**
 * MCP runs over this process's stdout, so anything else written there corrupts the stream Claude Desktop reads.
 * Console output goes to stderr instead; the MCP SDK writes to `process.stdout` directly and is unaffected.
 */
export function routeConsoleToStderr(sink: Sink = process.stderr): void {
  const write = (...args: unknown[]) => void sink.write(`${format(...args)}\n`);
  console.log = write;
  console.info = write;
  console.debug = write;
}
