#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerWhatsAppTools } from "./tools.js";

const server = new McpServer({ name: "whatsapp", version: "0.3.0" });
registerWhatsAppTools(server);
await server.connect(new StdioServerTransport());
