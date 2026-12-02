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

// Review follow-ups (8cbdd7d..c32fa6e): codes kept where meaningful, unknown outcomes never called "not saved", programming errors
// logged with stack frames only, the AccountsPanel title, and workspace deletion (it increments the access epoch too).
describe("review follow-ups", () => {
  const fails = async (error) => { const log = logger(); let out; try { await accessTransaction(conn(error), log, "w", async () => {}); } catch (e) { out = e; } return { e: out, log: log.lines }; };
  const mongo = (props, labels = []) => Object.assign(new Error("driver text with secret-host"), { name: "MongoServerError", hasErrorLabel: (l) => labels.includes(l) }, props);
  test("duplicate key stays 409 CONFLICT", async () => {
    const { e } = await fails(mongo({ code: 11000 }));
    assert.deepEqual([e.status, e.code], [409, "CONFLICT"]);
  });
  test("write-concern errors and codes 64 / 79 / 91 / 100 are an UNKNOWN outcome; an aborted transaction (TransientTransactionError) is NOT_SAVED", async () => {
    for (const props of [{ writeConcernError: { code: 64 } }, { errInfo: { writeConcernError: { code: 100 } } }, { code: 64 }, { code: 79 }, { code: 91 }, { code: 100 }]) {
      const { e } = await fails(mongo(props));
      assert.deepEqual([e.status, e.code], [503, "ACCESS_CHANGE_UNKNOWN"], JSON.stringify(props));
      assert.doesNotMatch(e.message, /nothing was saved|NOT changed/);
    }
    assert.equal((await fails(mongo({ code: 91 }, ["TransientTransactionError"]))).e.code, "ACCESS_CHANGE_NOT_SAVED");
    assert.equal((await fails(mongo({ code: 112 }, ["TransientTransactionError"]))).e.code, "ACCESS_CHANGE_NOT_SAVED", "retries exhausted: nothing saved");
  });
  test("a programming error logs its stack frames, never its message; a driver error logs class and code only", async () => {
    const te = new TypeError("Cannot read properties of person Synthetic Secret Name");
    const { e, log } = await fails(te);
    assert.equal(e.code, "ACCESS_CHANGE_NOT_SAVED");
    assert.match(log[0], /^\[access\] w: ACCESS_CHANGE_NOT_SAVED \(TypeError\) stack: at /);
    assert.ok(!log[0].includes("Synthetic Secret Name"), "no message text");
    const { log: dl } = await fails(mongo({ code: 112 }));
    assert.deepEqual(dl, ["[access] w: ACCESS_CHANGE_NOT_SAVED (MongoServerError 112)"]);
  });
  test("AccountsPanel: title 'Not changed' for NOT_SAVED, 'Outcome unknown' for UNKNOWN; bodies match", () => {
    const window = { location: { search: "" }, addEventListener() {} };
    const ctx = vm.createContext({ window, document: { querySelector: () => null, querySelectorAll: () => [] }, console });
    vm.runInContext(fs.readFileSync(path.resolve(__dirname, "..", "..", "site", "assets", "AccountsPanel.js"), "utf8"), ctx);
    const AccountsPanel = vm.runInContext("AccountsPanel", ctx), p = AccountsPanel.prototype;
    const f = (serverCode) => ({ code: "SERVICE_UNAVAILABLE", cause: { status: 503, serverCode } });
    assert.deepEqual([p.title.call({}, f("ACCESS_CHANGE_NOT_SAVED")), p.message.call({}, f("ACCESS_CHANGE_NOT_SAVED"))], ["Not changed", NOT]);
    const unknown = [p.title.call({}, f("ACCESS_CHANGE_UNKNOWN")), p.message.call({}, f("ACCESS_CHANGE_UNKNOWN"))];
    assert.equal(unknown[0], "Outcome unknown");
    assert.match(unknown[1], /isn't known whether this access change was saved/);
    assert.equal(p.title.call({}, { code: "CONFLICT" }), "Not changed", "others unchanged");
  });
  test("WORKSPACE DELETION with the epoch write failing → 503 ACCESS_CHANGE_NOT_SAVED; workspace and memberships still there", async () => {
    const { startEntraApp, SessionClient } = require("./helpers");
    const { createTokenIssuer } = require("./support/entra-tokens");
    const { ObjectId } = require("mongodb");
    const issuer = await createTokenIssuer();
    const app = await startEntraApp({ issuer });
    try {
      const admin = new SessionClient(app.url, app.entra.appOrigin); await admin.signIn(issuer.person("Synthetic D3 Delete Admin", { admin: true }));
      const m = new SessionClient(app.url, app.entra.appOrigin); await m.signIn(issuer.person("Synthetic D3 Delete Member"));
      const mid = (await m.request("GET", "/api/v1/me")).body.user.id;
      const ws = (await admin.request("POST", "/api/v1/workspaces", { name: "Synthetic D3 Delete" })).body.workspace;
      await admin.request("POST", `/api/v1/workspaces/${ws.id}/members`, { userId: mid, role: "MEMBER" });
      app.fake.failNext({ collection: "counters", op: "updateOne", error: Object.assign(new Error("simulated counter write failure"), { name: "MongoServerError" }) });
      const res = await admin.request("DELETE", `/api/v1/workspaces/${ws.id}?expectedVersion=${ws.version}`);
      assert.deepEqual([res.status, res.body.error], [503, { code: "ACCESS_CHANGE_NOT_SAVED", message: NOT }]);
      assert.ok(await app.db.collection("workspaces").findOne({ _id: new ObjectId(ws.id) }), "workspace still there");
      assert.equal((await app.db.collection("workspaceMembers").find({ workspaceId: new ObjectId(ws.id), userId: new ObjectId(mid), status: "active" }).toArray()).length, 1, "membership intact");
      assert.equal((await m.request("GET", `/api/v1/workspaces/${ws.id}`)).status, 200, "the member still has access");
      assert.ok(app.logger.errors.some((l) => l === "[access] workspace deletion: ACCESS_CHANGE_NOT_SAVED (MongoServerError)"));
    } finally { await app.close(); }
  });
});
