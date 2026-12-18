
const base = process.argv[2];
const name = process.argv[3];
const args = process.argv[4] ? JSON.parse(process.argv[4]) : undefined;
const H = { "content-type": "application/json", accept: "application/json, text/event-stream" };
async function rpc(body) {
  const t0 = Date.now();
  const res = await fetch(base, { method: "POST", headers: H, body: JSON.stringify(body) });
  const txt = await res.text();
  const line = txt.split("\n").find((l) => l.startsWith("data: "));
  return { status: res.status, ct: res.headers.get("content-type"), ms: Date.now() - t0, json: line ? JSON.parse(line.slice(6)) : (txt ? JSON.parse(txt) : null) };
}
if (name === "initialize") {
  const r = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "verify", version: "1" } } });
  console.log(JSON.stringify(r));
} else if (name === "tools/list") {
  const r = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  console.log(r.status, r.ct, (r.json.result?.tools ?? []).map((t) => t.name).join(", "));
} else {
  const r = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } });
  console.log("HTTP", r.status, r.ms + "ms");
  const t = r.json?.result?.content?.[0]?.text ?? JSON.stringify(r.json);
  console.log(t.slice(0, Number(process.env.MAXC ?? 4000)));
}
