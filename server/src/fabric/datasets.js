// The Fabric Data datasets: the ONLY place a Fabric collection is named. Seven datasets, a constant allow-list:
//   sales          → FactSales                     audience "readers"
//   inventory      → FactInventory                 audience "readers"
//   customerLedger → FactDetailedCustLedgerEntry   audience "customerLedgerReaders"
//   purchaseOrders → FactPurchaseOrders            audience "readers" (its sensitive fields: its own list, see sensitiveFor)
//   salesOrders    → FactSalesOrders               audience "readers" (no sensitive field; a row is identified by _id only)
//   receivingReport → FactReceivingReport          audience "readers" (its sensitive field: its own list, see sensitiveFor)
//   issuance       → FactIssuance                  audience "readers" (its sensitive fields: its own list; only the rows its
//                                                  row rule serves; its one index is a partial index, see ISSUANCE_ROW_RULE)
// audience: who a JARC session may read the dataset as (access.js AUDIENCES). "readers" = every FABRIC_DATA_READER_OIDS member;
// "customerLedgerReaders" = only the readers also in FABRIC_CUSTOMER_LEDGER_READER_OIDS (unset or empty: nobody). Fabric API
// tokens read a dataset only through its scope in api-token-service.js FABRIC_DATASET_SCOPES; the ledger's scope
// (fabric.customerLedger.read) is issued only to, and re-checked against, the ledger reader list.
// No other collection (user directories or anything added upstream later) is ever named, listed, counted, queried or returned, and
// nothing in src/fabric lists collections. Each dataset declares its ordered field allow-list (the verified schema), the fields
// that need the sensitive permission, its date (window) and company fields, search fields, allow-listed equality filters,
// index-backed sorts (key lists ending in _id), default columns, the display record key and the recommended index per sort.
// Kept free of other requires except ./fields (worker threads stay light).
const { FIELD_NAMES: SALES_FIELDS, RESTRICTED_FIELDS: SALES_RESTRICTED } = require("./fields");

// FactInventory: the 87 names after _id, in the source's own order (Fabric-Data-Plan/phase2b, discovery run 4).
const INVENTORY_FIELDS = Object.freeze([
  "Entry_No", "Posting_Date", "Entry_Type", "Document_Type", "Document_No", "External_Document_No", "Document_Line_No", "Item_No",
  "Item_Description", "Variant_Code", "Description", "Transfer_Type", "Customer_Code", "Return_Reason_Code", "Global_Dimension_1_Code",
  "Global_Dimension_2_Code", "Expiration_Date", "Serial_No", "Lot_No", "Package_No", "Location_Code", "Quantity", "RunningBalance",
  "RunningBalanceLoc", "Invoiced_Quantity", "Remaining_Quantity", "Remaining_Qty_by_Date", "Shipped_Qty_Not_Returned", "Reserved_Quantity",
  "Qty_per_Unit_of_Measure", "Unit_of_Measure_Code", "Sales_Amount_Expected", "Sales_Amount_Actual", "Cost_Amount_Expected",
  "Cost_Amount_Actual", "Cost_Amount_Non_Invtbl", "Cost_Amount_Expected_ACY", "Cost_Amount_Actual_ACY", "Cost_Amount_Non_Invtbl_ACY",
  "Completely_Invoiced", "Open", "Drop_Shipment", "Assemble_to_Order", "Applied_Entry_to_Adjust", "Order_Type", "Order_No", "Order_Line_No",
  "Prod_Order_Comp_Line_No", "Job_No", "Job_Task_No", "Dimension_Set_ID", "Shortcut_Dimension_3_Code", "Shortcut_Dimension_4_Code",
  "Shortcut_Dimension_5_Code", "Shortcut_Dimension_6_Code", "Shortcut_Dimension_7_Code", "Shortcut_Dimension_8_Code", "Source_Type",
  "Source_No", "Source_Description", "Source_Order_No", "Date_Filter", "ETag", "Company", "join_key_bc_company_item_uom", "uom_base",
  "warehouse_company", "warehouse_code", "warehouse_name", "warehouse_address", "warehouse_post_code", "warehouse_city",
  "warehouse_country_region_code", "join_key_warehouse_company_code", "pulse_id_product_db", "item_name", "uom", "landed_cost",
  "distributors_price", "trade_price", "category_1", "category_2", "category_3", "subcategory", "new_main_product_database_v2",
  "pulse_id_new_main_product_db", "date_today"
]);
if (INVENTORY_FIELDS.length !== 87 || new Set(INVENTORY_FIELDS).size !== 87) throw new Error("fabric/datasets: the verified inventory field list must have 87 distinct names.");

// FactDetailedCustLedgerEntry: the 26 names after _id (27 with _id), in the source's own order (key order of a stored document,
// read-only discovery pass 3, 2026-12-11), every one present in 100% of the discovery sample
// (Fabric-Data-Plan/phase8-customer-ledger/01-DISCOVERY.md). Record key (Company, Entry_No): Entry_No alone repeats across companies.
const CUSTOMER_LEDGER_FIELDS = Object.freeze([
  "Entry_No", "Posting_Date", "Entry_Type", "Document_Type", "Document_No", "Customer_No", "Initial_Entry_Global_Dim_1",
  "Initial_Entry_Global_Dim_2", "Posting_Group", "Currency_Code", "Amount", "Amount_LCY", "Debit_Amount", "Debit_Amount_LCY", "Credit_Amount",
  "Credit_Amount_LCY", "Initial_Document_Type", "Initial_Entry_Due_Date", "User_ID", "Source_Code", "Reason_Code", "Unapplied",
  "Unapplied_by_Entry_No", "Cust_Ledger_Entry_No", "ETag", "Company"
]);
if (CUSTOMER_LEDGER_FIELDS.length !== 26 || new Set(CUSTOMER_LEDGER_FIELDS).size !== 26) throw new Error("fabric/datasets: the verified customer ledger field list must have 26 distinct names.");

// FactPurchaseOrders: 116 of the source's 282 names after _id, in the source's own order (read-only discovery 2026-12-17,
// Fabric-Data-Plan/phase9-purchase-orders/01-DISCOVERY.md; every source field and why it is or isn't served:
// 02-FIELD-ACCESS-MATRIX.md). One row per purchase-order LINE with the order header repeated on it. Left out: fields that are
// blank, null or one constant value on every sampled row (job, sustainability / emission, remit-to, prepayment, fixed-asset,
// shortcut dimensions 3-8, ETag, the header totals that are always 0, Document_Type) and the exact duplicates (No, Company_line,
// Document_Type_line). Record key (Company, Document_No, Line_No): Document_No + Line_No alone repeats across companies.
const PURCHASE_ORDER_FIELDS = Object.freeze([
  "Buy_from_Vendor_No", "Buy_from_Vendor_Name", "Posting_Description", "Buy_from_Address", "Buy_from_Address_2", "Buy_from_City", "Buy_from_County",
  "Buy_from_Post_Code", "Buy_from_Country_Region_Code", "Buy_from_Contact_No", "BuyFromContactPhoneNo", "BuyFromContactMobilePhoneNo", "BuyFromContactEmail",
  "Buy_from_Contact", "Document_Date", "Posting_Date", "VAT_Reporting_Date", "Due_Date", "Vendor_Invoice_No", "Your_Reference", "Purchaser_Code",
  "No_of_Archived_Versions", "Order_Date", "Vendor_Order_No", "PR_Doc_No_NDPH", "Responsibility_Center", "Assigned_User_ID", "Posting_No", "Receiving_No",
  "Status", "Language_Code", "Currency_Code", "Prices_Including_VAT", "VAT_Bus_Posting_Group", "Vendor_Posting_Group", "Payment_Terms_Code",
  "Payment_Method_Code", "Shortcut_Dimension_2_Code", "Pmt_Discount_Date", "ShippingOptionWithLocation", "Location_Code", "Ship_to_Name", "Ship_to_Address",
  "Ship_to_City", "Ship_to_County", "Ship_to_Post_Code", "Ship_to_Country_Region_Code", "Ship_to_Phone_No", "Ship_to_Contact", "PayToOptions", "Pay_to_Name",
  "Pay_to_Address", "Pay_to_Address_2", "Pay_to_City", "Pay_to_County", "Pay_to_Post_Code", "Pay_to_Country_Region_Code", "Pay_to_Contact_No", "Pay_to_Contact",
  "PayToContactPhoneNo", "PayToContactMobilePhoneNo", "PayToContactEmail", "Company", "Document_No", "Line_No", "Type", "Gen_Bus_Posting_Group",
  "Gen_Prod_Posting_Group", "VAT_Prod_Posting_Group", "WHT_Bus_Posting_Group_NDPH", "WHT_Product_Posting_Group_NDPH", "Gen_Prod_Posting_Group_NDPH",
  "Vendor_Item_No", "Description", "Quantity", "Reserved_Quantity", "Unit_of_Measure_Code", "Unit_of_Measure", "Direct_Unit_Cost", "Unit_Cost_LCY",
  "Line_Discount_Percent", "Line_Amount", "Line_Discount_Amount", "Allow_Invoice_Disc", "Qty_to_Receive", "Cancelled", "Quantity_Received", "Qty_to_Invoice",
  "Quantity_Invoiced", "Planned_Receipt_Date", "Whse_Outstanding_Qty_Base", "No_line", "VAT_Bus_Posting_Group_line", "Location_Code_line",
  "Requested_Receipt_Date_line", "Expected_Receipt_Date_line", "Order_Date_line", "Lead_Time_Calculation_line", "Shortcut_Dimension_1_Code_line",
  "Shortcut_Dimension_2_Code_line", "warehouse_company", "warehouse_code", "warehouse_name", "warehouse_address", "warehouse_post_code", "warehouse_city",
  "warehouse_country_region_code", "join_key_warehouse_company_code", "warehouse_sales_group", "new_product_id", "uom", "pulse_id_product_db",
  "new_main_product_database_v2", "pulse_id_new_main_product_db", "new_main_product_database", "main_product_pulse_id"
]);
if (PURCHASE_ORDER_FIELDS.length !== 116 || new Set(PURCHASE_ORDER_FIELDS).size !== 116) throw new Error("fabric/datasets: the purchase orders field list must have 116 distinct names.");
// Purchase Orders sensitive fields (owner decisions 2026-12-17). Seen only through this dataset's own permission
// (FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS; tokens: fabric.purchaseOrders.sensitive.read), never through another dataset's.
// Each group is one line, so reclassifying a group is a one-line change. Supplier prices, unit costs and line amounts are NOT
// sensitive here: every Fabric reader sees them (owner decision).
const PURCHASE_ORDER_SENSITIVE = Object.freeze([
  // Vendor and pay-to contact people: names, emails, phones, mobiles.
  "Buy_from_Contact", "BuyFromContactEmail", "BuyFromContactPhoneNo", "BuyFromContactMobilePhoneNo", "Pay_to_Contact", "PayToContactEmail", "PayToContactPhoneNo", "PayToContactMobilePhoneNo",
  // Staff: the assigned Business Central user and the purchaser code.
  "Assigned_User_ID", "Purchaser_Code",
  // Contact record numbers and the delivery contact (name, phone).
  "Buy_from_Contact_No", "Pay_to_Contact_No", "Ship_to_Contact", "Ship_to_Phone_No",
  // SENSITIVE UNTIL CLASSIFIED (owner decision): a free-text reference typed by a person; what it may hold is not yet reviewed
  // (remove this line to make it an ordinary reader field again).
  "Your_Reference",
  // CLASSIFICATION UNCERTAIN: vendor and pay-to street addresses are not positively confirmed as business locations, so they stay
  // sensitive for now (remove this line to make them ordinary reader fields). The 2-letter country codes are ordinary.
  "Buy_from_Address", "Buy_from_Address_2", "Buy_from_City", "Buy_from_County", "Buy_from_Post_Code", "Pay_to_Address", "Pay_to_Address_2", "Pay_to_City", "Pay_to_County", "Pay_to_Post_Code"
]);
if (new Set(PURCHASE_ORDER_SENSITIVE).size !== PURCHASE_ORDER_SENSITIVE.length || PURCHASE_ORDER_SENSITIVE.some((f) => !PURCHASE_ORDER_FIELDS.includes(f))) throw new Error("fabric/datasets: every purchase orders sensitive field must be one served field, listed once.");

// FactSalesOrders: 20 of the source's 21 names after _id, in the source's own order (read-only discovery 2026-12-17,
// Fabric-Data-Plan/phase10-sales-orders/01-DISCOVERY.md; every field and why it is or isn't served: 02-FIELD-ACCESS-MATRIX.md).
// One row per sales order LINE with the order header repeated on it. Left out: the one field that is blank on every sampled row
// (pulse_id_territory_database_2025_w_whitelisted). Field names are case-sensitive: the company field is lowercase here.
// There is NO line number and no unique business key: many lines of an order are identical in every field but _id.
const SALES_ORDER_FIELDS = Object.freeze([
  "company", "so_order_id", "customer_id", "customer_name", "so_posting_date", "so_posting_date_month_start", "so_order_status", "so_payment_terms",
  "so_order_item_id", "so_order_item_name", "Location_Code", "so_order_item_quantity", "uom_code", "so_order_item_unit_price", "so_order_item_amount",
  "Outstanding_Quantity", "pulse_id_product_db", "pulse_id_new_main_product_db", "pulse_id_customer_db", "pulse_id_territory_db_with_distributors"
]);
if (SALES_ORDER_FIELDS.length !== 20 || new Set(SALES_ORDER_FIELDS).size !== 20) throw new Error("fabric/datasets: the sales orders field list must have 20 distinct names.");

// Main BSON type per field (schema only; values are always typed from what the document holds). Unlisted fields are "string".
const SALES_TYPES = Object.freeze({
  invoice_due_date: "date", invoice_date: "date", invoice_date_month_start: "date", is_invoice_cancelled: "bool", is_invoice_closed: "bool",
  Line_No: "number", Quantity: "number", invoice_item_quantity: "number", invoice_item_amount: "number", invoice_total_amount: "number",
  uom_qty: "number", invoice_item_quantity_uom_item_base: "number",
  invoice_item_quantity_sales: "decimal", invoice_item_amount_sales: "decimal", Unit_Price: "decimal"
});
const INVENTORY_TYPES = Object.freeze({
  Entry_No: "number", Document_Line_No: "number", Order_Line_No: "number", Prod_Order_Comp_Line_No: "number", Dimension_Set_ID: "number",
  Posting_Date: "date", Expiration_Date: "date", date_today: "date",
  ...Object.fromEntries(["Quantity", "RunningBalance", "RunningBalanceLoc", "Invoiced_Quantity", "Remaining_Quantity", "Remaining_Qty_by_Date",
    "Shipped_Qty_Not_Returned", "Reserved_Quantity", "Qty_per_Unit_of_Measure", "Sales_Amount_Expected", "Sales_Amount_Actual",
    "Cost_Amount_Expected", "Cost_Amount_Actual", "Cost_Amount_Non_Invtbl", "Cost_Amount_Expected_ACY", "Cost_Amount_Actual_ACY",
    "Cost_Amount_Non_Invtbl_ACY"].map((f) => [f, "decimal"])),
  ...Object.fromEntries(["Completely_Invoiced", "Open", "Drop_Shipment", "Assemble_to_Order", "Applied_Entry_to_Adjust"].map((f) => [f, "bool"]))
});

const CUSTOMER_LEDGER_TYPES = Object.freeze({
  Entry_No: "number", Cust_Ledger_Entry_No: "number", Unapplied_by_Entry_No: "number",
  Posting_Date: "date", Initial_Entry_Due_Date: "date",
  ...Object.fromEntries(["Amount", "Amount_LCY", "Debit_Amount", "Debit_Amount_LCY", "Credit_Amount", "Credit_Amount_LCY"].map((f) => [f, "decimal"])),
  Unapplied: "bool"
});
const PURCHASE_ORDER_TYPES = Object.freeze({
  Line_No: "number", No_of_Archived_Versions: "number",
  ...Object.fromEntries(["Document_Date", "Posting_Date", "VAT_Reporting_Date", "Due_Date", "Order_Date", "Pmt_Discount_Date", "Planned_Receipt_Date",
    "Requested_Receipt_Date_line", "Expected_Receipt_Date_line", "Order_Date_line"].map((f) => [f, "date"])),
  ...Object.fromEntries(["Quantity", "Reserved_Quantity", "Direct_Unit_Cost", "Unit_Cost_LCY", "Line_Discount_Percent", "Line_Amount", "Line_Discount_Amount",
    "Qty_to_Receive", "Quantity_Received", "Qty_to_Invoice", "Quantity_Invoiced", "Whse_Outstanding_Qty_Base"].map((f) => [f, "decimal"])),
  Prices_Including_VAT: "bool", Allow_Invoice_Disc: "bool", Cancelled: "bool"
});
const SALES_ORDER_TYPES = Object.freeze({
  so_posting_date: "date", so_posting_date_month_start: "date",
  so_order_item_quantity: "decimal", so_order_item_unit_price: "decimal", so_order_item_amount: "decimal", Outstanding_Quantity: "decimal"
});
// FactReceivingReport: 11 of the source's 14 names after _id, in the source's own order (read-only discovery 2026-12-17,
// Fabric-Data-Plan/phase11-issuance-receiving/01-DISCOVERY.md; every field and why it is or isn't served:
// 02-FIELD-ACCESS-MATRIX-RECEIVING.md). One row per receiving DOCUMENT (a warehouse receipt header: no lines, quantities,
// items, prices or costs). Left out: the three fields that are blank or null on every row (Zone_Code, Bin_Code, ETag).
// No_Series holds one value on every row today and IS served (it is a real value, and a second number series would
// otherwise appear unseen). Record key (Company, No): unique today; No alone repeats across companies.
const RECEIVING_REPORT_FIELDS = Object.freeze([
  "No", "Reference_Document_No", "Buy_from_Vendor_Name", "Location_Code", "Assigned_User_ID", "No_Series", "Whse_Receipt_No", "Document_Status",
  "Posting_Date", "Assignment_Date", "Company"
]);
if (RECEIVING_REPORT_FIELDS.length !== 11 || new Set(RECEIVING_REPORT_FIELDS).size !== 11) throw new Error("fabric/datasets: the receiving report field list must have 11 distinct names.");
// Receiving Report sensitive field (owner decision 2026-12-17): the staff login the document is assigned to. Seen only through
// this dataset's own permission (FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS; tokens: fabric.receivingReport.sensitive.read), never
// through another dataset's. The vendor name is NOT sensitive here: every Fabric reader sees it (owner decision).
const RECEIVING_REPORT_SENSITIVE = Object.freeze(["Assigned_User_ID"]);
const RECEIVING_REPORT_TYPES = Object.freeze({ Posting_Date: "date", Assignment_Date: "date" });

// FactIssuance: 23 of the source's 24 names after _id, in the source's own order and spelled EXACTLY as the source spells them
// (Fabric-Data-Plan/phase11-issuance-receiving/02-FIELD-ACCESS-MATRIX-ISSUANCE.md). The names contain "#", "/" and "'": they
// are never renamed or aliased, and every path a field name travels compares it for exact equality with this list (clients
// URL-encode them). Not served: BC_DOCUMENT_NO. — a name ending in a dot, which no MongoDB query path, sort or index key can
// address (only $getField inside $expr reads it), so it can be neither filtered on nor part of the row rule below. The field
// is NOT empty in the source: some rows hold a real value in it, and that value is not exposed anywhere (this is not complete
// field coverage). Every such row is still served, through its other fields; a future row whose ONLY content is this field
// would be left out. Serving it under a safe name is a separate follow-up (classification, tests, review), not done here.
const ISSUANCE_FIELDS = Object.freeze([
  "COMPANY", "ITEM_ID", "ITEM_DESCRIPTION", "WAREHOUSE_FROM", "QUANTITY", "UNIT_OF_MEASURE", "CONVERTED_QTY", "SERIAL/LOT", "EXPIRY",
  "PRF_#_/_SI_#_/_RMR_#_Reference", "ISSUANCE_SLIP_#_/_AR_#", "DATE_OF_ISSUANCE_SLIP", "Customer_ID", "ACCOUNT_NAME", "REASON_FOR_ISSUANCE",
  "REASON__BC_", "REMARKS", "DISTRIBUTOR'S_PRICE", "COST_PER_TEST", "TOTAL_DISTRIBUTOR'S_PRICE", "DIVISION", "Column22", "PRODUCT_CATEGORY"
]);
if (ISSUANCE_FIELDS.length !== 23 || new Set(ISSUANCE_FIELDS).size !== 23) throw new Error("fabric/datasets: the verified issuance field list must have 23 distinct names.");
// Sensitive until classified (owner decision), under the dataset's OWN list (FABRIC_ISSUANCE_SENSITIVE_OIDS, initially empty):
// the two free-text fields, and Column22 (no value today; whatever it ever holds is unclassified).
const ISSUANCE_SENSITIVE = Object.freeze(["REASON_FOR_ISSUANCE", "REMARKS", "Column22"]);
const ISSUANCE_TYPES = Object.freeze({
  QUANTITY: "number", CONVERTED_QTY: "number", EXPIRY: "date", "ISSUANCE_SLIP_#_/_AR_#": "number", DATE_OF_ISSUANCE_SLIP: "date",
  "DISTRIBUTOR'S_PRICE": "number", COST_PER_TEST: "number", "TOTAL_DISTRIBUTOR'S_PRICE": "number"
});
// THE ROW RULE of a dataset whose collection holds rows that carry nothing (issuance: most of the collection). A row is SERVED
// when at least one of the rule's fields holds a value of any of these BSON types, that is: anything but null or a missing
// field. Zero, false and the empty string ARE values. A row is left out only when every one of the fields is null or missing.
// Nothing is deleted or changed in the source; rows are never merged or de-duplicated.
// The same expression is (1) the dataset's baseFilter, so it is part of EVERY query the repository sends for the dataset
// (pages, one record, counts, value lists, date bounds, exports), and (2) the partialFilterExpression of the dataset's index
// (indexes.js accepts that one partial index and no other): MongoDB uses a partial index only for a query whose filter
// contains the index's own expression, so the two must stay the same object.
const VALUE_TYPES = Object.freeze(["double", "string", "object", "array", "binData", "objectId", "bool", "date", "regex", "int", "timestamp", "long", "decimal"]);
const anyValueIn = (fields) => ({ $or: fields.map((f) => ({ [f]: { $type: [...VALUE_TYPES] } })) });
const ISSUANCE_ROW_RULE = anyValueIn(ISSUANCE_FIELDS);

// Who a JARC session may read a dataset as (access.js): every reader, or only the customer ledger readers.
const AUDIENCES = Object.freeze(["readers", "customerLedgerReaders"]);

const freezeDeep = (value) => { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); Object.values(value).forEach(freezeDeep); } return value; };

const DATASETS = freezeDeep(Object.assign(Object.create(null), {
  sales: {
    name: "sales", label: "Sales", collection: "FactSales", audience: "readers",
    fields: SALES_FIELDS, types: SALES_TYPES,
    // landed_cost, plus Text, Custom, custom_1 and Custom.2 until their business meaning is confirmed (fields.js).
    sensitive: [...SALES_RESTRICTED],
    dateField: "invoice_date", companyField: "Company",
    // kind: "prefix" (case-sensitive, anchored) or "contains" (case-insensitive substring)
    searchFields: [["invoice_id", "prefix"], ["customer_id", "prefix"], ["customer_name", "contains"], ["invoice_item_id", "prefix"], ["invoice_item_name", "contains"], ["external_document_no", "contains"]],
    filters: { company: { field: "Company", type: "company" }, salesDataSource: { field: "sales_data_source", type: "string" }, salesType: { field: "sales_type", type: "string" }, customerId: { field: "customer_id", type: "string" }, invoiceNo: { field: "invoice_id", type: "string" } },
    // keys: the index key pattern (dir=desc on the lead field walks the index forwards when the lead is -1).
    sorts: { date: { lead: "invoice_date", keys: [["invoice_date", -1], ["Company", 1], ["invoice_id", 1], ["_id", 1]] } },
    defaultSort: "date",
    defaultColumns: ["invoice_date", "Company", "invoice_id", "customer_name", "invoice_item_name", "invoice_item_quantity", "invoice_item_amount", "sales_data_source"],
    recordKey: ["Company", "invoice_id", "Line_No"],
    indexes: { date: { name: "fabric_invoice_date", keys: { invoice_date: -1, Company: 1, invoice_id: 1, _id: 1 } } },
    maxDays: 92, windowOptionalWhenSmall: false, blankDateFields: [],
    // Advanced filters (filter-model.js; audits 02 §4 and 03): category = few distinct values (kind "category", value list
    // "distinct"); valueSearch = a searchable value list; disabled = constant, always empty or always null (no operators).
    filtering: {
      categories: ["Company", "sales_data_source", "sales_type", "classification", "category", "type", "level", "subcategory", "category_1", "category_2", "category_3",
        "business_unit_2026", "Location_Code", "uom_code", "uom", "warehouse", "region", "Data_Table", "Salesperson_Code", "invoice_terms_description",
        "is_tagged_product_db", "is_tagged_main_product_db", "is_tagged_customer_db", "is_tagged_territory_db"],
      valueSearch: ["customer_id", "customer_name", "invoice_item_id", "invoice_item_name", "Ship_to_Name", "Order_No", "external_document_no"],
      disabled: ["sales_data_type", "invoice_status"]
    }
  },
  inventory: {
    name: "inventory", label: "Inventory", collection: "FactInventory", audience: "readers",
    fields: INVENTORY_FIELDS, types: INVENTORY_TYPES,
    sensitive: ["Cost_Amount_Expected", "Cost_Amount_Actual", "Cost_Amount_Non_Invtbl", "Cost_Amount_Expected_ACY", "Cost_Amount_Actual_ACY", "Cost_Amount_Non_Invtbl_ACY", "landed_cost", "distributors_price", "trade_price"],
    dateField: "Posting_Date", companyField: "Company",
    searchFields: [["Item_No", "prefix"], ["Item_Description", "contains"], ["item_name", "contains"], ["Document_No", "prefix"], ["Lot_No", "prefix"], ["Serial_No", "prefix"]],
    filters: { company: { field: "Company", type: "company" }, entryType: { field: "Entry_Type", type: "string" }, documentType: { field: "Document_Type", type: "string" }, locationCode: { field: "Location_Code", type: "string" }, itemNo: { field: "Item_No", type: "string" }, open: { field: "Open", type: "bool" } },
    sorts: {
      date: { lead: "Posting_Date", keys: [["Posting_Date", -1], ["Company", 1], ["Entry_No", 1], ["_id", 1]] },
      // Not led by the date: one company (required, it bounds the index walk), no date window (refused), in every mode.
      entryNo: { lead: "Entry_No", keys: [["Company", 1], ["Entry_No", 1], ["_id", 1]], requiresCompany: true, noDateWindow: true }
    },
    defaultSort: "date",
    defaultColumns: ["Posting_Date", "Company", "Entry_No", "Entry_Type", "Document_No", "Item_No", "Item_Description", "Location_Code", "Quantity", "Remaining_Quantity", "Unit_of_Measure_Code"],
    recordKey: ["Company", "Entry_No"],
    indexes: {
      date: { name: "fabric_inventory_date", keys: { Posting_Date: -1, Company: 1, Entry_No: 1, _id: 1 } },
      entryNo: { name: "fabric_inventory_entry", keys: { Company: 1, Entry_No: 1, _id: 1 } }
    },
    // Small-collection mode may browse the whole collection (no date window); indexed mode follows the 92-day rule.
    maxDays: 92, windowOptionalWhenSmall: true,
    // Business Central writes 0001-01-01 for "no date": returned as null (years before 1900).
    blankDateFields: ["Expiration_Date"],
    filtering: {
      categories: ["Company", "Entry_Type", "Document_Type", "Order_Type", "Source_Type", "Unit_of_Measure_Code", "uom", "uom_base", "Global_Dimension_1_Code",
        "Global_Dimension_2_Code", "category_1", "category_2", "category_3", "subcategory", "Location_Code", "warehouse_code", "warehouse_name"],
      valueSearch: ["Item_No", "item_name", "Item_Description", "Document_No", "Lot_No", "Serial_No", "Source_No"],
      // Constant or always empty (the legacy open= parameter stays for compatibility), and the always-zero decimals.
      disabled: ["Variant_Code", "Customer_Code", "Return_Reason_Code", "Package_No", "Job_No", "Job_Task_No", "Shortcut_Dimension_3_Code", "Shortcut_Dimension_6_Code",
        "Date_Filter", "Transfer_Type", "ETag", "Prod_Order_Comp_Line_No", "Open", "Drop_Shipment", "Assemble_to_Order",
        "RunningBalance", "RunningBalanceLoc", "Shipped_Qty_Not_Returned", "Reserved_Quantity", "Sales_Amount_Expected"]
    }
  },
  customerLedger: {
    name: "customerLedger", label: "Customer Ledger", collection: "FactDetailedCustLedgerEntry", audience: "customerLedgerReaders",
    fields: CUSTOMER_LEDGER_FIELDS, types: CUSTOMER_LEDGER_TYPES,
    // User_ID: Business Central user logins (personal data). Proposal pending the owner's confirmation; the amounts are the
    // purpose of a ledger and are not sensitive here (adding one is a one-line change to this list).
    sensitive: ["User_ID"],
    dateField: "Posting_Date", companyField: "Company",
    searchFields: [["Customer_No", "prefix"], ["Document_No", "prefix"]],
    filters: { company: { field: "Company", type: "company" }, documentType: { field: "Document_Type", type: "string" }, entryType: { field: "Entry_Type", type: "string" }, customerNo: { field: "Customer_No", type: "string" }, documentNo: { field: "Document_No", type: "string" }, postingGroup: { field: "Posting_Group", type: "string" }, currencyCode: { field: "Currency_Code", type: "string" } },
    sorts: {
      date: { lead: "Posting_Date", keys: [["Posting_Date", -1], ["Company", 1], ["Entry_No", 1], ["_id", 1]] },
      // As inventory: one company (required), no date window, in entry order.
      entryNo: { lead: "Entry_No", keys: [["Company", 1], ["Entry_No", 1], ["_id", 1]], requiresCompany: true, noDateWindow: true }
    },
    defaultSort: "date",
    defaultColumns: ["Posting_Date", "Company", "Customer_No", "Document_Type", "Document_No", "Entry_Type", "Amount", "Currency_Code", "Initial_Entry_Due_Date", "Unapplied"],
    recordKey: ["Company", "Entry_No"],
    // Rows no caller ever sees (v1, fail-safe): Posting_Group "EMPLOYEE" (employees' receivables). Added by repository.js and
    // source.js to every query on the dataset (records, record by id, counts, value lists, date bounds). The size estimate
    // (collection metadata) can't be filtered: it decides small vs indexed mode only and is never presented as a row count.
    // Case- and space-insensitive (review MINOR 2): "Employee", " EMPLOYEE " etc. from a later upstream load are excluded too.
    // (Case-insensitive by the pattern itself, so no $options is needed anywhere the filter is evaluated.)
    baseFilter: { Posting_Group: { $not: { $regex: "^\\s*[Ee][Mm][Pp][Ll][Oo][Yy][Ee][Ee]\\s*$" } } },
    // Neither exists in production yet (only _id_): above FABRIC_UNINDEXED_SCAN_MAX the dataset answers 503 FABRIC_INDEX_REQUIRED.
    indexes: {
      date: { name: "fabric_custledger_date", keys: { Posting_Date: -1, Company: 1, Entry_No: 1, _id: 1 } },
      entryNo: { name: "fabric_custledger_entry", keys: { Company: 1, Entry_No: 1, _id: 1 } }
    },
    maxDays: 92, windowOptionalWhenSmall: true,
    // Posting_Date has future-dated outliers (years ahead; 01-DISCOVERY.md): the DEFAULT window (no dateFrom / dateTo given)
    // ends at the latest date or today (UTC), whichever is earlier, so the first view is the recent ledger rather than only the
    // outliers. Explicit dates still reach every future-dated row (service.js listRecords). Sales and inventory don't set it.
    defaultWindowEndsByToday: true,
    // Business Central writes 0001-01-01 for "no due date": returned as null.
    blankDateFields: ["Initial_Entry_Due_Date"],
    filtering: {
      // Posting_Group is not a value list (its counts would describe the excluded employee rows); Customer_No is not either
      // (a value list would enumerate every customer). Both stay searchable / filterable by exact value.
      categories: ["Company", "Document_Type", "Initial_Document_Type", "Entry_Type", "Currency_Code", "Source_Code", "Initial_Entry_Global_Dim_1", "Initial_Entry_Global_Dim_2"],
      valueSearch: ["Document_No"],
      // ETag is always null; Reason_Code was constant in the discovery sample.
      disabled: ["ETag", "Reason_Code"]
    }
  },
  purchaseOrders: {
    // Every Fabric reader reads it (owner decision): prices, unit costs and line amounts included. Read directly from the
    // source; nothing is copied into JARC. Cancelled orders and lines are INCLUDED (no baseFilter): Status and Cancelled are
    // default columns and filters, so they are labelled and can be filtered in or out.
    name: "purchaseOrders", label: "Purchase Orders", collection: "FactPurchaseOrders", audience: "readers",
    fields: PURCHASE_ORDER_FIELDS, types: PURCHASE_ORDER_TYPES,
    // In the source's field order, as every dataset's list is (the schema and the documentation list them that way).
    sensitive: PURCHASE_ORDER_FIELDS.filter((f) => PURCHASE_ORDER_SENSITIVE.includes(f)),
    // Its sensitive fields have their OWN permission (sensitiveFor below): access.purchaseOrdersSensitive, never access.sensitive
    // (FABRIC_DATA_COST_READER_OIDS / fabric.sensitive.read) and never the customer ledger's.
    sensitiveFlag: "purchaseOrdersSensitive",
    dateField: "Order_Date", companyField: "Company",
    // No sensitive field is ever searched (the self-check below refuses one), so q can't find a hidden contact, login or address.
    searchFields: [["Document_No", "prefix"], ["Buy_from_Vendor_No", "prefix"], ["Buy_from_Vendor_Name", "contains"], ["No_line", "prefix"], ["Description", "contains"], ["Vendor_Item_No", "prefix"]],
    filters: {
      company: { field: "Company", type: "company" }, status: { field: "Status", type: "string" }, cancelled: { field: "Cancelled", type: "bool" },
      documentNo: { field: "Document_No", type: "string" }, vendorNo: { field: "Buy_from_Vendor_No", type: "string" }, itemNo: { field: "No_line", type: "string" },
      locationCode: { field: "Location_Code_line", type: "string" }, currencyCode: { field: "Currency_Code", type: "string" }, vendorPostingGroup: { field: "Vendor_Posting_Group", type: "string" }
    },
    sorts: {
      date: { lead: "Order_Date", keys: [["Order_Date", -1], ["Company", 1], ["Document_No", 1], ["Line_No", 1], ["_id", 1]] },
      // As the ledger's entry order: one company (required), no date window, in order-number then line order.
      docNo: { lead: "Document_No", keys: [["Company", 1], ["Document_No", 1], ["Line_No", 1], ["_id", 1]], requiresCompany: true, noDateWindow: true }
    },
    defaultSort: "date",
    // The initial table view: 45 columns (02-FIELD-ACCESS-MATRIX.md). Column choice never limits rows: /export returns every
    // matching row.
    defaultColumns: ["Order_Date", "Company", "Document_No", "Line_No", "Status", "Cancelled", "Buy_from_Vendor_No", "Buy_from_Vendor_Name", "Vendor_Posting_Group", "Type", "No_line",
      "Description", "Vendor_Item_No", "Quantity", "Unit_of_Measure_Code", "Direct_Unit_Cost", "Currency_Code", "Line_Discount_Percent", "Line_Discount_Amount", "Line_Amount", "Unit_Cost_LCY",
      "Prices_Including_VAT", "Quantity_Received", "Quantity_Invoiced", "Qty_to_Receive", "Qty_to_Invoice", "Location_Code_line", "Location_Code", "Order_Date_line",
      "Expected_Receipt_Date_line", "Requested_Receipt_Date_line", "Planned_Receipt_Date", "Posting_Date", "Document_Date", "Due_Date", "Payment_Terms_Code", "Payment_Method_Code",
      "Vendor_Invoice_No", "PR_Doc_No_NDPH", "Pay_to_Name", "Ship_to_Name", "Buy_from_Country_Region_Code", "Gen_Prod_Posting_Group", "warehouse_name",
      "new_main_product_database_v2"],
    recordKey: ["Company", "Document_No", "Line_No"],
    // The data owner has created both in the source, so the dataset runs in indexed mode. The collection is above
    // FABRIC_UNINDEXED_SCAN_MAX: were the date index ever missing (an upstream reload can drop it), records, value lists and
    // exports would answer 503 FABRIC_INDEX_REQUIRED (the schema needs no index). BOTH are needed for a healthy status: with
    // only the date index the data is served (only sort=docNo answers 503), but index health (health.js) reports the dataset
    // as index_missing and System Health shows Fabric Data as degraded, because a sort has no index. JARC never creates an index.
    indexes: {
      date: { name: "fabric_purchaseorders_date", keys: { Order_Date: -1, Company: 1, Document_No: 1, Line_No: 1, _id: 1 } },
      docNo: { name: "fabric_purchaseorders_doc", keys: { Company: 1, Document_No: 1, Line_No: 1, _id: 1 } }
    },
    // The default window is the 30 days ending at the source's LATEST Order_Date (validation.js resolveWindow), never "today": the
    // source can be behind, and /status reports that latest date as it is.
    maxDays: 92, windowOptionalWhenSmall: true,
    // A future-dated order must not move the first view into the future: the DEFAULT window (no dates given) never ends after
    // today (as the ledger's). Unlike the ledger's it then ends at the latest order date that is NOT after today
    // (defaultWindowAtLatestPast, service.js listRecords), so a source that is behind still opens on its most recent orders
    // instead of an empty month; /status reports that date as latestDateNotAfterToday next to the unchanged latestDate.
    // Explicit dates reach every future-dated row.
    defaultWindowEndsByToday: true, defaultWindowAtLatestPast: true,
    // Business Central writes 0001-01-01 for "no date": returned as null. Order_Date is listed too although it is never blank
    // today: if one ever is, it shows as blank, the "is blank" filter finds it and /status doesn't report year 1 as the earliest
    // date (source.js shownBounds). Its row is still sorted, paged and exported by the stored value (the index key is untouched).
    // Posting_Date (never blank) is not listed.
    blankDateFields: ["Order_Date", "Document_Date", "VAT_Reporting_Date", "Due_Date", "Pmt_Discount_Date", "Planned_Receipt_Date", "Requested_Receipt_Date_line", "Expected_Receipt_Date_line", "Order_Date_line"],
    filtering: {
      categories: ["Company", "Status", "Type", "Currency_Code", "Vendor_Posting_Group", "Gen_Bus_Posting_Group", "Gen_Prod_Posting_Group", "Gen_Prod_Posting_Group_NDPH",
        "VAT_Bus_Posting_Group", "VAT_Bus_Posting_Group_line", "VAT_Prod_Posting_Group", "WHT_Bus_Posting_Group_NDPH", "WHT_Product_Posting_Group_NDPH", "Payment_Terms_Code",
        "Payment_Method_Code", "PayToOptions", "ShippingOptionWithLocation", "Location_Code", "Location_Code_line", "Unit_of_Measure_Code", "Unit_of_Measure", "uom",
        "Buy_from_Country_Region_Code", "Pay_to_Country_Region_Code", "Ship_to_Country_Region_Code", "Responsibility_Center", "Language_Code", "Shortcut_Dimension_2_Code",
        "Shortcut_Dimension_1_Code_line", "Shortcut_Dimension_2_Code_line", "Lead_Time_Calculation_line", "warehouse_company", "warehouse_code", "warehouse_name", "warehouse_sales_group"],
      valueSearch: ["Document_No", "Buy_from_Vendor_No", "Buy_from_Vendor_Name", "Pay_to_Name", "No_line", "Description", "Vendor_Item_No", "Vendor_Invoice_No", "PR_Doc_No_NDPH", "new_product_id"],
      // Constant and always-blank source fields are not served at all, so nothing is left to disable.
      disabled: []
    }
  },
  salesOrders: {
    // Every Fabric reader reads it (owner decision): customer names and numbers, selling prices and amounts included, as in
    // Sales. Read directly from the source; nothing is copied into JARC. The existing "sales" dataset (FactSales, posted
    // invoices) is a different collection and is not changed by this entry. Cancelled orders are INCLUDED (no baseFilter):
    // so_order_status is a default column and a filter. Non-item lines (no item number: text or empty lines of the order
    // document, most of the rows) are INCLUDED too: the itemLines filter below narrows to item lines, or to the others.
    name: "salesOrders", label: "Sales Orders", collection: "FactSalesOrders", audience: "readers",
    fields: SALES_ORDER_FIELDS, types: SALES_ORDER_TYPES,
    // No sensitive field: the collection holds no contact, staff, address or cost field (discovery). No own sensitive flag, no
    // sensitive setting and no sensitive API scope exist for it; a field added here later must be classified first.
    sensitive: [],
    dateField: "so_posting_date", companyField: "company",
    searchFields: [["so_order_id", "prefix"], ["customer_id", "prefix"], ["customer_name", "contains"], ["so_order_item_id", "prefix"], ["so_order_item_name", "contains"]],
    filters: {
      company: { field: "company", type: "company" }, status: { field: "so_order_status", type: "string" }, orderNo: { field: "so_order_id", type: "string" },
      customerId: { field: "customer_id", type: "string" }, itemNo: { field: "so_order_item_id", type: "string" }, locationCode: { field: "Location_Code", type: "string" },
      // itemLines=true: only lines that have an item number; itemLines=false: only the lines that have none (type "present",
      // validation.js filterValue and service.js listRecords: the only filter type that is not an equality).
      itemLines: { field: "so_order_item_id", type: "present" }
    },
    sorts: {
      // _id is the ONLY thing that tells two lines of an order apart: it ends every sort, so paging and exports return each
      // source row exactly once and never merge rows that look the same.
      date: { lead: "so_posting_date", keys: [["so_posting_date", -1], ["company", 1], ["so_order_id", 1], ["_id", 1]] },
      // One company (required), no date window, in order-number order: an order's lines together.
      orderNo: { lead: "so_order_id", keys: [["company", 1], ["so_order_id", 1], ["_id", 1]], requiresCompany: true, noDateWindow: true }
    },
    defaultSort: "date",
    defaultColumns: ["so_posting_date", "company", "so_order_id", "so_order_status", "customer_id", "customer_name", "so_order_item_id", "so_order_item_name", "so_order_item_quantity",
      "uom_code", "so_order_item_unit_price", "so_order_item_amount", "Outstanding_Quantity", "Location_Code", "so_payment_terms"],
    // The ORDER a line belongs to, shown as its reference. It is NOT a line identity: an order has many lines (some orders very
    // many) and nothing in the source numbers them. A row is identified by its _id alone (the record's id), which
    // the source replaces whenever it reloads the collection, so a link to one row can stop working after a reload.
    recordKey: ["company", "so_order_id"], recordKeyUnique: false,
    // The data owner has created both in the source, so the dataset runs in indexed mode. The collection is far above
    // FABRIC_UNINDEXED_SCAN_MAX: were the date index ever missing (an upstream reload can drop it), record lists, value lists
    // and exports would answer 503 FABRIC_INDEX_REQUIRED. BOTH are needed for a healthy status (health.js reports
    // index_missing while any sort has no index). JARC never creates an index.
    indexes: {
      date: { name: "fabric_salesorders_date", keys: { so_posting_date: -1, company: 1, so_order_id: 1, _id: 1 } },
      orderNo: { name: "fabric_salesorders_order", keys: { company: 1, so_order_id: 1, _id: 1 } }
    },
    maxDays: 92, windowOptionalWhenSmall: true,
    // As Purchase Orders: the source can be behind today, so a default window ending today could be empty. The DEFAULT window is
    // the 30 days ending at the latest posting date that is not after today; /status reports latestDate as the source has it
    // and latestDateNotAfterToday. Explicit dates reach every row.
    defaultWindowEndsByToday: true, defaultWindowAtLatestPast: true,
    // None is blank today; if a 0001-01-01 ever appears it is shown as blank (as in Purchase Orders).
    blankDateFields: ["so_posting_date", "so_posting_date_month_start"],
    filtering: {
      categories: ["company", "so_order_status", "Location_Code", "uom_code"],
      valueSearch: ["so_order_id", "customer_id", "customer_name", "so_order_item_id", "so_order_item_name", "so_payment_terms"],
      disabled: []
    }
  },
  receivingReport: {
    // Every Fabric reader reads it (owner decision): the vendor name included, as in Purchase Orders. Read directly from the
    // source; nothing is copied into JARC. One row per receiving document; nothing is filtered out (no baseFilter).
    name: "receivingReport", label: "Receiving Report", collection: "FactReceivingReport", audience: "readers",
    fields: RECEIVING_REPORT_FIELDS, types: RECEIVING_REPORT_TYPES,
    sensitive: RECEIVING_REPORT_FIELDS.filter((f) => RECEIVING_REPORT_SENSITIVE.includes(f)),
    // Its sensitive field has its OWN permission (sensitiveFor below): access.receivingReportSensitive, never access.sensitive
    // (FABRIC_DATA_COST_READER_OIDS / fabric.sensitive.read), the customer ledger's or Purchase Orders'.
    sensitiveFlag: "receivingReportSensitive",
    dateField: "Posting_Date", companyField: "Company",
    // The sensitive field is never searched (the self-check below refuses one), so q can't find a hidden staff login.
    searchFields: [["No", "prefix"], ["Whse_Receipt_No", "prefix"], ["Reference_Document_No", "contains"], ["Buy_from_Vendor_Name", "contains"]],
    filters: {
      company: { field: "Company", type: "company" }, status: { field: "Document_Status", type: "string" }, no: { field: "No", type: "string" },
      whseReceiptNo: { field: "Whse_Receipt_No", type: "string" }, locationCode: { field: "Location_Code", type: "string" }
    },
    sorts: {
      // (Company, No) is unique today; _id still ends every sort, so a duplicate that appears later is paged and exported once.
      date: { lead: "Posting_Date", keys: [["Posting_Date", -1], ["Company", 1], ["No", 1], ["_id", 1]] },
      // One company (required), no date window, in document-number order.
      no: { lead: "No", keys: [["Company", 1], ["No", 1], ["_id", 1]], requiresCompany: true, noDateWindow: true }
    },
    defaultSort: "date",
    defaultColumns: ["Posting_Date", "Company", "No", "Document_Status", "Whse_Receipt_No", "Reference_Document_No", "Buy_from_Vendor_Name", "Location_Code", "Assignment_Date"],
    recordKey: ["Company", "No"],
    // The data owner has created both in the source, so the dataset runs in INDEXED mode: a list has a date window (the
    // default one, or at most maxDays), sort=no needs a company, and an arbitrary orderBy is refused. The collection is under
    // FABRIC_UNINDEXED_SCAN_MAX, so the small-mode fallback still applies if the indexes are ever missing (an upstream reload
    // can drop them): it is then served without them (every row, no date window needed) and health reports small_mode. Above
    // the limit without the date index, record lists, value lists and exports answer 503 FABRIC_INDEX_REQUIRED; BOTH indexes
    // are needed for a healthy status then (health.js). JARC never creates an index.
    indexes: {
      date: { name: "fabric_receivingreport_date", keys: { Posting_Date: -1, Company: 1, No: 1, _id: 1 } },
      no: { name: "fabric_receivingreport_no", keys: { Company: 1, No: 1, _id: 1 } }
    },
    maxDays: 92, windowOptionalWhenSmall: true,
    // As Purchase Orders and Sales Orders: the source can be behind today, so in indexed mode the DEFAULT window is the 30 days
    // ending at the latest posting date that is not after today; /status reports latestDate and latestDateNotAfterToday.
    defaultWindowEndsByToday: true, defaultWindowAtLatestPast: true,
    // Business Central writes 0001-01-01 for "no date": returned as null. Assignment_Date is that blank date on almost every
    // row. Posting_Date is never blank today; listed so that one that ever is shows as blank and is never the earliest date.
    blankDateFields: ["Posting_Date", "Assignment_Date"],
    filtering: {
      categories: ["Company", "Document_Status", "Location_Code", "No_Series"],
      valueSearch: ["No", "Whse_Receipt_No", "Reference_Document_No", "Buy_from_Vendor_Name"],
      disabled: []
    }
  },
  issuance: {
    // Every Fabric reader reads it (owner decision): prices, cost, customer name and number included. Read directly from the
    // source; nothing is copied into JARC. One row per source row that carries a value (rowRule); rows that look the same are
    // never merged. A row is identified by its _id alone.
    name: "issuance", label: "Issuance", collection: "FactIssuance", audience: "readers",
    fields: ISSUANCE_FIELDS, types: ISSUANCE_TYPES,
    sensitive: ISSUANCE_FIELDS.filter((f) => ISSUANCE_SENSITIVE.includes(f)),
    // Its sensitive fields have their OWN permission (sensitiveFor below): access.issuanceSensitive, never access.sensitive
    // (FABRIC_DATA_COST_READER_OIDS / fabric.sensitive.read) or another dataset's flag.
    sensitiveFlag: "issuanceSensitive",
    // The row rule (see ISSUANCE_ROW_RULE): rowRule names its fields for the self-check and the documentation; baseFilter is
    // the expression every query carries. The rule tests only WHETHER the sensitive fields hold a value, never what it is.
    rowRule: { fields: ISSUANCE_FIELDS, types: VALUE_TYPES }, baseFilter: ISSUANCE_ROW_RULE,
    // /status reports three row counts separately (service.js): the collection's rows (its metadata estimate: never a scan),
    // the rows the rule serves (one count over the dataset's own index), and the difference.
    rowCounts: true,
    dateField: "DATE_OF_ISSUANCE_SLIP", companyField: "COMPANY",
    // No sensitive field is ever searched (the self-check below refuses one), so q can't find hidden free text.
    searchFields: [["ITEM_ID", "prefix"], ["Customer_ID", "prefix"], ["ITEM_DESCRIPTION", "contains"], ["ACCOUNT_NAME", "contains"], ["PRF_#_/_SI_#_/_RMR_#_Reference", "contains"]],
    filters: {
      company: { field: "COMPANY", type: "company" }, itemId: { field: "ITEM_ID", type: "string" }, customerId: { field: "Customer_ID", type: "string" },
      warehouse: { field: "WAREHOUSE_FROM", type: "string" }, division: { field: "DIVISION", type: "string" }, productCategory: { field: "PRODUCT_CATEGORY", type: "string" }
    },
    sorts: {
      // No business key exists; _id ends the sort, so every row (identical-looking ones included) is paged and exported once.
      date: { lead: "DATE_OF_ISSUANCE_SLIP", keys: [["DATE_OF_ISSUANCE_SLIP", -1], ["COMPANY", 1], ["_id", 1]] }
    },
    defaultSort: "date",
    defaultColumns: ["DATE_OF_ISSUANCE_SLIP", "COMPANY", "ISSUANCE_SLIP_#_/_AR_#", "ITEM_ID", "ITEM_DESCRIPTION", "WAREHOUSE_FROM", "QUANTITY", "UNIT_OF_MEASURE", "SERIAL/LOT", "EXPIRY",
      "Customer_ID", "ACCOUNT_NAME", "REASON__BC_", "DIVISION", "PRODUCT_CATEGORY"],
    // The SLIP a line belongs to, shown as its reference. It is NOT a row identity: a slip has several lines, the slip number is
    // missing on many rows, and fully identical rows exist. A row is identified by its _id alone (the record's id), which the
    // source replaces whenever it reloads the collection.
    recordKey: ["COMPANY", "ISSUANCE_SLIP_#_/_AR_#"], recordKeyUnique: false,
    // ONE index, and it is a PARTIAL index: exactly these keys AND exactly this partialFilterExpression (the row rule). The
    // rows the rule leaves out have no date and no company, so in a plain index they would sit in the same key range as the
    // served rows without a date, and every read of those (the export's last partition, the undated check, the count) would
    // walk all of them. The partial index holds the served rows only. A plain index with the same keys is NOT accepted for this
    // dataset, and no other dataset accepts any partial index (indexes.js). JARC never creates an index.
    indexes: {
      date: { name: "fabric_issuance_date", keys: { DATE_OF_ISSUANCE_SLIP: -1, COMPANY: 1, _id: 1 }, partialFilterExpression: ISSUANCE_ROW_RULE }
    },
    maxDays: 92, windowOptionalWhenSmall: true,
    // The source can be behind today: the DEFAULT window is the 30 days ending at the latest issuance date that is not after
    // today; /status reports latestDate and latestDateNotAfterToday.
    defaultWindowEndsByToday: true, defaultWindowAtLatestPast: true,
    // A date before 1900 in these fields is a spreadsheet zero date, not a date: returned as null, never the earliest date and
    // never shown as a year. dateStatus (service.js): every row also says whether its issuance date is a real date ("dated"),
    // absent ("undated") or such a placeholder ("placeholder"), so the two kinds of null are told apart and labelled.
    blankDateFields: ["DATE_OF_ISSUANCE_SLIP", "EXPIRY"], dateStatus: true,
    filtering: {
      categories: ["COMPANY", "WAREHOUSE_FROM", "UNIT_OF_MEASURE", "REASON__BC_", "DIVISION", "PRODUCT_CATEGORY"],
      valueSearch: ["ITEM_ID", "ITEM_DESCRIPTION", "SERIAL/LOT", "PRF_#_/_SI_#_/_RMR_#_Reference", "Customer_ID", "ACCOUNT_NAME"],
      disabled: []
    }
  }
}));

const DATASET_NAMES = Object.freeze(Object.keys(DATASETS));
const COLLECTIONS = Object.freeze(DATASET_NAMES.map((n) => DATASETS[n].collection));
// The datasets every Fabric reader reads (audience "readers"): what callers without a per-identity grant may be shown.
const READER_DATASET_NAMES = Object.freeze(DATASET_NAMES.filter((n) => DATASETS[n].audience === "readers"));

// The dataset for a URL segment, or null. Exact names only ("Sales" or a collection name is not a dataset).
const datasetNamed = (name) => (typeof name === "string" && Object.hasOwn(DATASETS, name) ? DATASETS[name] : null);
// Whether an access object sees a dataset's sensitive fields: "readers" datasets use access.sensitive (FABRIC_DATA_COST_READER_OIDS);
// the customer ledger only access.customerLedgerSensitive (FABRIC_CUSTOMER_LEDGER_SENSITIVE_OIDS). Anything else: no.
// A dataset that names its own flag (sensitiveFlag: purchaseOrders → access.purchaseOrdersSensitive,
// FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS; receivingReport → access.receivingReportSensitive,
// FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS; issuance → access.issuanceSensitive, FABRIC_ISSUANCE_SENSITIVE_OIDS) uses ONLY that flag, whatever its audience: no other dataset's permission unlocks it.
const SENSITIVE_FLAG = Object.freeze({ readers: "sensitive", customerLedgerReaders: "customerLedgerSensitive" });
const OWN_SENSITIVE_FLAGS = Object.freeze(["purchaseOrdersSensitive", "receivingReportSensitive", "issuanceSensitive"]);
const sensitiveFlagOf = (ds) => (ds && Object.hasOwn(ds, "sensitiveFlag") ? (OWN_SENSITIVE_FLAGS.includes(ds.sensitiveFlag) ? ds.sensitiveFlag : null) : ds && Object.hasOwn(SENSITIVE_FLAG, ds.audience) ? SENSITIVE_FLAG[ds.audience] : null);
const sensitiveFor = (access, ds) => { const flag = sensitiveFlagOf(ds); return Boolean(flag && access?.[flag] === true); };
// The fields a caller may see, in the verified order.
const permittedFields = (ds, sensitive) => ds.fields.filter((f) => sensitive || !ds.sensitive.includes(f));
const typeOfField = (ds, field) => ds.types[field] || "string";

// Self-check at load: nothing sensitive is filterable, sortable, searchable, a default column or part of the record key, and
// every name refers to an allow-listed field.
for (const ds of Object.values(DATASETS)) {
  if (!AUDIENCES.includes(ds.audience)) throw new Error(`fabric/datasets: ${ds.name} needs a known audience.`);
  // A dataset's own sensitive flag is a known one, and never another dataset's (or the shared readers') flag.
  if (Object.hasOwn(ds, "sensitiveFlag") && (!OWN_SENSITIVE_FLAGS.includes(ds.sensitiveFlag) || Object.values(SENSITIVE_FLAG).includes(ds.sensitiveFlag) || Object.values(DATASETS).some((o) => o !== ds && o.sensitiveFlag === ds.sensitiveFlag))) throw new Error(`fabric/datasets: ${ds.name} needs its own sensitive flag.`);
  // A base filter is constant equality-style data on allow-listed, non-sensitive fields only (never client text).
  // The one other form is a declared row rule (issuance): the base filter must then be EXACTLY "at least one of the rule's
  // fields holds a value" over allow-listed, undotted fields, and the dataset's partial index must carry that same expression.
  if (ds.rowRule !== undefined) {
    const rule = ds.rowRule;
    if (!Array.isArray(rule.fields) || !rule.fields.length || new Set(rule.fields).size !== rule.fields.length || rule.fields.some((f) => !ds.fields.includes(f) || f.includes(".") || f.startsWith("$"))) throw new Error(`fabric/datasets: ${ds.name} row rule names a field it may not.`);
    if (JSON.stringify(rule.types) !== JSON.stringify(VALUE_TYPES) || JSON.stringify(ds.baseFilter) !== JSON.stringify(anyValueIn(rule.fields))) throw new Error(`fabric/datasets: ${ds.name} base filter is not its row rule.`);
    const partial = Object.values(ds.indexes).filter((i) => i.partialFilterExpression !== undefined);
    if (partial.length !== 1 || partial[0] !== ds.indexes[ds.defaultSort] || JSON.stringify(partial[0].partialFilterExpression) !== JSON.stringify(ds.baseFilter)) throw new Error(`fabric/datasets: ${ds.name} row rule needs its one partial index.`);
  } else {
    if (ds.baseFilter !== undefined) for (const f of Object.keys(ds.baseFilter)) if (!ds.fields.includes(f) || ds.sensitive.includes(f) || f.startsWith("$")) throw new Error(`fabric/datasets: ${ds.name} base filter names a field it may not.`);
    // Only a dataset with a declared row rule may name a partial index.
    if (Object.values(ds.indexes).some((i) => i.partialFilterExpression !== undefined)) throw new Error(`fabric/datasets: ${ds.name} may not name a partial index.`);
  }
  for (const f of ds.blankDateFields) if (ds.types[f] !== "date") throw new Error(`fabric/datasets: ${ds.name} blank date field is not a date.`);
  // Filter types: equality on a company, a string or a boolean, or "present" (the field has a value / has none; string fields).
  for (const f of Object.values(ds.filters)) if (!["company", "string", "bool", "present"].includes(f.type) || (f.type === "present" && (ds.types[f.field] || "string") !== "string")) throw new Error(`fabric/datasets: ${ds.name} has a filter of an unknown type.`);
  const all = new Set([...ds.fields, "_id"]);
  const used = [ds.dateField, ds.companyField, ...ds.searchFields.map(([f]) => f), ...Object.values(ds.filters).map((f) => f.field),
    ...Object.values(ds.sorts).flatMap((s) => s.keys.map(([f]) => f)), ...ds.defaultColumns, ...ds.recordKey];
  for (const f of used) {
    if (!all.has(f)) throw new Error(`fabric/datasets: ${ds.name} names an unknown field.`);
    if (ds.sensitive.includes(f)) throw new Error(`fabric/datasets: ${ds.name} uses a sensitive field outside the projection.`);
    if (f.includes(".")) throw new Error(`fabric/datasets: ${ds.name} filters, sorts or searches a dotted field.`);
  }
  for (const f of ds.sensitive) if (!ds.fields.includes(f)) throw new Error(`fabric/datasets: ${ds.name} sensitive field is not in its allow-list.`);
  // Advanced filters: the category and value-search lists name only allow-listed, non-sensitive, undotted string fields.
  for (const f of [...ds.filtering.categories, ...ds.filtering.valueSearch]) {
    if (!ds.fields.includes(f) || ds.sensitive.includes(f) || f.includes(".") || (ds.types[f] || "string") !== "string") throw new Error(`fabric/datasets: ${ds.name} filtering lists a field that can't have a value list.`);
  }
  for (const f of ds.filtering.disabled) if (!ds.fields.includes(f)) throw new Error(`fabric/datasets: ${ds.name} disables an unknown field.`);
  for (const [name, sort] of Object.entries(ds.sorts)) {
    if (sort.keys.at(-1)[0] !== "_id") throw new Error(`fabric/datasets: ${ds.name} sort ${name} must end in _id.`);
    if (JSON.stringify(sort.keys) !== JSON.stringify(Object.entries(ds.indexes[name]?.keys ?? {}))) throw new Error(`fabric/datasets: ${ds.name} sort ${name} needs its recommended index.`);
  }
}

module.exports = { DATASETS, DATASET_NAMES, READER_DATASET_NAMES, AUDIENCES, sensitiveFor, COLLECTIONS, datasetNamed, permittedFields, typeOfField, INVENTORY_FIELDS, CUSTOMER_LEDGER_FIELDS, PURCHASE_ORDER_FIELDS, PURCHASE_ORDER_SENSITIVE, SALES_ORDER_FIELDS, RECEIVING_REPORT_FIELDS, RECEIVING_REPORT_SENSITIVE, ISSUANCE_FIELDS, ISSUANCE_SENSITIVE, VALUE_TYPES };
