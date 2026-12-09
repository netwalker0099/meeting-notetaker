// Stub Graph + Teams workflow + webhook receiver for the meeting-end hooks end-to-end test
// (web/README.md, "Meeting-end hooks" > "Testing"). Listens on 127.0.0.1:8807 and records only
// structural facts about what it received (never bodies), served at GET /log.
//   POST /graph/v1.0/users/{from}/sendMail -> 202     POST /teams -> 202
//   POST /webhook -> 500 for the first STUB_WEBHOOK_FAILS calls (default 1), then 200; checks
//   X-Notetaker-Signature against STUB_SECRET (default "testsecret").
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
const SECRET = process.env.STUB_SECRET ?? "testsecret";
let webhookFailures = Number(process.env.STUB_WEBHOOK_FAILS ?? 1);
const log = [];
const strings = (v, out = []) => { if (typeof v === "string") out.push(v); else if (Array.isArray(v)) v.forEach((x) => strings(x, out)); else if (v && typeof v === "object") Object.values(v).forEach((x) => strings(x, out)); return out; };
createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = req.url ?? "";
    if (req.method === "GET" && url === "/log") { res.setHeader("Content-Type", "application/json"); return res.end(JSON.stringify(log)); }
    if (req.method === "POST" && url.startsWith("/fail-webhook")) { webhookFailures = Number(new URL(url, "http://x").searchParams.get("n") ?? 1) || 1; return res.end("ok"); }
    let j = null; try { j = JSON.parse(body); } catch {}
    const rec = { at: new Date().toISOString(), path: url, json: j !== null, bytes: body.length };
    if (url.startsWith("/graph/v1.0/users/") && url.endsWith("/sendMail")) {
      const m = j?.message ?? {};
      const a = m.attachments?.[0];
      const html = a ? Buffer.from(a.contentBytes ?? "", "base64").toString("utf8") : "";
      Object.assign(rec, { kind: "graph", from: decodeURIComponent(url.split("/")[4]), subjectOk: /^Meeting notes: .+ \(\d{4}-\d{2}-\d{2}\)$/.test(m.subject ?? ""), bodyType: m.body?.contentType, to: (m.toRecipients ?? []).map((r) => r.emailAddress.address), attachments: m.attachments?.length ?? 0, odataType: a?.["@odata.type"], attName: a?.name?.endsWith(".html") ? "<title>.html" : a?.name, attType: a?.contentType, attIsExport: html.startsWith("<!doctype html>") && html.includes("</html>"), attBytes: html.length, saveToSentItems: j?.saveToSentItems, auth: Boolean(req.headers.authorization) });
      res.statusCode = 202; log.push(rec); return res.end();
    }
    if (url === "/teams") {
      const att = j?.attachments?.[0]; const card = att?.content;
      const texts = strings(card);
      Object.assign(rec, { kind: "teams", type: j?.type, contentType: att?.contentType, version: card?.version, cardType: card?.type, blocks: card?.body?.length, maxText: Math.max(...texts.map((t) => t.length)), anyAngle: texts.some((t) => /[<>]/.test(t)), action: card?.actions?.[0]?.url });
      res.statusCode = 202; log.push(rec); return res.end();
    }
    if (url === "/webhook") {
      const sig = req.headers["x-notetaker-signature"];
      const want = "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex");
      Object.assign(rec, { kind: "webhook", event: req.headers["x-notetaker-event"], signatureValid: sig === want, keys: j ? Object.keys(j) : [], meeting: j?.meeting, notes_kind: j?.notes_kind, items: j?.action_items?.length, export_url: j?.export_url?.replace(/\?.*/, "?..."), url: j?.url });
      if (webhookFailures > 0) { webhookFailures--; rec.answered = 500; log.push(rec); res.statusCode = 500; return res.end("stub failure"); }
      rec.answered = 200; log.push(rec); res.statusCode = 200; return res.end("ok");
    }
    res.statusCode = 404; res.end();
  });
}).listen(8807, "127.0.0.1", () => console.log("stub on 8807"));
