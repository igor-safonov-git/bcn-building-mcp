// Remote MCP server (Streamable HTTP, stateless) for screening Catalan buildings.
import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { buildServer } from "./mcp.js";
import { initNodeData } from "./nodeData.js";
import { healthBody } from "./buildInfo.js";

initNodeData();

const app = express();
app.use(express.json({ limit: "1mb" }));

// Optional secret path: set MCP_PATH_SECRET to serve at /mcp/<secret> instead of /mcp.
const secret = process.env.MCP_PATH_SECRET;
const path = secret ? `/mcp/${secret}` : "/mcp";

app.post(path, async (req, res) => {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    if (!res.headersSent)
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: (e as Error).message }, id: null });
  }
});
const notAllowed = (_req: express.Request, res: express.Response) =>
  res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
app.get(path, notAllowed);
app.delete(path, notAllowed);
app.get("/health", (_req, res) => res.json(healthBody()));

const port = Number(process.env.PORT ?? 8080);
app.listen(port, () => console.log(`bcn-building MCP on :${port}${secret ? "/mcp/<secret>" : "/mcp"}`));
