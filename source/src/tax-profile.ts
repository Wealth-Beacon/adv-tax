import { z } from "zod";
import type { Agent } from "./agent.ts";
import { currentTaxYear } from "./fund-lots.ts";
import { realClock, type Clock } from "./files.ts";
import { IrisError, tagged } from "./iris.ts";
import { own } from "./own.ts";

const taxYear = z.string().regex(/^\d{4}-\d{2}$/).refine(
  (year) => (Number(year.slice(0, 4)) + 1) % 100 === Number(year.slice(5)),
);
const unavailable = { profileAvailable: false };
const profile = z.object({
  taxYear: z.string(), ageAtYearEnd: z.number().int().optional(), ageToday: z.number().int().optional(),
  annualizedCashflowIncomeRupees: z.number().nonnegative().optional(), incomeSource: z.enum(["confirmed", "inferred"]).optional(),
  incomeAsOf: z.string().optional(),
});

export function taxProfileTool(agent: Agent, clock: Clock = realClock) {
  return own("get_otto_tax_profile", "Read age and income from Otto for the taxpayer set up in this vault.", {
    tax_year: taxYear.optional(),
  }, ({ tax_year }) => agent.withSession(async ({ jwt }) => {
    const hash = await agent.vault.soleTaxpayerHash();
    if (!hash) return unavailable;
    const year = tax_year ?? currentTaxYear(clock.now());
    const res = await agent.iris.authed(`/desktop/otto/v1/tax-profile?tax_year=${year}`, jwt, {
      method: "GET", timeoutMs: 15_000, headers: { "WB-Taxpayer-Hash": hash },
    });
    if (res.status === 400) throw tagged(agent.iris, res, new IrisError("bad-request", "Use consecutive years such as 2026-27."));
    if (!res.ok) throw tagged(agent.iris, res, new IrisError("unavailable", "Otto's tax profile is unavailable. Ask only for missing facts.", res.status >= 500, res.status));
    const body = await res.json().catch(() => null);
    if (body?.profileAvailable === false) return unavailable;
    const parsed = profile.safeParse(body);
    if (!parsed.success || parsed.data.taxYear !== year) throw tagged(agent.iris, res, new IrisError("bad-response", "Otto returned an unexpected tax profile."));
    return parsed.data;
  }));
}
