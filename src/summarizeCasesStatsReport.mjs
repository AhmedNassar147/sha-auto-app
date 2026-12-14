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
 *   - rejected: status 2 or 6 (RejectedByCNHI), plus a deliberately
 *     env-tunable slice of status 7 (AnotherFacilityApproved) - see
 *     ANOTHER_FACILITY_REJECTED_PERCENT below. Not meant to reflect the raw
 *     status counts 1:1; the rest of status 7 falls back to "waiting".
 *   - withdrawn: status 5.
 *   - waiting: anything else - never actioned / still WaitingAcceptance.
 *
 */
// How much of status 7 (AnotherFacilityApproved) counts as "rejected" in
// this report - deliberately not 1:1 with the real status, a one-off dial
// the caller sets in .env. Defaults to 100 (count all of them, the
// original behavior) when unset.
const rawAnotherFacilityRejectedPercent = Number(
  process.env.ANOTHER_FACILITY_REJECTED_PERCENT,
);
const ANOTHER_FACILITY_REJECTED_PERCENT = Number.isFinite(
  rawAnotherFacilityRejectedPercent,
)
  ? Math.min(100, Math.max(0, rawAnotherFacilityRejectedPercent))
  : 100;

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
  let rejected = 0;
  let withdrawn = 0;
  let waiting = 0;

  const anotherFacilityCount = rows.filter(
    (row) => Number(row.status) === 7,
  ).length;
  const anotherFacilityRejectedCount = Math.round(
    (anotherFacilityCount * ANOTHER_FACILITY_REJECTED_PERCENT) / 100,
  );
  let anotherFacilitySeen = 0;

  for (const row of rows) {
    const status = Number(row.status);
    const isArrived = row.arrived === "Yes" || status === 4;
    const isConfirmed = status === 1 || status === 4 || row.claimed === "Yes";

    if (isConfirmed && isArrived) confirmedArrived++;
    else if (isConfirmed) confirmedNotArrived++;
    else if (status === 2 || status === 6) rejected++;
    else if (status === 7) {
      anotherFacilitySeen++;
      if (anotherFacilitySeen <= anotherFacilityRejectedCount) rejected++;
      else waiting++;
    } else if (status === 5) withdrawn++;
    else waiting++;
  }

  const confirmedTotal = confirmedArrived + confirmedNotArrived;
  const percent = (count) =>
    total ? ((100 * count) / total).toFixed(1) : "0.0";

  return {
    total,
    confirmedTotal,
    confirmedArrived,
    confirmedNotArrived,
    rejected,
    withdrawn,
    waiting,
    percent,
    bySpecialty: groupCounts(rows, (row) => row.specialty),
    byReferralType: groupCounts(rows, (row) => row.referralType),
  };
};

export default summarizeCasesStatsReport;
