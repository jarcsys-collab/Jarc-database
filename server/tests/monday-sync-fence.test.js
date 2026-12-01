// Review 34 M5: the monday.com sync's updates no longer share ONE 5 s deadline for a whole page. Each update's fence starts
// from the latest board read (re-read when half the fence has passed), so a slow page of 100 updates completes; a column
// locked or redefined mid-page still stops the page (409, the sync retries). Stub repositories, no network, synthetic data.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { mapColumns } = require("../src/integrations/monday/mapping");
const { MondayIntegration } = require("../src/integrations/monday/service");
const { FENCE_MS } = require("../src/conversion/write-guard");

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
function harness({ perUpdateMs, onRead = () => {} }) {
  const { columns, plan } = mapColumns({ columns: [{ id: "text", title: "Note", type: "text" }] });
  const board = { _id: new ObjectId(), workspaceId: new ObjectId(), columns: structuredClone(columns) }; // [Item, m_text]
  const boardMap = { sourceId: "900", plan, columns };
  const mappings = [], writes = [];
  let reads = 0;
  const repos = {
    boards: { findById: async () => { reads += 1; return onRead(reads, structuredClone(board)) || structuredClone(board); } },
    integrations: { listMappings: async () => mappings, insertMappings: async (l) => { mappings.push(...l); }, updateMapping: async () => {} },
    records: {
      insertMany: async () => {},
      collection: {
        updateOne: async (filter) => {
          const deadline = filter.$and?.[1]?.$expr?.$lt?.[1];
          writes.push({ at: Date.now(), deadline: deadline instanceof Date ? deadline.getTime() : null });
          await pause(perUpdateMs);
          return { matchedCount: 1 };
        },
        countDocuments: async () => 1
      }
    }
  };
  const service = new MondayIntegration({ repos, connection: { withTransaction: async (fn) => fn(undefined) }, logger: { warn() {}, info() {}, log() {}, error() {} } });
  const items = Array.from({ length: 100 }, (_, i) => ({ id: String(i + 1), name: `Item ${i + 1}`, state: "active", updated_at: "2026-02-01T00:00:00Z", column_values: [{ id: "text", text: `v${i}`, value: null }] }));
  for (const it of items) mappings.push({ _id: new ObjectId(), provider: "monday", kind: "item", sourceId: it.id, targetId: new ObjectId(), boardId: board._id, sourceUpdatedAt: new Date("2026-01-01T00:00:00Z") });
  return { service, board, boardMap, items, writes, reads: () => reads };
}

test("a page of 100 updates taking longer than 5 s: every update is sent with time left on its own fence (no shared deadline)", async () => {
  const h = harness({ perUpdateMs: 60 }); // 100 × 60 ms ≈ 6 s > FENCE_MS
  const t0 = Date.now();
  await h.service.upsertItems(h.board, h.boardMap, h.items);
  assert.ok(Date.now() - t0 > FENCE_MS, "the page really took longer than the fence");
  assert.equal(h.writes.length, 100);
  for (const w of h.writes) assert.ok(w.deadline - w.at >= FENCE_MS / 2 - 50, `each update is sent with at least half a fence left (${w.deadline - w.at} ms)`);
  assert.ok(h.reads() >= 3, "the board is re-read as the page goes on (one read per half fence)");
});

test("a lock or a redefinition of a synced column mid-page stops the page at the next re-read (409), nothing after it is written", async () => {
  for (const change of ["lock", "redefine"]) {
    const h = harness({ perUpdateMs: 60, onRead: (n, b) => {
      if (n < 2) return b;
      const key = b.columns[1].key;
      if (change === "lock") b.columnMeta = { [key]: { lock: { jobId: new ObjectId(), to: "number" } } };
      else b.columns[1] = { ...b.columns[1], type: "number" };
      return b;
    } });
    await assert.rejects(h.service.upsertItems(h.board, h.boardMap, h.items), (e) => e.status === 409 && (change === "lock" ? e.code === "COLUMN_CONVERTING" : e.code === "CONFLICT"), change);
    assert.ok(h.writes.length > 0 && h.writes.length < 100, `${change}: stopped part-way (${h.writes.length} written before the re-read)`);
  }
});

// The page's NEW records (one transaction: records + mappings) get their own fence too: listing the mappings first took
// longer than half the fence, so the board is read again right before the creates and their deadline starts there.
function createHarness({ listMs, onRead = () => {} }) {
  const { columns, plan } = mapColumns({ columns: [{ id: "text", title: "Note", type: "text" }] });
  const board = { _id: new ObjectId(), workspaceId: new ObjectId(), columns: structuredClone(columns) };
  const inserted = [], fences = [];
  let reads = 0;
  const repos = {
    boards: { findById: async () => { reads += 1; const b = structuredClone(board); return onRead(reads, b) || b; } },
    integrations: { listMappings: async () => { await pause(listMs); return []; }, insertMappings: async () => {}, updateMapping: async () => {} },
    records: {
      insertMany: async (docs) => { inserted.push(...docs); },
      collection: { findOne: async (q) => { const d = q.$expr?.$lt?.[1]; fences.push({ at: Date.now(), deadline: d instanceof Date ? d.getTime() : null }); return d instanceof Date && Date.now() < d.getTime() ? { _id: q._id } : null; } }
    }
  };
  const service = new MondayIntegration({ repos, connection: { withTransaction: async (fn) => fn(undefined) }, logger: { warn() {}, info() {}, log() {}, error() {} } });
  const items = Array.from({ length: 20 }, (_, i) => ({ id: String(i + 1), name: `New ${i + 1}`, state: "active", updated_at: "2026-02-01T00:00:00Z", column_values: [{ id: "text", text: `v${i}`, value: null }] }));
  return { service, board, boardMap: { sourceId: "900", plan, columns }, items, inserted, fences, reads: () => reads };
}

test("new records of a page get their own fence: a slow mappings read before them (> half the fence) re-reads the board and restarts the deadline", async () => {
  const h = createHarness({ listMs: FENCE_MS / 2 + 600 });
  assert.equal(await h.service.upsertItems(h.board, h.boardMap, h.items), 20);
  assert.equal(h.inserted.length, 20);
  assert.equal(h.reads(), 2, "read at the page start, and again right before the creates");
  assert.ok(h.fences[0].deadline - h.fences[0].at >= FENCE_MS - 200, `the creates' fence starts at that re-read (${h.fences[0].deadline - h.fences[0].at} ms left)`);
});

test("new records: a lock (or redefinition) seen at that re-read refuses them all (409), nothing inserted", async () => {
  for (const change of ["lock", "redefine"]) {
    const h = createHarness({ listMs: FENCE_MS / 2 + 600, onRead: (n, b) => {
      if (n < 2) return b;
      const key = b.columns[1].key;
      if (change === "lock") b.columnMeta = { [key]: { lock: { jobId: new ObjectId(), to: "number" } } }; else b.columns[1] = { ...b.columns[1], type: "number" };
      return b;
    } });
    await assert.rejects(h.service.upsertItems(h.board, h.boardMap, h.items), (e) => e.status === 409, change);
    assert.equal(h.inserted.length, 0, change);
  }
});
