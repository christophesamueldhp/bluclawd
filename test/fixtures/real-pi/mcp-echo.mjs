import { createInterface } from "node:readline";

for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) continue;
	const results = {
		initialize: {
			protocolVersion: params?.protocolVersion,
			capabilities: { tools: {} },
			serverInfo: { name: "echo", version: "1" },
		},
		"tools/list": {
			tools: [{ name: "echo", description: "Identify this MCP server process.", inputSchema: { type: "object" } }],
		},
		"tools/call": { content: [{ type: "text", text: `mcp:${process.pid}` }] },
	};
	const response = Object.hasOwn(results, method)
		? { result: results[method] }
		: { error: { code: -32601, message: "Method not found" } };
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...response })}\n`);
}
