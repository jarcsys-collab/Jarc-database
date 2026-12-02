// Which transactions enclose the current async context (G4 gate rule 4, doc 25 §20.5). MongoConnection.withTransaction runs
// each transaction's callback inside this context, chained to the transaction it was started from (if any), so
// conversion/write-guard.js can tell a NESTED transaction (started from inside another one and awaited by it — it can never
// commit while the outer holds the same board document) from PARALLEL ones (siblings, e.g. Promise.all inside one gate scope,
// which only retry on WriteConflict and succeed, as always). Kept dependency-free (worker threads load the db layer).
const { AsyncLocalStorage } = require("node:async_hooks");

const txContext = new AsyncLocalStorage();
// fn runs as the body of `session`'s transaction.
const runInTransaction = (session, fn) => txContext.run({ session, parent: txContext.getStore() || null }, fn);
// The sessions of the transactions enclosing this point, innermost first (empty outside any transaction).
function enclosingSessions() { const out = []; for (let s = txContext.getStore(); s; s = s.parent) out.push(s.session); return out; }

module.exports = { runInTransaction, enclosingSessions };
