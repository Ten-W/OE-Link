const assert = require("node:assert/strict");
const fs = require("node:fs");
const crypto = require("node:crypto");
const source = fs.readFileSync(`${__dirname}/main.source.js`, "utf8");
const notices = [];
const methods = source.slice(source.indexOf("  diagnosticHash(value) {"), source.indexOf("  async probeDesktopDiagnosticUrl("));
const plugin = Function("nodeOs", "nodeCrypto", "extractEagleBridgeItemIdFromText", "Notice", "document", `return new class {${methods}}`)(
  { homedir: () => "C:/Users/Test" , release: () => "test" }, crypto,
  value => value.match(/\/images\/([^/]+)\.info/)?.[1] || "",
  class { constructor(...args) { notices.push(args); } hide() {} },
  { createDocumentFragment: () => ({ createEl: () => ({ addEventListener() {} }) }) }
);
plugin.settings = { eagleBridgeLibraryPaths: ["D:/Private.library"] };
plugin.manifest = { version: "test" };
plugin.t = key => key;
let written;
plugin.app = { vault: { adapter: { write: async (path, text) => { written = { path, report: JSON.parse(text) }; } } } };

async function main() {
  const error = new Error('Failed https://user:pass@localhost:6060/images/SECRETID.info?token=URLSECRET token=TOKEN password="PASS" Cookie=COOKIE C:\\Private\\note.md');
  plugin.reportDesktopError("sidebar-load", error);
  plugin.reportDesktopError("sidebar-load", error);
  assert.equal(notices.length, 1, "Repeated failures must not spam notices");
  plugin.recordDesktopDiagnosticEvent("request", { src: "http://127.0.0.1:41598/health?token=SECRET", method: "GET", status: "error", elapsedMs: 350, body: "DO NOT RETAIN", headers: { Authorization: "DO NOT RETAIN" } });
  const recorded = JSON.stringify(plugin.desktopDiagnosticEvents);
  for (const secret of ["SECRETID", "URLSECRET", "TOKEN", "PASS", "COOKIE", "Private", "DO NOT RETAIN", "user:pass"]) assert(!recorded.includes(secret), secret);
  assert.equal(plugin.desktopDiagnosticEvents[2].endpoint, "http://127.0.0.1:41598/health");
  assert.equal(plugin.desktopDiagnosticEvents[2].elapsedMs, 350);
  for (const path of ["/home/private/note.md", "\\\\server\\private\\note.md", "D:/Unknown/note.md"]) assert(!plugin.sanitizeDiagnosticText(path).includes("note.md"));
  const name = await plugin.exportDesktopErrorLog();
  assert.equal(name, written.path);
  assert.equal(written.report.events.length, 3);
  assert.equal(written.report.diagnosticLevel, "error-log");
  assert.equal(written.report.privacy.noteContentsIncluded, false);
  assert(written.report.events[0].stack);
  for (let i = 0; i < 110; i++) plugin.recordDesktopDiagnosticEvent("request", { status: "success" });
  assert.equal(plugin.desktopDiagnosticEvents.length, 100);
  plugin.app.vault.adapter.write = async () => { throw new Error("Disk full"); };
  await plugin.exportDesktopErrorLog();
  assert.equal(plugin.errorLogExporting, false);
  assert.equal(notices.at(-1)[0], "noticeDesktopDiagnosticFailed");

  const requestMethod = source.slice(source.indexOf("  async requestJson("), source.indexOf("  requestEagleApiJson("));
  const request = Function("requestResponse", `return {${requestMethod}}.requestJson`)(async () => { throw new Error("ECONNREFUSED"); });
  await assert.rejects(request.call(plugin, { url: "http://localhost:41595/api/item/list" }, "Eagle API"), /ECONNREFUSED/);
  assert.equal(plugin.desktopDiagnosticEvents.at(-1).error, "ECONNREFUSED");
  const success = Function("requestResponse", `return {${requestMethod}}.requestJson`)(async () => ({ json: { status: "success", data: "private body" } }));
  assert.equal((await success.call(plugin, { url: "http://localhost:41595/api/item/list" }, "Eagle API")).status, "success");
  assert.equal(plugin.desktopDiagnosticEvents.at(-1).status, "success");
  assert(!JSON.stringify(plugin.desktopDiagnosticEvents).includes("private body"));
  let finish, writes = 0;
  plugin.app.vault.adapter.write = () => { writes++; return new Promise(resolve => { finish = resolve; }); };
  const first = plugin.exportDesktopErrorLog();
  await plugin.exportDesktopErrorLog();
  assert.equal(writes, 1, "Repeated clicks must not create concurrent exports");
  finish(); await first;
  console.log("Error-log offline export, request capture, redaction, bounded history and failure checks passed.");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
