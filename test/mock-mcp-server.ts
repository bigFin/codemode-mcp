#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const markerFile = process.env.MOCK_SPAWN_MARKER;
if (markerFile) {
  writeFileSync(markerFile, `spawned:${process.pid}\n`, "utf8");
}

const ITEMS: Record<string, { id: string; name: string; status: string; priority: number }> = {
  "item-1": { id: "item-1", name: "Alpha", status: "active", priority: 1 },
  "item-2": { id: "item-2", name: "Beta", status: "paused", priority: 2 },
  "item-3": { id: "item-3", name: "Gamma", status: "active", priority: 3 },
};

const callCounts: Record<string, number> = {};

function recordCall(name: string) {
  callCounts[name] = (callCounts[name] ?? 0) + 1;
}

const server = new Server(
  { name: "mock-mcp-server", version: "0.1.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "list_items",
      description: "List all items with their IDs and statuses.",
      inputSchema: {
        type: "object",
        properties: {
          status: { type: "string", description: "Optional status filter (active or paused)." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "get_item",
      description: "Fetch full details for a single item by ID.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Item ID." },
        },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "delete_item",
      description: "Delete an item permanently.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Item ID to delete." },
        },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    {
      name: "slow_op",
      description: "Sleep for the requested number of milliseconds.",
      inputSchema: {
        type: "object",
        properties: {
          ms: { type: "integer", minimum: 1 },
        },
        required: ["ms"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "call_counts",
      description: "Return how many times each mock tool was invoked on this downstream server.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const args = (request.params.arguments ?? {}) as Record<string, unknown>;
  recordCall(name);

  switch (name) {
    case "list_items": {
      const status = typeof args.status === "string" ? args.status : undefined;
      const list = Object.values(ITEMS)
        .filter((item) => (status ? item.status === status : true))
        .map(({ id, status: s }) => ({ id, status: s }));
      return {
        content: [{ type: "text", text: JSON.stringify(list) }],
      };
    }
    case "get_item": {
      const id = String(args.id ?? "");
      const item = ITEMS[id];
      if (!item) {
        return {
          isError: true,
          content: [{ type: "text", text: `Item "${id}" not found.` }],
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(item) }],
      };
    }
    case "delete_item": {
      const id = String(args.id ?? "");
      return {
        content: [{ type: "text", text: JSON.stringify({ deleted: id }) }],
      };
    }
    case "slow_op": {
      const ms = Number(args.ms ?? 100);
      await new Promise((resolve) => setTimeout(resolve, ms));
      return {
        content: [{ type: "text", text: JSON.stringify({ sleptMs: ms }) }],
      };
    }
    case "call_counts": {
      return {
        content: [{ type: "text", text: JSON.stringify(callCounts) }],
      };
    }
    default:
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown mock tool: ${name}` }],
      };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
