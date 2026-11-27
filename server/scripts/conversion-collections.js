#!/usr/bin/env node
// Column conversion engine (G4): creates its two collections (strict $jsonSchema validators) and indexes. Idempotent; never
// drops, renames or modifies anything — an existing collection whose validator differs is REPORTED, an index name that exists
// with other options stops the run (MongoDB refuses it), exactly like db/bootstrap.js. Run it BEFORE deploying the code that
// uses them (spec 18 §9). Never reads server/.env.
//
//   node scripts/conversion-collections.js --dry-run
//        prints the exact definitions (collections, validators, indexes) and exits; no connection.
//   node scripts/conversion-collections.js --dry-run --local --db <name>
//   node scripts/conversion-collections.js --dry-run --uri-env <VARIABLE> --db <name> [--remote-confirm <name>]
//        read-only: also lists what exists and what --apply would create.
//   node scripts/conversion-collections.js --apply  (same connection options)    creates what is missing, then verifies
//   node scripts/conversion-collections.js --apply --migrate (same options)       also brings a database made with an EARLIER
//        definition up to date: collMod to the current validators, and removes the obsolete index uniq_active_column after
//        uniq_active_board exists. Refused while any job is active. (Only local test databases can have the old definition:
//        nothing was ever created in production.)
//   node scripts/conversion-collections.js --verify (same connection options)    read-only check; exit code 1 on any problem
//
//   --local                 the local test instance (.env.migration-test at the repository root, loopback only)
//   --uri-env <VARIABLE>    the connection string is read from that environment variable (never from a file or the command line)
//   --db <name>             the database (required with a connection)
//   --remote-confirm <name> required, and equal to --db, for any host other than 127.0.0.1 / localhost
// Output names collections, indexes and counts only; the connection string is never printed.
"use strict";
const fs = require("fs");
const path = require("path");
const { MongoClient } = require("mongodb");
const { CONVERSION_COLLECTIONS, CONVERSION_INDEXES, OBSOLETE_INDEXES, JOB_VALIDATOR, BACKUP_VALIDATOR, VALIDATION, ensureConversionCollections, verifyConversionCollections } = require("../src/conversion/collections");

const ROOT = path.resolve(__dirname, "../..");

// The exact definitions, as JSON (what --dry-run prints and what --apply creates).
function definitions() {
  return {
    collections: [
      { name: CONVERSION_COLLECTIONS.jobs, options: { validator: JOB_VALIDATOR, ...VALIDATION } },
      { name: CONVERSION_COLLECTIONS.backups, options: { validator: BACKUP_VALIDATOR, ...VALIDATION } }
    ],
    indexes: Object.entries(CONVERSION_INDEXES).flatMap(([collection, specs]) => specs.map(({ name, key, ...options }) => ({ collection, name, key, options })))
  };
}

// Read-only: what exists and what --apply would do.
async function plan(db) {
  const defs = definitions();
  const existing = new Map((await db.listCollections({}, { nameOnly: false }).toArray()).map((c) => [c.name, c]));
  const out = { createCollections: [], validatorDiffers: [], createIndexes: [], indexConflicts: [], obsoleteIndexes: [], present: [] };
  for (const c of defs.collections) {
    const found = existing.get(c.name);
    if (!found) out.createCollections.push(c.name);
    else if (found.options && JSON.stringify(found.options.validator ?? null) !== JSON.stringify(c.options.validator)) out.validatorDiffers.push(c.name);
    else out.present.push(c.name);
  }
  for (const i of defs.indexes) {
    let list = [];
    if (existing.has(i.collection)) { try { list = await db.collection(i.collection).listIndexes().toArray(); } catch { list = []; } }
    const same = list.find((x) => x.name === i.name);
    if (!same) { out.createIndexes.push(`${i.collection}.${i.name}`); continue; }
    const differs = JSON.stringify(same.key) !== JSON.stringify(i.key) || Object.entries(i.options).some(([k, v]) => JSON.stringify(same[k]) !== JSON.stringify(v));
    (differs ? out.indexConflicts : out.present).push(`${i.collection}.${i.name}`);
  }
  for (const o of OBSOLETE_INDEXES) {
    if (!existing.has(o.collection)) continue;
    let list = [];
    try { list = await db.collection(o.collection).listIndexes().toArray(); } catch { list = []; }
    const found = list.find((x) => x.name === o.name);
    if (found && JSON.stringify(found.key) === JSON.stringify(o.key)) out.obsoleteIndexes.push(`${o.collection}.${o.name}`);
  }
  return out;
}

// --migrate: an earlier definition → the current one. Validators by collMod (documents are not rewritten), then the
// obsolete index is dropped — only after its replacement exists (ensureConversionCollections ran first). Refused while a job
// is active (its document might not fit a changed validator mid-run).
async function migrate(db, before) {
  const jobs = db.collection(CONVERSION_COLLECTIONS.jobs);
  if (before.validatorDiffers.length || before.obsoleteIndexes.length) {
    const active = await jobs.countDocuments({ active: true });
    if (active) throw new Error(`${active} conversion job(s) are active. Let them finish or cancel them, then migrate. Nothing was changed.`);
  }
  const validators = { [CONVERSION_COLLECTIONS.jobs]: JOB_VALIDATOR, [CONVERSION_COLLECTIONS.backups]: BACKUP_VALIDATOR };
  const updated = [], dropped = [];
  for (const full of before.obsoleteIndexes) {
    const o = OBSOLETE_INDEXES.find((x) => `${x.collection}.${x.name}` === full);
    await db.collection(o.collection).dropIndex(o.name);
    dropped.push(full);
  }
  for (const name of before.validatorDiffers) {
    try { await db.command({ collMod: name, validator: validators[name], ...VALIDATION }); updated.push(name); }
    catch (error) {
      if (error?.code === 13) throw new Error(`Updating the validator of ${name} needs a database user allowed to run collMod (the dbAdmin role).${dropped.length ? ` Already done: removed ${dropped.join(", ")}.` : ""}`);
      throw error;
    }
  }
  return { validatorsUpdated: updated, obsoleteDropped: dropped };
}

async function apply(db, { migrate: doMigrate = false } = {}) {
  const before = await plan(db);
  if (before.indexConflicts.length) throw new Error(`index name conflict (same name, other definition): ${before.indexConflicts.join(", ")}. Nothing was changed.`);
  if (doMigrate && (before.validatorDiffers.length || before.obsoleteIndexes.length) && await db.collection(CONVERSION_COLLECTIONS.jobs).countDocuments({ active: true })) throw new Error("Conversion jobs are active. Let them finish or cancel them, then migrate. Nothing was changed.");
  const result = await ensureConversionCollections(db);
  const migrated = doMigrate ? await migrate(db, before) : null;
  const check = await verifyConversionCollections(db);
  return { before, created: result.created, validatorMismatches: doMigrate ? [] : result.mismatched, indexesEnsured: result.indexes, ...(migrated ? { migrated } : {}), verify: check };
}

function parseArgs(argv) {
  const args = { mode: null, local: false, uriEnv: null, db: null, remoteConfirm: null, migrate: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--dry-run" || a === "--apply" || a === "--verify") { if (args.mode) throw new Error("Choose one of --dry-run, --apply, --verify."); args.mode = a.slice(2); }
    else if (a === "--local") args.local = true;
    else if (a === "--migrate") args.migrate = true;
    else if (a === "--uri-env") args.uriEnv = argv[++i];
    else if (a === "--db") args.db = argv[++i];
    else if (a === "--remote-confirm") args.remoteConfirm = argv[++i];
    else throw new Error(`Unknown option ${a}`);
  }
  if (!args.mode) throw new Error("Choose one of --dry-run, --apply, --verify.");
  if (args.local && args.uriEnv) throw new Error("Use --local or --uri-env, not both.");
  if (args.migrate && args.mode !== "apply") throw new Error("--migrate goes with --apply.");
  if ((args.local || args.uriEnv) && !/^[A-Za-z0-9_-]{1,63}$/.test(args.db || "")) throw new Error("--db <name> is required with a connection.");
  if (args.mode !== "dry-run" && !args.local && !args.uriEnv) throw new Error(`--${args.mode} needs --local or --uri-env <VARIABLE>.`);
  return args;
}

function connectionString(args) {
  let uri;
  if (args.local) {
    const file = path.join(ROOT, ".env.migration-test");
    if (!fs.existsSync(file)) throw new Error("No .env.migration-test (node scripts/migration-test-db.js init).");
    uri = (/^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.readFileSync(file, "utf8")) || [])[1];
  } else uri = process.env[args.uriEnv];
  if (!uri) throw new Error("No connection string found.");
  let hosts;
  try { hosts = uri.replace(/^mongodb(\+srv)?:\/\//, "").split("@").pop().split("/")[0].split(",").map((h) => h.split(":")[0].toLowerCase()); } catch { throw new Error("The connection string can't be read."); }
  const loopback = hosts.every((h) => h === "127.0.0.1" || h === "localhost");
  if (args.local && !loopback) throw new Error("--local must point at this machine.");
  if (!loopback && args.remoteConfirm !== args.db) throw new Error(`This is not a local database. Repeat the database name with --remote-confirm ${args.db} to continue.`);
  return uri;
}

async function main(argv = process.argv.slice(2), out = (s) => process.stdout.write(`${s}\n`)) {
  const args = parseArgs(argv);
  if (args.mode === "dry-run" && !args.local && !args.uriEnv) { out(JSON.stringify(definitions(), null, 2)); return 0; }
  const client = new MongoClient(connectionString(args), { serverSelectionTimeoutMS: 8000 });
  await client.connect();
  try {
    const db = client.db(args.db);
    if (args.mode === "dry-run") { out(JSON.stringify({ database: args.db, definitions: definitions(), plan: await plan(db) }, null, 2)); return 0; }
    if (args.mode === "verify") { const v = await verifyConversionCollections(db); out(JSON.stringify({ database: args.db, ...v }, null, 2)); return v.ok ? 0 : 1; }
    const r = await apply(db, { migrate: args.migrate });
    out(JSON.stringify({ database: args.db, ...r }, null, 2));
    return r.verify.ok && !r.validatorMismatches.length ? 0 : 1;
  } finally { await client.close(); }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => { process.stderr.write(`conversion-collections: ${String(error?.message || error).replace(/mongodb(\+srv)?:\/\/\S+/g, "<uri>")}\n`); process.exitCode = 1; });
}

module.exports = { definitions, plan, apply, migrate, parseArgs, main };
