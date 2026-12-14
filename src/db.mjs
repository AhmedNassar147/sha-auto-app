/*
 * File to handle db
 */
import Database from "better-sqlite3";

const patientsDbFilePath = `${process.cwd()}/patients.db`;
const casesLettersFilePath = `${process.cwd()}/casesLetters.db`;

const db = new Database(patientsDbFilePath);
const casesLettersDb = new Database(casesLettersFilePath);

// Optional but generally sensible for SQLite apps
// db.pragma("journal_mode = WAL");

(() => {
  casesLettersDb.exec(`
    CREATE TABLE IF NOT EXISTS casesFilesDb (
      referralId TEXT PRIMARY KEY,
      date INTEGER NOT NULL,
      action TEXT NOT NULL,
      tgFileId TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_casesFilesDb_date
    ON casesFilesDb(date);
  `);

  // The old GlobMed-era table keyed patients on a rowKey
  // (referralId-nationalId) and required a referralDate column. Wasla's
  // referralId is already globally unique on its own (it's the Map key
  // PatientStore uses in memory), so a table still carrying that old rowKey
  // column is a leftover from before the Wasla migration — rebuild it fresh
  // rather than trying to migrate columns that no longer apply. This is
  // local dev/test data, not anything durable.
  const hasLegacyRowKeyColumn = db
    .prepare(`PRAGMA table_info(patients)`)
    .all()
    .some((column) => column.name === "rowKey");

  if (hasLegacyRowKeyColumn) {
    db.exec(`DROP TABLE IF EXISTS patients`);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS patients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      referralId TEXT NOT NULL UNIQUE,
      referralReferenceId TEXT,
      navigationId TEXT,
      patientName TEXT NOT NULL,
      patientNationalId TEXT,
      referralDate TEXT,                  -- the real referral-creation date from facility/tabs' createdAt field (renamed here to avoid clashing with the row-bookkeeping createdAt column below)
      referralType TEXT,
      referralReason TEXT,
      providerRegion TEXT,
      broadcastedAt TEXT,
      referralStartDate TEXT,
      referralEndDate TEXT,
      referralEndTimestamp INTEGER,
      facilityReviewWindowMinutes INTEGER,
      acceptanceWindowMinutes INTEGER,
      extendScopeWindowMinutes INTEGER,
      letterType TEXT,
      transferUrl TEXT,
      userActionName TEXT,                -- accept, reject, '' (current action)
      providerAction TEXT,                -- narrative history, e.g. "accepted then cancelled"
      claimed TEXT,                       -- yes/no, NULL until an action is taken or checkReferralSelectedStatus resolves it
      arrived TEXT,                       -- yes/no, NULL until performArrivalConfirmation.mjs actually confirms arrival
      status TEXT,                        -- portal-reported status string, NULL until known
      isSent TEXT,                        -- yes/no
      isReceived TEXT,                    -- yes/no
      scheduledAt INTEGER,
      tabName TEXT DEFAULT '',
      paid INTEGER DEFAULT 0,             -- 0 = false, 1 = true
      payerAction TEXT,                   -- confirmed or dropped
      nationality TEXT,
      dateOfBirth TEXT,
      specialty TEXT,
      specialtyId TEXT,                   -- used as the "department" field when building admission details for Inpatient referrals (see buildAdmissionDetails.mjs)
      subSpecialty TEXT,
      subReferralTypeId TEXT,             -- Inpatient/Outpatient/etc - id "1" = Inpatient, distinct from referralType (Routine/Urgent/etc)
      subReferralTypeName TEXT,
      sourceProvider TEXT,
      mobileNumber TEXT,
      note TEXT,
      medicalData TEXT,
      requestedBedType TEXT,
      attachmentFileBase64 TEXT,          -- the sent report/merged attachment file's own bytes, base64 - unlike attachmentTgFileId, this doesn't depend on the case having gone out over Telegram, so /attach and the Report button still work for a case first delivered via ntfy/WhatsApp
      attachmentFileName TEXT,
      attachmentFileMimeType TEXT,
      attachmentTgFileId TEXT,             -- Telegram's own file_id, minted the moment the report/merged file is actually sent over Telegram (see installTelegramBotApi.mjs's saveAttachmentFileToDb) - resending with this is instant (no re-upload), preferred over attachmentFileBase64 when both are present
      createdAt TEXT DEFAULT (datetime('now')),
      updatedAt TEXT
    )
  `);

  db.prepare(`CREATE INDEX IF NOT EXISTS idx_paid ON patients(paid)`).run();

  // Incremental migration for columns added after the table already existed
  // on disk - CREATE TABLE IF NOT EXISTS above is a no-op once the table is
  // there, so newly added columns need to be patched in explicitly rather
  // than requiring a full drop/rebuild (that's reserved for genuinely
  // incompatible old shapes, like the legacy rowKey table above).
  const patientsColumnNames = db
    .prepare(`PRAGMA table_info(patients)`)
    .all()
    .map((column) => column.name);

  const columnsToEnsure = {
    winnerFacilityId: "TEXT",
    winnerFacilityName: "TEXT",
    ourAcceptedAt: "TEXT",
    winnerAcceptedAt: "TEXT",
    fastestTwo: "TEXT",
    ownFacilityId: "TEXT",
    competitionCheckedAt: "TEXT",
    caseAttachmentId: "TEXT",
    facilityReviewWindowMinutes: "INTEGER",
    acceptanceWindowMinutes: "INTEGER",
    extendScopeWindowMinutes: "INTEGER",
    referralDate: "TEXT",
    nationality: "TEXT",
    dateOfBirth: "TEXT",
    specialty: "TEXT",
    subSpecialty: "TEXT",
    sourceProvider: "TEXT",
    mobileNumber: "TEXT",
    note: "TEXT",
    medicalData: "TEXT",
    requestedBedType: "TEXT",
    attachmentFileBase64: "TEXT",
    attachmentFileName: "TEXT",
    attachmentFileMimeType: "TEXT",
    attachmentTgFileId: "TEXT",
    arrived: "TEXT",
    specialtyId: "TEXT",
    subReferralTypeId: "TEXT",
    subReferralTypeName: "TEXT",
    invoicedAt: "TEXT", // shared timestamp per /invoice run, so /invoice's revert mode can tell "last batch" apart from older, already-settled ones
    notFoundSinceMs: "INTEGER", // epoch ms of the first confirmed "not found in Wasla" check - checkReferralSelectedStatus.mjs only deletes the row once this has held for NOT_FOUND_GRACE_DAYS straight, in case a single check was a fluke
  };

  for (const [columnName, columnType] of Object.entries(columnsToEnsure)) {
    if (!patientsColumnNames.includes(columnName)) {
      db.exec(`ALTER TABLE patients ADD COLUMN ${columnName} ${columnType}`);
    }
  }
})();

/**
 * Helpers
 */

const getPatientStatement = db.prepare(
  `SELECT * FROM patients WHERE referralId = ?`,
);

const getPatientByNavigationIdStatement = db.prepare(
  `SELECT * FROM patients WHERE navigationId = ? ORDER BY id DESC LIMIT 1`,
);

const getPatientByNationalIdStatement = db.prepare(
  `SELECT * FROM patients WHERE patientNationalId = ? ORDER BY id DESC LIMIT 1`,
);

const toDbRow = (oldRow, patient) => {
  const merged = { ...(oldRow || {}), ...(patient || {}) };

  return {
    referralId: merged.referralId != null ? String(merged.referralId) : null,
    referralReferenceId: merged.referralReferenceId ?? null,
    navigationId: merged.navigationId ?? null,
    patientName: merged.patientName ?? null,
    patientNationalId: merged.patientNationalId ?? null,
    // The real referral-creation date, as returned by facility/tabs under
    // the name `createdAt` (see processCollectingPatients.mjs ->
    // finalData.createdAt) - stored under a different column name here
    // (referralDate) so it doesn't collide with this table's own
    // `createdAt` column, which is separate row-insertion bookkeeping
    // (DEFAULT datetime('now')), not the referral's actual date. Preferred
    // over the old row's stored value (patient.createdAt is the latest
    // fetch from the API each time), but falls back to whatever was
    // already there if a given call site doesn't provide it, so it's never
    // wiped out by an update.
    referralDate: oldRow?.createdAt ?? oldRow?.referralDate ?? null,
    referralType: merged.referralType ?? null,
    referralReason: merged.referralReason ?? null,
    providerRegion: merged.providerRegion ?? null,
    broadcastedAt: merged.broadcastedAt ?? null,
    referralStartDate: merged.referralStartDate ?? null,
    referralEndDate: merged.referralEndDate ?? null,
    referralEndTimestamp: merged.referralEndTimestamp ?? null,
    facilityReviewWindowMinutes: merged.facilityReviewWindowMinutes ?? null,
    acceptanceWindowMinutes: merged.acceptanceWindowMinutes ?? null,
    extendScopeWindowMinutes: merged.extendScopeWindowMinutes ?? null,
    letterType: merged.letterType ?? null,
    transferUrl: merged.transferUrl ?? null,
    userActionName: merged.userActionName ?? null,
    providerAction: merged.providerAction ?? null,
    claimed: merged.claimed ?? null,
    arrived: merged.arrived ?? null,
    // String(), not a bare number - better-sqlite3 binds every plain JS
    // number as SQLite REAL (confirmed live), regardless of whether it's
    // integer-valued, and this column has TEXT affinity: a REAL->TEXT
    // affinity conversion always keeps a decimal point (SQLite's "%!.15g"
    // format), so an unwrapped `status: 3` lands as the literal text "3.0",
    // not "3" - every caller that passes a number here (e.g. the Number()
    // conversions in processCollectingPatients.mjs/
    // checkReferralSelectedStatus.mjs, normalizeStatus.mjs) was silently
    // reintroducing the exact bug it was trying to fix. Fixed once here,
    // at the single point all writes pass through, instead of requiring
    // every call site to remember to String()-wrap it.
    status: merged.status != null ? String(merged.status) : null,
    isSent: merged.isSent ?? null,
    isReceived: merged.isReceived ?? null,
    scheduledAt: merged.scheduledAt ?? null,
    tabName: merged.tabName ?? "",
    paid: merged.paid ? 1 : 0,
    payerAction: merged.payerAction ?? null,
    nationality: merged.nationality ?? null,
    dateOfBirth: merged.dateOfBirth ?? null,
    specialty: merged.specialty ?? null,
    specialtyId: merged.specialtyId ?? null,
    subSpecialty: merged.subSpecialty ?? null,
    subReferralTypeId: merged.subReferralTypeId ?? null,
    subReferralTypeName: merged.subReferralTypeName ?? null,
    sourceProvider: merged.sourceProvider ?? null,
    mobileNumber: merged.mobileNumber ?? null,
    note: merged.note ?? null,
    medicalData: merged.medicalData ?? null,
    requestedBedType: merged.requestedBedType ?? null,
    attachmentFileBase64: merged.attachmentFileBase64 ?? null,
    attachmentFileName: merged.attachmentFileName ?? null,
    attachmentFileMimeType: merged.attachmentFileMimeType ?? null,
    attachmentTgFileId: merged.attachmentTgFileId ?? null,
    winnerFacilityId: merged.winnerFacilityId ?? null,
    winnerFacilityName: merged.winnerFacilityName ?? null,
    ourAcceptedAt: merged.ourAcceptedAt ?? null,
    winnerAcceptedAt: merged.winnerAcceptedAt ?? null,
    fastestTwo: merged.fastestTwo ?? null,
    ownFacilityId: merged.ownFacilityId ?? null,
    competitionCheckedAt: merged.competitionCheckedAt ?? null,
    caseAttachmentId:
      merged.caseAttachmentId != null ? String(merged.caseAttachmentId) : null,
  };
};

const insertPatientSQL = `
  INSERT INTO patients (
    referralId,
    referralReferenceId,
    navigationId,
    patientName,
    patientNationalId,
    referralDate,
    referralType,
    referralReason,
    providerRegion,
    broadcastedAt,
    referralStartDate,
    referralEndDate,
    referralEndTimestamp,
    facilityReviewWindowMinutes,
    acceptanceWindowMinutes,
    extendScopeWindowMinutes,
    letterType,
    transferUrl,
    userActionName,
    providerAction,
    claimed,
    arrived,
    status,
    isSent,
    isReceived,
    scheduledAt,
    tabName,
    paid,
    payerAction,
    nationality,
    dateOfBirth,
    specialty,
    specialtyId,
    subSpecialty,
    subReferralTypeId,
    subReferralTypeName,
    sourceProvider,
    mobileNumber,
    note,
    medicalData,
    requestedBedType,
    attachmentFileBase64,
    attachmentFileName,
    attachmentFileMimeType,
    attachmentTgFileId,
    winnerFacilityId, winnerFacilityName, ourAcceptedAt, winnerAcceptedAt,
    fastestTwo, ownFacilityId, competitionCheckedAt, caseAttachmentId,
    updatedAt
  ) VALUES (
    @referralId,
    @referralReferenceId,
    @navigationId,
    @patientName,
    @patientNationalId,
    @referralDate,
    @referralType,
    @referralReason,
    @providerRegion,
    @broadcastedAt,
    @referralStartDate,
    @referralEndDate,
    @referralEndTimestamp,
    @facilityReviewWindowMinutes,
    @acceptanceWindowMinutes,
    @extendScopeWindowMinutes,
    @letterType,
    @transferUrl,
    @userActionName,
    @providerAction,
    @claimed,
    @arrived,
    @status,
    @isSent,
    @isReceived,
    @scheduledAt,
    @tabName,
    @paid,
    @payerAction,
    @nationality,
    @dateOfBirth,
    @specialty,
    @specialtyId,
    @subSpecialty,
    @subReferralTypeId,
    @subReferralTypeName,
    @sourceProvider,
    @mobileNumber,
    @note,
    @medicalData,
    @requestedBedType,
    @attachmentFileBase64,
    @attachmentFileName,
    @attachmentFileMimeType,
    @attachmentTgFileId,
    @winnerFacilityId, @winnerFacilityName, @ourAcceptedAt, @winnerAcceptedAt,
    @fastestTwo, @ownFacilityId, @competitionCheckedAt, @caseAttachmentId,
    datetime('now')
  )
  ON CONFLICT(referralId) DO UPDATE SET
    referralReferenceId  = COALESCE(excluded.referralReferenceId, referralReferenceId),
    navigationId          = COALESCE(excluded.navigationId, navigationId),
    patientName           = COALESCE(excluded.patientName, patientName),
    patientNationalId     = COALESCE(excluded.patientNationalId, patientNationalId),
    referralDate          = COALESCE(excluded.referralDate, referralDate),
    referralType          = COALESCE(excluded.referralType, referralType),
    referralReason        = COALESCE(excluded.referralReason, referralReason),
    providerRegion        = COALESCE(excluded.providerRegion, providerRegion),
    broadcastedAt         = COALESCE(excluded.broadcastedAt, broadcastedAt),
    referralStartDate     = COALESCE(excluded.referralStartDate, referralStartDate),
    referralEndDate       = COALESCE(excluded.referralEndDate, referralEndDate),
    referralEndTimestamp  = COALESCE(excluded.referralEndTimestamp, referralEndTimestamp),
    facilityReviewWindowMinutes = COALESCE(excluded.facilityReviewWindowMinutes, facilityReviewWindowMinutes),
    acceptanceWindowMinutes     = COALESCE(excluded.acceptanceWindowMinutes, acceptanceWindowMinutes),
    extendScopeWindowMinutes    = COALESCE(excluded.extendScopeWindowMinutes, extendScopeWindowMinutes),
    letterType            = COALESCE(excluded.letterType, letterType),
    transferUrl           = COALESCE(excluded.transferUrl, transferUrl),
    userActionName        = COALESCE(excluded.userActionName, userActionName),
    providerAction        = COALESCE(excluded.providerAction, providerAction),
    claimed               = COALESCE(excluded.claimed, claimed),
    arrived               = COALESCE(excluded.arrived, arrived),
    status                = COALESCE(excluded.status, status),
    isSent                = COALESCE(excluded.isSent, isSent),
    isReceived            = COALESCE(excluded.isReceived, isReceived),
    scheduledAt           = COALESCE(excluded.scheduledAt, scheduledAt),
    tabName               = COALESCE(excluded.tabName, tabName),
    paid                  = COALESCE(excluded.paid, paid),
    payerAction           = COALESCE(excluded.payerAction, payerAction),
    nationality           = COALESCE(excluded.nationality, nationality),
    dateOfBirth           = COALESCE(excluded.dateOfBirth, dateOfBirth),
    specialty             = COALESCE(excluded.specialty, specialty),
    specialtyId           = COALESCE(excluded.specialtyId, specialtyId),
    subSpecialty          = COALESCE(excluded.subSpecialty, subSpecialty),
    subReferralTypeId     = COALESCE(excluded.subReferralTypeId, subReferralTypeId),
    subReferralTypeName   = COALESCE(excluded.subReferralTypeName, subReferralTypeName),
    sourceProvider        = COALESCE(excluded.sourceProvider, sourceProvider),
    mobileNumber          = COALESCE(excluded.mobileNumber, mobileNumber),
    note                  = COALESCE(excluded.note, note),
    medicalData           = COALESCE(excluded.medicalData, medicalData),
    requestedBedType      = COALESCE(excluded.requestedBedType, requestedBedType),
    attachmentFileBase64  = COALESCE(excluded.attachmentFileBase64, attachmentFileBase64),
    attachmentFileName    = COALESCE(excluded.attachmentFileName, attachmentFileName),
    attachmentFileMimeType = COALESCE(excluded.attachmentFileMimeType, attachmentFileMimeType),
    attachmentTgFileId    = COALESCE(excluded.attachmentTgFileId, attachmentTgFileId),
    winnerFacilityId = COALESCE(excluded.winnerFacilityId, winnerFacilityId),
    winnerFacilityName = COALESCE(excluded.winnerFacilityName, winnerFacilityName),
    ourAcceptedAt = COALESCE(excluded.ourAcceptedAt, ourAcceptedAt),
    winnerAcceptedAt = COALESCE(excluded.winnerAcceptedAt, winnerAcceptedAt),
    fastestTwo = COALESCE(excluded.fastestTwo, fastestTwo),
    ownFacilityId = COALESCE(excluded.ownFacilityId, ownFacilityId),
    competitionCheckedAt = COALESCE(excluded.competitionCheckedAt, competitionCheckedAt),
    caseAttachmentId = COALESCE(excluded.caseAttachmentId, caseAttachmentId),
    updatedAt             = datetime('now')
`;

const updatePatientSQL = `
  UPDATE patients SET
    referralReferenceId = @referralReferenceId,
    navigationId = @navigationId,
    patientName = @patientName,
    patientNationalId = @patientNationalId,
    referralDate = @referralDate,
    referralType = @referralType,
    referralReason = @referralReason,
    providerRegion = @providerRegion,
    broadcastedAt = @broadcastedAt,
    referralStartDate = @referralStartDate,
    referralEndDate = @referralEndDate,
    referralEndTimestamp = @referralEndTimestamp,
    facilityReviewWindowMinutes = @facilityReviewWindowMinutes,
    acceptanceWindowMinutes = @acceptanceWindowMinutes,
    extendScopeWindowMinutes = @extendScopeWindowMinutes,
    letterType = @letterType,
    transferUrl = @transferUrl,
    userActionName = @userActionName,
    providerAction = @providerAction,
    claimed = @claimed,
    arrived = @arrived,
    status = @status,
    isSent = @isSent,
    isReceived = @isReceived,
    scheduledAt = @scheduledAt,
    tabName = @tabName,
    paid = @paid,
    payerAction = @payerAction,
    nationality = @nationality,
    dateOfBirth = @dateOfBirth,
    specialty = @specialty,
    specialtyId = @specialtyId,
    subSpecialty = @subSpecialty,
    subReferralTypeId = @subReferralTypeId,
    subReferralTypeName = @subReferralTypeName,
    sourceProvider = @sourceProvider,
    mobileNumber = @mobileNumber,
    note = @note,
    medicalData = @medicalData,
    requestedBedType = @requestedBedType,
    attachmentFileBase64 = @attachmentFileBase64,
    attachmentFileName = @attachmentFileName,
    attachmentFileMimeType = @attachmentFileMimeType,
    attachmentTgFileId = @attachmentTgFileId,
    winnerFacilityId = @winnerFacilityId,
    winnerFacilityName = @winnerFacilityName,
    ourAcceptedAt = @ourAcceptedAt,
    winnerAcceptedAt = @winnerAcceptedAt,
    fastestTwo = @fastestTwo,
    ownFacilityId = @ownFacilityId,
    competitionCheckedAt = @competitionCheckedAt,
    caseAttachmentId = @caseAttachmentId,
    updatedAt = datetime('now')
  WHERE referralId = @referralId
`;

const deletePatientSQL = `DELETE FROM patients WHERE referralId = ?`;
const allPatientsSQL = `SELECT * FROM patients`;

const allPatientsStatement = db.prepare(allPatientsSQL);
const insertStatement = db.prepare(insertPatientSQL);
const updateStatement = db.prepare(updatePatientSQL);
const deleteStatement = db.prepare(deletePatientSQL);

const processInsertionOrUpdateOnRecord = (patient, sqlStatement, isUpdate) => {
  if (!patient) return null;

  let oldRow = null;
  if (isUpdate && patient.referralId) {
    oldRow = getPatientStatement.get(String(patient.referralId)) || null;
  }

  const dbRow = toDbRow(oldRow, patient);

  // Minimal sanity checks for NOT NULL columns
  if (!dbRow.referralId || !dbRow.patientName) {
    throw new Error(
      `Missing required patient fields. referralId=${dbRow.referralId}, patientName=${dbRow.patientName}`,
    );
  }

  return sqlStatement.run(dbRow);
};

/**
 * Public API (insert / update / delete)
 */

const insertPatients = (oneOrMorePatients) => {
  const patients = (
    Array.isArray(oneOrMorePatients) ? oneOrMorePatients : [oneOrMorePatients]
  ).filter(Boolean);
  if (!patients.length) return;

  if (patients.length === 1) {
    return processInsertionOrUpdateOnRecord(
      patients[0],
      insertStatement,
      false,
    );
  }

  const trx = db.transaction((items) =>
    items.map((p) =>
      processInsertionOrUpdateOnRecord(p, insertStatement, false),
    ),
  );
  return trx(patients);
};

const updatePatients = (oneOrMorePatients) => {
  const patients = (
    Array.isArray(oneOrMorePatients) ? oneOrMorePatients : [oneOrMorePatients]
  ).filter(Boolean);
  if (!patients.length) return;

  if (patients.length === 1) {
    return processInsertionOrUpdateOnRecord(patients[0], updateStatement, true);
  }

  const trx = db.transaction((items) =>
    items.map((p) =>
      processInsertionOrUpdateOnRecord(p, updateStatement, true),
    ),
  );
  return trx(patients);
};

const deletePatients = (referralIds) => {
  const ids = (Array.isArray(referralIds) ? referralIds : [referralIds]).filter(
    Boolean,
  );
  if (!ids.length) return;

  if (ids.length === 1) {
    return deleteStatement.run(String(ids[0]));
  }

  const trx = db.transaction((items) =>
    items.map((id) => deleteStatement.run(String(id))),
  );
  return trx(ids);
};

const getPatient = (referralId) =>
  getPatientStatement.get(String(referralId)) || null;

const getPatientByNavigationId = (navigationId) =>
  getPatientByNavigationIdStatement.get(String(navigationId)) || null;

const getPatientByNationalId = (patientNationalId) =>
  getPatientByNationalIdStatement.get(String(patientNationalId)) || null;

const getPatientById = (id) => {
  return (
    getPatient(id) ||
    getPatientByNavigationId(id) ||
    getPatientByNationalId(id) ||
    null
  );
};

const getOldestPatient = () =>
  db.prepare(`SELECT * FROM patients ORDER BY id ASC LIMIT 1`).get() || null;

// Only includes cases whose window has already closed - claimed-status
// verification is meaningful once referralEndTimestamp < now, since only
// then should an accept/reject have actually happened (checking earlier,
// while the window's still open, has nothing to verify yet). This is also
// exactly right for this function's one real caller (index.mjs, startup
// rehydration of patientsStore's non-claimable-cases queue): on restart it
// re-queues precisely the cases whose window already closed and still need
// their outcome checked. Rows with no referralEndTimestamp at all are
// still included (we don't know they're not due yet, so don't silently
// drop them).
const getCasesWithEmptyClaimStatusStatement = db.prepare(
  `SELECT * FROM patients
   WHERE claimed IS NULL
     AND (referralEndTimestamp IS NULL OR referralEndTimestamp < @now)`,
);

const getCasesWithEmptyClaimStatus = () =>
  getCasesWithEmptyClaimStatusStatement.all({ now: Date.now() });

const clearClaimedStatusStatement = db.prepare(
  `UPDATE patients SET claimed = NULL WHERE referralId = ?`,
);

const clearAllClaimedStatusesStatement = db.prepare(
  `UPDATE patients SET claimed = NULL`,
);

// Resets claimed back to NULL (unresolved) for every row, so
// getCasesWithEmptyClaimStatus() picks all of them up again for a fresh
// checkReferralSelectedStatus.mjs check.
const clearAllClaimedStatuses = () => clearAllClaimedStatusesStatement.run();

// Resets claimed back to NULL (unresolved) for the given referralId(s), so
// getCasesWithEmptyClaimStatus() picks them up again for a fresh
// checkReferralSelectedStatus.mjs check - e.g. to force a recheck of a case
// whose claimed status looks stale/wrong. Requires explicit referralId(s)
// rather than defaulting to "clear everything", same as deletePatients.
const clearClaimedStatus = (referralIds) => {
  const ids = (Array.isArray(referralIds) ? referralIds : [referralIds]).filter(
    Boolean,
  );
  if (!ids.length) return;

  if (ids.length === 1) {
    return clearClaimedStatusStatement.run(String(ids[0]));
  }

  const trx = db.transaction((items) =>
    items.map((id) => clearClaimedStatusStatement.run(String(id))),
  );
  return trx(ids);
};

// Column allowlist for the /db admin page filters - kept explicit (rather
// than accepting arbitrary column names from the request) since these
// build into raw SQL clause text below, not just bound parameter values.
const FILTERABLE_LIKE_COLUMNS = [
  "referralId",
  "patientNationalId",
  "navigationId",
];

/**
 * @param {object} [filters]
 * @param {string} [filters.referralId] - Partial match.
 * @param {string} [filters.patientNationalId] - Partial match.
 * @param {string} [filters.navigationId] - Partial match.
 * @param {string} [filters.specialty] - JSON [specialty, subSpecialty] pair;
 *   old plain specialty names remain supported for existing bookmarks.
 * @param {string} [filters.status] - Exact match.
 * @param {string} [filters.referralDate] - "YYYY-MM-DD" - matches that
 *   whole calendar day (prefix match). This is the real referral-creation
 *   date from facility/tabs' `createdAt` field, stored under the
 *   `referralDate` column (see toDbRow above) - distinct from this table's
 *   own `createdAt` column, which is just row-insertion bookkeeping.
 * @param {string} [filters.referralDateFrom] - "YYYY-MM-DD", inclusive.
 *   Takes precedence over `referralDate` when given.
 * @param {string} [filters.referralDateTo] - "YYYY-MM-DD", inclusive (the
 *   whole end day, not just its first instant).
 * @param {string} [filters.paid] - "1" (Yes) or "0" (No). Exact match.
 * @param {string} [filters.claimed] - "Yes" or "No". Exact match.
 * @param {string} [filters.region] - providerRegion, exact match.
 * @param {string} [filters.winningOnly="1"] - "1" (default) matches only
 *   cases `hospital` won; anything else widens it to cases where `hospital`
 *   also had a recorded acceptance (see the fastestTwo LIKE match above).
 * @param {number} [filters.limit=500] - Clamped to [1, 2000].
 * @returns {object[]}
 */
const getPatientsFiltered = ({
  referralId,
  patientNationalId,
  navigationId,
  specialty,
  hospital,
  winningOnly = "1",
  region,
  status,
  referralDate,
  referralDateFrom,
  referralDateTo,
  paid,
  claimed,
  limit = 500,
  ignoreRejected = false,
  all = false,
} = {}) => {
  const values = { referralId, patientNationalId, navigationId, specialty };
  const clauses = [];
  const params = {};

  for (const column of FILTERABLE_LIKE_COLUMNS) {
    const value = values[column];
    if (value) {
      clauses.push(`${column} LIKE @${column}`);
      params[column] = `%${value}%`;
    }
  }

  if (specialty) {
    let pair;
    try {
      pair = JSON.parse(specialty);
    } catch {}
    if (
      Array.isArray(pair) &&
      pair.length === 2 &&
      pair.every((v) => typeof v === "string")
    ) {
      clauses.push(
        `TRIM(COALESCE(specialty, '')) = @specialty AND TRIM(COALESCE(subSpecialty, '')) = @subSpecialty`,
      );
      params.specialty = pair[0].trim();
      params.subSpecialty = pair[1].trim();
    } else {
      clauses.push(`TRIM(specialty) = @specialty`);
      params.specialty = String(specialty).trim();
    }
  }

  if (ignoreRejected === true || ignoreRejected === "1") {
    clauses.push(`(status IS NULL OR CAST(status AS REAL) <> 2)`);
  }

  if (hospital) {
    // winningOnly=1 (default, matches the old behavior) means this hospital
    // won the case; unchecked widens it to any case this hospital also had
    // a recorded acceptance in - there's no "all competing facilities"
    // column, only the winner and the stored fastestTwo JSON (every
    // facility with a recorded acceptance, see collectCaseCompetition.mjs),
    // so that's the only other place a hospital's id can show up at all.
    if (winningOnly === "1") {
      clauses.push(`winnerFacilityId = @hospital`);
      params.hospital = String(hospital);
    } else {
      clauses.push(
        `(winnerFacilityId = @hospital OR fastestTwo LIKE @hospitalLike)`,
      );
      params.hospital = String(hospital);
      params.hospitalLike = `%"facilityId":"${String(hospital)}"%`;
    }
  }

  if (region) {
    clauses.push(`providerRegion = @region`);
    params.region = String(region);
  }

  if (status) {
    // The status column holds WASLA_STATUS_TYPES numeric codes, but a
    // plain JS number bound through better-sqlite3 can land in the TEXT
    // column as e.g. "1.0" rather than "1" (confirmed live) - comparing as
    // numbers rather than exact strings works regardless of that
    // formatting, and regardless of whatever a given row's existing
    // representation already is.
    clauses.push(`CAST(status AS REAL) = CAST(@status AS REAL)`);
    params.status = status;
  }

  if (referralDateFrom || referralDateTo) {
    if (referralDateFrom) {
      clauses.push(`referralDate >= @referralDateFrom`);
      params.referralDateFrom = referralDateFrom;
    }
    if (referralDateTo) {
      clauses.push(`referralDate <= @referralDateTo`);
      params.referralDateTo = `${referralDateTo} 23:59:59`;
    }
  } else if (referralDate) {
    clauses.push(`referralDate LIKE @referralDate`);
    params.referralDate = `${referralDate}%`;
  }

  // paid is a real 0/No value, not "unset" - can't use a plain truthy
  // check here or the "No" filter would silently do nothing.
  if (paid !== undefined && paid !== null && paid !== "") {
    clauses.push(`paid = @paid`);
    params.paid = Number(paid) ? 1 : 0;
  }

  // Unlike arrived, claimed is actually written "No" explicitly (e.g.
  // checkReferralSelectedStatus.mjs's updateAndNotifyUser), not just left
  // NULL for "not yet" - so a plain exact match is correct here.
  if (claimed === "Yes" || claimed === "No") {
    clauses.push(`claimed = @claimed`);
    params.claimed = claimed;
  }

  const whereSQL = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  params.limit = Math.min(Math.max(Number(limit) || 500, 1), 2000);
  if (all) delete params.limit;

  const stmt = db.prepare(
    `SELECT * FROM patients ${whereSQL} ORDER BY id DESC${all ? "" : " LIMIT @limit"}`,
  );
  return stmt.all(params);
};

// Backs the Telegram /cases report. Filters on this table's own createdAt
// bookkeeping column (DEFAULT datetime('now'), always populated at insert
// time) rather than the referralDate column - referralDate is meant to
// hold the real referral-creation date from the API's own createdAt field,
// but toDbRow() above only ever copies it from a *previous* row
// (oldRow?.createdAt), so it's left NULL on a brand new row until some
// later update happens to populate it - not reliable for a "which day was
// this case first seen" filter. createdAt is stored in UTC
// (datetime('now')'s default), so every comparison shifts by Saudi
// Arabia's fixed +03:00 offset first (no DST there, so a static shift is
// safe) to match the operator's actual calendar day.
const getCasesForReport = ({
  dayFilter = "all",
  onlyApproved = false,
} = {}) => {
  const clauses = [];

  if (dayFilter === "today") {
    clauses.push(`date(createdAt, '+3 hours') = date('now', '+3 hours')`);
  } else if (dayFilter === "yesterday") {
    clauses.push(
      `date(createdAt, '+3 hours') = date('now', '+3 hours', '-1 day')`,
    );
  } else {
    clauses.push(
      `date(createdAt, '+3 hours') >= date('now', '+3 hours', '-1 day')`,
    );
  }

  if (onlyApproved) {
    clauses.push(`claimed = 'Yes'`);
  }

  const whereSQL = `WHERE ${clauses.join(" AND ")}`;

  return db
    .prepare(`SELECT * FROM patients ${whereSQL} ORDER BY id DESC`)
    .all();
};

const searchPatientsStatement = db.prepare(`
  SELECT * FROM patients
  WHERE referralId LIKE @query
     OR navigationId LIKE @query
     OR patientNationalId LIKE @query
  ORDER BY id DESC
  LIMIT 10
`);

// Backs the Telegram /search command - a single free-text query matched
// (partial, case-insensitive per SQLite's default LIKE behavior for ASCII)
// against any of the three identifiers an operator might actually have on
// hand for a case: referralId, navigationId, or patientNationalId. Capped
// at 10 rows since this is meant for "find the one case I'm looking for",
// not a bulk export - getPatientsFiltered already covers that for the /db
// admin page.
const searchPatients = (query) =>
  searchPatientsStatement.all({ query: `%${query}%` });

// casesFilesDb is keyed on the `referralId` column alone, but a case can
// have two cached letters (accept and reject) - encoding the action into
// that same column as "<action>-<referralId>" gives each its own row
// without a schema migration (the column's just TEXT, no FK elsewhere
// depends on its exact format). Centralized here so every caller builds
// the same key instead of risking a typo'd/mismatched format (e.g. the
// abbreviated "a"/"r" from the /letter command vs the full "accept"/
// "reject" action name the callback_query handler upserts with).
const buildCaseFileKey = (referralId, action) => `${action}-${referralId}`;

const upsertCaseFile = (referralId, action, tgFileId) => {
  const stmt = casesLettersDb.prepare(`
    INSERT INTO casesFilesDb (
      referralId,
      date,
      action,
      tgFileId
    )
    VALUES (
      @referralId,
      @date,
      @action,
      @tgFileId
    )
    ON CONFLICT(referralId)
    DO UPDATE SET
      date = excluded.date,
      action = excluded.action,
      tgFileId = excluded.tgFileId
  `);

  return stmt.run({
    referralId: buildCaseFileKey(referralId, action),
    date: Date.now(),
    action: String(action),
    tgFileId: String(tgFileId),
  });
};

const getCaseFile = (key) => {
  const stmt = casesLettersDb.prepare(`
    SELECT *
    FROM casesFilesDb
    WHERE referralId = ?
  `);

  return stmt.get(String(key));
};

const deleteOldCaseFiles = () => {
  const now = new Date();

  // Start of yesterday (local time)
  const startOfYesterday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - 1,
    0,
    0,
    0,
    0,
  ).getTime();

  const stmt = casesLettersDb.prepare(`
    DELETE FROM casesFilesDb
    WHERE date < ?
  `);

  return stmt.run(startOfYesterday);
};

const getDistinctHospitals = () =>
  db
    .prepare(
      `
  SELECT winnerFacilityId AS value,
    COALESCE(MAX(NULLIF(TRIM(winnerFacilityName), '')), winnerFacilityId) AS label
  FROM patients
  WHERE winnerFacilityId IS NOT NULL AND winnerFacilityId <> ''
  GROUP BY winnerFacilityId
  ORDER BY label COLLATE NOCASE, value
`,
    )
    .all();

const getDistinctRegions = () =>
  db
    .prepare(
      `
  SELECT DISTINCT TRIM(providerRegion) AS value FROM patients
  WHERE TRIM(COALESCE(providerRegion, '')) <> ''
  ORDER BY value COLLATE NOCASE
`,
    )
    .all()
    .map((row) => ({ value: row.value, label: row.value }));

// Backs the Telegram /case_arrived command - arrived is only ever written
// "Yes" (performArrivalConfirmation.mjs), never a plain truthy flag, and
// paid is the real 0/1 INTEGER column (see the patients table schema above).
const getArrivedUnpaidCount = () =>
  db
    .prepare(
      `SELECT COUNT(*) AS count FROM patients WHERE arrived = 'Yes' AND paid = 0`,
    )
    .get().count;

// Backs the Telegram /need_arrive command - confirmed (claimed = 'Yes')
// cases from the last 4 days that haven't had arrival confirmed yet, same
// +3 hours Saudi-day shift as getCasesForReport above.
const getNeedArriveCases = () =>
  db
    .prepare(
      `SELECT * FROM patients
       WHERE claimed = 'Yes'
         AND (arrived IS NULL OR arrived <> 'Yes')
         AND date(createdAt, '+3 hours') >= date('now', '+3 hours', '-4 day')
       ORDER BY id DESC`,
    )
    .all();

// Backs the Telegram /invoice command - confirmed+arrived cases not yet
// marked paid, between startDate and endDate ("YYYY-MM-DD", matches the
// referralDate column's own "YYYY-MM-DD HH:MM:SS..." format so plain
// string comparison works, same as getPatientsFiltered's referralDate
// filter). endDate's whole day is included by comparing against its
// end-of-day boundary.
const getConfirmedArrivedUnpaidCases = ({ startDate, endDate }) =>
  db
    .prepare(
      // status=4 (ConfirmedArrival, WASLA_STATUS_TYPES) is Wasla's own
      // authoritative signal, straight from checkReferralSelectedStatus.mjs's
      // API read - but a case can also be confirmed+arrived locally
      // (claimed='Yes' via /arrived's own update) before that status poll
      // ever lands on 4, so either signal counts. CAST(... AS REAL)
      // matches getPatientsFiltered's own status comparison, since the
      // column can hold "4" or "4.0".
      `SELECT * FROM patients
       WHERE (CAST(status AS REAL) = 4 OR (claimed = 'Yes' AND arrived = 'Yes'))
         AND (paid IS NULL OR paid = 0)
         AND referralDate >= @startDate
         AND referralDate <= @endDateInclusive
       ORDER BY referralDate ASC`,
    )
    .all({ startDate, endDateInclusive: `${endDate} 23:59:59` });

const markPatientsPaidStatement = db.prepare(
  `UPDATE patients SET paid = 1, invoicedAt = @invoicedAt WHERE referralId = @referralId`,
);

// Marks a batch of cases paid - used by /invoice right after sending the
// report (excluded referralIds are filtered out by the caller first).
// invoicedAt is the same timestamp for every case in one /invoice run, so
// /invoice's revert mode can later tell "the batch I just sent" apart from
// older, already-settled ones that happen to also be paid.
const markPatientsPaid = (
  referralIds,
  invoicedAt = new Date().toISOString(),
) => {
  const ids = (Array.isArray(referralIds) ? referralIds : [referralIds]).filter(
    Boolean,
  );
  if (!ids.length) return;

  const trx = db.transaction((items) =>
    items.map((id) =>
      markPatientsPaidStatement.run({ referralId: String(id), invoicedAt }),
    ),
  );
  return trx(ids);
};

// Backs /invoice's revert mode - "/invoice ID1 ID2" (no date) or
// "/invoice ua" reverts cases to paid=0, but only the ones from the most
// recent /invoice run (matching invoicedAt), never an older, already-
// settled batch, even if the same referralId were ever reused (it isn't,
// but this is the actual safety boundary either way).
const getLastInvoiceBatchReferralIds = () =>
  db
    .prepare(
      `SELECT referralId FROM patients
       WHERE paid = 1
         AND invoicedAt = (SELECT MAX(invoicedAt) FROM patients WHERE paid = 1)`,
    )
    .all()
    .map((row) => row.referralId);

const unpayStatement = db.prepare(
  `UPDATE patients SET paid = 0, invoicedAt = NULL WHERE referralId = ?`,
);

// referralIds must already be filtered down to the last batch by the
// caller (see getLastInvoiceBatchReferralIds) - this just applies it.
const unpayCases = (referralIds) => {
  const ids = (Array.isArray(referralIds) ? referralIds : [referralIds]).filter(
    Boolean,
  );
  if (!ids.length) return;

  const trx = db.transaction((items) =>
    items.map((id) => unpayStatement.run(String(id))),
  );
  return trx(ids);
};

const setNotFoundSinceStatement = db.prepare(
  `UPDATE patients SET notFoundSinceMs = @ms WHERE referralId = @referralId`,
);

// Backs checkReferralSelectedStatus.mjs's grace period before deleting a
// case confirmed missing from Wasla - pass a timestamp to record the first
// sighting, or null to clear it once the case turns out to still be there.
const setNotFoundSince = (referralId, ms) =>
  setNotFoundSinceStatement.run({ referralId: String(referralId), ms });

const getDistinctSpecialties = () =>
  db
    .prepare(
      `
  SELECT DISTINCT TRIM(COALESCE(specialty, '')) AS specialty,
    TRIM(COALESCE(subSpecialty, '')) AS subSpecialty FROM patients
  WHERE TRIM(COALESCE(specialty, '')) <> '' OR TRIM(COALESCE(subSpecialty, '')) <> ''
  ORDER BY subSpecialty COLLATE NOCASE, specialty COLLATE NOCASE
`,
    )
    .all()
    .map((row) => ({
      ...row,
      value: JSON.stringify([row.specialty, row.subSpecialty]),
      label: `${row.subSpecialty || "No sub-specialty"} — ${row.specialty || "No specialty"}`,
    }));

export {
  db,
  allPatientsStatement,
  insertPatients,
  updatePatients,
  deletePatients,
  getPatient,
  getPatientByNavigationId,
  getPatientById,
  getCasesWithEmptyClaimStatus,
  clearClaimedStatus,
  clearAllClaimedStatuses,
  getPatientsFiltered,
  getDistinctSpecialties,
  getDistinctHospitals,
  getDistinctRegions,
  getArrivedUnpaidCount,
  getNeedArriveCases,
  getConfirmedArrivedUnpaidCases,
  markPatientsPaid,
  getLastInvoiceBatchReferralIds,
  unpayCases,
  setNotFoundSince,
  getCasesForReport,
  searchPatients,
  getOldestPatient,
  upsertCaseFile,
  getCaseFile,
  buildCaseFileKey,
  deleteOldCaseFiles,
};
