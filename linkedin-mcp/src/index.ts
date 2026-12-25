#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { requireToken } from "./linkedin.js";
import { registerLinkedInTools } from "./tools.js";

const server = new McpServer({ name: "linkedin", version: "0.4.0" });
registerLinkedInTools(server);

// Warn early (on stderr, never stdout) if the token is missing or expired.
requireToken().catch((e) => console.error(`[linkedin-mcp] ${e.message}`));

await server.connect(new StdioServerTransport());
