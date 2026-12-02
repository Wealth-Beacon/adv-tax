/**
 * The browser click policy, applied on this Mac. A port of the Wealth Beacon server's policy, reading the recipes and
 * the constants from the bundle the server sends, so changing a recipe, the deny list or the dismiss labels is a server
 * deploy. A golden file generated from the server's policy holds the bundle and thousands of decisions that this file
 * must reproduce exactly, reasons included.
 */

export interface Decision {
  allowed: boolean;
  reason: string;
}

interface Report {
  row?: string | null;
}
export interface BrokerRecipe {
  broker: string;
  display: string;
  domains: string[];
  allowedUrls: string[];
  panel: {
    yearDropdown: string;
    yearLabelMatch: string;
    downloadButton: string;
    controls?: { label: string; value: string; options?: string[] }[];
    downloadMenu?: string[];
    applyButton?: string | null;
    submitLabel?: string | null;
  };
  reports: Report[];
}
interface PortalStep {
  kind: "open" | "click" | "select" | "consent" | "user" | "type";
  url?: string | null;
  fragment?: string | null;
  label?: string | null;
  alsoLabels?: string[];
  roles?: string[];
  value?: string | null;
}
export interface PortalRecipe {
  site: string;
  display: string;
  domains: string[];
  documents: { id: string; steps: PortalStep[] }[];
}
export interface PolicyBundle {
  version: string;
  format: number;
  policy: {
    deniedWords: string[];
    allowedRoles: string[];
    /** Roles of an icon: only a dismiss label (Close, x, Okay) may be clicked as one. Absent in an older bundle. */
    iconRoles?: string[];
    /** Known icon ligature words ('expand_more') a portal step ignores in a label. Absent in an older bundle. */
    iconWords?: string[];
    dismiss: string;
    sessionPath: string;
    sessionSensitive: string;
    sessionLogin: string;
    portal: { fragmentPrefix: string; sessionRoute: string; pastTheChallan: string; breakup: string; tokens: Record<string, string> };
  };
  recipes: Record<string, BrokerRecipe>;
  portals: Record<string, PortalRecipe>;
}

/** The bundle format this build reads. A bundle with another format is refused rather than guessed at. */
export const SUPPORTED_BUNDLE_FORMAT = 1;

const deny = (reason: string): Decision => ({ allowed: false, reason });
const BAD_ADDRESS = "Only plain https addresses are allowed.";

/** Python's `str.casefold().strip()` for the labels that matter here. */
const fold = (text: string): string => text.trim().toLowerCase();
const stripTrailingSlashes = (text: string): string => text.replace(/\/+$/, "");

interface Parts {
  scheme: string;
  netloc: string;
  path: string;
  query: string;
  fragment: string;
}

/** Splits an address the way Python's `urlsplit` does (the path stays as written; nothing is normalised). */
function urlsplit(raw: string): Parts {
  let rest = raw.replace(/^[\u0000- ]+/, "").replace(/[\t\r\n]/g, "");
  let scheme = "";
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(rest);
  if (m) {
    scheme = (m[1] as string).toLowerCase();
    rest = rest.slice(m[0].length);
  }
  let netloc = "";
  if (rest.startsWith("//")) {
    const after = rest.slice(2);
    const end = after.search(/[/?#]/);
    netloc = end < 0 ? after : after.slice(0, end);
    rest = end < 0 ? "" : after.slice(end);
  }
  let fragment = "";
  const hash = rest.indexOf("#");
  if (hash >= 0) {
    fragment = rest.slice(hash + 1);
    rest = rest.slice(0, hash);
  }
  let query = "";
  const q = rest.indexOf("?");
  if (q >= 0) {
    query = rest.slice(q + 1);
    rest = rest.slice(0, q);
  }
  return { scheme, netloc, path: rest, query, fragment };
}

interface Host {
  name: string;
  hasUserinfo: boolean;
  /** null: none given. NaN: not a number. */
  port: number | null;
}

function hostOf(netloc: string): Host {
  const at = netloc.lastIndexOf("@");
  const info = netloc.slice(at + 1);
  let name = info;
  let portText: string | null = null;
  if (info.startsWith("[")) {
    const close = info.indexOf("]");
    name = close < 0 ? info : info.slice(1, close);
    const after = close < 0 ? "" : info.slice(close + 1);
    if (after.startsWith(":")) portText = after.slice(1);
  } else {
    const colon = info.indexOf(":");
    if (colon >= 0) {
      name = info.slice(0, colon);
      portText = info.slice(colon + 1);
    }
  }
  let port: number | null = null;
  if (portText) port = /^\d+$/.test(portText) && Number(portText) <= 65535 ? Number(portText) : Number.NaN;
  return { name: name.toLowerCase(), hasUserinfo: at >= 0, port };
}

/** `https://host/path` with the host lower-cased and trailing slashes gone: how addresses are compared. */
const page = (host: string, path: string): string => stripTrailingSlashes(`https://${host.toLowerCase()}${path}`);

function allowedPages(domainsUrls: string[]): Set<string> {
  return new Set(
    domainsUrls.map((address) => {
      const p = urlsplit(address);
      return page(hostOf(p.netloc).name, p.path);
    }),
  );
}

const search = (source: string, text: string): boolean => new RegExp(source, "i").test(text);

function fullMatch(source: string, text: string): boolean {
  try {
    return new RegExp(`^(?:${source})$`, "i").test(text);
  } catch {
    return false;
  }
}

export class Policy {
  private readonly denied: RegExp;
  private readonly roles: Set<string>;
  readonly bundle: PolicyBundle;

  constructor(bundle: PolicyBundle) {
    this.bundle = bundle;
    if (bundle.format !== SUPPORTED_BUNDLE_FORMAT) throw new Error("Unsupported policy bundle.");
    // Python's \b is Unicode-aware; the same word boundary here keeps "piné" from matching "pin".
    const words = bundle.policy.deniedWords.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    this.denied = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${words})s?(?![\\p{L}\\p{N}_])`, "iu");
    this.roles = new Set(bundle.policy.allowedRoles);
  }

  /** Why `url` is never acceptable (scheme, port, domain, session pages), or null. */
  private addressProblem(url: string, domains: string[], where: string): string | null {
    // A backslash, space or control character is read differently here and by a browser, so such an address could
    // pass the domain check and open somewhere else.
    for (const ch of url) if (ch <= " " || ch === "\u007f" || ch === "\\") return BAD_ADDRESS;
    const parts = urlsplit(url);
    const host = hostOf(parts.netloc);
    if (parts.scheme !== "https" || host.hasUserinfo) return BAD_ADDRESS;
    if (host.port !== null && host.port !== 443) return "A non-standard port is not allowed.";
    if (!domains.some((d) => host.name === d || host.name.endsWith(`.${d}`))) {
      return `That page is not on ${where}'s allowed domains.`;
    }
    const p = this.bundle.policy;
    if (search(p.sessionSensitive, parts.path)) {
      return "That session page is off limits. The user must handle OTP and password themselves.";
    }
    if (search(p.sessionPath, parts.path)) return "Login, logout and session pages are off limits. Ask the user to do that part.";
    return null;
  }

  private labelProblem(label: string | null | undefined, role: string | null | undefined): string | null {
    if (!label || !label.trim()) return "A click needs the element's label.";
    if (this.denied.test(label)) return "That label is on the deny list (orders, payments, account, login and similar).";
    if (!this.roles.has((role || "generic").toLowerCase())) {
      return "Only navigation, list and button elements may be clicked, not form inputs.";
    }
    return null;
  }

  private labelIsInRecipe(recipe: BrokerRecipe, label: string): boolean {
    const exact = new Set(
      [
        ...recipe.reports.flatMap((r) => (r.row ? [r.row] : [])),
        recipe.panel.yearDropdown,
        recipe.panel.downloadButton,
        ...(recipe.panel.controls ?? []).flatMap((c) => [c.label, ...(c.options ?? [])]),
        ...(recipe.panel.downloadMenu ?? []),
        ...(recipe.panel.applyButton ? [recipe.panel.applyButton] : []),
        ...(recipe.panel.submitLabel ? [recipe.panel.submitLabel] : []),
      ].map(fold),
    );
    if (exact.has(fold(label))) return true;
    // Dropdown entries: the year regex with the years left open, so any "Apr 20xx - Mar 20xx" may be clicked.
    const pattern = recipe.panel.yearLabelMatch.split("{startYear}").join("\\d{4}").split("{endYear}").join("\\d{4}").split("{endYY}").join("\\d{2}");
    return fullMatch(pattern, label.trim());
  }

  /** `open`: the agent wants to navigate to `url`. `click`: it wants to click `label` on the page at `url`. */
  checkClick(recipe: BrokerRecipe, a: { action: "open" | "click"; url: string; label?: string | null; role?: string | null }): Decision {
    const problem = this.addressProblem(a.url, recipe.domains, recipe.display);
    if (problem) return deny(problem);
    const parts = urlsplit(a.url);
    const here = page(hostOf(parts.netloc).name, parts.path);
    const pages = allowedPages(recipe.allowedUrls);
    if (a.action === "open") {
      if (parts.query || parts.fragment) return deny("Addresses with a query string or fragment are not allowed.");
      if (!pages.has(here)) return deny("That address is not on the recipe's list of allowed pages.");
      return { allowed: true, reason: "On the recipe's list of allowed pages." };
    }
    if (!pages.has(here)) return deny("Clicks are only allowed on the recipe's list of allowed pages.");
    // The year dropdown is often a read-only text box in the page's accessibility tree, so the role check does not
    // apply to it: the label allow-list below already limits the click to that one control.
    const isYearDropdown = fold(a.label ?? "") === fold(recipe.panel.yearDropdown);
    const isDismiss = fullMatch(this.bundle.policy.dismiss, (a.label ?? "").trim());
    // A pop-up's close x is an icon (an img or svg): its role is not a form input, so it may be clicked as a button.
    const iconClose = isDismiss && (this.bundle.policy.iconRoles ?? []).includes((a.role ?? "").toLowerCase());
    const labelIssue = this.labelProblem(a.label, isYearDropdown ? "combobox" : iconClose ? "button" : a.role);
    if (labelIssue) return deny(labelIssue);
    if (isDismiss) {
      return { allowed: true, reason: "Closing a pop-up or banner, on an allowed page." };
    }
    if (!this.labelIsInRecipe(recipe, a.label ?? "")) {
      return deny("That element is not one the recipe clicks (report row, year dropdown or entry, Download).");
    }
    return { allowed: true, reason: "A control the recipe names, on an allowed page." };
  }

  /** Letters and digits only, lower case, so 'View Form 26AS, Income Tax Act 1961' equals the menu's '(...)' spelling. */
  private plain(text: string): string {
    return text.toLowerCase().replace(/[^0-9a-z]+/g, "");
  }

  /** The recipe's label, or another name the page gives the same control (an icon's alt text, a dropdown's current entry). */
  private labelMatches(step: PortalStep, rawLabel: string, stripIcons: boolean): boolean {
    const label = stripIcons ? this.withoutIconNames(rawLabel) : rawLabel;
    const plainLabel = this.plain(label);
    if (this.plain(step.label ?? "") === plainLabel) return true;
    return (step.alsoLabels ?? []).some((other) => this.valueMatches(other, label) || this.plain(other) === plainLabel);
  }

  /** Known Material icon ligatures ('expand_more') are part of a menu item's accessible name ("expand_more e-File").
   *  Only the words the bundle lists are dropped; any other word stays and must match. */
  private withoutIconNames(text: string): string {
    const words = this.bundle.policy.iconWords ?? [];
    if (words.length === 0) return text;
    const list = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    return text.replace(new RegExp(`(?<![\\w-])(?:${list})(?![\\w-])`, "g"), " ");
  }

  private pageMatches(step: PortalStep, url: string): boolean {
    const wanted = urlsplit(step.url ?? "");
    const actual = urlsplit(url);
    if (hostOf(wanted.netloc).name !== hostOf(actual.netloc).name) return false;
    if (stripTrailingSlashes(wanted.path) !== stripTrailingSlashes(actual.path)) return false;
    if (step.fragment == null) return !actual.fragment;
    const route = actual.fragment;
    return route === step.fragment || route.startsWith(`${stripTrailingSlashes(step.fragment)}/`);
  }

  private valueMatches(template: string, value: string): boolean {
    let pattern = "";
    let rest = template;
    const tokens = this.bundle.policy.portal.tokens;
    while (rest.length > 0) {
      const hit = Object.keys(tokens).find((t) => rest.startsWith(t));
      if (hit) {
        pattern += tokens[hit];
        rest = rest.slice(hit.length);
      } else {
        pattern += (rest[0] as string).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        rest = rest.slice(1);
      }
    }
    return fullMatch(pattern, value.trim());
  }

  private epayHardStop(action: string, fragment: string, label: string | null | undefined): string | null {
    const portal = this.bundle.policy.portal;
    if (action === "click" && fragment.includes(portal.breakup) && this.plain(label ?? "") === "continue") {
      return "Stop on the Tax Break Up page. Do not continue to payment mode or a bank.";
    }
    if (action === "click" && label && search(portal.pastTheChallan, label)) {
      return "That control is past the challan. Stop and let the user pay.";
    }
    return null;
  }

  /** Allowed only if the recipe has this very step for this document. A refusal covers that attempt only. */
  checkPortalStep(
    recipe: PortalRecipe,
    documentId: string,
    a: { action: "open" | "click" | "select" | "consent" | "type"; url: string; label?: string | null; role?: string | null; value?: string | null },
  ): Decision {
    const document = recipe.documents.find((d) => d.id === documentId);
    if (!document) return deny(`The ${recipe.site} recipe has no document '${documentId}'.`);
    const problem = this.addressProblem(a.url, recipe.domains, recipe.display);
    if (problem) return deny(problem);
    const parts = urlsplit(a.url);
    if (parts.query) return deny("Addresses with a query string are not allowed.");
    const portal = this.bundle.policy.portal;
    if (parts.fragment && (!fullMatch(portal.fragmentPrefix.replace(/^\^|\$$/g, ""), parts.fragment) || search(portal.sessionRoute, parts.fragment))) {
      return deny("That page route is not allowed (login and session pages are the user's to handle).");
    }
    if (document.id === "epay") {
      // The allow-list is the guard. The global deny list would also block "Type of Payment", which this fill selects.
      const stopped = this.epayHardStop(a.action, parts.fragment, a.label);
      if (stopped) return deny(stopped);
    } else if (a.action !== "open" && a.action !== "consent") {
      // The role is judged per step below: a step may name an extra role (an icon is an img).
      const labelIssue = this.labelProblem(a.label, "generic");
      if (labelIssue) return deny(labelIssue);
    }
    let roleIssue: string | null = null;
    for (const step of document.steps) {
      if (step.kind !== a.action || !this.pageMatches(step, a.url)) continue;
      if (a.action !== "open" && !this.labelMatches(step, a.label ?? "", document.id !== "epay")) continue;
      if (a.action === "select" && !this.valueMatches(step.value ?? "", a.value ?? "")) continue;
      if (document.id !== "epay" && a.action !== "open" && a.action !== "consent") {
        const role = (a.role || "generic").toLowerCase();
        const issue = (step.roles ?? []).includes(role) ? null : this.labelProblem(a.label, a.role);
        if (issue) {
          roleIssue = issue;
          continue;
        }
      }
      return { allowed: true, reason: "A step the recipe lists, on the page it names." };
    }
    if (roleIssue) return deny(roleIssue);
    return deny(
      "That is not a step of this recipe on this page. Try the control under the name the page shows it or the " +
        "recipe's label, and check that again; after five refused attempts at this step, ask the user to do it by hand.",
    );
  }
}
