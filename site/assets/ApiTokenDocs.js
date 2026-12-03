// Developer → Documentation. Text only: placeholders stand in for every secret, and the base URL is this server's own.
// Every path and field here is checked against the real API by server/tests/api-tokens.test.js.
const ApiTokenDocs = {
  html(esc, base) {
    const api = `${base}/api/v1/external`;
    const code = (id, label, text) => `<figure class="apitok-code"><figcaption><span>${esc(label)}</span><button type="button" class="button secondary" data-action="apitok-copy-example" data-example="${id}">Copy</button></figcaption><pre id="apitok-example-${id}" tabindex="0"><code>${esc(text)}</code></pre></figure>`;
    const row = (cells) => `<tr>${cells.map((c, i) => `<td${i === 0 ? ' class="apitok-nowrap"' : ""}>${c}</td>`).join("")}</tr>`;
    const table = (head, rows) => `<div class="apitok-table-scroll" tabindex="0"><table class="apitok-doc-table"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map(row).join("")}</tbody></table></div>`;
    const c = (t) => `<code>${esc(t)}</code>`;
    const curl = `# Set the token in your shell first, so it isn't saved in your scripts:\n#   export JARC_API_TOKEN="paste-your-token-here"\ncurl -H "Authorization: Bearer $JARC_API_TOKEN" \\\n  "${api}/boards/BOARD_ID/records?limit=500"`;
    // Node.js examples. server/tests/api-docs-node-example.test.js and api-tokens.test.js run them exactly as shown here.
    const js = `// Run this on your server. Never put a token in a web page or public JavaScript.\nconst BASE = "${api}";\nconst headers = { Authorization: \`Bearer \${process.env.JARC_API_TOKEN}\` };\nconst pause = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));\n\nasync function allRecords(boardId) {\n  const records = [];\n  let cursor = null, retries = 0;\n  for (;;) {\n    const url = new URL(\`\${BASE}/boards/\${boardId}/records\`);\n    url.searchParams.set("limit", "500");\n    if (cursor) url.searchParams.set("cursor", cursor);\n    const response = await fetch(url, { headers });\n    if ((response.status === 429 || response.status === 503) && retries < 5) {\n      // Too many requests, or JARC is briefly unavailable: wait, then ask for the SAME page again.\n      retries += 1;\n      await pause(Number(response.headers.get("retry-after")) || 60);\n      continue;\n    }\n    const body = await response.json();\n    if (!response.ok) throw new Error(\`\${body.error.code}: \${body.error.message}\`);\n    retries = 0;\n    records.push(...body.items);\n    if (!body.pagination.nextCursor) return records;\n    cursor = body.pagination.nextCursor;\n  }\n}`;
    const jsWrite = `// Run this on your server, with a key that has "Read and write records" access.\n// Keep the key in an environment variable or secret manager: never in a web page, an app or source control.\nconst { randomUUID } = require("node:crypto");\nconst BASE = "${api}";\nconst KEY = process.env.JARC_API_TOKEN;\nconst pause = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));\n\n// One request, retried on a network error, 429, 503 or IDEMPOTENCY_IN_PROGRESS: the SAME method, body and\n// Idempotency-Key every time, so a retry can never create a second record. Never switch to a new key on\n// 409 IDEMPOTENCY_IN_PROGRESS or on a network error: the first attempt may have created the record already.\nasync function send(method, path, body, idempotencyKey) {\n  for (let attempt = 1; ; attempt++) {\n    let response;\n    try {\n      response = await fetch(BASE + path, {\n        method,\n        headers: {\n          Authorization: \`Bearer \${KEY}\`,\n          ...(body === undefined ? {} : { "Content-Type": "application/json" }),\n          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {})\n        },\n        body: body === undefined ? undefined : JSON.stringify(body)\n      });\n    } catch (networkError) {\n      // The record may already exist: retry with the SAME key (JARC then returns it instead of creating another).\n      if (attempt >= 5) throw networkError;\n      await pause(2 ** attempt);\n      continue;\n    }\n    const data = await response.json().catch(() => ({}));\n    const code = data.error ? data.error.code : undefined;\n    const inProgress = code === "IDEMPOTENCY_IN_PROGRESS";\n    const retry = response.status === 429 || response.status === 503 || inProgress;\n    // IN_PROGRESS: the first attempt holds the key for up to 30 seconds, so keep waiting Retry-After with the SAME key.\n    if (retry && attempt < (inProgress ? 20 : 5)) {\n      await pause(Number(response.headers.get("retry-after")) || 2 ** attempt);\n      continue;\n    }\n    if (!response.ok) {\n      const error = new Error(\`\${response.status} \${code}: \${data.error ? data.error.message : ""}\`);\n      Object.assign(error, { status: response.status, code, details: data.error ? data.error.details : undefined });\n      throw error;\n    }\n    return data;\n  }\n}\n\n// Create: make the Idempotency-Key ONCE, before the first attempt, and keep it for every retry.\n// Store it with your own copy of the data if your process can restart between attempts. If this still ends in a\n// network error or IDEMPOTENCY_IN_PROGRESS, retry later with the SAME key (pass it in), never a new one.\n// JARC keeps a key for 24 hours from its first use; after that the same key can create a second record.\nasync function createRecord(boardId, values, idempotencyKey = randomUUID()) {\n  const { record } = await send("POST", \`/boards/\${boardId}/records\`, { values }, idempotencyKey);\n  return record;\n}\n\n// No answer after retrying with the same key, or more than 24 hours since the first attempt? Look for the record\n// BEFORE creating it again with a new key. Keep your own unique reference (an order number) in one of its columns.\n// The API can't search by value, so this lists the records changed since just before the first attempt (archived\n// ones too), page by page, and compares that column. Returns the record, or null when there is none.\nasync function findByReference(boardId, columnId, reference, firstAttemptAt) {\n  const since = new Date(firstAttemptAt.getTime() - 60 * 1000).toISOString();\n  let cursor = null;\n  for (;;) {\n    const query = new URLSearchParams({ columns: columnId, includeArchived: "true", updatedSince: since, limit: "500" });\n    if (cursor) query.set("cursor", cursor);\n    const page = await send("GET", \`/boards/\${boardId}/records?\${query}\`);\n    const found = page.items.find((record) => record.values[columnId] === reference);\n    if (found) return found;\n    if (!page.pagination.nextCursor) return null;\n    cursor = page.pagination.nextCursor;\n  }\n}\n\n// Update: send the version you read. 409 VERSION_CONFLICT means someone changed the record first:\n// read it again, decide whether your change still applies, and try again with the new version.\nasync function updateRecord(recordId, change) {\n  for (let attempt = 1; attempt <= 3; attempt++) {\n    const { record } = await send("GET", \`/records/\${recordId}\`);\n    const values = change(record);\n    try {\n      return (await send("PATCH", \`/records/\${recordId}\`, { expectedVersion: record.version, values })).record;\n    } catch (error) {\n      if (error.code !== "VERSION_CONFLICT") throw error;\n    }\n  }\n  throw new Error("The record kept changing. Try again later.");\n}\n\n// Archive (the API never deletes): also with the version you read. Archived records are read with\n// includeArchived=true; 409 ALREADY_ARCHIVED means it is done already.\nasync function archiveRecord(recordId) {\n  for (let attempt = 1; attempt <= 3; attempt++) {\n    const { record } = await send("GET", \`/records/\${recordId}?includeArchived=true\`);\n    if (record.archived) return record;\n    try {\n      return (await send("POST", \`/records/\${recordId}/archive\`, { expectedVersion: record.version })).record;\n    } catch (error) {\n      if (error.code === "ALREADY_ARCHIVED") return { ...record, archived: true };\n      if (error.code !== "VERSION_CONFLICT") throw error;\n    }\n  }\n  throw new Error("The record kept changing. Try again later.");\n}\n\n// For example:\n//   const created = await createRecord("BOARD_ID", { COLUMN_ID: "New item" });\n//   const existing = await findByReference("BOARD_ID", "ORDER_COLUMN_ID", "ORDER-1042", firstAttemptAt);\n//   await updateRecord(created.id, () => ({ STATUS_COLUMN_ID: "Done" }));`;
    const m = `// In Power BI: Get data → Blank query → Advanced editor.\n// Store the token in a parameter named JarcToken, and when asked for credentials choose Anonymous.\nlet\n    BaseUrl = "${base}",\n    BoardId = "BOARD_ID",\n    Call = (path as text, query as record) =>\n        Json.Document(Web.Contents(BaseUrl, [\n            RelativePath = "api/v1/external/" & path,\n            Query = query,\n            Headers = [Authorization = "Bearer " & JarcToken, Accept = "application/json"]\n        ])),\n    Columns = Call("boards/" & BoardId & "/columns", [])[items],\n    GetPage = (cursor as nullable text) =>\n        Call("boards/" & BoardId & "/records", [limit = "500"] & (if cursor = null then [] else [cursor = cursor])),\n    Pages = List.Generate(\n        () => GetPage(null),\n        (page) => page <> null,\n        (page) => if page[pagination][nextCursor] = null then null else GetPage(page[pagination][nextCursor])\n    ),\n    Records = List.Combine(List.Transform(Pages, each _[items])),\n    AsTable = Table.FromRecords(Records, {"id", "groupId", "createdAt", "updatedAt", "values"}, MissingField.UseNull),\n    Keys = List.Transform(Columns, each _[id]),\n    Labels = List.Transform(Columns, each _[name]),\n    Expanded = Table.ExpandRecordColumn(AsTable, "values", Keys, Labels)\nin\n    Expanded`;
    const automate = `{\n  "type": "Http",\n  "inputs": {\n    "method": "GET",\n    "uri": "${api}/boards/BOARD_ID/records",\n    "queries": {\n      "limit": "500",\n      "cursor": "@{variables('cursor')}"\n    },\n    "headers": {\n      "Authorization": "Bearer @{parameters('JarcApiToken')}"\n    }\n  }\n}`;
    const n8n = `Method:  GET\nURL:     ${api}/boards/BOARD_ID/records\n\nAuthentication:  Generic Credential Type → Header Auth\n  Name:   Authorization\n  Value:  Bearer paste-your-token-here   (saved in n8n's encrypted credentials)\n\nSend Query Parameters:\n  limit = 500\n\nOptions → Pagination:\n  Pagination Mode:   Update a Parameter in Each Request\n  Type: Query   Name: cursor\n  Value:             {{ $response.body.pagination.nextCursor }}\n  Pagination Complete When:  Other\n  Complete Expression:       {{ $response.body.pagination.nextCursor === null }}`;
    const apps = `function readJarcBoard() {\n  const token = PropertiesService.getScriptProperties().getProperty("JARC_API_TOKEN");\n  const records = [];\n  let cursor = null;\n  do {\n    const url = "${api}/boards/BOARD_ID/records?limit=500" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");\n    const response = UrlFetchApp.fetch(url, { headers: { Authorization: "Bearer " + token }, muteHttpExceptions: true });\n    const body = JSON.parse(response.getContentText());\n    if (response.getResponseCode() !== 200) throw new Error(body.error.code + ": " + body.error.message);\n    records.push(...body.items);\n    cursor = body.pagination.nextCursor;\n  } while (cursor);\n  return records;\n}`;
    const postman = `1. Environments → add a variable JARC_API_TOKEN, type "secret", holding the key.\n2. New request:  GET ${api}/boards/BOARD_ID/records\n3. Authorization tab → Type: Bearer Token → Token: {{JARC_API_TOKEN}}\n4. Params: limit = 500\n   Next page: add cursor = the response's pagination.nextCursor\n5. Don't export or share the environment with the secret in it.`;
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
      <li>Review the list and create the key. The next screen shows the secret <strong>once</strong>, and every board's endpoints with copy buttons, including <em>Copy all endpoints</em>.</li></ol>
      <p>Later, <strong>Connection details</strong> on the key's card lists the same boards and endpoints again, without the secret. Each board is read with its own address, such as ${c("GET /boards/:boardId/records")}: there is no single request that returns the records of several boards, so an integration makes one request (or one paged series) per board, all with the same key. ${c("GET /workspaces")} lists every workspace of the key, and ${c("GET /workspaces/:workspaceId/boards")} the key's boards in one of them.</p>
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
        [c("GET /boards/:boardId/records"), "A page of records"],
        [c("GET /boards/:boardId/records/:recordId/columns/:columnId"), "One column's value on one record"],
        [c("GET /records/:recordId"), "One record"],
        [c("POST /boards/:boardId/records"), "Create one record (write keys only; needs an Idempotency-Key header)"],
        [c("PATCH /records/:recordId"), "Update some of one record's values (write keys only; needs expectedVersion)"],
        [c("POST /records/:recordId/archive"), "Archive one record (write keys only; needs expectedVersion)"]
      ])}
      <p>Hiding a column only changes how the board looks: hidden columns are still returned, marked ${c("visible: false")}. Anything outside the token's scope answers ${c("404")}. Archived workspaces, boards and records also answer ${c("404")}, or are left out of lists, unless you add ${c("includeArchived=true")} to the request. File contents aren't available through this API. People columns return JARC user IDs such as ${c("user:665f…")}. A board's ${c("recordCount")} counts active records only, even with ${c("includeArchived=true")}, and a status column without stored options lists ${c("options: []")}.</p>
      <p>Every request accepts only the query parameters listed for it: any other parameter, such as ${c("$format")} added by some OData clients, is refused with ${c("400 VALIDATION_ERROR")}. ${c("GET /me")} takes no parameters at all (not even ${c("includeArchived")}).</p>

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
      <p>Link, email and phone values are checked when they are saved: links must use ${c("http")}, ${c("https")}, ${c("mailto")} or ${c("tel")}. Values saved before that check are returned unchanged, so treat every value as untrusted text and never insert one into a page or a spreadsheet formula unescaped. A Connect column whose linked board this key can't read returns ${c("null")}, and its column ID is listed in the record's ${c("restricted")} list (a single cell has ${c("restricted: true")}), with no record IDs and no count. A Connect cell is returned whole (every linked record ID). A Mirror column's value is worked out in JARC when it is shown and is not returned by the API: it is always ${c("null")}.</p>

      <h3>Pagination</h3>
      <p>Records come in pages: 100 by default and at most 500 (${c("limit")}). While ${c("pagination.nextCursor")} isn't ${c("null")}, send it back as ${c("cursor")} with the same filters to get the next page.</p>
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
      <p>Save the time you start each sync and pass it as ${c("updatedSince")} next time. Records then come in order of their last change. One edited during the read can appear twice, so keep the last copy of each ${c("id")}. Records older than JARC's own change tracking may have no ${c("updatedAt")} and only appear in a complete read. Deleted records simply stop appearing, so run a complete read from time to time to remove them from your copy.</p>

      <h3>Writing records</h3>
      <p>Only a key created with <strong>Read and write records</strong> access can write (its ${c("GET /me")} lists the scopes ${c('["read", "records.write"]')}; a Read only key lists ${c('["read"]')} and gets ${c("403 INSUFFICIENT_SCOPE")} on every write). It writes one record per request, only on the key's boards, and never more than its owner could do in JARC at that moment: the owner's current access to the board is checked on every request, together with the same validation, activity history and live updates as an edit in the app. Activity shows the owner as the person who made the change, <em>via API key</em> and the key's name.</p>
      <p>What a write key can do: create a record, update some of a record's values, archive a record. What it can't do: delete records, change columns, groups or boards, write comments or files, move records or change their order, or write several records in one request.</p>
      ${table(["Request", "Body (JSON)", "Answer"], [
        [c("POST /boards/:boardId/records"), `${c('{ "groupId"?: "grp_8c1d2e", "values": { "COLUMN_ID": value } }')}, with an ${c("Idempotency-Key")} header. ${c("groupId")} is optional: a group's ${c("id")} exactly as ${c("GET /boards/:boardId/groups")} returns it (such as ${c("grp_…")}), not a 24-character ID`, `${c("201")} ${c('{ "record": … }')}; a retry with the same key and body: ${c("200")}, the same body, and ${c("Idempotency-Replayed: true")}`],
        [c("PATCH /records/:recordId"), c('{ "expectedVersion": 3, "values": { "COLUMN_ID": value } }'), `${c("200")} ${c('{ "record": … }')}, with the new ${c("version")}`],
        [c("POST /records/:recordId/archive"), c('{ "expectedVersion": 4 }'), `${c("200")} ${c('{ "record": … }')} with ${c("archived: true")}; already archived: ${c("409 ALREADY_ARCHIVED")}`]
      ])}
      <p>Every write sends ${c("Content-Type: application/json")} and a body of at most 32 KB. Fields other than the ones shown are refused (${c("400")}). ${c("values")} is keyed by column ID, like the records you read, and only the columns you send change. Values are checked like an edit in JARC: People as ${c('["user:<JARC user ID>"]')} of existing users only; status and dropdown values as one of the column's existing labels (new labels are never created); dates as ${c("YYYY-MM-DD")}. File, Mirror, formula and automatic columns, and Connect columns while Connect is switched off, can't be written: ${c("400 UNSUPPORTED_COLUMN")}.</p>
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
      <li><strong>After 24 hours JARC forgets the key.</strong> The same key then acts like a new one and <strong>can create a second record</strong>. A key can also expire while a very slow request is still running at the 24-hour mark. So keep all retries with one key well inside 24 hours: minutes, not hours (the Node.js example below stops retrying within a few minutes and never switches keys by itself).</li>
      <li>After a timeout or network error, <strong>retry with the same key first</strong>, before anything else.</li>
      <li>If more than 24 hours have passed, or you still have no answer, <strong>look for the record before creating anything</strong>. Put your own unique reference (an order number, for example) in one of the record's columns when you create it. The API can't search by value, so list and compare: ${c("GET /boards/:boardId/records?columns=REF_COLUMN_ID&includeArchived=true&updatedSince=…")} (a time just before your first attempt), every page, comparing that column with your reference. Create again, with a <strong>new</strong> key, only when the list shows no such record.</li>
      <li>The same key with a different body or board: ${c("409 IDEMPOTENCY_KEY_REUSED")}. Use a new key for a different record.</li>
      <li>A retry that arrives while the first attempt is still running (or stopped part-way less than 30 seconds ago): ${c("409 IDEMPOTENCY_IN_PROGRESS")} with a ${c("Retry-After")} header in seconds (${c("2")}). Retry the same request with the same ${c("Idempotency-Key")} after ${c("Retry-After")} seconds; do not use a new key. Within 30 seconds the retry returns the record if the first attempt created it, or creates it, never both.</li>
      <li><strong>Never switch keys on ${c("409 IDEMPOTENCY_IN_PROGRESS")} or on a network error or timeout.</strong> The first attempt may already have created the record; only the same key can find it, and a new key would create a second record.</li>
      <li>A create refused as invalid (${c("400")}) creates nothing. Fix the body and send it with a <strong>new</strong> key, but only when you know no earlier attempt with the old key created the record. If an earlier attempt timed out or lost its connection, first retry the same request with the old key; if that still doesn't tell you, list and compare as above. The old key keeps answering for that earlier attempt.</li>
      <li>Updates and archives need no key: ${c("expectedVersion")} already makes a retry safe (a repeated update gets ${c("409 VERSION_CONFLICT")}; read the record to see whether your change is there).</li>
      <li>Retry on a network error, a timeout, ${c("429")} and ${c("503")}, waiting ${c("Retry-After")} seconds when it is given. For a create, retry with the same key before you ever switch keys. Don't retry other ${c("4xx")} answers unchanged.</li></ul>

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
      <li>The full token is shown once, when it is created. JARC stores only a keyed digest, so nobody can show it again. If you lose it, rotate.</li></ul>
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
      <li>${c("409")}: a write conflicted: the record changed since you read it, it is already archived, or an ${c("Idempotency-Key")} is in use or was used for another request.</li>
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
        ["403", c("TOKEN_ACCESS_REVOKED"), "The token's creator no longer has access to the workspace."],
        ["403", c("TOKEN_OWNER_DISABLED"), "The token's creator can no longer use JARC."],
        ["403", c("HTTPS_REQUIRED"), "Use an https:// address."],
        ["404", c("NOT_FOUND"), "It doesn't exist, or it is outside this token's scope."],
        ["405", c("METHOD_NOT_ALLOWED"), "Use GET or HEAD to read; POST or PATCH only on the write paths."],
        ["409", c("VERSION_CONFLICT"), "The record changed since you read it (details.currentVersion). Read it again and decide."],
        ["409", c("ALREADY_ARCHIVED"), "The record is already archived. Nothing to do."],
        ["409", c("IDEMPOTENCY_KEY_REUSED"), "This Idempotency-Key was used for a different request. Use a new key for a new record."],
        ["409", c("IDEMPOTENCY_IN_PROGRESS"), "The first attempt with this key is still running. Retry the same request with the same Idempotency-Key after Retry-After seconds; do not use a new key."],
        ["413", c("PAYLOAD_TOO_LARGE"), "The body is over 32 KB. Send fewer or shorter values."],
        ["415", c("UNSUPPORTED_MEDIA_TYPE"), "Send Content-Type: application/json."],
        ["429", c("RATE_LIMITED"), "Wait for the time in Retry-After (a minute when it is missing)."],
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
      <p>Replace ${c("BOARD_ID")} with an ID from ${c("GET /workspaces/:workspaceId/boards")}.</p>
      <h4>Power BI and Excel (Power Query M)</h4>
      ${code("m", "Power Query M", m)}
      <h4>Power Automate (HTTP action)</h4>
      <p>Initialise a string variable ${c("cursor")}, then repeat this action in a <em>Do until</em> loop. After each call, set ${c("cursor")} to ${c("body('HTTP')?['pagination']?['nextCursor']")}, and stop when it is ${c("null")}. An empty ${c("cursor")} asks for the first page. Keep the token in a secure environment variable or Azure Key Vault, and turn on Secure Inputs and Outputs for the action.</p>
      ${code("automate", "Action definition", automate)}
      <h4>n8n (HTTP Request node)</h4>
      ${code("n8n", "Node settings", n8n)}
      <h4>Google Apps Script (UrlFetchApp)</h4>
      <p>Store the key once under <em>Project Settings → Script properties</em> as ${c("JARC_API_TOKEN")}, never in the script itself.</p>
      ${code("apps", "Apps Script", apps)}
      <h4>JavaScript fetch, from a secure backend</h4>
      <p>This reads every page of one board. On ${c("429")} or ${c("503")} it waits and asks for the same page again (up to 5 times in a row), so a busy moment never ends the read early or returns a partial list.</p>
      ${code("js", "Node.js", js)}
      <h4>Writing records safely, from a secure backend (Node.js 18+)</h4>
      <p>Creates with an ${c("Idempotency-Key")} made once and reused on every retry; updates and archives with ${c("expectedVersion")}, reading the record again after ${c("409 VERSION_CONFLICT")}.</p>
      ${code("js-write", "Node.js", jsWrite)}
      <h4>Postman</h4>
      ${code("postman", "Request settings", postman)}
      <h4>cURL</h4>
      ${code("curl2", "cURL, for one board's columns", `curl -H "Authorization: Bearer $JARC_API_TOKEN" \\\n  "${api}/boards/BOARD_ID/columns"`)}
    </article>`;
  }
};

window.ApiTokenDocs = ApiTokenDocs;
