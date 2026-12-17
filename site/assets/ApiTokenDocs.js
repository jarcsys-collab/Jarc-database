// Developer → Documentation. Text only: placeholders stand in for every secret, and the base URL is this server's own.
// Every path and field here is checked against the real API by server/tests/api-tokens.test.js.
const ApiTokenDocs = {
  // Copy-ready integration examples for one board (placeholders for every secret). PRIMARY (m, jsExport, python):
  // the export endpoint, no dates, complete only with the last line {"type":"end","complete":true}; a missing end line is a
  // failure (thrown error / exit code 1). QUICK CHECK (curlExport): one export response, exit 1 without the complete end line;
  // it doesn't continue, retry or de-duplicate. ADVANCED (automate, n8n, apps, postman): page through /records where the client can't
  // stream; a finished loop means only that this paged query is finished. Each retries 429/503 after Retry-After, follows
  // continuations, and keeps each record once (by id). Tested: server/tests/api-docs-node-example.test.js and
  // api-docs-examples-real.test.js (the primary Node.js and Python scripts against the real app).
  examples(base, boardId = "BOARD_ID") {
    const board = `${base}/api/v1/external/boards/${encodeURIComponent(boardId)}`, records = `${board}/records`;
    const m = `// In Power BI or Excel: Get data → Blank query → Advanced editor.
// Store the key in a parameter named JarcToken, and when asked for credentials choose Anonymous.
// Reads EVERY record with the export endpoint (no dates, no page size; one JSON object per line). It loads a table
// only when the export ends with {"type":"end","complete":true}; otherwise the refresh fails, so a partial table is
// never loaded. An end line with "complete":false (the 10-minute response limit) continues from its cursor; a
// response with no end line at all (cut off) fails the refresh. 429 and 503 wait Retry-After, then retry.
let
    BoardUrl = "${board}",
    Export = (cursor as nullable text, attempt as number) =>
        let
            Raw = Web.Contents(BoardUrl, [
                RelativePath = "records/export",
                Query = if cursor = null then [] else [cursor = cursor],
                Headers = [Authorization = "Bearer " & JarcToken, Accept = "application/x-ndjson"],
                Timeout = #duration(0, 0, 15, 0),
                ManualStatusHandling = {429, 503},
                IsRetry = attempt > 0
            ]),
            Status = Value.Metadata(Raw)[Response.Status],
            Wait = Number.From(Record.FieldOrDefault(Value.Metadata(Raw)[Headers], "Retry-After", "60")),
            Items = List.Transform(List.Select(Lines.FromBinary(Raw, null, null, TextEncoding.Utf8), each Text.Trim(_) <> ""), Json.Document),
            Ends = List.Select(Items, each _[#"type"] = "end"),
            Checkpoints = List.Select(Items, each _[#"type"] = "checkpoint"),
            End = if List.IsEmpty(Ends) then null else List.Last(Ends),
            Result = [
                Records = List.Transform(List.Select(Items, each _[#"type"] = "record"), each _[record]),
                Complete = End <> null and Record.FieldOrDefault(End, "complete") = true,
                Cursor = if End <> null and Record.FieldOrDefault(End, "cursor") <> null then End[cursor]
                         else if List.IsEmpty(Checkpoints) then cursor else List.Last(Checkpoints)[cursor]
            ]
        in
            if Status = 429 or Status = 503 then
                (if attempt >= 5 then error "JARC answered " & Text.From(Status) & " five times in a row. Try again later."
                 else Function.InvokeAfter(() => @Export(cursor, attempt + 1), #duration(0, 0, 0, Wait)))
            else if End = null then error "The JARC export response ended without its end line (cut off): not every record was read."
            else Result,
    Responses = List.Generate(
        () => [Response = Export(null, 0), Round = 1],
        each _ <> null,
        each if _[Response][Complete] then null
             else if _[Round] >= 50 then error "The JARC export did not complete after 50 continuations: not every record was read."
             else [Response = Export(_[Response][Cursor], 0), Round = _[Round] + 1],
        each _[Response]
    ),
    Checked = if List.Last(Responses)[Complete] then Responses else error "The JARC export is incomplete: not every record was read.",
    Records = List.Combine(List.Transform(Checked, each _[Records])),
    AsTable = Table.FromRecords(Records, {"id", "groupId", "createdAt", "updatedAt", "values"}, MissingField.UseNull),
    Unique = Table.Distinct(AsTable, {"id"}),
    Columns = Json.Document(Web.Contents(BoardUrl, [
        RelativePath = "columns",
        Headers = [Authorization = "Bearer " & JarcToken, Accept = "application/json"]
    ]))[items],
    Expanded = Table.ExpandRecordColumn(Unique, "values", List.Transform(Columns, each _[id]), List.Transform(Columns, each _[name]))
in
    Expanded`;
    const automate = `{
  "type": "Http",
  "inputs": {
    "method": "GET",
    "uri": "${records}",
    "queries": {
      "limit": "500",
      "cursor": "@{variables('cursor')}"
    },
    "headers": {
      "Authorization": "Bearer @{parameters('JarcApiToken')}"
    },
    "retryPolicy": {
      "type": "fixed",
      "count": 5,
      "interval": "PT1M"
    }
  }
}`;
    const n8n = `ADVANCED: pages through /records (at most 500 records a page). A finished loop means this paged query is
finished, nothing more. To read every record, prefer the export endpoint from a script (Node.js or Python).

Method:  GET
URL:     ${records}

Authentication:  Generic Credential Type → Header Auth
  Name:   Authorization
  Value:  Bearer paste-your-key-here   (saved in n8n's encrypted credentials)

Send Query Parameters:
  limit = 500

Options → Pagination:
  Pagination Mode:   Update a Parameter in Each Request
  Type: Query   Name: cursor
  Value:             {{ $response.body.pagination.nextCursor }}
  Pagination Complete When:  Other
  Complete Expression:       {{ $response.body.pagination.nextCursor === null }}
  Limit Pages Fetched:       off   (a page limit would stop early and look complete)
  Interval Between Requests: 600 ms   (stays below 120 reads a minute)

Settings → Retry On Fail: on, Max Tries 5, Wait Between Tries 5000 ms (n8n's maximum: the tries span about 20 s,
  less than a 60-second Retry-After).
  A refused page (429 or 503) fails the node; the retry reads again from the first page, so nothing is repeated.
  So that a 429 doesn't end the read early, also set Settings → On Error: Continue (using error output), and
  connect that output to a Wait node (Resume: After Time Interval, 60 seconds) that leads back into this node.

Then a Code node (Run Once for All Items) proves the read is complete and keeps each record once:
  const pages = $input.all().map((item) => item.json);
  const last = pages[pages.length - 1];
  if (!last || last.pagination.nextCursor !== null || last.pagination.hasMore === true) throw new Error("JARC read incomplete: the last page says more records exist.");
  const byId = new Map();
  for (const page of pages) for (const record of page.items) byId.set(record.id, record);
  return [...byId.values()].map((json) => ({ json }));`;
    const apps = `// Google Apps Script. Store the key once: Project Settings → Script properties → JARC_API_TOKEN.
// ADVANCED: pages through /records, because Apps Script can't stream the export (6-minute runs, limited response size).
// It reads page by page (500 records each), writes each page to the sheet "JARC" and saves its place (the cursor) in
// script properties. Run it again, or give it a time-driven trigger, until it logs COMPLETE: only then has every page
// of this query been read; PARTIAL means it hasn't. A page read twice is written once (by record id).
const JARC_RECORDS_URL = "${records}";

function readJarcBoard() {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty("JARC_API_TOKEN");
  const book = SpreadsheetApp.getActive();
  const sheet = book.getSheetByName("JARC") || book.insertSheet("JARC");
  if (props.getProperty("JARC_STATE") !== "RUNNING") {   // a new read: start again from the first page
    sheet.clear();
    sheet.appendRow(["id", "groupId", "updatedAt", "values"]);
    props.setProperties({ JARC_STATE: "RUNNING", JARC_CURSOR: "" });
  }
  const seen = new Set(sheet.getRange(1, 1, sheet.getLastRow(), 1).getValues().map((row) => row[0]));
  const startedAt = Date.now();
  let cursor = props.getProperty("JARC_CURSOR") || "", retries = 0;
  while (Date.now() - startedAt < 4.5 * 60 * 1000) {   // stop well before the 6-minute limit
    const url = JARC_RECORDS_URL + "?limit=500" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
    const response = UrlFetchApp.fetch(url, { headers: { Authorization: "Bearer " + token }, muteHttpExceptions: true });
    const status = response.getResponseCode();
    if ((status === 429 || status === 503) && retries < 5) {
      const headers = response.getHeaders();
      retries += 1;
      Utilities.sleep(1000 * Math.min(Number(headers["Retry-After"] || headers["retry-after"]) || 60, 60));
      continue;   // the SAME page again
    }
    const body = JSON.parse(response.getContentText());
    if (status !== 200) throw new Error(status + " " + body.error.code + ": " + body.error.message);
    retries = 0;
    const rows = body.items.filter((r) => !seen.has(r.id)).map((r) => [r.id, r.groupId, r.updatedAt, JSON.stringify(r.values)]);
    rows.forEach((row) => seen.add(row[0]));
    if (rows.length) sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, 4).setValues(rows);
    if (body.pagination.nextCursor === null) {   // the last page: the read is complete
      if (body.pagination.hasMore === true) throw new Error("Incomplete: more records exist but no cursor was returned.");
      props.setProperties({ JARC_STATE: "COMPLETE", JARC_CURSOR: "" });
      console.log("COMPLETE: every page read, " + (sheet.getLastRow() - 1) + " records");
      return;
    }
    cursor = body.pagination.nextCursor;
    props.setProperty("JARC_CURSOR", cursor);   // saved after the page is written: the next run continues here
  }
  console.log("PARTIAL: stopped before Apps Script's time limit. Run readJarcBoard again to continue.");
}`;
    const jsExport = `// Node.js 18+, on your server (never in a web page). Keep the key in an environment variable or secret store.
// Run:  node export-board.js > board-records.json
// Reads EVERY record of one board with the export endpoint (no dates, no page size): one JSON object per line
// (NDJSON), streamed. Complete ONLY when the last line is {"type":"end","complete":true}:
// - an end line with "complete":false (the 10-minute response limit, a restart): continues at once from its cursor;
// - no end line at all (the connection dropped or the stream was cut off): NOT success. It retries from the last
//   checkpoint at most twice in a row, then throws, and the script exits with code 1;
// - 429 (also EXPORT_IN_PROGRESS: one export per key at a time) and 503: waits Retry-After, then asks again.
// Records that come again after a continuation are kept once (by id). Any other refusal is thrown.
const EXPORT_URL = "${records}/export";
const headers = { Authorization: \`Bearer \${process.env.JARC_API_TOKEN}\`, Accept: "application/x-ndjson" };
const pause = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
const MAX_BUSY = 5;      // 429/503 answers in a row
const MAX_STALLED = 2;   // attempts in a row that ended without a new checkpoint

// The response body, one parsed line at a time. A last line cut off by a dropped connection is ignored.
async function* ndjson(body) {
  const decoder = new TextDecoder();
  let buffered = "";
  for await (const chunk of body) {
    buffered += decoder.decode(chunk, { stream: true });
    for (let at = buffered.indexOf("\\n"); at >= 0; at = buffered.indexOf("\\n")) {
      const line = buffered.slice(0, at).trim();
      buffered = buffered.slice(at + 1);
      if (line) yield JSON.parse(line);
    }
  }
  const last = (buffered + decoder.decode()).trim();
  let item = null;
  try { item = last ? JSON.parse(last) : null; } catch { /* cut off: the checkpoint before it counts */ }
  if (item) yield item;
}

async function exportAllRecords() {
  const records = new Map();   // by record id: a continued export never duplicates a record
  let cursor = null, busy = 0, stalled = 0;
  for (;;) {
    const url = new URL(EXPORT_URL);
    if (cursor) url.searchParams.set("cursor", cursor);
    const from = cursor;
    let end = null, wait = null;
    try {
      const response = await fetch(url, { headers });
      if (response.status === 429 || response.status === 503) {
        wait = Number(response.headers.get("retry-after")) || 60;
      } else if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw Object.assign(new Error(\`\${response.status} \${body.error?.code}: \${body.error?.message}\`), { final: true });
      } else {
        for await (const line of ndjson(response.body)) {
          if (line.type === "record") records.set(line.record.id, line.record);
          else if (line.type === "checkpoint") cursor = line.cursor;
          else if (line.type === "end") end = line;
        }
      }
    } catch (error) {
      // fetch reports a failed or dropped connection as a TypeError (or an abort / time-out): continue below from the
      // last checkpoint seen. Anything else (a refusal, a bug) is thrown: the same request again can't help.
      const dropped = error instanceof TypeError || error.name === "AbortError" || error.name === "TimeoutError";
      if (error.final || !dropped) throw error;
    }
    if (end?.complete === true) return [...records.values()];   // the only proof that every record was read
    if (wait !== null) {                                          // 429 or 503: the same request after Retry-After
      if (++busy > MAX_BUSY) throw new Error("Export incomplete (busy): JARC kept answering 429/503. Not every record was read.");
      await pause(wait);
      continue;
    }
    busy = 0;
    if (end?.cursor) cursor = end.cursor;                         // complete:false (time limit, restart): continue
    stalled = cursor !== from ? 0 : stalled + 1;                  // no new checkpoint: one more failed attempt
    if (stalled > MAX_STALLED) throw new Error(\`Export incomplete (\${end ? end.reason : "no end line"}): the export never ended with {"type":"end","complete":true}. Not every record was read.\`);
    if (stalled) await pause(stalled);
  }
}

// As a script: the records as JSON on stdout, exit code 0 ONLY after {"type":"end","complete":true}; otherwise 1.
if (typeof module !== "undefined" && require.main === module) {
  exportAllRecords().then(
    (records) => { process.stdout.write(JSON.stringify(records)); console.error(\`COMPLETE: \${records.length} records\`); },
    (error) => { console.error(\`FAILED: \${error.message}\`); process.exitCode = 1; }
  );
}`;
    const python = `# Python 3 with requests, on your server. Keep the key in an environment variable or secret store.
# Run:  python export_board.py > board-records.json
# Reads EVERY record of one board with the export endpoint (no dates, no page size; NDJSON, read line by line).
# Complete ONLY when the last line is {"type": "end", "complete": true}:
# - an end line with "complete": false (the 10-minute response limit, a restart): continues at once from its cursor;
# - no end line at all (the connection dropped or the stream was cut off): NOT success. It retries from the last
#   checkpoint at most twice in a row, then raises, and the script exits with code 1;
# - 429 (also EXPORT_IN_PROGRESS: one export per key at a time) and 503: waits Retry-After, then asks again.
# Records that come again after a continuation are kept once (by id).
import json, os, sys, time
import requests

EXPORT_URL = "${records}/export"
HEADERS = {"Authorization": "Bearer " + os.environ["JARC_API_TOKEN"], "Accept": "application/x-ndjson"}
MAX_BUSY, MAX_STALLED = 5, 2  # 429/503 answers in a row; attempts in a row without a new checkpoint

def export_all_records():
    records, cursor, busy, stalled = {}, None, 0, 0  # records by id: a continued export never duplicates one
    while True:
        start, end, wait = cursor, None, None
        try:
            with requests.get(EXPORT_URL, headers=HEADERS, params={"cursor": cursor} if cursor else None,
                              stream=True, timeout=(10, 300)) as response:
                if response.status_code in (429, 503):
                    wait = float(response.headers.get("Retry-After") or 60)
                elif response.status_code != 200:
                    raise RuntimeError(f"JARC answered {response.status_code}: {response.text[:300]}")
                else:
                    for line in response.iter_lines():
                        if not line:
                            continue
                        item = json.loads(line)
                        if item["type"] == "record":
                            records[item["record"]["id"]] = item["record"]
                        elif item["type"] == "checkpoint":
                            cursor = item["cursor"]
                        elif item["type"] == "end":
                            end = item
        except (requests.ConnectionError, requests.Timeout, requests.exceptions.ChunkedEncodingError, json.JSONDecodeError):
            pass  # the connection dropped: continue from the last checkpoint
        if end and end.get("complete") is True:
            return list(records.values())  # the only proof that every record was read
        if wait is not None:  # 429 or 503: the same request after Retry-After
            busy += 1
            if busy > MAX_BUSY:
                raise RuntimeError("JARC export incomplete (busy): JARC kept answering 429/503. Not every record was read.")
            time.sleep(wait)
            continue
        busy = 0
        if end and end.get("cursor"):
            cursor = end["cursor"]  # complete: false (time limit, restart): continue
        stalled = 0 if cursor != start else stalled + 1  # no new checkpoint: one more failed attempt
        if stalled > MAX_STALLED:
            reason = end.get("reason") if end else "no end line"
            raise RuntimeError(f'JARC export incomplete ({reason}): the export never ended with {{"type": "end", "complete": true}}. Not every record was read.')
        if stalled:
            time.sleep(stalled)

if __name__ == "__main__":
    # As a script: the records as JSON on stdout, exit code 0 ONLY after {"type": "end", "complete": true}; otherwise 1.
    try:
        all_records = export_all_records()
    except Exception as error:
        sys.exit(f"FAILED: {error}")
    json.dump(all_records, sys.stdout)
    print(f"COMPLETE: {len(all_records)} records", file=sys.stderr)`;
    const postman = `ADVANCED: one Postman request shows ONE page of /records (at most 500 records): it is not all the data.
To read every page, run the request in the Collection Runner with the script below; to save a whole board
to a file, use the export endpoint instead (see cURL).

1. Environments → add a variable JARC_API_TOKEN, type "secret", holding the key.
   Collection → Variables → add jarcCursor with an empty value (empty = the first page).
2. New request:  GET ${records}?limit=500&cursor={{jarcCursor}}
3. Authorization tab → Type: Bearer Token → Token: {{JARC_API_TOKEN}}
4. Scripts → Post-response (follows nextCursor; 429/503 wait Retry-After and ask for the SAME page again):

const code = pm.response.code;
const retries = Number(pm.collectionVariables.get("jarcRetries") || 0);
if ((code === 429 || code === 503) && retries < 5) {
  pm.collectionVariables.set("jarcRetries", retries + 1);
  const wait = Number(pm.response.headers.get("Retry-After")) || 60;
  setTimeout(() => pm.execution.setNextRequest(pm.info.requestName), wait * 1000);
} else {
  pm.collectionVariables.set("jarcRetries", 0);
  pm.test("page read", () => pm.response.to.have.status(200));
  const { pagination } = pm.response.json();
  if (pagination.nextCursor) {
    pm.collectionVariables.set("jarcCursor", pagination.nextCursor);
    pm.execution.setNextRequest(pm.info.requestName);
  } else {
    pm.collectionVariables.set("jarcCursor", "");
    pm.test("complete: the last page says no more records", () => pm.expect(pagination.hasMore).to.not.equal(true));
  }
}

5. Don't export or share the environment with the secret in it.`;
    const curlExport = `# QUICK CHECK: detects an incomplete export; it doesn't continue, retry or de-duplicate. To retrieve every
# record, use the Node.js, Python or Power BI example.
# One export response (no dates, no page size), saved to board.ndjson (one JSON object per line):
curl -sS -N --fail-with-body -H "Authorization: Bearer $JARC_API_TOKEN" \\
  "${records}/export" -o board.ndjson

# Complete ONLY if the last line is the end line with "complete":true. Anything else is a FAILURE:
tail -n 1 board.ndjson | grep -q '^{"type":"end","complete":true' \\
  || { echo "INCOMPLETE: no complete end line, not every record was read" >&2; exit 1; }
# To continue instead: take the cursor of a "complete":false end line (or of the last checkpoint when there is
# no end line), append, and keep each record id once when you load the file. On 429 or 503 wait Retry-After first:
#   curl -sS -N --fail-with-body -H "Authorization: Bearer $JARC_API_TOKEN" "${records}/export?cursor=CURSOR" >> board.ndjson`;
    return { m, automate, n8n, apps, jsExport, python, postman, curlExport };
  },
  // connectOn: Connect is switched on (/features connectBoards); off: the text is exactly as before Connect.
  // keysViewable: the server keeps encrypted copies of new keys (the key list's keysViewable), so an owner can see their own key
  // again; off: the text is exactly as before.
  html(esc, base, { connectOn = false, keysViewable = false } = {}) {
    const api = `${base}/api/v1/external`;
    const code = (id, label, text) => `<figure class="apitok-code"><figcaption><span>${esc(label)}</span><button type="button" class="button secondary" data-action="apitok-copy-example" data-example="${id}">Copy</button></figcaption><pre id="apitok-example-${id}" tabindex="0"><code>${esc(text)}</code></pre></figure>`;
    const row = (cells) => `<tr>${cells.map((c, i) => `<td${i === 0 ? ' class="apitok-nowrap"' : ""}>${c}</td>`).join("")}</tr>`;
    const table = (head, rows) => `<div class="apitok-table-scroll" tabindex="0"><table class="apitok-doc-table"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map(row).join("")}</tbody></table></div>`;
    const c = (t) => `<code>${esc(t)}</code>`;
    const curl = `# Set the token in your shell first, so it isn't saved in your scripts:\n#   export JARC_API_TOKEN="paste-your-token-here"\n# ADVANCED: this shows ONE page of /records (at most 500 records), never all the data. For every record use\n# GET …/records/export (see Reading all records), or repeat this request with &cursor=<pagination.nextCursor>\n# until nextCursor is null (then only this paged query is finished).\ncurl -H "Authorization: Bearer $JARC_API_TOKEN" \\\n  "${api}/boards/BOARD_ID/records?limit=500"`;
    // Node.js examples. server/tests/api-docs-node-example.test.js and api-tokens.test.js run them exactly as shown here.
    const js = `// Run this on your server. Never put a token in a web page or public JavaScript.\nconst BASE = "${api}";\nconst headers = { Authorization: \`Bearer \${process.env.JARC_API_TOKEN}\` };\nconst pause = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));\n\n// ADVANCED: pages through /records (for every record, prefer the export). Every page of one paged query, by following\n// pagination.nextCursor until it is null: the list is returned only when this query is finished. Anything that stops\n// the read early (an error, or 429/503 five times in a row) is thrown, never a partial list.\nasync function allRecords(boardId) {\n  const records = new Map();   // by record id: each record once\n  let cursor = null, retries = 0;\n  for (;;) {\n    const url = new URL(\`\${BASE}/boards/\${boardId}/records\`);\n    url.searchParams.set("limit", "500");\n    if (cursor) url.searchParams.set("cursor", cursor);\n    const response = await fetch(url, { headers });\n    if ((response.status === 429 || response.status === 503) && retries < 5) {\n      // Too many requests, or JARC is briefly unavailable: wait, then ask for the SAME page again.\n      retries += 1;\n      await pause(Number(response.headers.get("retry-after")) || 60);\n      continue;\n    }\n    const body = await response.json();\n    if (!response.ok) throw new Error(\`\${body.error.code}: \${body.error.message}\`);\n    retries = 0;\n    for (const record of body.items) records.set(record.id, record);\n    // Complete: the last page has no nextCursor and hasMore is false (pagination.complete is true).\n    if (!body.pagination.nextCursor) {\n      if (body.pagination.hasMore === true) throw new Error("Incomplete: more records exist but no cursor was returned.");\n      return [...records.values()];\n    }\n    cursor = body.pagination.nextCursor;\n  }\n}`;
    const jsWrite = `// Run this on your server, with a key that has "Read and write records" access.\n// Keep the key in an environment variable or secret manager: never in a web page, an app or source control.\nconst { randomUUID } = require("node:crypto");\nconst BASE = "${api}";\nconst KEY = process.env.JARC_API_TOKEN;\nconst pause = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));\n\n// One request, retried on a network error, 429, 503 or IDEMPOTENCY_IN_PROGRESS: the SAME method, body and\n// Idempotency-Key every time, so a retry can never create a second record. Never switch to a new key on\n// 409 IDEMPOTENCY_IN_PROGRESS or on a network error: the first attempt may have created the record already.\nasync function send(method, path, body, idempotencyKey) {\n  for (let attempt = 1; ; attempt++) {\n    let response;\n    try {\n      response = await fetch(BASE + path, {\n        method,\n        headers: {\n          Authorization: \`Bearer \${KEY}\`,\n          ...(body === undefined ? {} : { "Content-Type": "application/json" }),\n          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {})\n        },\n        body: body === undefined ? undefined : JSON.stringify(body)\n      });\n    } catch (networkError) {\n      // The record may already exist: retry with the SAME key (JARC then returns it instead of creating another).\n      if (attempt >= 5) throw networkError;\n      await pause(2 ** attempt);\n      continue;\n    }\n    const data = await response.json().catch(() => ({}));\n    const code = data.error ? data.error.code : undefined;\n    const inProgress = code === "IDEMPOTENCY_IN_PROGRESS";\n    const retry = response.status === 429 || response.status === 503 || inProgress;\n    // IN_PROGRESS: the first attempt holds the key for up to 30 seconds, so keep waiting Retry-After with the SAME key.\n    if (retry && attempt < (inProgress ? 20 : 5)) {\n      await pause(Number(response.headers.get("retry-after")) || 2 ** attempt);\n      continue;\n    }\n    if (!response.ok) {\n      const error = new Error(\`\${response.status} \${code}: \${data.error ? data.error.message : ""}\`);\n      Object.assign(error, { status: response.status, code, details: data.error ? data.error.details : undefined });\n      throw error;\n    }\n    return data;\n  }\n}\n\n// Create. Make ONE attempt per new record, before the first try, and store it (the key AND its time) with your\n// own copy of the data, so a restarted process can retry that same create. firstUsedAt is set when the attempt is\n// made, never later than the key's first use, so the 24-hour check below errs on the safe side.\nfunction newCreateAttempt() {\n  return { idempotencyKey: randomUUID(), firstUsedAt: new Date() };\n}\n\n// JARC guarantees no second record for 24 hours from the key's first use. Retry only well inside that time.\nconst RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;\n\nfunction reconciliationRequired(reason, attempt, cause) {\n  const error = new Error(\`Reconciliation required (\${reason}): find out what happened to the original create before sending another.\`);\n  Object.assign(error, { code: "RECONCILIATION_REQUIRED", reason, attempt, cause });\n  return error;\n}\n\n// Sends the create, or retries it with the SAME key and body. It never makes a new key and never creates again on\n// its own: if the key's first-use time is unknown or near 24 hours, it throws RECONCILIATION_REQUIRED instead.\n// Then reconcile (findByReference below, a person or your own system) before any other create.\n// attempt is REQUIRED: pass the stored one, so a retry can never silently get a new key.\nasync function createRecord(boardId, values, attempt) {\n  if (!attempt || typeof attempt.idempotencyKey !== "string") throw new TypeError("createRecord needs the attempt you stored: newCreateAttempt() for a new record, or the saved attempt for a retry.");\n  const first = attempt.firstUsedAt;\n  if (!(first instanceof Date) || Number.isNaN(first.getTime())) throw reconciliationRequired("first_use_unknown", attempt);\n  if (Date.now() - first.getTime() > RETRY_WINDOW_MS) throw reconciliationRequired("key_expired", attempt);\n  const { record } = await send("POST", \`/boards/\${boardId}/records\`, { values }, attempt.idempotencyKey);\n  return record;\n}\n\n// Reconcile: look for records that carry your own reference (an order number) in one of their columns. The\n// reference helps you FIND a record; JARC does not enforce that it is unique. The API can't search by value, so\n// this lists the records changed since just before the first try (archived ones too), page by page, and compares.\n// It never creates anything. Three outcomes:\n//   { outcome: "found", records }      one or more records carry the reference\n//   { outcome: "not_found" }           every page was read without an error and none carries it. A create still\n//                                      running could appear later: decide yourself, never create automatically.\n//   { outcome: "inconclusive", error } an error, a timeout or the page limit stopped it: stop and reconcile.\nasync function findByReference(boardId, columnId, reference, firstUsedAt, maxPages = 200) {\n  const known = firstUsedAt instanceof Date && !Number.isNaN(firstUsedAt.getTime());\n  // By last change, a record edited during the read can come again on a later page: keep its last copy, once.\n  const matches = new Map();\n  let cursor = null;\n  try {\n    for (let pageNumber = 1; pageNumber <= maxPages; pageNumber++) {\n      const query = new URLSearchParams({ columns: columnId, includeArchived: "true", limit: "500" });\n      if (known) query.set("updatedSince", new Date(firstUsedAt.getTime() - 60 * 1000).toISOString());\n      if (cursor) query.set("cursor", cursor);\n      const page = await send("GET", \`/boards/\${boardId}/records?\${query}\`);\n      for (const record of page.items) {\n        matches.delete(record.id);\n        if (record.values[columnId] === reference) matches.set(record.id, record);\n      }\n      if (!page.pagination.nextCursor) return matches.size ? { outcome: "found", records: [...matches.values()] } : { outcome: "not_found" };\n      cursor = page.pagination.nextCursor;\n    }\n    return { outcome: "inconclusive", error: new Error("Stopped at the page limit: not every record was read.") };\n  } catch (error) {\n    return { outcome: "inconclusive", error };\n  }\n}\n\n// Update: send the version you read. 409 VERSION_CONFLICT means someone changed the record first, and\n// 409 COLUMN_CHANGED that a column changed type while saving (nothing was written in either case):\n// read it again, decide whether your change still applies, and try again with the new version.\nasync function updateRecord(recordId, change) {\n  for (let attempt = 1; attempt <= 3; attempt++) {\n    const { record } = await send("GET", \`/records/\${recordId}\`);\n    const values = change(record);\n    try {\n      return (await send("PATCH", \`/records/\${recordId}\`, { expectedVersion: record.version, values })).record;\n    } catch (error) {\n      if (error.code !== "VERSION_CONFLICT" && error.code !== "COLUMN_CHANGED") throw error;\n    }\n  }\n  throw new Error("The record kept changing. Try again later.");\n}\n\n// Archive (the API never deletes): also with the version you read. Archived records are read with\n// includeArchived=true; 409 ALREADY_ARCHIVED means it is done already.\nasync function archiveRecord(recordId) {\n  for (let attempt = 1; attempt <= 3; attempt++) {\n    const { record } = await send("GET", \`/records/\${recordId}?includeArchived=true\`);\n    if (record.archived) return record;\n    try {\n      return (await send("POST", \`/records/\${recordId}/archive\`, { expectedVersion: record.version })).record;\n    } catch (error) {\n      if (error.code === "ALREADY_ARCHIVED") return { ...record, archived: true };\n      if (error.code !== "VERSION_CONFLICT") throw error;\n    }\n  }\n  throw new Error("The record kept changing. Try again later.");\n}\n\n// For example:\n//   const attempt = newCreateAttempt();   // store it with your data before the first try\n//   (createRecord requires the attempt; every retry passes the SAME stored attempt, never a new one)\n//   const created = await createRecord("BOARD_ID", { COLUMN_ID: "New item", ORDER_COLUMN_ID: "ORDER-1042" }, attempt);\n//   After RECONCILIATION_REQUIRED, or no answer at all:\n//   const result = await findByReference("BOARD_ID", "ORDER_COLUMN_ID", "ORDER-1042", attempt.firstUsedAt);\n//   Then a person or your own system decides. This code never creates again by itself, not even after "not_found".\n//   await updateRecord(created.id, () => ({ STATUS_COLUMN_ID: "Done" }));`;
    // Complete-read examples (Power Query, Power Automate, n8n, Apps Script, Node.js export, Python, Postman, cURL export),
    // shared with Create API key → Connect an application (ApiKeyWizard.js) so both always show the same tested code.
    const { m, automate, n8n, apps, postman, jsExport, python, curlExport } = ApiTokenDocs.examples(base);
    const example = `{\n  "items": [\n    {\n      "id": "665f0c2a9b1e8a0012ab34cd",\n      "workspaceId": "665f0c2a9b1e8a0012ab3400",\n      "boardId": "665f0c2a9b1e8a0012ab3411",\n      "groupId": "group-1",\n      "position": 1000,\n      "archived": false,\n      "values": { "serial": "Example item", "status": "Done", "amount": 125 },\n      "createdAt": "2026-01-15T09:30:00.000Z",\n      "updatedAt": "2026-02-01T14:05:12.000Z",\n      "version": 3\n    }\n  ],\n  "pagination": {\n    "limit": 100,\n    "hasMore": true,\n    "nextCursor": "eyJiIjoiNjY1ZjBjMmE5YjFl..."\n  }\n}`;
    const valuesExample = `{\n  "items": [\n    {\n      "boardId": "665f0c2a9b1e8a0012ab3411",\n      "columnId": "status",\n      "columnName": "Status",\n      "columnType": "status",\n      "recordId": "665f0c2a9b1e8a0012ab34cd",\n      "value": "Done",\n      "updatedAt": "2026-02-01T14:05:12.000Z"\n    }\n  ],\n  "pagination": { "limit": 100, "hasMore": false, "nextCursor": null }\n}`;
    const errors = `{\n  "error": {\n    "code": "TOKEN_EXPIRED",\n    "message": "This API token has expired. Create or rotate a token in JARC."\n  }\n}`;
    // Writing records: synthetic IDs and placeholders only.
    const createReq = `# Idempotency-Key: make a new one for each NEW record, and send the same one again on every retry of it.\ncurl -X POST "${api}/boards/BOARD_ID/records" \\\n  -H "Authorization: Bearer $JARC_API_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -H "Idempotency-Key: 7d0f6a52-3c1e-4b8a-9f0e-2a6b5d8e1f47" \\\n  -d '{ "groupId": "grp_8c1d2e", "values": { "serial": "Example item", "status": "Working on it", "amount": 125 } }'`;
    const createRes = `HTTP/1.1 201 Created\n\n{\n  "record": {\n    "id": "665f0c2a9b1e8a0012ab34ce",\n    "workspaceId": "665f0c2a9b1e8a0012ab3400",\n    "boardId": "665f0c2a9b1e8a0012ab3411",\n    "groupId": "grp_8c1d2e",\n    "position": 2000,\n    "archived": false,\n    "values": { "serial": "Example item", "status": "Working on it", "amount": 125 },\n    "createdAt": "2026-03-02T08:15:00.000Z",\n    "updatedAt": "2026-03-02T08:15:00.000Z",\n    "version": 1\n  }\n}\n\nThe same request again with the same Idempotency-Key (a retry):\nHTTP/1.1 200 OK\nIdempotency-Replayed: true\n(the same body: no second record is created)`;
    const updateReq = `curl -X PATCH "${api}/records/RECORD_ID" \\\n  -H "Authorization: Bearer $JARC_API_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d '{ "expectedVersion": 3, "values": { "status": "Done" } }'`;
    const conflict = `HTTP/1.1 409 Conflict\n\n{\n  "error": {\n    "code": "VERSION_CONFLICT",\n    "message": "The record was changed by someone else. Read it again and retry.",\n    "details": { "currentVersion": 4 }\n  }\n}`;
    const archiveReq = `curl -X POST "${api}/records/RECORD_ID/archive" \\\n  -H "Authorization: Bearer $JARC_API_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d '{ "expectedVersion": 4 }'`;
    return `<article class="apitok-docs">
      <h3>Getting started</h3>
      <p>The JARC API lets other systems read the boards you choose, and, with a key that has <strong>Read and write records</strong> access, create records, update their values and archive them. A <strong>Read only</strong> key (the default, and every key created before write access existed) can never change your data.</p>
      <dl class="apitok-facts"><div><dt>Base URL</dt><dd>${c(api)}</dd></div><div><dt>Authentication</dt><dd>${c("Authorization: Bearer JARC_API_TOKEN")}</dd></div><div><dt>Format</dt><dd>JSON over HTTPS</dd></div></dl>
      <p>A token is accepted only in the ${c("Authorization")} header. A token in the URL is refused, because URLs end up in logs and browser history. Reads use ${c("GET")} (${c("HEAD")} also works, without a body); writes use ${c("POST")} and ${c("PATCH")} on the three write paths below. Any other method answers ${c("405")}. The API has no CORS: a web page on another site can't call it, and shouldn't hold a key anyway.</p>

      <h3>Changes in this release</h3>
      <ul><li><strong>Write access for API keys.</strong> A key created with <strong>Read and write records</strong> can create, update and archive records on its boards (see Writing records). Existing keys stay Read only. When write access is switched off on this server, a write with a valid key answers ${c("403 WRITE_DISABLED")}.</li>
      <li><strong>${c("POST")} and ${c("PATCH")} on the three write paths now check the key first.</strong> Without a valid key they answer ${c("401")} (before: ${c("405")}), even while write access is switched off. Every other method and path still answers ${c("405")}.</li>
      <li><strong>New field ${c("access")}.</strong> ${c("GET /me")} and the key lists in JARC now include ${c("access")}: ${c('"read"')} or ${c('"read_write"')}, next to the unchanged ${c("scopes")}. Ignore fields you don't use: more may be added.</li>
      <li><strong>Safe retries survive board changes.</strong> A create retried with the same ${c("Idempotency-Key")} and the same body returns the record created the first time (${c("200")}, ${c("Idempotency-Replayed: true")}), even if a column or option it used has been removed since.</li></ul>

      <h3>Who can create a token</h3>
      <p>API keys are self-service, under <strong>Developer → API Keys → My keys</strong>. Every signed-in employee sees their own keys there, can revoke them and follow their activity. <strong>Creating</strong> (and rotating) keys is open to the people the JARC Super Admin has allowed in <strong>Account Management</strong> (“May create API keys”) and to the JARC API administrators; anyone else is told so (${c("403 API_KEY_CREATION_NOT_PERMITTED")}) and can ask the Super Admin. A key can be <strong>Read only</strong> for any board you can read, or <strong>Read and write records</strong> for boards where you can edit records yourself (when write access is switched on). A key reaches only the boards chosen for it, from one workspace or several (up to 100), and it can never see or do more than its owner can at that moment.</p>
      <p>The <strong>JARC API administrators</strong> also see <strong>All keys</strong>: everyone's keys and all key activity, and they can revoke anyone's key (JARC records who did it). Only administrators can see or manage other people's keys; being or no longer being an administrator never changes your own keys.</p>
      <p>One token reads every board selected, and every column on those boards: you don't need a token per board or per column. Boards created later aren't added to an existing token; create a new one to include them. Create one token per integration, and don't share it. Each owner can have up to 25 active keys.</p>

      <h3>One key for several boards and workspaces</h3>
      <ol><li>Open <strong>Developer → API Keys → Create API key</strong>, and give the key a name, its access (<strong>Read only</strong>, preselected, or <strong>Read and write records</strong>) and an expiry date.</li>
      <li>Select boards: expand any workspace, search by workspace or board name, and tick the boards (or <em>Select all</em> for a workspace). Boards from different workspaces can go in the same key, up to 100.</li>
      <li>Review the list and create the key. The next screen shows the secret${keysViewable ? "" : " <strong>once</strong>"}, and every board's endpoints with copy buttons, including <em>Copy all endpoints</em>.</li></ol>
      <p>Later, <strong>Connection details</strong> on the key's card lists the same boards and endpoints again, ${keysViewable ? "and shows the key itself to its owner (and to nobody else)" : "without the secret"}. Each board is read with its own address, such as ${c("GET /boards/:boardId/records/export")}: there is no single request that returns the records of several boards, so an integration makes one export (or, Advanced, one paged series) per board, all with the same key. ${c("GET /workspaces")} lists every workspace of the key, and ${c("GET /workspaces/:workspaceId/boards")} the key's boards in one of them.</p>
      <p>JARC checks the owner's access on every request. If the owner loses access to the workspace or their JARC account is suspended or disabled, their tokens stop working from the next request. You can always revoke your own keys; an API administrator can revoke anyone's, and JARC records who did it.</p>
      <p>Every request checks that the key is still valid (not expired or revoked) and that its owner is still active in JARC. A key with <strong>Read and write records</strong> is also checked before every write against the owner's current permission: they must still be able to edit records on that board, or the write is refused (reads are unaffected).</p>
      <p id="apitok-offboarding"><strong>When someone leaves:</strong> Disabling someone in Microsoft Entra does not by itself stop their JARC API keys. When someone leaves, also block or suspend them in JARC (Account Management or Employee Management → Manage access) or revoke their keys; each of these stops the keys on their next request.</p>

      <h3>Board and column IDs</h3>
      <p>Every board and column has a permanent ID, the same for everyone in the company. Copy a board's from its menu and a column's from its header menu (each also has <strong>API Information</strong>), or look them up under <strong>Developer → Boards &amp; Columns</strong>. An ID stays the same when something is renamed, moved, reordered or hidden, and isn't used again after deletion. A column ID is unique within its board, so identify a column by its board ID and column ID together.</p>
      <p>IDs aren't secrets, and knowing one grants nothing. The token is what authorises a request, and it must cover the board.</p>
      <h4>Record IDs</h4>
      <p>Every record (row) also has a permanent <strong>Record ID</strong>, shown in the board's Record ID column and in each row's menu (<strong>Copy Record ID</strong>, <strong>API Information</strong>). It is the ${c("id")} of every record the API returns, it is set by JARC when the record is created or imported, and it never changes when the record is renamed, edited, moved to another group or reordered. <strong>Moving a record to another board gives it a new Record ID</strong>: the record is recreated on that board, so update any integration that stored the old one. It isn't the same as an imported <em>Item ID</em> or reference column (such as a monday.com item number or a code like BH-112…): those stay ordinary columns, unchanged. One token reads any record on the boards it covers; there are no per-record tokens.</p>
      ${code("record", "One record, by its Record ID", `curl -H "Authorization: Bearer $JARC_API_TOKEN" \\\n  "${api}/records/RECORD_ID"`)}

      <h3>Endpoints</h3>
      ${table(["Request", "Returns"], [
        [c("GET /me"), "This token's name, scope and expiry"],
        [c("GET /workspaces"), "The token's workspaces (one or several)"],
        [c("GET /workspaces/:workspaceId/boards"), "The boards this token can read, with record counts"],
        [c("GET /boards/:boardId"), "One board with its columns and groups"],
        [c("GET /boards/:boardId/columns"), "Each column's ID, name, type, options and order"],
        [c("GET /boards/:boardId/columns/:columnId"), "One column"],
        [c("GET /boards/:boardId/columns/:columnId/values"), "A page of one column's values"],
        [c("GET /boards/:boardId/groups"), "Group ID, name, colour and order"],
        [c("GET /boards/:boardId/records/export"), "<strong>Primary way to read a board's data:</strong> every record of the board in one streamed response (NDJSON), proven complete by its last line"],
        [c("GET /boards/:boardId/records"), "Advanced: one page of records (100 by default, at most 500)"],
        [c("GET /boards/:boardId/records/:recordId/columns/:columnId"), "One column's value on one record"],
        [c("GET /records/:recordId"), "One record"],
        [c("POST /boards/:boardId/records"), "Create one record (write keys only; needs an Idempotency-Key header)"],
        [c("PATCH /records/:recordId"), "Update some of one record's values (write keys only; needs expectedVersion)"],
        [c("POST /records/:recordId/archive"), "Archive one record (write keys only; needs expectedVersion)"]
      ])}
      <p>Hiding a column only changes how the board looks: hidden columns are still returned, marked ${c("visible: false")}. Anything outside the token's scope answers ${c("404")}. Archived workspaces, boards and records also answer ${c("404")}, or are left out of lists, unless you add ${c("includeArchived=true")} to the request. File contents aren't available through this API. People columns return JARC user IDs such as ${c("user:665f…")}. A board's ${c("recordCount")} counts active records only, even with ${c("includeArchived=true")}, and a status column without stored options lists ${c("options: []")}.</p>
      <p>Every request accepts only the query parameters listed for it: any other parameter, such as ${c("$format")} added by some OData clients, is refused with ${c("400 VALIDATION_ERROR")}. ${c("GET /me")} takes no parameters at all (not even ${c("includeArchived")}).</p>

      <h3>Reading all records (primary)</h3>
      <p><strong>To get a board's data, use the export:</strong> ${c("GET /boards/:boardId/records/export")}, with no dates and no page size. It returns every record of the board in one streamed response, with the same key, access, columns and values as ${c("/records")}. It takes ${c("columns")}, ${c("groupId")}, ${c("includeArchived")}, ${c("updatedSince")} and ${c("cursor")} (not ${c("limit")}). The answer is ${c("application/x-ndjson")}: one JSON object per line, read as it arrives.</p>
      ${table(["Line", "Meaning"], [
        [c('{"type":"start","boardId":"…","complete":false}'), "The export has started."],
        [c('{"type":"record","record":{…}}'), `One record, exactly as in ${c("/records")} ${c("items")}.`],
        [c('{"type":"checkpoint","cursor":"…","count":N}'), `After every batch: everything before it has been sent. Keep the last ${c("cursor")} you saw.`],
        [c('{"type":"end","complete":true,"count":N}'), "The only proof that every record was sent."],
        [c('{"type":"end","complete":false,"reason":"…","cursor":"…"}'), `The server stopped early (${c("time_limit")}, ${c("shutdown")} or ${c("error")}). Continue with ${c("?cursor=")} that cursor.`]
      ])}
      <ul><li>An export is complete <strong>only</strong> when its last line is ${c('{"type":"end","complete":true}')}. A response that ends without an end line (the connection dropped or the stream was cut off) is <strong>not</strong> complete: treat it as a failure, or request the export again with ${c("cursor")} set to the last checkpoint's cursor. Records already received may come again after a continuation, so keep each record ${c("id")} once.</li>
      <li>On ${c("429")} or ${c("503")}, wait ${c("Retry-After")} seconds and ask again from the same cursor.</li></ul>
      <h4>Total data and limits</h4>
      <p><strong>What you get:</strong> the export with no ${c("updatedSince")} returns every record of the board that the key may read, whatever its age: all active records, and archived ones too with ${c("includeArchived=true")}. The limits below never remove records from it; they only decide how many requests and responses it takes.</p>
      ${table(["Limit", "Value", "What to do"], [
        ["Page size", `${c("/records")}: 100 records by default, at most 500 (${c("limit")}). The export has no page size (it reads 500 at a time on the server and sends them all).`, `Nothing, with the export. With ${c("/records")}, follow ${c("nextCursor")} (Advanced, below).`],
        ["Request rate", `120 requests a minute per key unless your administrator changed it; an export counts as one request. One export at a time per key (and a few at once on the server): another answers ${c("429 EXPORT_IN_PROGRESS")} with ${c("Retry-After")}.`, `Wait ${c("Retry-After")} seconds, then ask again from the same cursor.`],
        ["Response duration", `One export response runs for at most 10 minutes, then ends with ${c('{"type":"end","complete":false,"reason":"time_limit","cursor":"…"}')}.`, `Continue with ${c("?cursor=")} that cursor, until an end line says ${c('"complete":true')}.`]
      ])}
      <p>A ${c("/records")} page with ${c("pagination.complete: true")}, or an export filtered with ${c("updatedSince")} or ${c("groupId")}, only means <em>that query</em> is finished: it is not all of the board's data.</p>
      <p><strong>Quick check (detects an incomplete export; doesn't continue):</strong> the cURL lines below save one export response and exit with code 1 unless its last line is ${c('{"type":"end","complete":true}')}. They don't continue, retry or de-duplicate: to retrieve every record, use the Node.js, Python or Power BI example (<em>Integration examples</em>).</p>
      ${code("curl-export", "Quick check with cURL: one export response, then check the last line (doesn't continue)", curlExport)}

      <h3>Example request and response</h3>
      ${code("curl", "cURL", curl)}
      ${code("response", "Response", example)}
      <p>Record ${c("values")} are keyed by column ID, with every column present. Use ${c("/columns")} to turn IDs into names.</p>
      <h4>Selected columns</h4>
      <p>Add ${c("columns")} to get only the columns you need. The records keep the same shape.</p>
      ${code("selected", "Only two columns", `curl -H "Authorization: Bearer $JARC_API_TOKEN" \\\n  "${api}/boards/BOARD_ID/records?columns=COLUMN_ID_1,COLUMN_ID_2"`)}
      <h4>One column</h4>
      <p>${c("/columns/:columnId/values")} takes the same paging and filters as records, and returns one entry per record. ${c("/records/:recordId/columns/:columnId")} returns one such entry as ${c("value")}.</p>
      ${code("values", "Response", valuesExample)}
      <h4>How values are returned</h4>
      <p>Values come back as JARC stores them, with their JSON type: numbers and checkboxes as numbers and booleans; text, email, phone, links, dates (${c("YYYY-MM-DD")}), status and single-choice dropdowns as text; dropdowns allowing several values and People as lists. A value that was never set is ${c("null")}, and a cleared one can be an empty string, so check for both. The board's Group column returns the group's name, or ${c("null")}.</p>
      <p>Link, email and phone values are checked when they are saved: links must use ${c("http")}, ${c("https")}, ${c("mailto")} or ${c("tel")}. Values saved before that check are returned unchanged, so treat every value as untrusted text and never insert one into a page or a spreadsheet formula unescaped. A Connect column whose linked board this key can't read returns ${c("null")}, and its column ID is listed in the record's ${c("restricted")} list (a single cell has ${c("restricted: true")}), with no record IDs and no count.${connectOn ? " A linked board that was deleted is answered the same way: the API never tells a deleted board from one this key can't read." : ""} A Connect cell is returned whole (every linked record ID). A Mirror column's value is worked out in JARC when it is shown and is not returned by the API: it is always ${c("null")}.</p>

      <h3>Advanced: page through /records (Pagination)</h3>
      <p>For every record, use the export (<em>Reading all records</em>, above). Page through ${c("/records")} only when your tool can't read a streamed response. Records come in pages: 100 by default and at most 500 (${c("limit")}). While ${c("pagination.nextCursor")} isn't ${c("null")}, send it back as ${c("cursor")} with the same filters to get the next page.</p>
      <p><strong>Finished or partial.</strong> Every page also has ${c("pagination.complete")}: ${c("true")} exactly when ${c("hasMore")} is ${c("false")}, on the last page, whose ${c("nextCursor")} is ${c("null")}. It means only that <em>this query</em> (these filters) is finished, not that you hold all of the board's data. A page with ${c("hasMore: true")} but no ${c("nextCursor")} can't be continued: treat the read as incomplete. Anything that stops before the last page (a limit on pages or loop rounds, a time-out, an error) leaves you with part of the board, so treat it as a failure.</p>
      ${table(["Parameter", "Meaning"], [
        [c("limit"), "Records per page, 1 to 500"],
        [c("cursor"), "The ${nextCursor} of the previous page".replace("${nextCursor}", c("nextCursor"))],
        [c("columns"), `Column IDs separated by commas (records only)`],
        [c("groupId"), `Only this group (${c("none")} for records without a group)`],
        [c("includeArchived"), `${c("true")} also returns archived records, with ${c("archived: true")}. Every read request except ${c("/me")} accepts it, and it is also how you reach an archived board, workspace or record.`],
        [c("updatedSince"), `Only records changed at or after this time, such as ${c("2026-01-31T12:00:00Z")}`]
      ])}
      <p>Without ${c("updatedSince")}, records come in a fixed order by ID, so a complete read returns each record once even while people are working on the board. A record added during the read appears on a later page.</p>
      <h4>Keeping a copy up to date</h4>
      <p>Save the time you start each sync and pass it as ${c("updatedSince")} next time. Records then come in order of their last change. One edited during the read can appear twice, so keep the last copy of each ${c("id")}. Records older than JARC's own change tracking may have no ${c("updatedAt")} and only appear in a full export (no ${c("updatedSince")}). Deleted records simply stop appearing, so run a full export from time to time to remove them from your copy. The export takes ${c("updatedSince")} too.</p>

      <h3>Writing records</h3>
      <p>Only a key created with <strong>Read and write records</strong> access can write (its ${c("GET /me")} lists the scopes ${c('["read", "records.write"]')}; a Read only key lists ${c('["read"]')} and gets ${c("403 INSUFFICIENT_SCOPE")} on every write). It writes one record per request, only on the key's boards, and never more than its owner could do in JARC at that moment: the owner's current access to the board is checked on every request, together with the same validation, activity history and live updates as an edit in the app. Activity shows the owner as the person who made the change, <em>via API key</em> and the key's name.</p>
      <p>What a write key can do: create a record, update some of a record's values, archive a record. What it can't do: delete records, change columns, groups or boards, write comments or files, move records or change their order, or write several records in one request.</p>
      ${table(["Request", "Body (JSON)", "Answer"], [
        [c("POST /boards/:boardId/records"), `${c('{ "groupId"?: "grp_8c1d2e", "values": { "COLUMN_ID": value } }')}, with an ${c("Idempotency-Key")} header. ${c("groupId")} is optional: a group's ${c("id")} exactly as ${c("GET /boards/:boardId/groups")} returns it (such as ${c("grp_…")}), not a 24-character ID`, `${c("201")} ${c('{ "record": … }')}; a retry with the same key and body: ${c("200")}, the same body, and ${c("Idempotency-Replayed: true")}`],
        [c("PATCH /records/:recordId"), c('{ "expectedVersion": 3, "values": { "COLUMN_ID": value } }'), `${c("200")} ${c('{ "record": … }')}, with the new ${c("version")}`],
        [c("POST /records/:recordId/archive"), c('{ "expectedVersion": 4 }'), `${c("200")} ${c('{ "record": … }')} with ${c("archived: true")}; already archived: ${c("409 ALREADY_ARCHIVED")}`]
      ])}
      <p>Every write sends ${c("Content-Type: application/json")} and a body of at most 32 KB. Fields other than the ones shown are refused (${c("400")}). ${c("values")} is keyed by column ID, like the records you read, and only the columns you send change. Values are checked like an edit in JARC: People as ${c('["user:<JARC user ID>"]')} of existing users only; status and dropdown values as one of the column's existing labels (new labels are never created); dates as ${c("YYYY-MM-DD")}. File, Mirror, formula and automatic columns, and Connect columns while Connect is switched off, can't be written: ${c("400 UNSUPPORTED_COLUMN")}.</p>
      ${table(["Column type", "Write through the API"], [
        ["Text, Number, Checkbox, Date, Email, Phone, Link", `Yes. Checkbox as ${c("true")} / ${c("false")}, Date as ${c("YYYY-MM-DD")}; links ${c("http")}, ${c("https")}, ${c("mailto")} or ${c("tel")}, or text without a scheme (such as ${c("www.example.com")}), stored as sent (trimmed); any other scheme is refused`],
        ["Status, Dropdown, Priority", "Yes, only with one of the column's existing labels (a list for a dropdown that allows several); new labels are never created"],
        ["People", `Yes, as ${c('["user:<JARC user ID>"]')} of existing users`],
        ["Group", `Not in ${c("values")}: set it with ${c("groupId")} when creating`],
        ["Connect", `Only while Connect is switched on in JARC, and only to records on boards the key also covers; otherwise ${c("400 UNSUPPORTED_COLUMN")}${connectOn ? `. If a ${c("PATCH")} sends back linked record IDs whose records no longer exist (they were deleted), those links are removed, the rest is saved, and the answer adds how many were removed from each column you sent: ${c('{ "record": …, "droppedLinks": { "COLUMN_ID": 2 } }')}. ${c("droppedLinks")} holds counts only (never record IDs), and it is left out when nothing was removed` : ""}`],
        ["Files, Mirror", `No (${c("400 UNSUPPORTED_COLUMN")})`]
      ])}
      ${code("create", "Create a record", createReq)}
      ${code("create-res", "Response", createRes)}
      <h4>Versions and conflicts</h4>
      <p>Every record has a ${c("version")} that goes up with each change. Updates and archives must send the version you read as ${c("expectedVersion")}. If someone changed the record since, nothing is written and you get ${c("409 VERSION_CONFLICT")} with ${c("details.currentVersion")}: read the record again, decide whether your change still applies, and send it with the new version. Never retry a conflict blindly with the current version: that would overwrite the other change.</p>
      ${code("update", "Update values", updateReq)}
      ${code("conflict", "Someone changed it first", conflict)}
      ${code("archive", "Archive", archiveReq)}
      <h4>Idempotency: safe retries</h4>
      <ul><li>${c("POST /boards/:boardId/records")} needs an ${c("Idempotency-Key")} header: 1 to 128 characters of letters, digits and ${c(". _ : -")}, such as a UUID. Without it: ${c("400 IDEMPOTENCY_KEY_REQUIRED")}.</li>
      <li>Make one new key for each record you want to create, <strong>before</strong> the first attempt, and send the same key with the same body on every retry. A retry returns the record already created (${c("200")}, ${c("Idempotency-Replayed: true")}) instead of creating a second one, even if a column or option it used has been removed since.</li>
      <li><strong>The guarantee lasts 24 hours from the key's first use</strong> (per API key). Within that time, a retry with the same key and the same body never creates a second record: it returns the original result (the record, as a ${c("200")} replay), ${c("409 IDEMPOTENCY_IN_PROGRESS")} with ${c("Retry-After")}, or ${c("409 IDEMPOTENCY_KEY_REUSED")} if the body or board differs.</li>
      <li><strong>After 24 hours JARC forgets the key.</strong> The same key then acts like a new one and <strong>can create a second record</strong>. A key can also expire while a very slow request is still running at the 24-hour mark.</li>
      <li><strong>Retry with the same key only while you are sure you are inside those 24 hours</strong>, which means you recorded when you first used the key. Within that time, after a timeout or network error, retry with the same key, never a new one.</li>
      <li><strong>After 24 hours, or if you don't know when the key was first used, don't send another create, not even with the same key.</strong> First reconcile: find out what happened to the original create.</li>
      <li>To reconcile, look for the record. A reference of your own (an order number, for example) in one of the record's columns helps you <strong>find</strong> it; JARC does not enforce that such a value is unique. The API can't search by value, so list and compare: ${c("GET /boards/:boardId/records?columns=REF_COLUMN_ID&includeArchived=true&updatedSince=…")} (a time just before your first try), reading every page and comparing that column with your reference.</li>
      <li><strong>A lookup that is incomplete or failed must never lead to another create on its own.</strong> If it hit an error or a timeout, did not read every page, or the original request may still be running, the outcome is unknown: stop and have a person or your own system decide. Even when a complete lookup finds nothing, decide deliberately; never create again automatically.</li>
      <li>The same key with a different body or board: ${c("409 IDEMPOTENCY_KEY_REUSED")}. Use a new key for a new record. If this was a retry of an earlier create, reconcile before using a new key.</li>
      <li>The record created with the key was deleted since: ${c("409 IDEMPOTENCY_KEY_REUSED")} with ${c("details.reason")} ${c("record_deleted")}. Decide whether to create it again; if so, use a new key.</li>
      <li>A retry that arrives while the first attempt is still running (or stopped part-way less than 30 seconds ago): ${c("409 IDEMPOTENCY_IN_PROGRESS")} with a ${c("Retry-After")} header in seconds (${c("2")}). Retry the same request with the same ${c("Idempotency-Key")} after ${c("Retry-After")} seconds; do not use a new key. Within 30 seconds the retry returns the record if the first attempt created it, or creates it, never both.</li>
      <li><strong>Never switch keys on ${c("409 IDEMPOTENCY_IN_PROGRESS")} or on a network error or timeout.</strong> The first attempt may already have created the record; only the same key can find it, and a new key would create a second record.</li>
      <li>A create refused as invalid (${c("400")}) creates nothing. Fix the body and send it with a <strong>new</strong> key, but only when you know no earlier attempt with the old key created the record. If an earlier attempt timed out or lost its connection, retry the same request with the old key while you are sure you are inside its 24 hours; otherwise, or if that still doesn't tell you, reconcile as above. The old key keeps answering for that earlier attempt.</li>
      <li>Updates and archives need no key: ${c("expectedVersion")} already makes a retry safe (a repeated update gets ${c("409 VERSION_CONFLICT")}; read the record to see whether your change is there).</li>
      <li>Retry on a network error, a timeout, ${c("429")} and ${c("503")}, waiting ${c("Retry-After")} seconds when it is given. For a create, retry with the same key (inside its 24 hours) before you ever switch keys. Don't retry other ${c("4xx")} answers unchanged.</li></ul>

      <h3>Rate limits</h3>
      ${table(["Limit", "Value"], [
        ["Reads", `120 requests a minute per key, unless your administrator has changed it`],
        ["Writes", `30 writes a minute per key (counted apart from reads), unless your administrator has changed it, and at most 2 writes in progress at once per key: a third answers ${c("429")}`],
        ["Request body", `32 KB per write (${c("413 PAYLOAD_TOO_LARGE")})`],
        ["Failed sign-ins", `30 requests a minute with a missing or wrong key from one address, then ${c("429")} (without ${c("Retry-After")}: wait a minute)`],
        ["Query time", `15 seconds per database query; a slower one fails, so ask for smaller pages`]
      ])}
      <p>Every read response has ${c("X-RateLimit-Limit")}, ${c("X-RateLimit-Remaining")} and ${c("X-RateLimit-Reset")} (seconds). Over a limit you get ${c("429 RATE_LIMITED")} with ${c("Retry-After")}: wait that many seconds and try again. The limits are counted by each JARC server process, so they start again after JARC restarts or is updated; don't rely on that and keep within them.</p>

      <h3>Expiry, rotation and revocation</h3>
      <ul><li>Every token has an expiry date, at most 5 years after it is created (any shorter date can be chosen; no token lasts forever). After it, requests get ${c("TOKEN_EXPIRED")}. A revoked token is refused at once, whatever its expiry date.</li>
      <li><strong>Rotate</strong> creates a replacement with the same boards and the same access (Read only, or Read and write records). The old token keeps working for the overlap you choose (24 hours unless you choose otherwise: immediately, 1 hour, 24 hours or 7 days), so you can update the integration without an outage. Only a key's owner can rotate it. Your other tokens aren't affected.</li>
      <li><strong>Revoke</strong> ends a token immediately and can't be undone. You can always revoke your own keys (even if you may no longer create keys), and an API administrator can revoke anyone's.</li>
      ${keysViewable
        ? `<li>The full token is shown when it is created, and its owner can see it again at any time under <strong>Connection details</strong> on the key's card, until the key is revoked (an expired key is still shown to its owner, marked Expired; that never makes it work again). Only the owner: API administrators can list and revoke other people's keys but can't view them. JARC keeps an encrypted copy for this, next to the keyed digest it checks requests with, and records each time a key is shown in API Activity.</li>
      <li>A key created before JARC kept encrypted copies has only its one-way digest: it keeps working, but nobody can show it again. Getting a key you can view (a new key, or a rotation) is your own choice; nothing replaces such a key for you.</li>`
        : `<li>The full token is shown once, when it is created. JARC stores only a keyed digest, so nobody can show it again. If you lose it, rotate.</li>`}</ul>
      <h4>Rotating credentials securely</h4>
      <ol><li>Rotate the key (its owner) with an overlap, such as 24 hours, or create a new key with the same boards.</li>
      <li>Copy the new secret straight into the integration's secure credential store. Don't paste it into chat, email or a document.</li>
      <li>Run the integration once and check <strong>Last used</strong> on the new key.</li>
      <li>Revoke the old key (or let its overlap end), and confirm in <strong>API Activity</strong> that it is no longer used.</li></ol>

      <h3>What the status codes mean</h3>
      <ul><li>${c("400")}: the request itself is wrong: an unknown or invalid query parameter, ID, body field or value, or a missing ${c("Idempotency-Key")}. Fix it; sending it again unchanged fails again.</li>
      <li>${c("401")}: the request has no valid key. It is missing, mistyped, expired (${c("TOKEN_EXPIRED")}) or revoked (${c("TOKEN_REVOKED")}).</li>
      <li>${c("403")}: the key is valid, but it may not do this: a Read only key tried to write, its owner can no longer read or edit the board or use JARC, writes are switched off, or plain http was used.</li>
      <li>${c("404")}: the board, record or column doesn't exist, <em>or</em> isn't one of the key's boards. JARC answers both the same way, so nothing outside the key can be discovered.</li>
      <li>${c("405")}: this method isn't allowed on this path (reads are ${c("GET")} and ${c("HEAD")}; writes only on the three write paths). ${c("POST")} or ${c("PATCH")} on a write path is checked for a valid key first, so without one it answers ${c("401")}, also while writes are switched off.</li>
      <li>${c("409")}: a write conflicted: the record changed since you read it, it is already archived, a column it names is being converted or changed type meanwhile, or an ${c("Idempotency-Key")} is in use or was used for another request.</li>
      <li>${c("413")} / ${c("415")}: the body is larger than 32 KB, or isn't ${c("application/json")}.</li>
      <li>${c("429")}: too many requests. Wait the number of seconds in ${c("Retry-After")}.</li>
      <li>${c("503")}: JARC is briefly unavailable. Wait and retry; for a create, use the same ${c("Idempotency-Key")}.</li></ul>

      <h3>Common errors</h3>
      ${code("errors", "Every error has this shape", errors)}
      ${table(["Status", "Code", "What to do"], [
        ["400", c("VALIDATION_ERROR"), "A query parameter (including an unknown one), ID, body field or value isn't valid. The message says which; for values, details.field names the column."],
        ["400", c("UNSUPPORTED_COLUMN"), "This column can't be written through the API (files, Mirror, formula, automatic, or Connect while it is switched off)."],
        ["400", c("IDEMPOTENCY_KEY_REQUIRED"), "Send an Idempotency-Key header (1 to 128 letters, digits and . _ : -) when creating a record."],
        ["400", c("TOKEN_IN_QUERY"), "Move the token to the Authorization header, and revoke it if the URL was shared."],
        ["401", c("UNAUTHENTICATED"), "Send the Authorization header."],
        ["401", c("INVALID_TOKEN"), "Check that the token was copied completely."],
        ["401", c("TOKEN_EXPIRED"), "Rotate the token or create a new one."],
        ["401", c("TOKEN_REVOKED"), "Create a new token."],
        ["403", c("INSUFFICIENT_SCOPE"), "The key doesn't allow this, such as a Read only key trying to write. Create a key with Read and write records access."],
        ["403", c("WRITE_NOT_PERMITTED"), "The key's owner can't edit records on this board in JARC now (or the board can't be edited)."],
        ["403", c("WRITE_DISABLED"), "Write access is switched off in JARC. Reads still work."],
        ["403", c("WRITE_BOARD_NOT_ALLOWED"), "Writes through the API are limited to specific boards right now, and this board isn't one of them. Reads still work."],
        ["403", c("TOKEN_ACCESS_REVOKED"), "The token's creator no longer has access to the workspace."],
        ["403", c("TOKEN_OWNER_DISABLED"), "The token's creator can no longer use JARC."],
        ["403", c("HTTPS_REQUIRED"), "Use an https:// address."],
        ["404", c("NOT_FOUND"), "It doesn't exist, or it is outside this token's scope."],
        ["405", c("METHOD_NOT_ALLOWED"), "Use GET or HEAD to read; POST or PATCH only on the write paths."],
        ["409", c("VERSION_CONFLICT"), "The record changed since you read it (details.currentVersion). Read it again and decide."],
        ["409", c("ALREADY_ARCHIVED"), "The record is already archived. Nothing to do."],
        ["409", c("COLUMN_CONVERTING"), "A column you are writing (details.columns) is being converted to another type. Nothing was written. Retry when it finishes. For a create, retry with the same Idempotency-Key AND the same body; if the values must change, that is a new request: use a new key, but only as described for IDEMPOTENCY_KEY_REUSED (reconcile first if an earlier attempt may have created the record). Writes to other columns work meanwhile."],
        ["409", c("COLUMN_CHANGED"), "A column changed type (or a conversion started or finished) while saving. Nothing was written. Read the board's columns again, check your values, then retry. For a create, retry with the same Idempotency-Key AND the same body; if the values must change, use a new key, but only as described for IDEMPOTENCY_KEY_REUSED (the same key with another body answers IDEMPOTENCY_KEY_REUSED). When the converting column has a default and the conversion has already noted as many new records as it can take, creates that leave that column out get COLUMN_CHANGED until the conversion finishes; the same retry succeeds only after that."],
        ["409", c("IDEMPOTENCY_KEY_REUSED"), "This Idempotency-Key was used for a different request. Use a new key for a new record. If this was a retry of an earlier create, reconcile before using a new key. With details.reason record_deleted: the record created with this key no longer exists (it was deleted); decide whether to create it again, and if so, use a new key."],
        ["409", c("IDEMPOTENCY_IN_PROGRESS"), "The first attempt with this key is still running. Retry the same request with the same Idempotency-Key after Retry-After seconds; do not use a new key."],
        ["413", c("PAYLOAD_TOO_LARGE"), "The body is over 32 KB. Send fewer or shorter values."],
        ["415", c("UNSUPPORTED_MEDIA_TYPE"), "Send Content-Type: application/json."],
        ["429", c("RATE_LIMITED"), "Wait for the time in Retry-After (a minute when it is missing)."],
        ["429", c("EXPORT_IN_PROGRESS"), "This key is already running an export (one at a time per key), or the server is running as many as it allows. Wait for the time in Retry-After, then start or continue the export."],
        ["503", c("SERVICE_UNAVAILABLE"), "Try again shortly."]
      ])}

      <h3>Security recommendations</h3>
      <ul><li>Treat a token like a password. Keep it only on a server: in an environment variable set by your hosting platform, or a secret manager (such as Azure Key Vault or your platform's encrypted credentials), read when the program starts.</li>
      <li><strong>Never put a token in browser or frontend code, public JavaScript, a web page, a mobile app or a shared file.</strong> Anyone who can see it can read the token's boards, and with a write key change their records.</li>
      <li>Give a key Read and write records only when the integration must write, and only for the boards it writes to; use a separate Read only key for reporting.</li>
      <li>Don't send tokens by email or chat, and don't commit them to source control.</li>
      <li>Use one token per integration, with only the boards it needs and the shortest practical expiry.</li>
      <li>Revoke any token you think has been exposed, and check “Last used” for tokens you don't recognise.</li></ul>

      <h3>Integration examples</h3>
      <p>Replace ${c("BOARD_ID")} with an ID from ${c("GET /workspaces/:workspaceId/boards")}. <strong>Primary:</strong> the export examples (Node.js, Python, Power BI) read every record with ${c("GET /boards/:boardId/records/export")} and succeed only when the last line is ${c('{"type":"end","complete":true}')}. A response without that line is a failure (the scripts exit with code 1), never success. Each follows ${c('"complete":false')} end lines to their cursor, keeps each record once (by ${c("id")}), and waits ${c("Retry-After")} on ${c("429")} and ${c("503")}. The cURL lines under <em>Reading all records</em> are only a quick check: they detect an incomplete export but don't continue.</p>
      <p><strong>Advanced:</strong> the paged examples (Node.js page by page, Power Automate, n8n, Apps Script, Postman) page through ${c("/records")}, for tools that can't read a streamed response. They follow ${c("nextCursor")} to the last page and fail when they can't; a finished loop means only that this paged query is finished.</p>
      <h4>Primary: Node.js 18+ (fetch), from a secure backend: the export</h4>
      <p>Streams the export line by line. It returns only after the end line with ${c("complete: true")}; after a ${c("complete: false")} end line it continues at once from its cursor. A response with no end line is retried from the last checkpoint at most twice in a row, then the script fails (exit code 1). For a very large board, write each record to your own store (by ${c("id")}) instead of keeping them all in memory.</p>
      ${code("js-export", "Node.js", jsExport)}
      <h4>Primary: Python (requests), from a secure backend: the export</h4>
      <p>The same rules as the Node.js script: complete only with the end line ${c('"complete":true')}, otherwise exit code 1.</p>
      ${code("python", "Python", python)}
      <h4>Primary: Power BI and Excel (Power Query M): the export</h4>
      <p>A refresh loads the table only when the export is complete. If a response ends without its end line, or the connection drops, the refresh fails (it never loads a partial table): refresh again.</p>
      ${code("m", "Power Query M", m)}
      <h4>Advanced: JavaScript fetch, page by page through /records</h4>
      <p>This reads every page of one paged query. On ${c("429")} or ${c("503")} it waits and asks for the same page again (up to 5 times in a row), so a busy moment never ends the read early or returns a partial list.</p>
      ${code("js", "Node.js", js)}
      <h4>Advanced: Power Automate (HTTP action, pages through /records)</h4>
      <p>Initialise a string variable ${c("cursor")} (empty: the first page) and an array variable ${c("records")}. In a <em>Do until</em> loop, run this action, append ${c("body('HTTP')?['items']")} to ${c("records")}, then set ${c("cursor")} to ${c("@{coalesce(body('HTTP')?['pagination']?['nextCursor'], '')}")}. Loop until ${c("@empty(variables('cursor'))")}. <strong>Raise the loop's limits</strong> (Change limits: Count 5000, the most Power Automate allows, and Timeout PT12H): by default a Do until stops after 60 rounds (60 pages of 500 = 30,000 records) or 1 hour, <strong>without an error</strong>. Even 5000 rounds is 2,500,000 records at most; for larger boards use the export endpoint from a script instead. After the loop, add a Condition: unless ${c("body('HTTP')?['pagination']?['nextCursor']")} is ${c("null")} and ${c("body('HTTP')?['pagination']?['hasMore']")} is ${c("false")}, <em>Terminate</em> with status Failed, because the read is incomplete. The retry policy asks for the same page again after ${c("429")} or ${c("503")}. A Power Automate retry policy (fixed or exponential interval) can't be set to read ${c("Retry-After")}, so this one waits a fixed minute: at least the longest ${c("Retry-After")} the read limit sends (60 seconds, as its limit is per minute). A page is appended only once it has been read, so nothing is added twice. If a run fails part-way its list is partial: run it again (or save ${c("cursor")} after each page, for example in a Dataverse row, and start from it). Keep the key in a secure environment variable or Azure Key Vault, and turn on Secure Inputs and Outputs for the action.</p>
      ${code("automate", "Action definition", automate)}
      <h4>Advanced: n8n (HTTP Request node, pages through /records)</h4>
      <p>Follows ${c("nextCursor")} until it is ${c("null")}, then a Code node fails the workflow unless the last page had no ${c("nextCursor")}. n8n doesn't wait for ${c("Retry-After")}: the interval keeps the node below the read limit, and Retry On Fail reads again from the first page.</p>
      ${code("n8n", "Node settings", n8n)}
      <h4>Advanced: Google Apps Script (UrlFetchApp, pages through /records)</h4>
      <p>Store the key once under <em>Project Settings → Script properties</em> as ${c("JARC_API_TOKEN")}, never in the script itself. Apps Script ends a run after 6 minutes and limits the size of one fetched response, so this reads 500-record pages, not the export, and saves its place in script properties: run it again (or on a time-driven trigger) until it logs ${c("COMPLETE")}.</p>
      ${code("apps", "Apps Script", apps)}
      <h4>Advanced: Postman (one page of /records at a time)</h4>
      <p>A single Postman request shows one page only. The Collection Runner script below follows every page; Postman keeps no data, so to save a whole board use the export (cURL).</p>
      ${code("postman", "Request settings", postman)}
      <h4>Writing records safely, from a secure backend (Node.js 18+)</h4>
      <p>Creates with an ${c("Idempotency-Key")} made once, with the time it was made, and reused on every retry inside 24 hours; after that, or when that time is unknown, it stops with ${c("RECONCILIATION_REQUIRED")} and never creates again by itself. ${c("findByReference")} reports ${c("found")}, ${c("not_found")} (every page read) or ${c("inconclusive")}, and creates nothing. Updates and archives with ${c("expectedVersion")}, reading the record again after ${c("409 VERSION_CONFLICT")}.</p>
      ${code("js-write", "Node.js", jsWrite)}
      <h4>cURL</h4>
      ${code("curl2", "cURL, for one board's columns", `curl -H "Authorization: Bearer $JARC_API_TOKEN" \\\n  "${api}/boards/BOARD_ID/columns"`)}
    </article>`;
  }
};

window.ApiTokenDocs = ApiTokenDocs;
