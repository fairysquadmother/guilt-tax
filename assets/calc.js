/* guilt.tax — deterministic estimators.
   Everything runs in this browser. Nothing is transmitted or stored.
   All rates and rules load from rules.json, where every figure carries
   its IRS source URL and the date it was verified against that page. */

let RULES = null;

async function loadRules() {
  if (RULES) return RULES;
  const res = await fetch("assets/rules.json");
  RULES = await res.json();
  return RULES;
}

function parseISO(s) {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function daysBetween(a, b) {
  return Math.round((b - a) / 86400000);
}

/* IRS counts "each month or part of a month" late. */
function monthsLate(due, end) {
  if (end <= due) return 0;
  let m = (end.getUTCFullYear() - due.getUTCFullYear()) * 12 +
          (end.getUTCMonth() - due.getUTCMonth());
  if (end.getUTCDate() > due.getUTCDate()) m += 1;
  return Math.max(m, 1);
}

function quarterKey(date) {
  return `${date.getUTCFullYear()}Q${Math.floor(date.getUTCMonth() / 3) + 1}`;
}

function minPenaltyFloor(dueDate, rules) {
  const dueISO = dueDate.toISOString().slice(0, 10);
  for (const row of rules.failure_to_file.min_penalty_over_60_days.table) {
    const fromOk = dueISO >= row.due_from;
    const toOk = row.due_to === null || dueISO <= row.due_to;
    if (fromOk && toOk) return row.amount;
  }
  return 0;
}

/* Daily-compounded interest on the unpaid tax, quarter by quarter.
   Conservative: interest the IRS also charges on penalties is NOT included,
   so the true total will be somewhat higher than this estimate. */
function interestOn(principal, due, end, rules) {
  if (principal <= 0 || end <= due) {
    return { amount: 0, usedProjectedRate: false };
  }
  const quarters = rules.interest.quarters;
  const lastKnown = rules.interest.last_known_quarter;
  const lastKnownRate = quarters[lastKnown];
  let balance = principal;
  let usedProjectedRate = false;
  const d = new Date(due.getTime());
  d.setUTCDate(d.getUTCDate() + 1); // interest runs from the day after the due date
  while (d <= end) {
    const qk = quarterKey(d);
    let rate = quarters[qk];
    if (rate === undefined) { rate = lastKnownRate; usedProjectedRate = true; }
    balance *= 1 + rate / 100 / 365;
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return { amount: balance - principal, usedProjectedRate };
}

/* Main estimate.
   year:     tax year (string key into rules.due_dates)
   unpaid:   tax still unpaid as of the due date (0 or negative = refund-shaped)
   filed:    Date the return was filed, or null if still unfiled
   asOf:     Date to compute through (default today) */
function estimate({ year, unpaid, filed = null, asOf = null }, rules) {
  const due = parseISO(rules.due_dates[year]);
  const now = asOf || new Date();
  const end = now;

  if (unpaid <= 0) {
    const deadline = refundDeadline(year, rules);
    return {
      refundShaped: true,
      due,
      refundDeadline: deadline,
      refundDaysLeft: deadline ? daysBetween(end, deadline) : null,
      ftf: 0, ftp: 0, interest: 0, total: 0,
    };
  }

  // Failure to file: accrues until the return is filed (or today, if unfiled).
  const ftfEnd = filed || end;
  const ftfMonths = Math.min(monthsLate(due, ftfEnd), rules.failure_to_file.max_months);
  // Offset rule: 4.5% while FTP also applies (it does — tax is unpaid).
  const ftfRate = rules.failure_to_file.rate_monthly_pct - rules.failure_to_pay.rate_monthly_pct;
  let ftf = unpaid * (ftfRate / 100) * ftfMonths;
  let minApplied = false;
  if (daysBetween(due, ftfEnd) > 60) {
    const floor = Math.min(minPenaltyFloor(due, rules), unpaid);
    if (floor > ftf) { ftf = floor; minApplied = true; }
  }

  // Failure to pay: accrues until paid (we compute through `end`).
  const ftpMonths = monthsLate(due, end);
  const ftpPct = Math.min(ftpMonths * rules.failure_to_pay.rate_monthly_pct,
                          rules.failure_to_pay.cap_pct);
  const ftp = unpaid * (ftpPct / 100);

  const int = interestOn(unpaid, due, end, rules);

  // What filing today saves, if still unfiled and FTF hasn't maxed out.
  let ftfStillGrowing = false;
  if (!filed && ftfMonths < rules.failure_to_file.max_months) ftfStillGrowing = true;

  return {
    refundShaped: false,
    due,
    monthsLate: monthsLate(due, end),
    ftf, ftfMonths, minApplied, ftfStillGrowing,
    ftp, ftpPct,
    interest: int.amount,
    usedProjectedRate: int.usedProjectedRate,
    total: ftf + ftp + int.amount,
  };
}

function refundDeadline(year, rules) {
  const due = parseISO(rules.due_dates[year]);
  const d = new Date(due.getTime());
  d.setUTCFullYear(d.getUTCFullYear() + rules.refund_claim.years);
  return d;
}

/* ---------- formatting helpers ---------- */

function money(n) {
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
}

function moneyExact(n) {
  return n.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

function fmtDate(d) {
  return d.toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
