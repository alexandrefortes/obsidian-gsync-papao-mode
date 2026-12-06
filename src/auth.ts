import { requestUrl } from "obsidian";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const SCOPE = "https://www.googleapis.com/auth/drive.file";
export const PROTOCOL_ACTION = "gsync-papao-auth";
const PENDING_TTL_MS = 15 * 60 * 1000;

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

/** Saved between opening the browser and Google sending the user back. */
export interface PendingAuth {
  clientId: string;
  verifier: string;
  state: string;
  redirectUri: string;
  createdAt: number;
}

interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
}

export function validRedirect(value: string): boolean {
  try {
    const uri = new URL(value);
    return uri.protocol === "https:" && !uri.username && !uri.password && !uri.search && !uri.hash;
  } catch {
    return false;
  }
}

function readToken(token: TokenResponse, requireScope: boolean) {
  if ((requireScope || token.scope !== undefined) && token.scope?.trim() !== SCOPE) {
    throw new Error("Google did not grant only drive.file. Revoke the old grant and use a dedicated OAuth project.");
  }
  if (typeof token.access_token !== "string" || !token.access_token || !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
    throw new Error("Google returned an invalid access token response.");
  }
  return {
    accessToken: token.access_token,
    expiresAt: Date.now() + (token.expires_in - 60) * 1000,
  };
}

function base64url(bytes: Uint8Array): string {
  let s = "";
  bytes.forEach((b) => (s += String.fromCharCode(b)));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function formBody(o: Record<string, string>): string {
  return Object.entries(o)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

export interface PreparedSignIn {
  url: string;
  pending: PendingAuth;
}

/**
 * Builds the Google consent URL ahead of time. Mobile browsers only allow
 * opening a new page synchronously inside a tap, so the async crypto work
 * must be finished before the user taps "Sign in with Google".
 */
export async function prepareSignIn(clientId: string, redirectUri: string): Promise<PreparedSignIn> {
  if (!validRedirect(redirectUri)) throw new Error("Set your HTTPS callback URL first.");
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = base64url(new Uint8Array(digest));
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPE,
    code_challenge: challenge,
    code_challenge_method: "S256",
    access_type: "offline",
    include_granted_scopes: "false",
    prompt: "consent",
    state,
  });
  return {
    url: `${AUTH_URL}?${params.toString()}`,
    pending: { clientId, verifier, state, redirectUri, createdAt: Date.now() },
  };
}

export function isPendingValid(p: PendingAuth | null | undefined): p is PendingAuth {
  const age = p ? Date.now() - p.createdAt : NaN;
  return age >= 0 && age < PENDING_TTL_MS;
}

export async function exchangeCode(
  clientId: string,
  clientSecret: string,
  code: string,
  pending: PendingAuth
): Promise<TokenSet> {
  const r = await requestUrl({
    url: TOKEN_URL,
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: formBody({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      code_verifier: pending.verifier,
      grant_type: "authorization_code",
      redirect_uri: pending.redirectUri,
    }),
    throw: false,
  });
  if (r.status !== 200) throw new Error(`Google token exchange failed (${r.status}). Check your OAuth settings and try again.`);
  const j = r.json as TokenResponse;
  const token = readToken(j, true);
  if (typeof j.refresh_token !== "string" || !j.refresh_token) {
    throw new Error("Google did not return a refresh token. Remove the app at myaccount.google.com/permissions and sign in again.");
  }
  return {
    ...token,
    refreshToken: j.refresh_token,
  };
}

export async function refreshAccessToken(
  clientId: string,
  clientSecret: string,
  refreshToken: string
): Promise<{ accessToken: string; expiresAt: number }> {
  const r = await requestUrl({
    url: TOKEN_URL,
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: formBody({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
    throw: false,
  });
  if (r.status !== 200) {
    if (r.text.includes("invalid_grant")) {
      throw new Error(
        "Google rejected the saved sign-in (invalid_grant). Sign in again. If this happens every ~7 days, publish your OAuth app to 'In production' in Google Cloud."
      );
    }
    if (r.text.includes("invalid_client") || r.text.includes("unauthorized_client")) {
      throw new Error("Google rejected the client ID/secret. If you switched OAuth clients, sign in again with the new one.");
    }
    throw new Error(`Google token refresh failed (${r.status}).`);
  }
  const j = r.json as TokenResponse;
  // Google can omit scope on refresh. The stored grant was scope-checked at exchange.
  return readToken(j, false);
}
