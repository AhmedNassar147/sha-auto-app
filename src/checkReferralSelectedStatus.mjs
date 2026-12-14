/**
 *
 * Helper: `checkReferralSelectedStatus`.
 *
 */
import createConsoleMessage from "./createConsoleMessage.mjs";
import getWaslaCasesFromAPI from "./getWaslaCasesFromAPI.mjs";
import sleep from "./sleep.mjs";
import getOrgLabel from "./getOrgLabel.mjs";
import {
  updatePatients,
  getPatient,
  deletePatients,
  setNotFoundSince,
} from "./db.mjs";
import collectCaseCompetition from "./collectCaseCompetition.mjs";
import formatWatcherCompetition from "./formatWatcherCompetition.mjs";
import { writeReferralTimingEvent } from "./referralTimingDiagnostics.mjs";
import {
  CLAIMED_STATUS_CODES,
  WASLA_STATUS_TYPES,
  WAITING_ACCEPTANCE_STATUS_CODES,
} from "./constants.mjs";

const code = (value) =>
  "`" + String(value ?? "").replace(/[`\r\n]/g, " ") + "`";

// How long a case must stay confirmed-missing from Wasla, across repeated
// checks, before its row actually gets deleted from our own database. Read
// inside a function, not cached at module load - ESM hoists every import
// before the importing module's own top-level code runs, so a module-level
// `process.env` read here would always see the value from before
// index.mjs's own dotenv.config() call ever executes, silently always
// falling back to the default regardless of what .env actually has
// (confirmed live with this exact pattern in summarizeCasesStatsReport.mjs).
const getNotFoundGraceDays = () => {
  const raw = Number(process.env.NOT_FOUND_GRACE_DAYS);
  return Number.isFinite(raw) ? raw : 2;
};

// referralDate is stored as Saudi local time with no timezone designator
// ("2026-10-20 14:21:20"), same format handled the same way elsewhere
// (e.g. collectCaseCompetition.mjs's parseSaudiTime) - appending the +03:00
// offset is what makes it parse as the correct absolute instant instead of
// the runtime's own local timezone.
const parseReferralDate = (value) => {
  if (!value) return null;
  const parsedMs = Date.parse(String(value).replace(" ", "T") + "+03:00");
  return Number.isFinite(parsedMs) ? parsedMs : null;
};

/**
 * Looks up a single referral on the Wasla "myOrders" tab (tab 2) to see
 * whether its acceptance has been finalized, and if so, with what outcome.
 * While the case is still sitting at `WAITING_ACCEPTANCE_STATUS_CODES`
 * (WaitingAcceptance), this returns `shouldUpdateAndNotify: false` so the
 * caller leaves it queued and checks again later - nothing has resolved yet.
 *
 * @param {import("puppeteer").Frame} waslaFrame - The Wasla widget's iframe
 *   frame, from getWaslaReferralFrame.mjs.
 * @param {string | number} referralId
 * @returns {Promise<{
 *   referralId: string | number,
 *   status: number | undefined,
 *   claimed: "Yes" | "No" | null,
 *   hints: string[],
 *   patientName?: string,
 *   statusID?: string,
 *   shouldUpdateAndNotify: boolean,
 *   patientNationalId?: string,
 *   tabName?: string,
 * }>}
 */
const fetchCase = async (waslaFrame, referralId) => {
  const patientIdString = String(referralId);

  // Claimed/finalized outcomes only ever show up on tab 2 ("myOrders") -
  // tab 1 ("referralCases") is the pending-broadcast list this case already
  // left once we accepted it.
  const { patients, message, success } = await getWaslaCasesFromAPI(
    waslaFrame,
    {
      searchReferralID: patientIdString,
      tab: 2,
    },
  );

  if (!patients?.length) {
    // An empty result can mean two very different things: the API call
    // itself failed (success: false - session hiccup, bad response, etc.),
    // or it succeeded and genuinely found nothing for this referralId (the
    // case was deleted from Wasla entirely). Only the second is safe to
    // treat as confirmed-gone; the first must stay queued and retried,
    // never delete our own row off an inconclusive/failed check.
    return {
      referralId,
      status: "-1000",
      claimed: "",
      hints: [message].filter(Boolean),
      statusID: "No data found",
      shouldUpdateAndNotify: success === true,
      notFound: success === true,
      tabName: "orders",
    };
  }

  const foundPatient = patients.find(
    (patient) => `${patient.referralId}` === patientIdString,
  );

  if (foundPatient) {
    const {
      status: statusString,
      patientName,
      patientNationalId,
      id: navigationId,
      speciality,
      subSpeciality,
    } = foundPatient;
    // Confirmed live: the myOrders/tab-2 API returns status as a STRING
    // (e.g. "status": "3"), while WAITING_ACCEPTANCE_STATUS_CODES/
    // CLAIMED_STATUS_CODES are numbers - the strict === / .includes()
    // checks below never matched against the raw string, so a still-
    // pending case (status "3", WaitingAcceptance) fell through to
    // isStillInAcceptance=false and got wrongly marked claimed: "No"
    // instead of being left queued for a later check.
    const status = Number(statusString);
    const isStillInAcceptance = WAITING_ACCEPTANCE_STATUS_CODES === status;

    const isClaimed = CLAIMED_STATUS_CODES.includes(status);
    const statusID = WASLA_STATUS_TYPES[status];

    // "status": "5",
    //         "statusName": "Withdrawn",

    return {
      referralId,
      status,
      claimed: isStillInAcceptance ? null : isClaimed ? "Yes" : "No",
      hints: [message].filter(Boolean),
      statusID,
      shouldUpdateAndNotify: isStillInAcceptance ? false : true,
      tabName: "orders",
      patientName,
      patientNationalId,
      navigationId,
    };
  }

  // Not found in any tab - the API call itself succeeded (patients.length
  // is truthy here), it just didn't contain this referralId, so this is
  // also a confirmed-gone signal, same as the empty-result branch above.
  return {
    referralId,
    status: undefined,
    claimed: "No",
    shouldUpdateAndNotify: true,
    notFound: true,
    hints: ["Referral not found in any status tab."],
  };
};

/**
 * Persists a finalized case outcome to the sqlite `patients` row and
 * notifies the operator over Telegram. Doesn't touch PatientStore's
 * in-memory/disk-snapshot copy - by the time this runs, the case has
 * already been dropped from there by the pending-list reconciliation in
 * waitForWaitingCountWithInterval.mjs (an accepted case no longer appears
 * on tab 1, so it's treated as unsynced and removed).
 *
 * @param {object} params
 * @param {(message: string) => Promise<any>} params.sendTelegramMessage
 * @param {string | number} params.referralId
 * @param {number | undefined} params.status - Raw Wasla status code.
 * @param {string[]} [params.hints]
 * @param {string} [params.statusID] - Human-readable status name, e.g.
 *   "Confirmed" (see WASLA_STATUS_TYPES).
 * @param {"Yes" | "No"} params.claimed
 * @param {string} [params.tabName]
 * @param {string} [params.patientName]
 * @param {string} [params.patientNationalId]
 * @param {string} [params.navigationId]
 * @returns {Promise<void>}
 */
const updateAndNotifyUser = async ({
  sendTelegramMessage,
  referralId,
  patientName,
  patientNationalId,
  status,
  hints,
  statusID,
  claimed,
  tabName,
  navigationId,
}) => {
  // Same shared/admin watcher pattern as loginWithNafathCredentials.mjs's
  // Nafath-code report: that chat tracks multiple orgs' bot deployments at
  // once, so its copy needs the org label the operator's own default chat
  // doesn't (they already know which deployment they're looking at).
  const { VERIFICATION_CODE_WATCHER_CHAT_ID } = process.env;

  const fullPatient = getPatient(referralId);
  const { specialty, subSpecialty } = fullPatient;

  const isClaimed = claimed === "Yes";
  const statusEmoji = isClaimed ? "✅" : "❌";
  const statusText = isClaimed
    ? `We have been selected (${statusID})`
    : `NOT selected ${statusID || ""}`;

  const hintsLine = hints?.length ? `\n⚠️ *Hints:* ${hints.join("\n\n")}` : "";

  const message =
    `${statusEmoji} *Referral Status Update for* \`${getOrgLabel()}\`\n` +
    `────────────────────────\n` +
    `🔢 *Referral ID:* \`${referralId}\`\n` +
    (patientName ? `👤 *Patient:* ${patientName}\n` : "") +
    (patientNationalId ? `🪪 *National ID:* \`${patientNationalId}\`\n` : "") +
    (navigationId ? `🔢 Case ID: ${code(navigationId)}\n` : "") +
    `Specialty: ${[specialty, subSpecialty].filter(Boolean).join(" / ") || "-"}\n` +
    `📋 *Status:* ${statusText}` +
    hintsLine;

  const updates = { referralId, status, claimed, tabName };

  updatePatients(updates);
  const fullMessage = message + formatWatcherCompetition(fullPatient);
  await writeReferralTimingEvent({
    type: "claim-outcome",
    referralId,
    status: status ?? null,
    statusName: statusID ?? null,
    claimed,
    source: "my-orders-tab-2",
  });

  // Lets the watcher chat confirm patient arrival, withdraw our
  // acceptance, or resend the case's cached report/merged attachment
  // straight from this message - callback_data format matches the
  // accept/reject/etc. buttons (buildButtons), handled separately in
  // installTelegramBotApi.mjs's callback_query listener via
  // performArrivalConfirmation/performWithdrawal/the "report" action.
  // Report is useful regardless of whether we were actually claimed (e.g.
  // reviewing why a case was lost), so it's not gated on isClaimed the way
  // Confirm Arrival/Withdraw are.
  const reportButton = {
    text: "📎 Report",
    callback_data: `report_${referralId}`,
  };

  const arrivalButtonMarkup = isClaimed
    ? {
        inline_keyboard: [
          [
            {
              text: "🏥 Confirm Arrival",
              callback_data: `arrived_${referralId}`,
            },
            {
              text: "🚫 Withdraw",
              callback_data: `withdraw_${referralId}`,
            },
          ],
          [reportButton],
        ],
      }
    : null;

  await Promise.all([
    sendTelegramMessage(fullMessage),
    VERIFICATION_CODE_WATCHER_CHAT_ID
      ? sendTelegramMessage(
          fullMessage,
          [],
          undefined,
          VERIFICATION_CODE_WATCHER_CHAT_ID,
          true,
          arrivalButtonMarkup,
        )
      : null,
  ]);
};

/**
 * Drains PatientStore's "non-claimable" queue (cases we accepted but whose
 * final Wasla outcome isn't known yet) - re-checks each one against the
 * "myOrders" tab, and for any that have finalized (accepted/confirmed,
 * rejected, withdrawn, etc.), updates storage and pings the operator. Cases
 * still stuck at WaitingAcceptance are left in the queue for the next pass.
 *
 * @param {import("puppeteer").Frame} waslaFrame - The Wasla widget's iframe
 *   frame, from getWaslaReferralFrame.mjs.
 * @param {import("./PatientStore.mjs").default} patientsStore
 * @param {(message: string) => Promise<any>} sendTelegramMessage
 * @returns {Promise<boolean>} True if at least one case was resolved and
 *   updated this pass.
 */
const checkReferralSelectedStatus = async (
  waslaFrame,
  patientsStore,
  sendTelegramMessage,
) => {
  try {
    const cases = patientsStore.getAllNonClaimableCases();

    if (!cases?.length) return false;

    const settledResults = [];
    for (const { referralId } of cases) {
      await sleep(1500 + Math.random() * 1500);

      const result = await fetchCase(waslaFrame, referralId).catch((err) => {
        createConsoleMessage(
          "error",
          "Error when fetching case status: " + err?.message,
          `❌ fetchCase failed for ${referralId}:`,
        );
        return null;
      });
      if (result) settledResults.push(result);
    }

    // Clears a stale "missing since" timestamp for any case that turned out
    // to still be there after all (found again, even if still
    // WaitingAcceptance) - confirms the earlier miss was a fluke, not a
    // genuine deletion.
    for (const item of settledResults) {
      if (item.notFound) continue;
      const patient = getPatient(item.referralId);
      if (patient?.notFoundSinceMs) setNotFoundSince(item.referralId, null);
    }

    const results = settledResults.filter((item) => item.shouldUpdateAndNotify);
    let resolvedCount = 0;

    for (const item of results) {
      try {
        const patient = getPatient(item.referralId);
        if (!patient) {
          createConsoleMessage(
            "warn",
            `No DB row for referralId=${item.referralId}; leaving it queued.`,
            "checkReferralSelectedStatus",
          );
          continue;
        }

        if (item.notFound) {
          // Confirmed gone from Wasla (not an API error - see fetchCase).
          // A case whose own referralDate already predates the grace
          // period has had way more than enough time to resolve normally
          // one way or another - a single confirmed-missing check on it is
          // as trustworthy as waiting days would be, so it's deleted right
          // away. A genuinely recent case gets the safer treatment: only
          // deleted once it's stayed missing across repeated checks for
          // the full grace period, in case this one check was a fluke
          // (e.g. a momentary gap on Wasla's own side).
          const notFoundGraceDays = getNotFoundGraceDays();
          const notFoundGraceMs = notFoundGraceDays * 24 * 60 * 60 * 1000;
          const referralDateMs = parseReferralDate(patient.referralDate);
          const alreadyOldEnough =
            referralDateMs != null &&
            Date.now() - referralDateMs >= notFoundGraceMs;

          if (!alreadyOldEnough) {
            const firstMissingAtMs = patient.notFoundSinceMs
              ? Number(patient.notFoundSinceMs)
              : null;

            if (!firstMissingAtMs) {
              setNotFoundSince(item.referralId, Date.now());
              continue;
            }

            if (Date.now() - firstMissingAtMs < notFoundGraceMs) {
              continue;
            }
          }

          // Deleting the row here, not just marking claimed, is what
          // actually stops getCasesWithEmptyClaimStatus() from re-queuing
          // it as non-claimable on every future restart.
          await sendTelegramMessage(
            `🗑️ Referral ID \`${item.referralId}\` is confirmed missing from Wasla${alreadyOldEnough ? " and already old enough to not need a re-check" : ` for ${notFoundGraceDays} day${notFoundGraceDays === 1 ? "" : "s"} straight`} - removed from our local database.`,
          );
          deletePatients(item.referralId);
          patientsStore.removeNonClaimableCase(item.referralId);
          resolvedCount++;
          continue;
        }

        const competition = await collectCaseCompetition(waslaFrame, patient);
        if (!competition.success) {
          createConsoleMessage(
            "warn",
            competition.error,
            "collectCaseCompetition",
          );
        }
        await updateAndNotifyUser({
          sendTelegramMessage,
          ...item,
          navigationId: item.navigationId || patient.navigationId,
        });

        patientsStore.removeNonClaimableCase(item.referralId);
        resolvedCount++;
      } catch (error) {
        createConsoleMessage(
          "error",
          `referralId=${item.referralId}: ${error.stack || error.message}`,
          "checkReferralSelectedStatus",
        );
      }
    }

    return resolvedCount > 0;
  } catch (error) {
    createConsoleMessage(
      "error",
      error.stack || error.message,
      "checkReferralSelectedStatus",
    );
    return false;
  }
};

export default checkReferralSelectedStatus;
