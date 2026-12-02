// live-auth D3 (plan 56 §14): when an access-changing transaction fails, the administrator is told that access was NOT changed.
// Server helper (src/auth/access-change.js) and the two panels' texts (AccountsPanel.js, EmployeeManage.js, loaded unchanged
// into a sandbox). The end-to-end refusals (block, workspace removal, membership removal / role change, EM suspend) are in
// account-management, live-release-evidence and employees-p3-access-admin. Offline; no browser.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { accessTransaction, ACCESS_CHANGE_MESSAGES } = require("../src/auth/access-change");
const { ApiError } = require("../src/middleware/errors");

const NOT = "Access was NOT changed: nothing was saved. Try again; if it keeps failing, follow the access-escalation procedure.";
const conn = (fail) => ({ withTransaction: async (fn) => { if (fail) throw fail; return fn("session"); } });
const logger = () => ({ lines: [], error(l) { this.lines.push(l); } });

describe("accessTransaction (server)", () => {
  test("success passes through; an ApiError keeps its own code; any other failure is 503 ACCESS_CHANGE_NOT_SAVED, logged neutrally", async () => {
    assert.equal(await accessTransaction(conn(null), logger(), "x", async (s) => `ok ${s}`), "ok session");
    const conflict = new ApiError(409, "CONFLICT", "Changed by someone else.");
    await assert.rejects(accessTransaction(conn(conflict), logger(), "x", async () => {}), (e) => e === conflict);
    const log = logger();
    const driver = Object.assign(new Error("connection to db-host-1 with secret refused"), { name: "MongoServerError", code: 112 });
    await assert.rejects(accessTransaction(conn(driver), log, "account change", async () => {}), (e) => e instanceof ApiError && e.status === 503 && e.code === "ACCESS_CHANGE_NOT_SAVED" && e.message === NOT);
    assert.deepEqual(log.lines, ["[access] account change: ACCESS_CHANGE_NOT_SAVED (MongoServerError 112)"], "class and code only, never the driver message");
  });
  test("an unknown commit outcome is never reported as 'not changed'", async () => {
    const unknown = Object.assign(new Error("x"), { name: "MongoServerError", hasErrorLabel: (l) => l === "UnknownTransactionCommitResult" });
    await assert.rejects(accessTransaction(conn(unknown), logger(), "x", async () => {}), (e) => e.status === 503 && e.code === "ACCESS_CHANGE_UNKNOWN" && !/NOT changed/.test(e.message));
    assert.match(ACCESS_CHANGE_MESSAGES.ACCESS_CHANGE_UNKNOWN, /isn't known whether/);
  });
});

describe("the panels show the server's meaning (browser files, unchanged)", () => {
  const assets = path.resolve(__dirname, "..", "..", "site", "assets");
  const sandbox = (file) => {
    const window = { location: { search: "" }, addEventListener() {} };
    const ctx = vm.createContext({ window, document: { querySelector: () => null, querySelectorAll: () => [] }, console });
    vm.runInContext(fs.readFileSync(path.join(assets, file), "utf8"), ctx, { filename: file });
    return ctx;
  };
  // StorageService maps every 503 to SERVICE_UNAVAILABLE; the server's own code is in error.cause.serverCode.
  const failure = (serverCode) => ({ code: "SERVICE_UNAVAILABLE", cause: { status: 503, serverCode } });
  test("AccountsPanel: 'Not changed' dialog text says access was NOT changed (or that it is unknown)", () => {
    const AccountsPanel = vm.runInContext("AccountsPanel", sandbox("AccountsPanel.js"));
    assert.equal(AccountsPanel.prototype.message.call({}, failure("ACCESS_CHANGE_NOT_SAVED")), NOT);
    assert.match(AccountsPanel.prototype.message.call({}, failure("ACCESS_CHANGE_UNKNOWN")), /isn't known whether this access change was saved/);
  });
  test("EmployeeManage: the dialog error says access was NOT changed, not 'temporarily unavailable'", () => {
    const EmployeeManage = vm.runInContext("EmployeeManage", sandbox("EmployeeManage.js"));
    const info = EmployeeManage.info(failure("ACCESS_CHANGE_NOT_SAVED"), false);
    assert.deepEqual([info.kind, info.message], ["notSaved", NOT]);
    assert.match(EmployeeManage.info(failure("ACCESS_CHANGE_UNKNOWN"), false).message, /isn't known whether/);
    assert.match(EmployeeManage.info({ code: "SERVICE_UNAVAILABLE", cause: { status: 503, serverCode: "EMPLOYEES_UNAVAILABLE" } }, false).message, /temporarily unavailable/, "other 503s unchanged");
  });
});
