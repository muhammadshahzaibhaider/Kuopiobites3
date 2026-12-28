import type { Request, Response } from "express";
import { cookieValue, ensureCustomerRow, issueCustomerSession } from "./auth";
import { CFG } from "./config";
import { googlePkceClient } from "./supabase";

export const googleSignInPath = "/api/auth/google";
export const googleCallbackPath = `${googleSignInPath}/callback`;

const verifierCookie = CFG.cookieSecure ? "__Host-kb_google_pkce" : "kb_google_pkce";
const verifierOptions = { httpOnly: true, secure: CFG.cookieSecure, sameSite: "lax", path: "/" } as const;
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;

function redirectToSignIn(res: Response, status: "failed" | "cancelled") {
  // A redirect without a fragment would inherit a provider's error fragment.
  res.redirect(303, `/account?google=${status}#`);
}

export async function startGoogleSignIn(_req: Request, res: Response) {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  try {
    const { auth, getVerifier } = googlePkceClient();
    const { data, error } = await auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: `${CFG.publicWebUrl}${googleCallbackPath}` },
    });
    const verifier = getVerifier();
    if (!error && data.url && verifier && verifierPattern.test(verifier)) {
      res.cookie(verifierCookie, verifier, { ...verifierOptions, maxAge: 15 * 60 * 1000 });
      res.redirect(data.url);
      return;
    }
  } catch {
    // Provider and configuration errors share the storefront's retry message.
  }
  redirectToSignIn(res, "failed");
}

export async function finishGoogleSignIn(req: Request, res: Response) {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  const verifier = cookieValue(req, verifierCookie);
  res.clearCookie(verifierCookie, verifierOptions);

  const { code, error: providerError } = req.query;
  if (providerError === "access_denied") return redirectToSignIn(res, "cancelled");
  if (providerError || req.query.error_code || typeof code !== "string" || !code || code.length > 2048 ||
      !verifier || !verifierPattern.test(verifier)) return redirectToSignIn(res, "failed");

  try {
    const { auth } = googlePkceClient(verifier);
    const { data, error } = await auth.exchangeCodeForSession(code);
    if (!error && data.session && data.user?.email_confirmed_at && await ensureCustomerRow(data.user)) {
      issueCustomerSession(res, data.session.access_token, data.session.refresh_token);
      res.redirect(303, "/account");
      return;
    }
  } catch {
    // A failed exchange returns the customer to the sign-in form to retry.
  }
  redirectToSignIn(res, "failed");
}
