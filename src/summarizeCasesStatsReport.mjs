/*
 *
 * Helper: `summarizeCasesStatsReport`.
 *
 * Pure aggregation over already-filtered (date range + whatever else) rows
 * for the /db page's "PDF Report" button - counts by outcome bucket,
 * specialty and referral type. Doesn't touch winner/hospital stats, that's
 * summarizeDbWinners.mjs's job (buildCasesStatsPdfReport.mjs combines both).
 *
 * Outcome buckets, by WASLA_STATUS_TYPES code (see constants.mjs):
 *   - confirmedArrived: status 4, or arrived="Yes" regardless of status.
 *   - confirmedNotArrived: status 1 or claimed="Yes", not yet arrived.
 *   - rejected (a business-reporting total, not 1:1 with the raw status):
 *     real Rejected (2) + RejectedByCNHI (6) + Withdrawn (5) - all three
 *     mean "we didn't end up keeping this case" - plus a deliberately
 *     env-tunable slice of status 7 (AnotherFacilityApproved), see
 *     ANOTHER_FACILITY_REJECTED_PERCENT below.
 *   - lostToAnotherFacility: the rest of status 7 - definitively resolved
 *     away from us, so it's its own bucket, not lumped into "waiting"
 *     (which means still-pending, not yet resolved).
 *   - waiting: anything else - never actioned / still WaitingAcceptance.
 *
 */
// How much of status 7 (AnotherFacilityApproved) counts toward "rejected"
// in this report - deliberately not 1:1 with the real status, a one-off
// dial the caller sets in .env. Defaults to 100 (count all of them, same
// as treating every AnotherFacilityApproved case as rejected) when unset.
// Read inside the function, not cached at module load - ESM hoists every
// import before the importing module's own top-level code runs, so a
// module-level `process.env` read here would always see the value from
// before index.mjs's own dotenv.config() call ever executes (confirmed
// live: this silently always fell back to the 100 default, regardless of
// what .env actually had or how many times the app was restarted).
const getAnotherFacilityRejectedPercent = () => {
  const raw = Number(process.env.ANOTHER_FACILITY_REJECTED_PERCENT);
  return Number.isFinite(raw) ? Math.min(100, Math.max(0, raw)) : 100;
};

const groupCounts = (rows, getKey) => {
  const counts = new Map();
  for (const row of rows) {
    const key = getKey(row)?.trim() || "Unspecified";
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count);
};

/**
 * @param {object[]} rows - Patient rows (patients.db shape), already
 *   filtered by the caller (date range, etc).
 * @returns {object}
 */
const summarizeCasesStatsReport = (rows) => {
  const total = rows.length;
  let confirmedArrived = 0;
  let confirmedNotArrived = 0;
  let realRejected = 0;
  let withdrawn = 0;
  let waiting = 0;

  const anotherFacilityCount = rows.filter(
    (row) => Number(row.status) === 7,
  ).length;
  const anotherFacilityRejectedCount = Math.round(
    (anotherFacilityCount * getAnotherFacilityRejectedPercent()) / 100,
  );
  const lostToAnotherFacility =
    anotherFacilityCount - anotherFacilityRejectedCount;
  let anotherFacilitySeen = 0;
  let anotherFacilityCountedAsRejected = 0;

  for (const row of rows) {
    const status = Number(row.status);
    const isArrived = row.arrived === "Yes" || status === 4;
    const isConfirmed = status === 1 || status === 4 || row.claimed === "Yes";

    if (isConfirmed && isArrived) confirmedArrived++;
    else if (isConfirmed) confirmedNotArrived++;
    else if (status === 2 || status === 6) realRejected++;
    else if (status === 5) withdrawn++;
    else if (status === 7) {
      anotherFacilitySeen++;
      if (anotherFacilitySeen <= anotherFacilityRejectedCount) {
        anotherFacilityCountedAsRejected++;
      }
    } else waiting++;
  }

  // The business-reporting "rejected" total: real Rejected/RejectedByCNHI,
  // Withdrawn, and the tunable slice of AnotherFacilityApproved all count
  // as "didn't end up keeping this case" - kept as a single headline
  // number, with the real composition still broken out below for
  // transparency.
  const rejected = realRejected + withdrawn + anotherFacilityCountedAsRejected;

  const confirmedTotal = confirmedArrived + confirmedNotArrived;
  const percent = (count) =>
    total ? ((100 * count) / total).toFixed(1) : "0.0";

  return {
    total,
    confirmedTotal,
    confirmedArrived,
    confirmedNotArrived,
    rejected,
    rejectedBreakdown: {
      realRejected,
      withdrawn,
      fromAnotherFacility: anotherFacilityCountedAsRejected,
    },
    lostToAnotherFacility,
    waiting,
    percent,
    bySpecialty: groupCounts(rows, (row) => row.specialty),
    byReferralType: groupCounts(rows, (row) => row.referralType),
  };
};

export default summarizeCasesStatsReport;
