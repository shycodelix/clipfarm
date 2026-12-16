/* ---------------------------------------------------------------------------
   The ads ledger — what the sponsor slot earned, and what it may buy.

   Free-first, always: `pickLane` tries free lanes, then stops. The paid lanes
   open only when the key-credit balance says they can, and that balance is
   decided by a check against the ledger below — never by the ads themselves.
   Ads report what they earned (impressions, clicks) into this ledger; the
   ledger converts the day's earnings into spendable cents at the sponsor's
   own quoted rates; and `paidUnlock` reads the balance. A slot with no
   sponsor wired earns nothing, yields nothing, and `paidUnlock` stays false —
   the honest default, and the one the brief demands: the real sponsor slot is
   configurable and off until Andrew supplies one.

   Rules the ledger holds, each one a bug that shipped somewhere:
   - Earnings are what the sponsor quoted (cpm/cpc), never invented.
   - Credits roll over unspent days; a day that earned nothing adds nothing.
   - Spend is recorded against the lane that won, so the ledger can say which
     lane the sponsor money bought.
   - No personal data, no tracking: the ledger holds counts and cents only.
   --------------------------------------------------------------------------- */

/** The sponsor slot's configuration. Off by default; Andrew supplies the slot. */
export const SPONSOR_SLOT = Object.freeze({
  enabled: false,
  /** Quoted rates in cents. Zero until a sponsor is wired — an unwired slot
   *  earns nothing, so these are never guessed. */
  cpmCents: 0,
  cpcCents: 0,
  /** The surface label printed beside the line. */
  label: "sponsored",
});

/**
 * One day's earnings converted to spendable cents at the quoted rates:
 * impressions at the cost per mille, clicks at the cost per click. Both rates
 * are the sponsor's numbers, so a slot that earns nothing yields nothing.
 */
export function sponsorCents({ impressions = 0, clicks = 0, cpmCents = 0, cpcCents = 0 } = {}) {
  const perMille = Math.round((Number(impressions) || 0) * (Number(cpmCents) || 0) / 1000);
  const perClick = Math.round((Number(clicks) || 0) * (Number(cpcCents) || 0));
  return Math.max(0, (Number.isFinite(perMille) ? perMille : 0) + (Number.isFinite(perClick) ? perClick : 0));
}

/**
 * The ledger. Pure: callers pass the rows in and read the balance out, so a
 * Telegram worker, a Desktop OS terminal and a test all read the same money.
 *
 * A row is `{ day, impressions, clicks, spendCents, lane }` — counts and
 * cents only, no personal data. `balance` sums earnings at the slot's rates
 * minus recorded spend, floored at zero: the ledger can never claim money
 * that was not earned.
 */
export function createAdsLedger({ slot = SPONSOR_SLOT, rows = [] } = {}) {
  const ledger = (Array.isArray(rows) ? rows : []).map((row) => ({
    day: String(row?.day || ""),
    impressions: Math.max(0, Math.round(Number(row?.impressions) || 0)),
    clicks: Math.max(0, Math.round(Number(row?.clicks) || 0)),
    spendCents: Math.max(0, Math.round(Number(row?.spendCents) || 0)),
    lane: String(row?.lane || ""),
  }));

  const earnings = (row) => sponsorCents({ ...row, cpmCents: slot.cpmCents, cpcCents: slot.cpcCents });

  return {
    rows: ledger,
    /** Spendable cents: everything earned, minus everything spent. */
    balance() {
      const earned = ledger.reduce((sum, row) => sum + earnings(row), 0);
      const spent = ledger.reduce((sum, row) => sum + row.spendCents, 0);
      return Math.max(0, earned - spent);
    },
    /** Total earned, before spend — what the ads report. */
    earned() {
      return ledger.reduce((sum, row) => sum + earnings(row), 0);
    },
    /** Record one day's sponsor report. Returns the new row. */
    report({ day, impressions = 0, clicks = 0 } = {}) {
      const row = {
        day: String(day || ""),
        impressions: Math.max(0, Math.round(Number(impressions) || 0)),
        clicks: Math.max(0, Math.round(Number(clicks) || 0)),
        spendCents: 0,
        lane: "",
      };
      ledger.push(row);
      return row;
    },
    /**
     * Charge a paid lane's cost against the balance. Refusal is a return
     * value, not a throw: `{ ok: false, reason }` when the balance cannot
     * cover it, so the router can fall back to a free lane and say why.
     */
    charge(lane, cents, { day = "" } = {}) {
      const cost = Math.max(0, Math.round(Number(cents) || 0));
      if (cost > this.balance()) {
        return { ok: false, reason: `balance ${this.balance()}c cannot cover ${cost}c for ${lane}`, balance: this.balance() };
      }
      const row = ledger.find((entry) => entry.day === String(day || "")) || this.report({ day });
      row.spendCents += cost;
      row.lane = String(lane || row.lane);
      return { ok: true, balance: this.balance(), charged: cost };
    },
  };
}

/**
 * May a paid lane be bought? The key-credit balance decides — a positive
 * balance after earnings and spend. The ads themselves never enable spend:
 * they only feed the ledger the balance reads.
 */
export function paidUnlock(ledger) {
  const balance = ledger && typeof ledger.balance === "function" ? ledger.balance() : 0;
  return { allowed: balance > 0, balance };
}

/** The one display line for a balance: cents, or the honest free tier. */
export function balanceLine(ledger) {
  const balance = ledger && typeof ledger.balance === "function" ? ledger.balance() : 0;
  return balance > 0 ? `$${(balance / 100).toFixed(2)} left` : "Free $0 tier";
}
