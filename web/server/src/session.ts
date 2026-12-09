/**
 * Signed cookie values: `base64url(JSON payload).base64url(HMAC-SHA256)`. The payload carries its
 * own expiry (`exp`, epoch seconds), so a copied cookie stops working when it runs out regardless
 * of the browser's Max-Age. Used for the session cookie and for the short-lived login transaction
 * cookie (PKCE verifier, state, nonce); see auth.ts.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export interface Signed {
  exp: number;
}

export class CookieSigner {
  private readonly key: Buffer;

  constructor(secret: string, purpose: string) {
    // One secret, separate keys per cookie kind: a login-transaction value never verifies as a session.
    this.key = createHmac("sha256", secret).update(`meeting-notetaker:${purpose}`).digest();
  }

  private mac(body: string): string {
    return createHmac("sha256", this.key).update(body).digest("base64url");
  }

  sign<T extends Signed>(payload: T): string {
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${body}.${this.mac(body)}`;
  }

  /** The payload, or null when the value is missing, tampered with or expired. */
  verify<T extends Signed>(value: string | undefined): T | null {
    if (!value) return null;
    const dot = value.lastIndexOf(".");
    if (dot <= 0) return null;
    const body = value.slice(0, dot);
    const given = Buffer.from(value.slice(dot + 1));
    const want = Buffer.from(this.mac(body));
    if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
    try {
      const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
      if (typeof payload.exp !== "number" || payload.exp * 1000 <= Date.now()) return null;
      return payload;
    } catch {
      return null;
    }
  }
}
