// Fabric Data → API Management → Documentation. Text only: placeholders stand in for every key and value (never real data), and
// the base URL is this server's own. Paths, response shapes and error codes are the ones the server actually sends
// (server/src/routes/external-fabric.js, external-api.js readOnlyGuard/bearerToken, ApiTokenService.verify,
// FabricTokenService.authorize, fabric/router.js, fabric/errors.js, fabric/validation.js): the Sales, Inventory and (each with its own scope) Customer Ledger, Purchase Orders, Sales Orders, Receiving Report and Issuance datasets. The export endpoint
// (/{dataset}/export, NDJSON) and the pagination.complete / window fields follow the P12 complete-retrieval contract. The export
// with no dates is the PRIMARY way documented everywhere; paging through /records (windows) is labelled Advanced.
const FabricApiDocs = {
  // The restricted fields of each dataset (fabric/datasets.js `sensitive`): returned only with fabric.sensitive.read AND while the
  // key's owner may still read sensitive fields. Field names only; never their values.
  RESTRICTED: Object.freeze({
    sales: Object.freeze(["landed_cost", "Text", "Custom", "custom_1", "Custom.2"]),
    inventory: Object.freeze(["Cost_Amount_Expected", "Cost_Amount_Actual", "Cost_Amount_Non_Invtbl", "Cost_Amount_Expected_ACY", "Cost_Amount_Actual_ACY", "Cost_Amount_Non_Invtbl_ACY", "landed_cost", "distributors_price", "trade_price"]),
    // Customer Ledger: only with fabric.customerLedger.sensitive.read AND the owner's ledger sensitive-fields permission
    // (fabric.sensitive.read does not unlock it).
    customerLedger: Object.freeze(["User_ID"]),
    // Receiving Report: only with fabric.receivingReport.sensitive.read AND the owner's own Receiving Report permission (no
    // other scope unlocks it). The assigned staff login.
    receivingReport: Object.freeze(["Assigned_User_ID"]),
    // Issuance: only with fabric.issuance.sensitive.read AND the owner's own Issuance permission (no other scope unlocks
    // them). The two free-text fields and the unclassified Column22.
    issuance: Object.freeze(["REASON_FOR_ISSUANCE", "REMARKS", "Column22"]),
    // Purchase Orders: only with fabric.purchaseOrders.sensitive.read AND the owner's own Purchase Orders permission (no other
    // scope unlocks them). Contacts, staff logins, the free-text reference (until classified) and, until confirmed as business
    // locations, vendor addresses.
    purchaseOrders: Object.freeze([
      "Buy_from_Address", "Buy_from_Address_2", "Buy_from_City", "Buy_from_County", "Buy_from_Post_Code", "Buy_from_Contact_No",
      "BuyFromContactPhoneNo", "BuyFromContactMobilePhoneNo", "BuyFromContactEmail", "Buy_from_Contact", "Your_Reference", "Purchaser_Code", "Assigned_User_ID",
      "Ship_to_Phone_No", "Ship_to_Contact", "Pay_to_Address", "Pay_to_Address_2", "Pay_to_City", "Pay_to_County",
      "Pay_to_Post_Code", "Pay_to_Contact_No", "Pay_to_Contact", "PayToContactPhoneNo", "PayToContactMobilePhoneNo", "PayToContactEmail"
    ])
  }),
  // [status, code(s), meaning]: every refusal the external Fabric API can answer, in the order they are checked.
  ERRORS: Object.freeze([
    ["400", ["TOKEN_IN_QUERY"], "A key (or something that looks like one) was sent in the URL. Send it only in the Authorization header, and revoke a key that has been shared this way."],
    ["400", ["VALIDATION_ERROR"], "A parameter is missing, repeated, unknown, not allowed or out of range: for example limit outside 1–200, a Sales date range over 92 days, a field, filter or sort that isn't in the schema (a restricted field without the sensitive scope counts as unknown), or a cursor that is invalid or no longer valid (start again from the first page)."],
    ["401", ["UNAUTHENTICATED"], "No Authorization header."],
    ["401", ["INVALID_TOKEN"], "The header isn't \"Bearer <key>\", or the key doesn't exist or its secret is wrong."],
    ["401", ["TOKEN_REVOKED"], "The key was revoked. Create a new one."],
    ["401", ["TOKEN_EXPIRED"], "The key's expiry date has passed. Create a new one."],
    ["403", ["INSUFFICIENT_SCOPE"], "Not a Fabric key (board keys can't read Fabric Data), or the dataset isn't among the key's scopes."],
    ["403", ["TOKEN_ACCESS_REVOKED", "TOKEN_OWNER_DISABLED"], "The key's owner can no longer read Fabric Data, or can no longer use JARC."],
    ["403", ["HTTPS_REQUIRED"], "The request used http://. Use https://."],
    ["404", ["NOT_FOUND"], "Not a dataset or path of this API. The name you sent is never repeated back."],
    ["404", ["FABRIC_RECORD_NOT_FOUND"], "The record is no longer in the source (it may have been refreshed). Read the rows again."],
    ["405", ["METHOD_NOT_ALLOWED"], "Anything other than GET or HEAD. The Allow header says GET, HEAD."],
    ["422", ["FABRIC_RANGE_TOO_LARGE"], "Too many rows: narrow the date range or add a company filter."],
    ["400", ["CURSOR_EXPIRED"], "An export cursor from before a server restart (or from another request). Continue the export with resumeFrom (the value the message names) instead."],
    // Export end lines only (fabric/export.js): these come as the error of a {"type":"end","complete":false,"reason":"error"}
    // line, after the response has started (200), never as the response's own status.
    ["500", ["EXPORT_POSITION_TOO_LONG"], "Export end line only: a position in the export couldn't be carried in a cursor, even after the partition was split down to one day. The export ends incomplete; narrow it (filters) and try again."],
    ["501", ["FABRIC_UNDATED_UNSUPPORTED"], "Export end line only: this server can't read the rows without a date, so a full-history export can't be completed. The export ends incomplete; never treat the rows received as all the data."],
    ["429", ["EXPORT_IN_PROGRESS"], "This key is already running an export (one at a time per key), or the server is running as many as it allows. Wait for the Retry-After seconds, then try again."],
    ["429", ["RATE_LIMITED"], "Over the key's requests per minute or the short-burst limit (wait for the Retry-After seconds), or too many failed attempts from your address (wait a minute)."],
    ["503", ["FABRIC_BUSY"], "Too many requests from this key at the same time, or Fabric Data is busy. Wait for the Retry-After seconds and send requests one after another."],
    ["503", ["FABRIC_UNAVAILABLE", "FABRIC_SOURCE_MISSING", "FABRIC_INDEX_REQUIRED", "FABRIC_TIMEOUT", "FABRIC_UNSAFE_CREDENTIALS"], "Fabric Data can't be reached, is being refreshed upstream, needs a database index the data team hasn't added yet, took too long (narrow the request), or is switched off for safety. Try again later."]
  ]),
  html(esc, origin) {
    const base = `${origin}/api/v1/external/fabric`;
    const code = (id, label, text) => `<figure class="fx-api-code apitok-code"><figcaption><span>${esc(label)}</span><button type="button" class="fx-btn fx-btn--sm" data-action="fabric-api-copy-example" data-example="${id}">Copy</button></figcaption><pre id="fabric-api-example-${id}" tabindex="0"><code>${esc(text)}</code></pre></figure>`;
    const c = (t) => `<code>${esc(t)}</code>`;
    const table = (label, head, rows) => `<div class="fx-grid fx-api-docs__grid" role="region" aria-label="${esc(label)}" tabindex="0"><table class="fx-grid__table fx-api-docs__table"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((cell, i) => `<td${i === 0 ? ' class="fx-api-docs__nowrap"' : ""}>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
    const fieldList = (names) => names.map((n) => c(n)).join(", ");

    const curl = `# Keep the key in your shell, not in scripts:
#   export FABRIC_API_KEY="<FABRIC_API_KEY>"

# What the key can read, and each dataset's state (earliestDate, latestDate):
curl -s -H "Authorization: Bearer $FABRIC_API_KEY" "${base}/status"

# The fields, filters and sorts of a dataset (sales, inventory, customerLedger, purchaseOrders, salesOrders, receivingReport or issuance):
curl -s -H "Authorization: Bearer $FABRIC_API_KEY" "${base}/inventory/schema"

# QUICK CHECK (detects an incomplete export; doesn't continue, retry or de-duplicate: to retrieve everything use the
# Python, Node.js or Power BI example). One response of the export, the FULL history (no dateFrom/dateTo; all
# partitions, future-dated and undated rows too), streamed as NDJSON, one JSON object per line:
curl -sS -N --fail-with-body -H "Authorization: Bearer $FABRIC_API_KEY" "${base}/sales/export" -o sales.ndjson
# Complete ONLY if the last line is {"type":"end","complete":true,...}. Anything else is a FAILURE:
tail -n 1 sales.ndjson | grep -q '^{"type":"end","complete":true' \\
  || { echo "INCOMPLETE: no complete end line, not every row was read" >&2; exit 1; }
# To continue instead (append, then keep each row id once): ?cursor=<cursor of a "complete":false end line, or of
# the last checkpoint when there is no end line>, or, after 400 CURSOR_EXPIRED (the server restarted),
# ?resumeFrom=<its resumeFrom>. On 429 or 503 wait Retry-After first.

# ADVANCED: ONE page of one explicit window (UTC days, at most 92 days). This is NOT all the data: without dates,
# /records reads only the default window (the 30 days up to the latest date; pagination.windowIsDefault is true):
curl -s -H "Authorization: Bearer $FABRIC_API_KEY" \\
  "${base}/sales/records?dateFrom=2026-06-01&dateTo=2026-06-30&limit=200"
# Next page, while pagination.hasMore is true: the same request plus &cursor=<pagination.nextCursor>.

# One record (every field the key may read):
curl -s -H "Authorization: Bearer $FABRIC_API_KEY" "${base}/sales/records/RECORD_ID"`;
    const m = `// Power BI: Get data → Blank query → Advanced editor.
// First create a parameter named FabricToken (Manage Parameters → New) holding the key; never paste the key into the query text.
// When asked for credentials, choose Anonymous: the key travels in the header.
// Reads the FULL history with the export endpoint: no dateFrom/dateTo, so NOT the 30-day default window of /records.
// It loads a table only when the export ends with {"type":"end","complete":true}; otherwise the refresh fails, so a partial
// table is never loaded. An end line with "complete":false (the 10-minute response limit) continues from its cursor (or
// from resumeFrom after 400 CURSOR_EXPIRED); a response with no end line at all (cut off) fails the refresh.
// 429 and 503 wait Retry-After, then retry. Each row is kept once (by id).
let
    Base    = "${origin}",
    Dataset = "sales",
    Export = (position as record, attempt as number) =>
        let
            Raw = Web.Contents(Base, [
                RelativePath = "api/v1/external/fabric/" & Dataset & "/export",
                Query = if position[cursor] <> null then [cursor = position[cursor]]
                        else if position[resumeFrom] <> null then [resumeFrom = position[resumeFrom]] else [],
                Headers = [Authorization = "Bearer " & FabricToken, Accept = "application/x-ndjson"],
                Timeout = #duration(0, 0, 15, 0),
                ManualStatusHandling = {400, 429, 503},
                IsRetry = attempt > 0
            ]),
            Status = Value.Metadata(Raw)[Response.Status],
            Wait = Number.From(Record.FieldOrDefault(Value.Metadata(Raw)[Headers], "Retry-After", "60")),
            Refusal = Json.Document(Raw)[#"error"],
            Items = List.Transform(List.Select(Lines.FromBinary(Raw, null, null, TextEncoding.Utf8), each Text.Trim(_) <> ""), Json.Document),
            Ends = List.Select(Items, each _[#"type"] = "end"),
            Marks = List.Select(Items, each _[#"type"] = "checkpoint" or _[#"type"] = "end"),
            End = if List.IsEmpty(Ends) then null else List.Last(Ends),
            Mark = if List.IsEmpty(Marks) then null else List.Last(Marks),
            Result = [
                Rows = List.Transform(List.Select(Items, each _[#"type"] = "record"), each _[record]),
                Complete = End <> null and Record.FieldOrDefault(End, "complete") = true,
                Next = if Mark = null then position
                       else [cursor = Record.FieldOrDefault(Mark, "cursor"), resumeFrom = Record.FieldOrDefault(Mark, "resumeFrom", position[resumeFrom])]
            ]
        in
            if Status = 429 or Status = 503 then
                (if attempt >= 5 then error "Fabric answered " & Text.From(Status) & " five times in a row. Try again later."
                 else Function.InvokeAfter(() => @Export(position, attempt + 1), #duration(0, 0, 0, Wait)))
            else if Status = 400 then
                (if Refusal[code] = "CURSOR_EXPIRED" and position[resumeFrom] <> null and attempt < 5
                 then @Export([cursor = null, resumeFrom = position[resumeFrom]], attempt + 1)
                 else error Refusal[message])
            else if End = null then error "The Fabric export response ended without its end line (cut off): not every row was read."
            else Result,
    Responses = List.Generate(
        () => [Response = Export([cursor = null, resumeFrom = null], 0), Round = 1],
        each _ <> null,
        each if _[Response][Complete] then null
             else if _[Round] >= 200 then error "The Fabric export did not complete after 200 continuations: not every row was read."
             else [Response = Export(_[Response][Next], 0), Round = _[Round] + 1],
        each _[Response]
    ),
    Checked = if List.Last(Responses)[Complete] then Responses else error "The Fabric export is incomplete: not every row was read.",
    Rows    = List.Combine(List.Transform(Checked, each _[Rows])),
    Table   = Table.FromRecords(List.Transform(Rows, each Record.AddField(_[values], "id", _[id])), null, MissingField.UseNull),
    Unique  = Table.Distinct(Table, {"id"})
in
    Unique`;
    const automate = `// ADVANCED: pages through /records window by window, because Power Automate can't stream the export. Each finished
// window is only that window; the read covers every row only when EVERY window from /status earliestDate to latestDate
// reached its last page AND step 4 passes (rows without a date are in no window). Prefer the export from a script.
// /records without dates would return only the default 30 days; one window covers at most 92 days.
// 1. Initialize variables: from (String) = the earliestDate's day (yyyy-MM-dd), last (String) = the latestDate's day,
//    to (String), cursor (String, empty) and hasMore (Boolean).
// 2. Do until @greater(ticks(variables('from')), ticks(variables('last')))
//    Change limits: Count 5000, Timeout PT12H. The defaults (60 rounds, 1 hour) stop a loop early WITHOUT an error.
//    a. Set to = the earlier of addDays(from, 91, 'yyyy-MM-dd') and last; set cursor = '' and hasMore = true.
//    b. Do until hasMore is equal to false (also Count 5000), with this HTTP action (code view):
{
  "type": "Http",
  "inputs": {
    "method": "GET",
    "uri": "${base}/inventory/records?limit=200&dateFrom=@{variables('from')}&dateTo=@{variables('to')}@{if(empty(variables('cursor')),'',concat('&cursor=',encodeUriComponent(variables('cursor'))))}",
    "headers": {
      "Authorization": "Bearer @{parameters('FabricApiKey')}"
    },
    "retryPolicy": {
      "type": "fixed",
      "count": 5,
      "interval": "PT1M"
    }
  }
}
//    c. Apply to each over body('HTTP')?['items'] (each row's fields: item()?['values']).
//    d. Set hasMore = body('HTTP')?['pagination']?['hasMore'] and cursor = coalesce(body('HTTP')?['pagination']?['nextCursor'], '').
//       If hasMore is true and cursor is empty, Terminate as Failed: that window can't be continued (incomplete).
//    e. After the inner loop: set from = addDays(variables('to'), 1, 'yyyy-MM-dd').
// 3. After the outer loop: Terminate as Failed unless from is after last (a loop limit stopped it early).
// 4. Rows whose date is null, missing or not a date are in NO window. Call GET ${base}/status again and check
//    body('Status')?['datasets']?['inventory']?['undated']:
//      false → done: every window reached its last page and no row lacks a date.
//      true  → Terminate as Failed: "rows without a date exist; read them with GET /inventory/export?resumeFrom=undated"
//              (NDJSON: use a script, Power BI or the Python example; Power Automate can't stream it).
//      null  → Terminate as Failed: /status couldn't check, so the read is not proven complete.
// The retry policy repeats the SAME page after 429 or 503 (a minute is at least the per-minute limit's Retry-After).
// Keep the key in a secure parameter or environment variable and turn on Secure inputs.`;
    const n8n = `ADVANCED: pages through /records window by window. A finished window is only that window; prefer the export from a
script (Node.js or Python) to read every row.

Node 1:  HTTP Request, named "Status"  GET ${base}/status   (same Header Auth credential as node 3)
         → the dataset's earliestDate, latestDate and undated

Node 2:  Code, named "Windows" — one item per window of at most 92 days, from earliestDate to latestDate
         (/records without dates would return only the default 30 days):
  const s = $input.first().json.datasets.sales;
  const day = (d) => new Date(d).toISOString().slice(0, 10);
  const last = new Date(day(s.latestDate));
  const windows = [];
  for (let from = new Date(day(s.earliestDate)); from <= last; ) {
    const to = new Date(Math.min(from.getTime() + 91 * 86400000, last.getTime()));
    windows.push({ json: { dateFrom: day(from), dateTo: day(to) } });
    from = new Date(to.getTime() + 86400000);
  }
  return windows;

Node 3:  HTTP Request, named "Records" (runs once for each window)
Method:  GET
URL:     ${base}/sales/records

Authentication:  Generic Credential Type → Header Auth
  Name:   Authorization
  Value:  Bearer <FABRIC_API_KEY>   (kept in n8n's encrypted credentials)

Send Query Parameters:
  dateFrom = {{ $json.dateFrom }}
  dateTo   = {{ $json.dateTo }}
  limit    = 200

Options → Pagination:
  Pagination Mode:  Update a Parameter in Each Request
  Type: Query   Name: cursor
  Value: {{ $response.body.pagination.nextCursor }}
  Pagination Complete When: Other
  Complete Expression: {{ !$response.body.pagination.hasMore || !$response.body.pagination.nextCursor }}
  Limit Pages Fetched: off;  Interval Between Requests: 1000 ms (stays under 60 per minute)
Settings → Retry On Fail: on, Max Tries 5, Wait Between Tries 5000 ms (n8n's maximum: the tries span about 20 s,
  less than a 60-second Retry-After). So that a 429 doesn't end the read early, also set Settings → On Error:
  Continue (using error output), and connect that output to a Wait node (Resume: After Time Interval, 60 seconds)
  that leads back into this node. The interval above keeps the node under the limit in the first place.

Node 4:  HTTP Request, named "Undated" — Settings → Execute Once: on
  GET ${base}/sales/export?resumeFrom=undated   (the rows whose date is null, missing or not a date: they are
  in NO window)   Options → Response → Response Format: Text (field "data");  same credential and retry settings.

Node 5:  Code (Run Once for All Items) — proves every window reached its last page and the rows without a date
         were read (or don't exist), and keeps each row once:
  const pages = $("Records").all().map((item) => item.json);
  const windows = $("Windows").all().length;
  const finished = pages.filter((page) => page.pagination.hasMore === false).length;
  if (finished !== windows) throw new Error("Fabric read incomplete: " + finished + " of " + windows + " windows reached their last page.");
  const byId = new Map();
  for (const page of pages) for (const row of page.items) byId.set(row.id, row);
  const undated = $("Status").first().json.datasets.sales.undated;
  if (undated === null || undated === undefined) throw new Error("Fabric read incomplete: /status can't tell whether rows without a date exist.");
  if (undated === true) {
    const lines = String($("Undated").first().json.data).split("\\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
    const end = lines[lines.length - 1];
    if (!end || end.type !== "end" || end.complete !== true) throw new Error("Fabric read incomplete: the export of rows without a date did not end complete.");
    for (const line of lines) if (line.type === "record") byId.set(line.record.id, line.record);
  }
  return [...byId.values()].map((json) => ({ json }));`;
    // Google Apps Script: the key and the base URL in Script Properties (never in the code or the URL), a schema test, then the
    // full history in explicit 92-day windows (limit=200, cursor while hasMore), retrying 429 / 503 after Retry-After, and
    // continuing across runs (the 6-minute limit) from the window and cursor saved in Script Properties.
    const apps = `// Google Apps Script. ADVANCED: pages through /records window by window, because Apps Script can't stream the export.\n// Project Settings → Script Properties:\n//   FABRIC_API_KEY  = your Fabric API key (never in the code or in the URL)\n//   FABRIC_BASE_URL = ${base}\n// The base URL is a prefix: every call adds /{dataset}/schema or /{dataset}/records.\n\nfunction fabricGet_(path, params, asText) {\n  const props = PropertiesService.getScriptProperties();\n  const key = props.getProperty("FABRIC_API_KEY");\n  const base = props.getProperty("FABRIC_BASE_URL");\n  if (!key || !base) throw new Error("Set FABRIC_API_KEY and FABRIC_BASE_URL in Script Properties.");\n  const query = Object.keys(params || {})\n    .map((name) => encodeURIComponent(name) + "=" + encodeURIComponent(params[name])).join("&");\n  const url = base.replace(/\\/+$/, "") + path + (query ? "?" + query : "");\n  for (let attempt = 1; ; attempt++) {\n    const response = UrlFetchApp.fetch(url, {\n      method: "get",\n      headers: { Authorization: "Bearer " + key },   // the key travels only in this header\n      muteHttpExceptions: true\n    });\n    const status = response.getResponseCode();\n    if (status === 200) return asText ? response.getContentText() : JSON.parse(response.getContentText());\n    if ((status === 429 || status === 503) && attempt < 5) {\n      const headers = response.getHeaders();\n      const wait = Number(headers["Retry-After"] || headers["retry-after"]) || attempt * 2;\n      Utilities.sleep(Math.min(wait, 60) * 1000);   // honour Retry-After, then try again\n      continue;\n    }\n    let error = {};\n    try { error = JSON.parse(response.getContentText()).error || {}; } catch (e) {}\n    throw Object.assign(new Error("Fabric API " + status + " " + (error.code || "") + ": " + (error.message || "")), { status: status });\n  }\n}\n\n// 1. Connection test: the fields this key may read.\nfunction testFabricSchema() {\n  const schema = fabricGet_("/sales/schema");\n  Logger.log(schema.dataset + ": " + schema.fields.length + " fields, date field " + schema.dateField);\n}\n\nfunction addDays_(day, n) {\n  const d = new Date(day + "T00:00:00Z");\n  d.setUTCDate(d.getUTCDate() + n);\n  return d.toISOString().slice(0, 10);\n}\n\n// Rows whose date is null, missing or not a date are in no window. GET /status says whether they exist: true = read them\n// with the export's undated partition (/sales/export?resumeFrom=undated, NDJSON, complete only with its end line);\n// null = it can't be checked, so the read is NOT proven complete; false = there are none.\nfunction readUndatedSales_(sheet, seen) {\n  const undated = fabricGet_("/status").datasets.sales.undated;\n  if (undated === false) return;\n  if (undated !== true) throw new Error("Incomplete: GET /status can't tell whether rows without a date exist (undated is null). Try again later.");\n  const lines = fabricGet_("/sales/export", { resumeFrom: "undated" }, true).split("\\n").filter((line) => line.trim()).map((line) => JSON.parse(line));\n  const end = lines[lines.length - 1];\n  if (!end || end.type !== "end" || end.complete !== true) throw new Error("Incomplete: the export of the rows without a date did not end complete. Run readFabricSales again.");\n  const rows = lines.filter((line) => line.type === "record" && !seen.has(line.record.id)).map((line) => [line.record.id, JSON.stringify(line.record.values)]);\n  rows.forEach((row) => seen.add(row[0]));\n  if (rows.length) sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, 2).setValues(rows);\n}\n\n// 2. Window by window (at most 92 days each, 200 rows per page). /records without dates would read only the default\n//    30 days, so this sends explicit windows from the dataset's earliest to its latest date (GET /status). A finished\n//    window is only that window: the read is done only when it logs COMPLETE (every window and the undated check). Apps Script stops a run after 6 minutes and limits one response's size, so it saves\n//    its place (window and cursor) in Script Properties: run it again, or on a time-driven trigger, until it logs\n//    COMPLETE. A page read twice is written once (by id). Rows without a date are in no window: after the last window,\n//    readUndatedSales_ fetches them from the export (or fails when /status can't tell whether they exist).\nfunction readFabricSales() {\n  const props = PropertiesService.getScriptProperties();\n  const book = SpreadsheetApp.getActive();\n  const sheet = book.getSheetByName("Fabric sales") || book.insertSheet("Fabric sales");\n  let state = JSON.parse(props.getProperty("FABRIC_SALES_STATE") || "null");\n  if (!state || state.done) {   // a new read: from the first window\n    const status = fabricGet_("/status").datasets.sales;\n    if (!status || !status.earliestDate || !status.latestDate) throw new Error("Sales has no date range yet (GET /status).");\n    state = { from: String(status.earliestDate).slice(0, 10), last: String(status.latestDate).slice(0, 10), cursor: null, done: false };\n    sheet.clear();\n    sheet.appendRow(["id", "values"]);\n  }\n  const seen = new Set(sheet.getRange(1, 1, sheet.getLastRow(), 1).getValues().map((row) => row[0]));\n  const startedAt = Date.now();\n  while (Date.now() - startedAt < 4.5 * 60 * 1000) {   // stop well before the 6-minute limit\n    const to = addDays_(state.from, 91) < state.last ? addDays_(state.from, 91) : state.last;\n    const params = { dateFrom: state.from, dateTo: to, limit: "200" };\n    if (state.cursor) params.cursor = state.cursor;\n    let page;\n    try {\n      page = fabricGet_("/sales/records", params);\n    } catch (e) {\n      if (e.status === 400 && state.cursor) { state.cursor = null; continue; }   // cursor expired (restart): redo this window\n      throw e;\n    }\n    const rows = page.items.filter((item) => !seen.has(item.id)).map((item) => [item.id, JSON.stringify(item.values)]);\n    rows.forEach((row) => seen.add(row[0]));\n    if (rows.length) sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, 2).setValues(rows);\n    if (page.pagination.hasMore) {\n      if (!page.pagination.nextCursor) throw new Error("Incomplete: more rows exist in " + state.from + " to " + to + " but no cursor was returned.");\n      state.cursor = page.pagination.nextCursor;   // same parameters + cursor for the next page\n    } else if (to >= state.last) {\n      readUndatedSales_(sheet, seen);   // the rows no date window reaches, or a loud failure\n      state.done = true;\n      props.setProperty("FABRIC_SALES_STATE", JSON.stringify(state));\n      Logger.log("COMPLETE: " + (sheet.getLastRow() - 1) + " rows up to " + state.last + ", rows without a date included");\n      return;\n    } else {\n      state.from = addDays_(to, 1);   // the next window\n      state.cursor = null;\n    }\n    props.setProperty("FABRIC_SALES_STATE", JSON.stringify(state));   // saved after the page is written\n  }\n  Logger.log("PARTIAL: stopped before Apps Script's time limit at " + state.from + ". Run readFabricSales again to continue.");\n}`;
    const python = `# Python 3 with requests, on your server. Keep the key in an environment variable or secret store.
# Run:  python export_sales.py > sales-rows.json
# Reads the FULL history of a dataset with the export endpoint: no dateFrom/dateTo, so not the 30-day default
# window of /records (future-dated rows and rows without a date included). Complete ONLY when the last line is
# {"type": "end", "complete": true}:
# - an end line with "complete": false (the 10-minute response limit, a restart): continues at once from its cursor
#   (or from resumeFrom after 400 CURSOR_EXPIRED);
# - no end line at all (the connection dropped or the stream was cut off): NOT success. It retries from the last
#   checkpoint at most twice in a row, then raises, and the script exits with code 1;
# - 429 (also EXPORT_IN_PROGRESS: one export per key at a time) and 503: waits Retry-After, then asks again.
# Rows sent again (a resumed or split partition) are kept once (by id).
import json, os, sys, time
import requests

EXPORT_URL = "${base}/sales/export"
HEADERS = {"Authorization": "Bearer " + os.environ["FABRIC_API_KEY"], "Accept": "application/x-ndjson"}
MAX_BUSY, MAX_STALLED = 5, 2  # 429/503 answers in a row; attempts in a row without a new position

def export_all_rows():
    rows, cursor, resume_from, busy, stalled = {}, None, None, 0, 0  # rows by id: a continued export never duplicates one
    while True:
        start, end, wait = (cursor, resume_from), None, None
        params = {"cursor": cursor} if cursor else ({"resumeFrom": resume_from} if resume_from else None)
        try:
            with requests.get(EXPORT_URL, headers=HEADERS, params=params, stream=True, timeout=(10, 300)) as response:
                if response.status_code in (429, 503):
                    wait = float(response.headers.get("Retry-After") or 60)
                elif response.status_code == 400 and cursor and "CURSOR_EXPIRED" in response.text:
                    cursor = None  # the server restarted: redo the partition from resumeFrom (repeats are dropped by id)
                    continue
                elif response.status_code != 200:
                    raise RuntimeError(f"Fabric answered {response.status_code}: {response.text[:300]}")
                else:
                    for line in response.iter_lines():
                        if not line:
                            continue
                        item = json.loads(line)
                        kind = item["type"]
                        if kind == "record":
                            rows[item["record"]["id"]] = item["record"]
                        elif kind == "checkpoint" or (kind == "end" and item.get("complete") is not True):
                            cursor = item.get("cursor")
                            resume_from = item.get("resumeFrom") or resume_from
                        if kind == "end":
                            end = item
        except (requests.ConnectionError, requests.Timeout, requests.exceptions.ChunkedEncodingError, json.JSONDecodeError):
            pass  # the connection dropped: continue from the last checkpoint
        if end and end.get("complete") is True:
            return list(rows.values())  # the only proof that every row was read
        if wait is not None:  # 429 or 503: the same request after Retry-After
            busy += 1
            if busy > MAX_BUSY:
                raise RuntimeError("Fabric export incomplete (busy): the server kept answering 429/503. Not every row was read.")
            time.sleep(wait)
            continue
        busy = 0
        stalled = 0 if (cursor, resume_from) != start else stalled + 1  # no new position: one more failed attempt
        if stalled > MAX_STALLED:
            reason = end.get("reason") if end else "no end line"
            raise RuntimeError(f'Fabric export incomplete ({reason}): the export never ended with {{"type": "end", "complete": true}}. Not every row was read.')
        if stalled:
            time.sleep(stalled)

if __name__ == "__main__":
    # As a script: the rows as JSON on stdout, exit code 0 ONLY after {"type": "end", "complete": true}; otherwise 1.
    try:
        all_rows = export_all_rows()
    except Exception as error:
        sys.exit(f"FAILED: {error}")
    json.dump(all_rows, sys.stdout)
    print(f"COMPLETE: {len(all_rows)} rows", file=sys.stderr)`;
    const js = `// Node.js 18+, on your server (never in a web page). Keep the key in an environment variable or secret store.
// Run:  node export-sales.js > sales-rows.json
// Reads the FULL history of a dataset with the export endpoint: no dateFrom/dateTo, so not the 30-day default window
// (future-dated rows and rows without a date included). Complete ONLY when the last line is {"type":"end","complete":true}:
// - an end line with "complete":false (the 10-minute response limit, a restart): continues at once from its cursor
//   (or from resumeFrom after 400 CURSOR_EXPIRED);
// - no end line at all (the connection dropped or the stream was cut off): NOT success. It retries from the last
//   checkpoint at most twice in a row, then throws, and the script exits with code 1;
// - 429 (also EXPORT_IN_PROGRESS: one export per key at a time) and 503: waits Retry-After, then asks again.
// Rows sent again (a resumed or split partition, "resend": true) are kept once, by id.
const EXPORT_URL = "${base}/sales/export";
const headers = { Authorization: \`Bearer \${process.env.FABRIC_API_KEY}\`, Accept: "application/x-ndjson" };
const pause = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
const MAX_BUSY = 5;      // 429/503 answers in a row
const MAX_STALLED = 2;   // attempts in a row that ended without a new position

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

async function exportAllRows() {
  const rows = new Map();   // by row id
  let cursor = null, resumeFrom = null, busy = 0, stalled = 0;
  for (;;) {
    const url = new URL(EXPORT_URL);
    if (cursor) url.searchParams.set("cursor", cursor);
    else if (resumeFrom) url.searchParams.set("resumeFrom", resumeFrom);
    const from = \`\${cursor}|\${resumeFrom}\`;
    let end = null, wait = null;
    try {
      const response = await fetch(url, { headers });
      if (response.status === 429 || response.status === 503) {
        wait = Number(response.headers.get("retry-after")) || 60;
      } else if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        if (response.status === 400 && cursor && body.error?.code === "CURSOR_EXPIRED") { cursor = null; continue; }   // redo from resumeFrom
        throw Object.assign(new Error(\`\${response.status} \${body.error?.code}: \${body.error?.message}\`), { final: true });
      } else {
        for await (const line of ndjson(response.body)) {
          if (line.type === "record") rows.set(line.record.id, line.record);
          else if (line.type === "checkpoint" || (line.type === "end" && line.complete !== true)) {
            cursor = line.cursor || null;
            resumeFrom = line.resumeFrom || resumeFrom;
          }
          if (line.type === "end") end = line;
        }
      }
    } catch (error) {
      const dropped = error instanceof TypeError || error.name === "AbortError" || error.name === "TimeoutError";
      if (error.final || !dropped) throw error;   // a refusal or a bug: the same request again can't help
    }
    if (end?.complete === true) return [...rows.values()];   // the only proof that every row was read
    if (wait !== null) {                                       // 429 or 503: the same request after Retry-After
      if (++busy > MAX_BUSY) throw new Error("Fabric export incomplete (busy): the server kept answering 429/503. Not every row was read.");
      await pause(wait);
      continue;
    }
    busy = 0;
    stalled = \`\${cursor}|\${resumeFrom}\` !== from ? 0 : stalled + 1;   // no new position: one more failed attempt
    if (stalled > MAX_STALLED) throw new Error(\`Fabric export incomplete (\${end ? end.reason : "no end line"}): the export never ended with {"type":"end","complete":true}. Not every row was read.\`);
    if (stalled) await pause(stalled);
  }
}

// As a script: the rows as JSON on stdout, exit code 0 ONLY after {"type":"end","complete":true}; otherwise 1.
if (typeof module !== "undefined" && require.main === module) {
  exportAllRows().then(
    (rows) => { process.stdout.write(JSON.stringify(rows)); console.error(\`COMPLETE: \${rows.length} rows\`); },
    (error) => { console.error(\`FAILED: \${error.message}\`); process.exitCode = 1; }
  );
}`;
    const schema = `{\n  "dataset": "inventory",\n  "label": "Inventory",\n  "fields": [\n    { "name": "FIELD_A", "type": "date", "filterable": true, "sortable": true, "searchable": false },\n    { "name": "FIELD_B", "type": "string", "filterable": false, "sortable": false, "searchable": true }\n  ],\n  "filters": "allow-listed equality filters, by API name",\n  "sorts": "allow-listed sorts, by API name",\n  "defaultColumns": ["FIELD_A", "FIELD_B"],\n  "dateField": "FIELD_A",\n  "recordKey": ["FIELD_B"]\n}`;
    const page = `{\n  "dataset": "sales",\n  "fields": ["FIELD_A", "FIELD_B"],\n  "items": [\n    { "id": "RECORD_ID", "values": { "FIELD_A": "2026-06-15T00:00:00.000Z", "FIELD_B": "EXAMPLE" } }\n  ],\n  "pagination": {\n    "limit": 200, "hasMore": true, "nextCursor": "OPAQUE_CURSOR", "complete": false,\n    "window": { "dateFrom": "2026-06-01", "dateTo": "2026-06-30" }, "windowIsDefault": false\n  },\n  "window": { "field": "FIELD_A", "dateFrom": "2026-06-01", "dateTo": "2026-06-30", "defaulted": false },\n  "sort": { "name": "date", "dir": "desc" }\n}`;
    const record = `{\n  "record": {\n    "id": "RECORD_ID",\n    "key": { "FIELD_B": "EXAMPLE" },\n    "fields": [ { "name": "FIELD_A", "value": "2026-06-15T00:00:00.000Z", "type": "date" } ]\n  }\n}`;
    const errorShape = `{\n  "error": {\n    "code": "INVALID_TOKEN",\n    "message": "This API token isn't valid."\n  }\n}`;

    return `<article class="fx-api-docs apitok-docs fabric-docs">
      <section class="fx-api-docs__section"><h3>Getting started</h3>
      <p>The Fabric API lets Power BI, Power Automate, n8n and your own scripts read the <strong>Sales</strong>, <strong>Inventory</strong>, <strong>Customer Ledger</strong>, <strong>Purchase Orders</strong>, <strong>Sales Orders</strong>, <strong>Receiving Report</strong> and <strong>Issuance</strong> datasets a key was given. It is <strong>read-only</strong>: there is nothing it can create, change or delete.</p>
      <dl class="fx-api-docs__facts"><div><dt>Base URL (prefix)</dt><dd>${c(base)}: not callable by itself (it answers 404). Add ${c("/{dataset}/export")} (primary: every row, the full history), for example ${c(`${base}/sales/export`)}; also ${c("/{dataset}/schema")}, and ${c("/{dataset}/records")} (Advanced: one page).</dd></div><div><dt>Authentication</dt><dd>${c("Authorization: Bearer <FABRIC_API_KEY>")}</dd></div><div><dt>Format</dt><dd>JSON over HTTPS, GET only (the export: NDJSON)</dd></div><div><dt>Datasets</dt><dd>${c("sales")}, ${c("inventory")}, ${c("customerLedger")}, ${c("purchaseOrders")}</dd></div></dl>
      <p>Send the key only in the ${c("Authorization")} header: a key in the URL is refused (${c("400 TOKEN_IN_QUERY")}). Fabric keys can't read boards, and board keys can't read Fabric Data. A key stops working as soon as its owner loses Fabric Data access.</p></section>

      <section class="fx-api-docs__section"><h3>Scopes</h3>
      ${table("Scopes", ["Scope", "What it allows"], [
        [c("fabric.sales.read"), `Read the ${c("sales")} dataset.`],
        [c("fabric.inventory.read"), `Read the ${c("inventory")} dataset.`],
        [c("fabric.sensitive.read"), "Also return the restricted fields (below) of the Sales and Inventory datasets. Only together with a dataset scope, and granted only by an administrator who may see those fields. It never unlocks Customer Ledger, Purchase Orders, Receiving Report or Issuance fields."],
        [c("fabric.customerLedger.read"), `Read the ${c("customerLedger")} dataset. An explicit scope of its own: existing keys never gain it. It can be given only to a key whose owner may read the Customer Ledger, and every request checks again that the owner still may.`],
        [c("fabric.customerLedger.sensitive.read"), `Also return the Customer Ledger's restricted fields (below). Only together with ${c("fabric.customerLedger.read")}, and only while the owner may see those fields.`],
        [c("fabric.purchaseOrders.read"), `Read the ${c("purchaseOrders")} dataset: one row per purchase-order line, cancelled orders and lines included (${c("Status")}, ${c("Cancelled")}). An explicit scope of its own: existing keys never gain it, and no other scope includes it.`],
        [c("fabric.purchaseOrders.sensitive.read"), `Also return the Purchase Orders restricted fields (below). Only together with ${c("fabric.purchaseOrders.read")}, granted only by an administrator who may see those fields, and only while the key's owner still may.`],
        [c("fabric.salesOrders.read"), `Read the ${c("salesOrders")} dataset: one row per sales-order line, cancelled orders (${c("so_order_status")}) and non-item lines (blank ${c("so_order_item_id")}) included; ${c("itemLines=true")} returns item lines only, ${c("itemLines=false")} the others. An explicit scope of its own: existing keys never gain it, and ${c("fabric.sales.read")} does not include it. The dataset has no restricted fields.`],
        [c("fabric.receivingReport.read"), `Read the ${c("receivingReport")} dataset: one row per receiving document (${c("Company")} + ${c("No")}). An explicit scope of its own: existing keys never gain it, and no other scope includes it. ${c("/status")} gives the newest posting date the source holds (${c("latestDate")}), a business date and not a load time: it can be well before today.`],
        [c("fabric.receivingReport.sensitive.read"), `Also return the Receiving Report's restricted field (below). Only together with ${c("fabric.receivingReport.read")}, granted only by an administrator who may see that field, and only while the key's owner still may.`],
        [c("fabric.issuance.read"), `Read the ${c("issuance")} dataset: one row per issuance-slip row that carries a value (rows of the source in which every field is empty are never returned). An explicit scope of its own: existing keys never gain it, and no other scope includes it.`],
        [c("fabric.issuance.sensitive.read"), `Also return the Issuance restricted fields (below). Only together with ${c("fabric.issuance.read")}, granted only by an administrator who may see those fields, and only while the key's owner still may.`]
      ])}
      <p><strong>Issuance field names are the source's own</strong>, and several contain ${c("#")}, ${c("/")} or ${c("'")} (for example ${c("ISSUANCE_SLIP_#_/_AR_#")}, ${c("SERIAL/LOT")}, ${c("DISTRIBUTOR'S_PRICE")}): copy them from ${c("/issuance/schema")} and <strong>URL-encode them</strong> wherever they go into a URL (${c("fields=")}, ${c("orderBy=")}, a filter): a bare ${c("#")} ends the query string, so everything after it would be lost before it reaches the API. Rows have no unique business key: ${c("COMPANY")} + the slip number names a slip, which has several rows, the slip number is missing on some rows, and some rows are identical in every field. The only row identifier is the record ${c("id")}: never remove "duplicate" rows, and expect every ${c("id")} to change when the source reloads. Each record carries ${c("dateStatus")}: ${c("dated")}, ${c("undated")} (the source has no issuance date: the date is ${c("null")}) or ${c("placeholder")} (the source holds a placeholder date, the real one is unknown: the date is ${c("null")} too). Undated rows are in no date window: only the export returns every row. ${c("/status")} reports ${c("rowCounts")}: ${c("raw")} (the source's rows, an estimate), ${c("included")} (the rows returned) and ${c("excluded")} (the rows with no value at all, an estimate). One source field, ${c("BC_DOCUMENT_NO.")}, is not served: its name ends in a dot, which the database cannot query.</p>
      <p><strong>Sales Orders rows have no line number.</strong> ${c("company")} + ${c("so_order_id")} names the <em>order</em>, which can have very many lines, some identical in every field. The only row identifier is the record ${c("id")}: use it to tell rows apart, never remove "duplicate" rows, and expect every ${c("id")} to change when the source reloads the collection (a saved row link can then stop working). The source has no "loaded on" value: ${c("/status")} gives the newest posting date it holds (${c("latestDate")}, and ${c("latestDateNotAfterToday")}), which is a business date and can be months before today.</p>
      <p>A request for a dataset the key wasn't given answers ${c("403 INSUFFICIENT_SCOPE")}; the Customer Ledger answers ${c("404")} to a key without its scope, as if it did not exist. For Purchase Orders, ${c("/status")} reports the newest order date the source holds (${c("latestDate")}): it can be well before today, and nothing newer exists to read. Rows of the staff-receivables posting group are never returned from the Customer Ledger, to any key or person.</p></section>

      <section class="fx-api-docs__section"><h3>Restricted fields</h3>
      <p>These fields are returned <strong>only</strong> when the key has ${c("fabric.sensitive.read")} <strong>and</strong> the key's owner still has the sensitive-fields permission at the time of the request. Otherwise they are absent from the schema, the rows and the records, and naming one as a field, filter, sort or search answers ${c("400 VALIDATION_ERROR")}, exactly like a field that doesn't exist.</p>
      ${table("Restricted fields", ["Dataset", "Restricted fields"], [
        [c("sales"), fieldList(FabricApiDocs.RESTRICTED.sales)],
        [c("inventory"), fieldList(FabricApiDocs.RESTRICTED.inventory)],
        [c("customerLedger"), `${fieldList(FabricApiDocs.RESTRICTED.customerLedger)}: hidden unless the key has ${c("fabric.customerLedger.sensitive.read")} and its owner may see them (${c("fabric.sensitive.read")} does not unlock them)`],
        [c("purchaseOrders"), `${fieldList(FabricApiDocs.RESTRICTED.purchaseOrders)}: hidden unless the key has ${c("fabric.purchaseOrders.sensitive.read")} and its owner may see them (${c("fabric.sensitive.read")} does not unlock them). Prices, unit costs and line amounts are not restricted.`],
        [c("receivingReport"), `${fieldList(FabricApiDocs.RESTRICTED.receivingReport)}: hidden unless the key has ${c("fabric.receivingReport.sensitive.read")} and its owner may see it (no other sensitive scope unlocks it). The vendor name is not restricted.`],
        [c("issuance"), `${fieldList(FabricApiDocs.RESTRICTED.issuance)}: hidden unless the key has ${c("fabric.issuance.sensitive.read")} and its owner may see them (no other sensitive scope unlocks them). Prices, cost, the customer and the item are not restricted.`]
      ])}</section>

      <section class="fx-api-docs__section"><h3>Endpoints</h3>
      ${table("Endpoints", ["Request", "What it returns"], [
        [c("GET /status"), "Whether Fabric Data is available, the datasets this key can read and each one's state (earliest and latest date, whether indexes are missing), and the limits."],
        [c("GET /{dataset}/schema"), `The fields this key may read (name and type, and which can be filtered, sorted or searched), the allow-listed ${c("filters")} and ${c("sorts")}, ${c("defaultColumns")}, ${c("dateField")} and ${c("recordKey")}.`],
        [c("GET /{dataset}/export"), `<strong>Primary way to read a dataset:</strong> <strong>every row</strong> in one streamed response (NDJSON), proven complete by its last line. Without ${c("dateFrom")}/${c("dateTo")} it covers the <strong>full history</strong> the key may read, including future-dated rows and rows without a date. Query: the same filters and ${c("fields")} as ${c("/records")}, optional ${c("dateFrom")}/${c("dateTo")}, ${c("resumeFrom")} and ${c("cursor")} to continue; no ${c("limit")}, ${c("sort")} or ${c("dir")}. See <em>Complete export</em> below.`],
        [c("GET /{dataset}/records"), `Advanced: one page of rows. Query: ${c("dateFrom")}, ${c("dateTo")} (YYYY-MM-DD, UTC days, both inclusive; without them the server uses its default window, the 30 days up to the dataset's latest date), ${c("company")} (${c("~")} = no company), ${c("q")} (search), any filter the schema lists, ${c("sort")} (a name from the schema), ${c("dir")} (${c("asc|desc")}), ${c("limit")} (1–200, 100 by default), ${c("cursor")}, ${c("fields")} (a comma list from the schema; the default columns otherwise). No totals are returned.`],
        [c("GET /{dataset}/records/{id}"), `One record with every field the key may read.`]
      ])}</section>

      <section class="fx-api-docs__section"><h3>Complete export (primary)</h3>
      <p><strong>To get a dataset's data, use the export with no dates:</strong> ${c("GET /{dataset}/export")} (${c("sales")}, ${c("inventory")}, ${c("customerLedger")}, ${c("purchaseOrders")}, ${c("salesOrders")}, ${c("receivingReport")} or ${c("issuance")}). It streams every row the key may read, with the same fields and restricted-field rules as ${c("/records")}, as ${c("application/x-ndjson")}: one JSON object per line. Without dates it reads the full history in consecutive partitions of at most 92 days, then the rows without a date.</p>
      ${table("Export lines", ["Line", "Meaning"], [
        [c('{"type":"start","dataset":"…","dateFrom":"…","dateTo":"…","fullHistory":true,"undated":true,"partitioning":{…},"complete":false}'), `The export has started: the date range, whether it is the full history and whether a final partition of rows without a date follows (${c("undated")}).`],
        [c('{"type":"record","record":{ id, values }}'), `One row, exactly as in ${c("/records")} ${c("items")}.`],
        [c('{"type":"checkpoint","resumeFrom":"…","cursor":"…","count":N}'), "Everything before it has been sent. Keep the last one."],
        [c('{"type":"partition","dateFrom":"…","dateTo":"…","count":N}'), `A partition is finished (the last one may be ${c('{"dateFrom":null,"dateTo":null,"undated":true}')}: the rows without a date).`],
        [c('{"type":"split","dateFrom":"…","dateTo":"…","into":[…],"resend":true}'), `A partition too large for one read is read in smaller parts. With ${c('"resend":true')}, rows of it already sent come again: keep each row ${c("id")} once.`],
        [c('{"type":"end","complete":true,"count":N}'), "The only proof that every row was sent."],
        [c('{"type":"end","complete":false,"reason":"…","resumeFrom":"…","cursor":"…"}'), `The server stopped early (${c("time_limit")}, ${c("shutdown")} or ${c("error")}): continue.`]
      ])}
      <ul><li>An export is complete <strong>only</strong> when its last line is ${c('{"type":"end","complete":true}')}. A response without an end line (the connection dropped or the stream was cut off) is <strong>not</strong> complete: treat it as a failure, or continue as below.</li>
      <li>To continue, request the export again with ${c("cursor")} (the last checkpoint's or end line's). A cursor works only until the server restarts; after that it answers ${c("400 CURSOR_EXPIRED")}: continue with ${c("resumeFrom")} instead, which restarts that partition from its beginning. Rows already received may then come again: keep each row ${c("id")} once.</li>
      <li>One response runs for at most 10 minutes, then ends with ${c("complete: false")} and where to continue. Each key may run <strong>one export at a time</strong>: another answers ${c("429 EXPORT_IN_PROGRESS")} with ${c("Retry-After")}. An export counts as one request against the key's rate limit. On ${c("429")} or ${c("503")}, wait ${c("Retry-After")} seconds and ask again from the same place.</li>
      <li>A dataset that needs an index answers ${c("503 FABRIC_INDEX_REQUIRED")} here too.</li>
      <li><strong>Rows without a date.</strong> Rows whose date is null, missing or not a date are in no date window, so window-by-window reads of ${c("/records")} never reach them. ${c("GET /status")} reports ${c("datasets.<name>.undated")}: ${c("true")} (they exist: read them with ${c("/{dataset}/export?resumeFrom=undated")}), ${c("false")} (there are none) or ${c("null")} (it can't be checked: a window-by-window read is then not proven complete). The Advanced window examples below check it after their last window.</li></ul></section>

      <section class="fx-api-docs__section"><h3>Total data and limits</h3>
      <p><strong>What you get:</strong> the export with no ${c("dateFrom")}/${c("dateTo")} returns every row of the dataset that the key may read, over the full history: from the dataset's earliest to its latest date, future-dated rows included, then the partition of rows without a date. The limits below never remove rows from it; they only decide how many requests and responses it takes.</p>
      ${table("Limits", ["Limit", "Value", "What to do"], [
        ["Page size", `${c("/records")}: 100 rows by default, at most 200 (${c("limit")}), and at most 92 days per request. The export has no page size and no date limit.`, `Nothing, with the export. With ${c("/records")}, follow ${c("nextCursor")} in each window (Advanced).`],
        ["Request rate", `60 requests per minute per key unless your administrator set another limit, 30 in 10 seconds and 3 at the same time; an export counts as one request. One export at a time per key (and at most 2 at once on the server): another answers ${c("429 EXPORT_IN_PROGRESS")} with ${c("Retry-After")}.`, `Wait ${c("Retry-After")} seconds, then ask again from the same place.`],
        ["Response duration", `One export response runs for at most 10 minutes, then ends with ${c('{"type":"end","complete":false,"reason":"time_limit","resumeFrom":"…","cursor":"…"}')}.`, `Continue with ${c("cursor")} (or ${c("resumeFrom")} after ${c("400 CURSOR_EXPIRED")}), until an end line says ${c('"complete":true')}.`]
      ])}
      <p>A ${c("/records")} page with ${c("pagination.complete: true")}, or an export limited by ${c("dateFrom")}/${c("dateTo")} or a filter, only means <em>that query</em> (that window) is finished: it is not the full history.</p></section>

      <section class="fx-api-docs__section"><h3>Responses</h3>
      <p>The export's ${c("record")} lines carry rows in the ${c("{ id, values }")} shape of ${c("/records")} ${c("items")}, below.</p>
      ${table("Response shapes", ["Request", "Shape"], [
        [c("/records"), `Advanced: ${c("items[]")} of ${c("{ id, values }")} (${c("values")} holds the requested fields by API name); ${c("pagination")} ${c("{ limit, hasMore, nextCursor, complete, window: { dateFrom, dateTo }, windowIsDefault }")} (${c("complete")} is ${c("!hasMore")}: true only on the last page of this query; ${c("windowIsDefault")} is true when you sent no dates, so the page covers only the default 30-day window, not all data); ${c("window")} ${c("{ field, dateFrom, dateTo, defaulted }")} (${c("defaulted")} is true when the server chose the window; without a date window ${c("dateFrom")}/${c("dateTo")} are null and ${c("all")} is true); also ${c("dataset")}, ${c("fields")} and ${c("sort")}.`],
        [c("/records/{id}"), `${c("{ record: { id, key, fields: [{ name, value, type }] } }")}`]
      ])}
      ${code("page", "Advanced: GET /sales/records, one page (placeholder names and values)", page)}
      ${code("record", "GET /sales/records/{id} (placeholder names and values)", record)}
      ${code("schema", "GET /inventory/schema (shape, placeholder names)", schema)}</section>

      <section class="fx-api-docs__section"><h3>Identifiers and paging (Advanced: page through /records)</h3>
      <ul><li>For every row, use the export (<em>Complete export</em>, above). Page through ${c("/records")} only when your tool can't read a streamed response. Paging uses an opaque ${c("pagination.nextCursor")}. Leave ${c("cursor")} out of the first request, then send ${c("nextCursor")} back unchanged as ${c("cursor")} with the same filters while ${c("pagination.hasMore")} is true. When it is false, ${c("nextCursor")} is null and ${c("pagination.complete")} is true.</li>
      <li><strong>Finished or partial.</strong> A paged read is finished only for its window and filters, and only once a page says ${c("hasMore: false")}: ${c("pagination.complete: true")} means that query is finished, never that you hold the full history. A page with ${c("hasMore: true")} but no ${c("nextCursor")} can't be continued: treat the read as incomplete and fail, never as done. Without ${c("dateFrom")}/${c("dateTo")}, ${c("/records")} reads only the default window (${c("pagination.windowIsDefault: true")}), never all the data. For every row, use the export endpoint. Explicit windows from ${c("/status")}'s ${c("earliestDate")} to its ${c("latestDate")} never include rows without a date (those are only in the export).</li>
      <li>A cursor is tied to its list and filters, and stops being valid when the server restarts: a refused cursor answers ${c("400 VALIDATION_ERROR")}; start again from the first page.</li>
      <li>Record IDs aren't permanent: they change when the data is reloaded upstream. Don't store them; a stale ID answers ${c("404 FABRIC_RECORD_NOT_FOUND")}. Use the dataset's ${c("recordKey")} fields to identify a row in your own system.</li>
      <li>One Sales request covers at most 92 days: read longer periods in 92-day slices.</li>
      <li>Exact decimals can be strings (for example ${c('"10.00"')}); dates are ISO 8601 strings in UTC.</li></ul></section>

      <section class="fx-api-docs__section"><h3>Rate limits</h3>
      <p>Each key may make 60 requests per minute unless your administrator set another limit: the ${c("X-RateLimit-Limit")}, ${c("X-RateLimit-Remaining")} and ${c("X-RateLimit-Reset")} headers say how many. Short bursts are limited as well, and a key may run only a few requests at the same time. A ${c("429 RATE_LIMITED")} or ${c("503 FABRIC_BUSY")} answer has a ${c("Retry-After")} header: wait that many seconds. Fetch pages one after another rather than in parallel. Each key may run one export at a time (${c("429 EXPORT_IN_PROGRESS")}).</p></section>

      <section class="fx-api-docs__section"><h3>Examples</h3>
      <p><strong>Primary:</strong> the export examples (Python, Node.js, Power BI) read the full history with ${c("GET /{dataset}/export")} and no dates, and succeed only when the last line is ${c('{"type":"end","complete":true}')}. A response without that line is a failure (the scripts exit with code 1), never success. Each follows ${c('"complete":false')} end lines to their cursor (or ${c("resumeFrom")}), keeps each row once (by ${c("id")}), and waits ${c("Retry-After")} on ${c("429")} and ${c("503")}.</p>
      <p><strong>Quick check (detects an incomplete export; doesn't continue):</strong> the curl example saves one export response and exits with code 1 unless its last line is ${c('{"type":"end","complete":true}')}. It doesn't continue, retry or de-duplicate, so it is not a way to retrieve everything.</p>
      <p><strong>Advanced:</strong> the window examples (Power Automate, n8n, Apps Script) page through ${c("/records")} in explicit 92-day windows from ${c("/status")}'s earliest to latest date, for tools that can't read a streamed response. A finished window is only that window; they fail unless every window reached its last page and the rows without a date were read or don't exist. Change ${c("sales")} to ${c("inventory")} or ${c("customerLedger")} or ${c("purchaseOrders")} (each with its scope) as needed.</p>
      ${code("python", "Primary: Python (requests), the full history with the export endpoint", python)}
      ${code("js", "Primary: Node.js 18+ (fetch), the full history with the export endpoint", js)}
      ${code("m", "Primary: Power BI (Power Query M), the full history with the export endpoint (List.Generate over continuations), the key in a parameter", m)}
      ${code("curl", "Quick check with curl: one export response, exit 1 without the complete end line (doesn't continue); then Advanced: one page of /records", curl)}
      ${code("automate", "Advanced: Power Automate, pages through /records window by window, each in a Do until loop (raise the loop limits)", automate)}
      ${code("n8n", "Advanced: n8n, windows from /status, HTTP Request node with pagination, completeness check", n8n)}
      ${code("apps", "Advanced: Google Apps Script, key in Script Properties, schema test, every window and page with retries, continued across runs", apps)}</section>

      <section class="fx-api-docs__section"><h3>Errors</h3>
      <p>Every refusal has the same shape; ${c("error.message")} is safe to show and ${c("error.code")} is what to test for.</p>
      ${code("errors", "Error shape", errorShape)}
      ${table("Error codes", ["Status", "Code", "Meaning"], FabricApiDocs.ERRORS.map(([status, codes, meaning]) => [esc(status), codes.map((x) => c(x)).join(", "), esc(meaning)]))}</section>
    </article>`;
  }
};
