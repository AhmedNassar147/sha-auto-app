/*
 *
 * Helper: `buildCasesStatsPdfReport`.
 *
 * Renders a self-contained HTML stats report (no external CSS/JS, same
 * "no CDN at PDF-render time" convention as generateAcceptanceLetterHtml.mjs)
 * to PDF via Puppeteer, same page.pdf() pattern as generatePdfs.mjs. Takes
 * already-computed stats (summarizeCasesStatsReport.mjs) and winner
 * breakdown (summarizeDbWinners.mjs) rather than raw rows, so this file
 * only deals with layout.
 *
 */
const escapeHtml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

const statCard = (label, count, percent, color) => `
  <div class="card" style="border-top-color:${color}">
    <div class="card-count" style="color:${color}">${count}</div>
    <div class="card-label">${escapeHtml(label)}</div>
    ${percent != null ? `<div class="card-percent">${percent}%</div>` : ""}
  </div>
`;

const breakdownTable = (title, items, total) => `
  <h2>${escapeHtml(title)}</h2>
  <table class="breakdown">
    <thead><tr><th>${escapeHtml(title)}</th><th>Count</th><th>Share</th></tr></thead>
    <tbody>
      ${
        items
          .map(
            (item) =>
              `<tr><td>${escapeHtml(item.key)}</td><td>${item.count}</td><td>${total ? ((100 * item.count) / total).toFixed(1) : "0.0"}%</td></tr>`,
          )
          .join("") || '<tr><td colspan="3" class="empty">No data</td></tr>'
      }
    </tbody>
  </table>
`;

const hospitalChart = (winnerStats) => {
  const { winners, resolved } = winnerStats;
  const max = winners.reduce((m, item) => Math.max(m, item.count), 0) || 1;

  return `
    <h2>Winning Facilities</h2>
    <p class="muted">${resolved} case${resolved === 1 ? "" : "s"} with a known unique winner in this period.</p>
    <div class="chart">
      ${
        winners
          .map(
            (item) => `
        <div class="chart-row">
          <div class="chart-label" title="Facility ID: ${escapeHtml(item.facilityId)}">${escapeHtml(item.facilityName)}</div>
          <div class="chart-bar-track">
            <div class="chart-bar" style="width:${(100 * item.count) / max}%"></div>
          </div>
          <div class="chart-value">${item.count} (${item.percent}%)</div>
        </div>
      `,
          )
          .join("") ||
        '<p class="empty">No stored winners for this period yet.</p>'
      }
    </div>
  `;
};

/**
 * @param {import("puppeteer").Browser} browser
 * @param {object} params
 * @param {string} params.startDate
 * @param {string} params.endDate
 * @param {object} params.stats - summarizeCasesStatsReport(rows) result.
 * @param {object} params.winnerStats - summarizeDbWinners(rows) result.
 * @param {string} [params.orgLabel]
 * @returns {Promise<Buffer>}
 */
const buildCasesStatsPdfReport = async (
  browser,
  { startDate, endDate, stats, winnerStats, orgLabel },
) => {
  const {
    total,
    confirmedArrived,
    confirmedNotArrived,
    rejected,
    rejectedBreakdown,
    lostToAnotherFacility,
    waiting,
    percent,
  } = stats;

  const html = `<!doctype html>
<html>
<head>
<meta charset="UTF-8" />
<style>
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
    color: #1a1a1a;
    margin: 0;
    padding: 24px;
  }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .subtitle { color: #666; font-size: 13px; margin-bottom: 20px; }
  h2 { font-size: 15px; margin: 20px 0 8px; border-bottom: 2px solid #eee; padding-bottom: 4px; }
  .cards { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 10px; }
  .card {
    flex: 1;
    min-width: 110px;
    border: 1px solid #e2e2e2;
    border-top: 4px solid #999;
    border-radius: 8px;
    padding: 10px;
    text-align: center;
  }
  .card-count { font-size: 22px; font-weight: 700; }
  .card-label { font-size: 11px; color: #555; margin-top: 2px; }
  .card-percent { font-size: 11px; color: #999; }
  table.breakdown { width: 100%; border-collapse: collapse; font-size: 12px; margin-bottom: 10px; }
  table.breakdown th, table.breakdown td {
    text-align: left;
    padding: 5px 8px;
    border-bottom: 1px solid #eee;
  }
  table.breakdown th { background: #f7f7f7; font-weight: 600; }
  .empty { color: #999; text-align: center; }
  .muted { color: #777; font-size: 12px; margin: 0 0 8px; }
  .chart-row { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
  .chart-label { width: 160px; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chart-bar-track { flex: 1; background: #f0f0f0; border-radius: 4px; height: 14px; overflow: hidden; }
  .chart-bar { background: #4f8cff; height: 100%; }
  .chart-value { width: 90px; font-size: 11px; text-align: right; color: #555; }
  .rejected-callout {
    background: #fff5f5;
    border: 1px solid #f3c2c2;
    border-radius: 8px;
    padding: 12px;
    margin: 16px 0;
  }
  .rejected-callout b { color: #c0392b; }
  .rejected-composition { font-size: 11px; color: #8a5050; margin-top: 4px; }
</style>
</head>
<body>
  <h1>Cases Statistics Report${orgLabel ? ` — ${escapeHtml(orgLabel)}` : ""}</h1>
  <div class="subtitle">Period: ${escapeHtml(startDate)} → ${escapeHtml(endDate)} · Total cases broadcast: ${total}</div>

  <div class="cards">
    ${statCard("Confirmed, Arrived", confirmedArrived, percent(confirmedArrived), "#16a34a")}
    ${statCard("Confirmed, Not Arrived", confirmedNotArrived, percent(confirmedNotArrived), "#2563eb")}
    ${statCard("Rejected", rejected, percent(rejected), "#dc2626")}
    ${statCard("Lost to Another Facility", lostToAnotherFacility, percent(lostToAnotherFacility), "#7c3aed")}
    ${statCard("Waiting / Not Actioned", waiting, percent(waiting), "#6b7280")}
  </div>

  <div class="rejected-callout">
    <b>Rejected: ${rejected} case${rejected === 1 ? "" : "s"}</b> — ${percent(rejected)}% of all ${total} cases broadcast in this period.
    <div class="rejected-composition">
      Made up of: ${rejectedBreakdown.realRejected} rejected, ${rejectedBreakdown.withdrawn} withdrawn, ${rejectedBreakdown.fromAnotherFacility} counted from cases another facility took.
    </div>
  </div>

  ${breakdownTable("Specialty", stats.bySpecialty, total)}
  ${breakdownTable("Referral Type", stats.byReferralType, total)}
  ${hospitalChart(winnerStats)}
</body>
</html>`;

  const page = await browser.newPage();
  try {
    await page.setContent(html, { waitUntil: "domcontentloaded" });
    await page.evaluate(() => document.fonts.ready);
    const pdfBytes = await page.pdf({
      format: "A4",
      printBackground: true,
      margin: { top: "12mm", bottom: "12mm", left: "10mm", right: "10mm" },
    });
    // page.pdf() resolves to a plain Uint8Array, not a Node Buffer -
    // Uint8Array.prototype.toString() silently ignores a "base64" arg
    // instead of encoding anything, so callers doing
    // pdfBytes.toString("base64") directly would send garbage, not a real
    // PDF (confirmed live: the file opened then immediately crashed on
    // mobile viewers). Wrapping it here keeps this function's own
    // Promise<Buffer> contract honest for every caller.
    return Buffer.from(pdfBytes);
  } finally {
    await page.close();
  }
};

export default buildCasesStatsPdfReport;
