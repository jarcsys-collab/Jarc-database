// Builds the MongoDB repositories and services from one connected MongoConnection.
const { UserRepository } = require("./repositories/mongo/user-repository");
const { WorkspaceRepository } = require("./repositories/mongo/workspace-repository");
const { MembershipRepository } = require("./repositories/mongo/membership-repository");
const { BoardRepository } = require("./repositories/mongo/board-repository");
const { RecordRepository } = require("./repositories/mongo/record-repository");
const { ActivityRepository } = require("./repositories/mongo/activity-repository");
const { SessionRepository } = require("./repositories/mongo/session-repository");
const { AttachmentRepository } = require("./repositories/mongo/attachment-repository");
const { GridFsFileStore, AttachmentStorage, createS3FileStore } = require("./files/file-store");
const { StorageUsageRepository } = require("./repositories/mongo/storage-usage-repository");
const { FileService } = require("./services/file-service");
const { SearchService } = require("./services/search-service");
const { RecordSearchIndex } = require("./services/record-search-index");
const { createRecordSearchEngine } = require("./services/search-engines");
const { RecordSearchRepository } = require("./repositories/mongo/record-search-repository");
const { IntegrationRepository } = require("./repositories/mongo/integration-repository");
const { CommentRepository } = require("./repositories/mongo/comment-repository");
const { CommentService } = require("./services/comment-service");
const { FormService } = require("./services/form-service");
const { ImportJobService } = require("./services/import-job-service");
const { MondayIntegration } = require("./integrations/monday/service");
const { GoogleDriveService } = require("./integrations/google-drive/service");
const { MidAttachmentRun } = require("./services/mid-attachment-run");
const { WorkspaceService } = require("./services/workspace-service");
const { BoardService } = require("./services/board-service");
const { RecordService } = require("./services/record-service");
const { ImportService } = require("./services/import-service");
const { BoardSchemaService } = require("./services/board-schema-service");
const { MembershipService } = require("./services/membership-service");
const { AccountAuditRepository } = require("./repositories/mongo/account-audit-repository");
const { AccountService } = require("./services/account-service");
const { ApiTokenRepository } = require("./repositories/mongo/api-token-repository");
const { ApiIdempotencyRepository } = require("./repositories/mongo/api-idempotency-repository");
const { ApiIdempotencyService } = require("./services/api-idempotency-service");
const { PersonalViewRepository } = require("./repositories/mongo/personal-view-repository");
const { FabricSavedFilterRepository } = require("./repositories/mongo/fabric-saved-filter-repository");
const { EmployeeSavedFilterRepository } = require("./repositories/mongo/employee-saved-filter-repository");
const { ApiTokenService } = require("./services/api-token-service");
const { ConversionService } = require("./services/conversion-service");

// fileStore: where attachment bytes go (default GridFS in the same database; tests pass a MemoryFileStore).
// maxFileStorageBytes: the cap on all attachments together (see services/file-service.js).
// monday: the monday.com integration settings (config.monday; off when absent); fetch: for the monday.com API (tests
// pass a mock — tests never reach monday.com).
// attachments: config.attachments (where new uploads go; the S3 bucket when configured). s3Store: tests pass a store
// pointed at a local mock instead of real settings. GridFS is always available, so existing files stay readable.
// googleDrive: config.googleDrive. Absent or not enabled: no Google Drive code runs, no store exists and its routes don't.
// midAttachments: config.midAttachments (the Machine Installation Database attachment import). Only with Google Drive on;
// midAttachmentsOptions: test-only settings (faults, now, sleep, mondayFetch). environment: refuses test faults in production.
// columnConversion: config.columnConversion ({ enabled }, the JARC_FEATURE_COLUMN_CONVERSION kill switch; a function is also
// accepted); conversionOptions: test-only engine settings (engineOptions, now, sleep, instanceId, clockSkewLimitMs).
// Board list (JARC_COLUMN_CONVERSION_BOARD_IDS, R5-3 A): an object from config ALWAYS restricts conversions to its boardIds
// (missing or empty = no board: fail closed). Only a bare function (tests) or no setting has no list.
function createDataLayer({ connection, logger = console, fileStore = new GridFsFileStore(connection.db), maxFileStorageBytes, attachments = null, s3Store = null, monday = null, googleDrive = null, googleDriveOptions = {}, midAttachments = null, midAttachmentsOptions = {}, environment = "development", recordSearch = "off", recordSearchEngine = null, fetch = globalThis.fetch, columnConversion = null, accountMode = "off", conversionOptions = {} } = {}) {
  const db = connection.db;
  const s3 = s3Store || (attachments?.s3 ? createS3FileStore(attachments.s3) : null);
  const repos = {
    users: new UserRepository(db),
    workspaces: new WorkspaceRepository(db),
    memberships: new MembershipRepository(db),
    boards: new BoardRepository(db),
    records: new RecordRepository(db),
    recordSearch: new RecordSearchRepository(db),
    activities: new ActivityRepository(db),
    sessions: new SessionRepository(db),
    attachments: new AttachmentRepository(db),
    integrations: new IntegrationRepository(db),
    comments: new CommentRepository(db),
    storageUsage: new StorageUsageRepository(db),
    accountAudit: new AccountAuditRepository(db),
    apiTokens: new ApiTokenRepository(db),
    apiIdempotency: new ApiIdempotencyRepository(db),
    personalViews: new PersonalViewRepository(db),
    // Fabric Data saved filters (routes/fabric-saved-filters.js); JARC's database, never Fabric's. Used only while Fabric Data is on.
    fabricSavedFilters: new FabricSavedFilterRepository(db),
    // Employee Management saved filters (routes/employee-saved-filters.js); JARC's database. Created lazily, no indexes.
    employeeSavedFilters: new EmployeeSavedFilterRepository(db)
  };
  const defaultProvider = attachments?.defaultProvider || "gridfs";
  const drive = googleDrive?.enabled ? new GoogleDriveService({ repos, config: googleDrive, fetch, logger, activeForUploads: defaultProvider === "gdrive", ...googleDriveOptions }) : null;
  const storage = new AttachmentStorage({ stores: { gridfs: fileStore, s3, gdrive: drive?.store || null }, defaultProvider });
  const limits = { gridfs: maxFileStorageBytes || undefined, ...(s3 ? { s3: attachments?.s3?.maxTotalBytes ?? s3Store?.maxTotalBytes } : {}), ...(drive ? { gdrive: googleDrive.maxTotalBytes } : {}) };
  const searchIndex = new RecordSearchIndex({ repos, logger, mode: recordSearch });
  const deps = { repos, connection, logger, searchIndex };
  const records = new RecordService(deps), boards = new BoardService(deps), workspaces = new WorkspaceService(deps), schema = new BoardSchemaService(deps);
  const files = new FileService({ repos, storage, logger, ...(maxFileStorageBytes ? { maxTotalBytes: maxFileStorageBytes } : {}), limits: Object.fromEntries(Object.entries(limits).filter(([, v]) => v)) });
  const { mondayFetch, ...runOptions } = midAttachmentsOptions;
  const midRun = midAttachments?.enabled && drive ? new MidAttachmentRun({ connection, repos, drive, files, config: midAttachments, maxFileBytes: attachments?.migrationMaxFileBytes ?? 20 * 1024 * 1024, logger, fetch: mondayFetch || fetch, environment, ...runOptions }) : null;
  const importJobs = new ImportJobService({ boards, repos, connection, logger, searchIndex });
  const comments = new CommentService({ repos, connection, logger });
  return {
    connection,
    repos,
    searchIndex,
    // Connect deletion cleanup (doc 25 §19, C3.1-4): createApp attaches the one RecordLinkService ONLY while JARC_FEATURE_CONNECT_BOARDS
    // is on; every deletion path (records, bulk, board, workspace, Connect column, import removal) then cleans links through it.
    // Never attached while the switch is off: nothing of it runs and its collections are never touched.
    // comments: an update posted while Connect is on guards its record (review 32 M-3: it conflicts with a server move of it).
    attachRecordLinks(links) { for (const s of [records, boards, workspaces, schema, importJobs, comments]) s.recordLinks = links || null; },
    services: { workspaces, boards, records, imports: new ImportService(deps), schema, members: new MembershipService(deps),
      // Account Management (Phase M4.3); unused while ACCOUNT_MANAGEMENT=off.
      accounts: new AccountService(deps),
      // API tokens; unused unless the app is given their key (JARC_FEATURE_API_TOKENS).
      apiTokens: new ApiTokenService(deps),
      // Idempotency-Key handling for external API record creates; unused unless API write access is on.
      idempotency: new ApiIdempotencyService({ repos, logger }),
      search: new SearchService({ repos, index: searchIndex, engine: createRecordSearchEngine({ repos, logger, config: recordSearchEngine }) }),
      // access is attached when the routes are mounted (it depends on the access policy).
      comments,
      forms: new FormService({ repos, connection, logger, records }),
      importJobs,
      integration: new MondayIntegration({ repos, connection, config: monday, fetch, logger, searchIndex }),
      ...(drive ? { googleDrive: drive } : {}),
      ...(midRun ? { midAttachments: midRun } : {}),
      files,
      // Column conversion engine (G4). Always constructed (its worker does recovery even while the switch is off).
      conversions: new ConversionService({ repos, connection, logger, searchIndex, environment, accountMode, enabled: typeof columnConversion === "function" ? columnConversion : columnConversion?.enabled === true, boardIds: columnConversion && typeof columnConversion === "object" ? (Array.isArray(columnConversion.boardIds) ? columnConversion.boardIds : []) : null, ...conversionOptions }),
      // Read-only views used by the notification feed and People columns.
      activity: { recent: (options) => repos.activities.listRecent(options) },
      people: {
        active: () => repos.users.listActive(),
        members: async (workspaceId) => repos.users.findByIds((await repos.memberships.listByWorkspace(workspaceId)).filter((m) => m.status === "active").map((m) => m.userId))
      } }
  };
}

module.exports = { createDataLayer };
