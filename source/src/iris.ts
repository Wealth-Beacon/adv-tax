import { CLIENT_ID } from "./config.ts";
import { newRequestId, RequestLog } from "./request-log.ts";

/** A refusal or failure from iris, with a message the user can read. `code` is the problem+json type. */
export class IrisError extends Error {
  readonly code: string;
  readonly retry: boolean;
  readonly status: number;
  /** The WB-Request-Id of the request that failed, when iris answered it. Shown to the user as a support reference. */
  requestId: string | undefined;
  /** The parse route's marker on a `wrong-report`: no parser recognised the file (a broker with no parser), so the
   * model may read it. Absent on a known broker's deliberate refusal, which stays final. */
  modelRead = false;

  constructor(code: string, message: string, retry: boolean = false, status: number = 0, requestId?: string) {
    super(message);
    this.code = code;
    this.retry = retry;
    this.status = status;
    this.requestId = requestId;
  }
}

/** Failures on our side, where the user is given the request id to quote to support. */
const REFERENCED = new Set(["unavailable", "bad-response", "unknown-tool", "client-outdated", "client-blocked"]);

/** What the user is told for an IrisError: its message, and the request id when the failure is ours. */
export function irisErrorText(e: IrisError): string {
  return e.requestId && REFERENCED.has(e.code) ? `${e.message} (Reference: ${e.requestId})` : e.message;
}

/** Tags an IrisError thrown while handling `res` with its request id, and rethrows anything. */
export function tagged(iris: Iris, res: Response, e: unknown): unknown {
  if (e instanceof IrisError && !e.requestId) e.requestId = iris.requestId(res);
  return e;
}

/** The token is dead: signed out, revoked or expired. The user signs in again. */
export class SignedOut extends IrisError {
  constructor() {
    super("signed-out", "Your Wealth Beacon sign-in has ended. Sign in again.", false, 401);
  }
}

const MESSAGES: Record<string, [string, boolean]> = {
  "otp-verification-failed": ["That code is not right. Check it and try again.", true],
  "otp-expired": ["That code has expired. Ask for a new one.", true],
  "otp-login-not-allowed": ["This number can't sign in to Wealth Beacon. Contact support.", false],
  "not-an-otto-customer": [
    "This number is not an Otto account yet. Download Otto Money and sign up, then sign in here again.",
    false,
  ],
};

// 403 problem types that are about the request, not the token.
const KNOWN_PROBLEM_TYPES: Record<string, true> = { "client-blocked": true, "wrong-report": true };

export interface Verified {
  jwt: string;
  expiresAt: string;
  customerStatus: string;
  onboardingStatus: string;
}

export class Iris {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  /** Every request this process sent: the last few in memory for diagnostics, and a file when main.ts gives one. */
  readonly log: RequestLog;
  private readonly ids = new WeakMap<Response, string>();

  constructor(baseUrl: string, fetchFn: typeof fetch = fetch, timeoutMs = 10_000, log: RequestLog = new RequestLog()) {
    this.baseUrl = baseUrl;
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
    this.log = log;
  }

  /** The WB-Request-Id sent for the request that `res` answers. */
  requestId(res: Response): string | undefined {
    return this.ids.get(res);
  }

  async sendOtp(phone: string): Promise<void> {
    await this.post("/desktop/auth/send-otp", { phone_number: phone });
  }

  async verifyOtp(phone: string, otp: string, deviceName: string): Promise<Verified> {
    const data = await this.post("/desktop/auth/verify-otp", { phone_number: phone, otp, device_name: deviceName });
    const jwt = data["jwt"];
    const expires = typeof data["expires_at"] === "string" ? Date.parse(data["expires_at"]) : NaN;
    if (typeof jwt !== "string" || !jwt || Number.isNaN(expires)) {
      throw new IrisError("bad-response", "Wealth Beacon sent an unexpected answer. Try again later.");
    }
    return {
      jwt,
      expiresAt: new Date(expires).toISOString(),
      customerStatus: String(data["customer_status"] ?? ""),
      onboardingStatus: String(data["onboarding_status"] ?? ""),
    };
  }

  /** True when iris confirmed or the token was already dead. */
  async signOut(jwt: string): Promise<boolean> {
    try {
      const res = await this.send("/desktop/signout", {
        method: "POST",
        headers: this.headers(jwt),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return [200, 204, 401, 403].includes(res.status);
    } catch {
      return false;
    }
  }

  /** An authenticated request to a /desktop/* route (a POST unless `method` says otherwise). Returns the raw response. */
  async authed(
    path: string,
    jwt: string,
    init: { method?: "GET" | "POST"; body?: BodyInit; headers?: Record<string, string>; timeoutMs?: number } = {},
  ) {
    let res: Response;
    try {
      res = await this.send(path, {
        method: init.method ?? "POST",
        body: init.body ?? null,
        headers: { ...this.headers(jwt), ...init.headers },
        signal: AbortSignal.timeout(init.timeoutMs ?? this.timeoutMs),
      });
    } catch {
      throw new IrisError("unreachable", "Couldn't reach Wealth Beacon. Check your connection and try again.", true);
    }
    if (res.status === 401) throw new SignedOut();
    // iris's gate answers 403 {"detail": "Forbidden"} for an expired, revoked or wrong-type token. Only an iris JSON
    // answer counts: a proxy or captive portal 403 (HTML) may be transient and must not end the sign-in.
    if (res.status === 403 && (res.headers.get("Content-Type") ?? "").includes("json")) {
      const body: unknown = await res.clone().json().catch(() => null);
      const type = (body as { type?: unknown } | null)?.type;
      if (typeof body === "object" && body !== null && !(typeof type === "string" && type in KNOWN_PROBLEM_TYPES)) {
        throw new SignedOut();
      }
    }
    return res;
  }

  /** Sends one request with a fresh WB-Request-Id, and records it (status 0 when iris could not be reached). */
  private async send(path: string, init: RequestInit): Promise<Response> {
    const requestId = newRequestId();
    const started = Date.now();
    const record = (status: number) =>
      this.log.record({
        at: new Date(started).toISOString(),
        method: init.method ?? "GET",
        path: path.split("?")[0] as string,
        requestId,
        status,
        ms: Date.now() - started,
      });
    let res: Response;
    try {
      res = await this.fetchFn(this.baseUrl + path, { ...init, headers: { ...(init.headers as Record<string, string>), "WB-Request-Id": requestId } });
    } catch (e) {
      record(0);
      throw e;
    }
    record(res.status);
    this.ids.set(res, requestId);
    return res;
  }

  private headers(jwt?: string): Record<string, string> {
    const h: Record<string, string> = { "WB-Client": CLIENT_ID };
    if (jwt) h["Authorization"] = `Bearer ${jwt}`;
    return h;
  }

  private async post(path: string, body: Record<string, string>): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.send(path, {
        method: "POST",
        headers: { ...this.headers(), "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new IrisError("unreachable", "Couldn't reach Wealth Beacon. Check your connection and try again.", true);
    }
    if (res.status >= 500) {
      throw new IrisError("unavailable", "Wealth Beacon is having trouble right now. Try again in a few minutes.", true, res.status, this.requestId(res));
    }
    if (res.status >= 400) {
      const code = await problemType(res);
      const [message, retry] = MESSAGES[code] ?? generic(res.status);
      throw new IrisError(code || `http-${res.status}`, message, retry, res.status);
    }
    const data: unknown = await res.json().catch(() => null);
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      throw new IrisError("bad-response", "Wealth Beacon sent an unexpected answer. Try again later.", false, 0, this.requestId(res));
    }
    return data as Record<string, unknown>;
  }
}

function generic(status: number): [string, boolean] {
  if (status === 429) return ["Too many tries. Wait a few minutes and try again.", true];
  if (status === 401 || status === 403) {
    return ["Wealth Beacon didn't allow this sign-in. If your account is suspended, contact support.", false];
  }
  return ["Wealth Beacon couldn't use that number. Check it and try again.", true];
}

async function problemType(res: Response): Promise<string> {
  const data: unknown = await res.json().catch(() => null);
  const t = (data as { type?: unknown } | null)?.type;
  return typeof t === "string" ? t : "";
}
