import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Agent } from "./agent.ts";
import { configFromEnv } from "./config.ts";
import { devConfig } from "./dev-tools.ts";
import { Iris } from "./iris.ts";
import { RequestLog } from "./request-log.ts";
import { buildServer } from "./server.ts";
import { routeConsoleToStderr } from "./stdio-guard.ts";

// stdout carries MCP; nothing else may print there.
routeConsoleToStderr();

// A development build may bring its own config (dev-tools.ts); a release reads the environment.
const config = devConfig() ?? configFromEnv();
// Each request's route, id, status and duration (never content), so a user can send support their history.
const requestLog = new RequestLog(join(config.dataDir, "logs", "requests.log"));
const agent = new Agent(config, new Iris(config.baseUrl, fetch, undefined, requestLog));
await buildServer(agent).connect(new StdioServerTransport());
