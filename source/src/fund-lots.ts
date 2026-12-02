import { createHash } from "node:crypto";
import type { Agent } from "./agent.ts";
import { realClock, type Clock } from "./files.ts";
import { IrisError, tagged } from "./iris.ts";
import { toolMeta } from "./remote-tools.ts";
import type { ToolDef } from "./tool-types.ts";

/**
 * The local tool `get_fund_lots`: fetches the user's mutual fund and ETF sale lots for a tax year from Otto (their
 * imported data) and hands them to the server tool `ingest_fund_lots`, which applies the rules and returns the vault
 * changes. This file writes nothing to the vault. It never logs or prints the PAN, amounts or fund names.
 */

export const FUND_LOTS_PATH = "/desktop/otto/v1/fund-lots";
const TAX_YEAR = /^[0-9]{4}-[0-9]{2}$/;

// iris problem "type" -> what the user is told.
const PROBLEMS: Record<string, { message: string; retry: boolean }> = {
  "pan-unavailable": { message: "Your Otto profile has no valid PAN. Add it in the Otto app and try again.", retry: false },
  "pan-invalid": { message: "Your Otto profile has no valid PAN. Add it in the Otto app and try again.", retry: false },
  "rate-limited": { message: "Too many requests to Wealth Beacon just now. Try again later.", retry: true },
  "bad-request": { message: "That tax year is not valid. Use a year such as 2026-27.", retry: false },
  unavailable: { message: "Your fund and ETF data couldn't be fetched from Otto right now. Try again later.", retry: true },
  internal: { message: "Your fund and ETF data couldn't be fetched from Otto right now. Try again later.", retry: true },
};
const UNREACHABLE = PROBLEMS["unavailable"]!;

/** The Indian financial year (April to March) containing `ms`, as "2026-27". Dates are taken in IST. */
export function currentTaxYear(ms: number): string {
  const d = new Date(ms + 5.5 * 3_600_000);
  const start = d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

function problem(res: Response, body: unknown): IrisError {
  const code = (body as { type?: unknown } | null)?.type;
  const known = typeof code === "string" ? PROBLEMS[code] : undefined;
  if (known) return new IrisError(code as string, known.message, known.retry, res.status);
  if (res.status === 400) return new IrisError("bad-request", (PROBLEMS["bad-request"] as { message: string }).message, false, 400);
  if (res.status === 429) return new IrisError("rate-limited", (PROBLEMS["rate-limited"] as { message: string }).message, true, 429);
  return new IrisError("unavailable", UNREACHABLE.message, true, res.status);
}

export function fundLotsTool(agent: Agent, clock: Clock = realClock): ToolDef {
  return {
    ...toolMeta("get_fund_lots"),
    run: (args) => {
      const asked = typeof args["tax_year"] === "string" && args["tax_year"] !== "" ? (args["tax_year"] as string) : null;
      const taxYear = asked ?? currentTaxYear(clock.now());
      if (!TAX_YEAR.test(taxYear)) throw new IrisError("bad-request", (PROBLEMS["bad-request"] as { message: string }).message);
      return agent.withSession(async ({ jwt }) => {
        const res = await agent.iris.authed(`${FUND_LOTS_PATH}?tax_year=${encodeURIComponent(taxYear)}`, jwt, { method: "GET", timeoutMs: 60_000 });
        let raw: Buffer;
        try {
          if (res.status !== 200) throw problem(res, await res.json().catch(() => null));
          raw = Buffer.from(await res.arrayBuffer());
        } catch (e) {
          throw tagged(agent.iris, res, e instanceof IrisError ? e : new IrisError("unavailable", UNREACHABLE.message, true, res.status));
        }
        let payload: unknown;
        try {
          payload = JSON.parse(raw.toString("utf8"));
        } catch {
          payload = null;
        }
        if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
          throw tagged(agent.iris, res, new IrisError("bad-response", "Wealth Beacon sent an unexpected answer."));
        }
        const sha = createHash("sha256").update(raw).digest("hex");
        console.error(`get_fund_lots: status=${res.status} lots=${Array.isArray((payload as { lots?: unknown }).lots) ? (payload as { lots: unknown[] }).lots.length : 0}`);
        return agent.runRemote("ingest_fund_lots", { payload, source_sha256: sha }, [""]);
      });
    },
  };
}
