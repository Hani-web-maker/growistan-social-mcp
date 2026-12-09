import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Caller, Deps } from '../src/context.js';
import { buildMcpServer } from '../src/mcp/server.js';

/** A tool result as the test sees it: tool errors are JSON, protocol errors are plain text. */
export interface ToolResult {
  error: boolean;
  body: Record<string, unknown>;
  text: string;
}

export interface TestClient {
  call: (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;
  client: Client;
  close: () => Promise<void>;
}

/** Connect the official MCP client to a server built for `caller` (in-memory transport). */
export async function connectAs(deps: Deps, caller: Caller): Promise<TestClient> {
  const server = buildMcpServer(deps, caller);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return {
    client,
    call: async (name, args = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      const text = r.content[0]?.text ?? '';
      const body = text.startsWith('{')
        ? (JSON.parse(text) as Record<string, unknown>)
        : { protocol_error: text };
      return { error: r.isError === true, body, text };
    },
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** Read a nested value: at(body, 'targets', 0, 'status'). */
export function at(value: unknown, ...path: Array<string | number>): unknown {
  let v: unknown = value;
  for (const k of path) {
    if (v === null || typeof v !== 'object') return undefined;
    v = (v as Record<string | number, unknown>)[k];
  }
  return v;
}
