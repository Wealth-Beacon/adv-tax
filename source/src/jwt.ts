/** The customer id in a desktop token. Only reads the payload (iris verifies the signature); used to tie the vault to an account. */
export function customerIdOf(jwt: string): string | null {
  const payload = jwt.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { customerId?: unknown };
    return typeof claims.customerId === "string" && claims.customerId ? claims.customerId : null;
  } catch {
    return null;
  }
}
