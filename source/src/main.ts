import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Agent } from "./agent.ts";
import { configFromArgs } from "./config.ts";
import { devConfig } from "./dev-tools.ts";
import { Iris } from "./iris.ts";
import { RequestLog } from "./request-log.ts";
import { buildServer } from "./server.ts";
import { ToolLog } from "./tool-log.ts";
import { routeConsoleToStderr } from "./stdio-guard.ts";

// stdout carries MCP; nothing else may print there.
routeConsoleToStderr();

// A development build brings its own config, from the environment (dev-tools.ts); a release takes only command-line
// arguments and never reads the environment (config.ts).
const argv = process.argv.slice(2);
const config = devConfig(argv) ?? configFromArgs(argv);
// Each request's route, id, status and duration (never content), so a user can send support their history.
const requestLog = new RequestLog(join(config.dataDir, "logs", "requests.log"));
const agent = new Agent(config, new Iris(config.baseUrl, fetch, undefined, requestLog));
// Each tool call's name, duration, outcome code and request ids (never arguments or results).
await buildServer(agent, new ToolLog(config.dataDir)).connect(new StdioServerTransport());
