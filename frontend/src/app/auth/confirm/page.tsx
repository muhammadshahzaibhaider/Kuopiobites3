"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { apiConfirmEmail, apiSession } from "@/lib/api";
import { notifyCustomerChange } from "@/lib/http";

const messages = {
  loading: ["Please wait…", "Checking your details."],
  signingIn: ["Signing you in…", "Please wait a moment."],
  confirmed: ["Email confirmed", "You can now sign in with your email and password."],
  invalid: ["Confirmation link invalid", "The link may have expired or already been used. Request a new one from the sign-in page."],
  cancelled: ["Sign-in cancelled", "You can try Google again or choose another sign-in method."],
  failed: ["Sign-in failed", "We couldn’t finish signing you in. Try again in the same browser. If it keeps happening, contact the restaurant."],
  unavailable: ["Confirmation unavailable", "We couldn’t check your email link. Please try again later."],
} as const;

export default function ConfirmPage() {
  const [state, setState] = useState<keyof typeof messages>("loading");
  const ran = useRef(false);

  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    const params = new URLSearchParams(window.location.search);
    const hash = new URLSearchParams(window.location.hash.slice(1));
    // Remove one-time proofs and provider details before making any API calls.
    window.history.replaceState(window.history.state, "", "/auth/confirm");
    const code = params.get("code");
    const token = params.get("token_hash") || params.get("token");
    const type = params.get("type") || undefined;
    const accessToken = hash.get("access_token");
    const refreshToken = hash.get("refresh_token");
    const error = params.get("error_code") || hash.get("error_code") || params.get("error") || hash.get("error");
    // The Google start route sets next=/account. Never navigate to a supplied URL.
    const google = params.get("next") === "/account" || hash.has("provider_token");
    const signIn = google || !!code;
    if (error || params.has("error_description") || hash.has("error_description")) {
      if (error === "access_denied") setState("cancelled");
      else if (error === "otp_expired" && !google) setState("invalid");
      else setState("failed");
      return;
    }
    const proof = code ? { code }
      : token && !google ? { token, type }
      : accessToken && refreshToken ? { accessToken, refreshToken }
      : null;
    if (!proof) { setState(signIn ? "failed" : "invalid"); return; }

    if (signIn) setState("signingIn");
    apiConfirmEmail(proof).then(async () => {
      if (!signIn) { setState("confirmed"); return; }
      // A successful exchange alone does not prove that this browser saved the cookie.
      if (!(await apiSession()).user) { setState("failed"); return; }
      notifyCustomerChange();
      window.location.replace("/account");
    }).catch((error: unknown) => {
      if (signIn) setState("failed");
      else setState(error instanceof Error && error.message === "auth.confirmationInvalid" ? "invalid" : "unavailable");
    });
  }, []);

  useEffect(() => {
    if (state !== "confirmed") return;
    const timer = window.setTimeout(() => window.location.replace("/login"), 4000);
    return () => window.clearTimeout(timer);
  }, [state]);

  const pending = state === "loading" || state === "signingIn";
  return (
    <main className="container-x pt-32 pb-16 text-center">
      <div className="mx-auto max-w-lg rounded-3xl border border-cherry/10 bg-cream-deep p-8 shadow-card">
        <h1 className="font-display text-3xl font-black text-cherry">{messages[state][0]}</h1>
        <p className="mt-3 text-cherry/70" role={pending || state === "confirmed" ? "status" : "alert"}>
          {messages[state][1]}
        </p>
        {!pending && <Link href="/login" className="mt-6 inline-flex min-h-[48px] items-center rounded-full bg-cherry-bright px-7 font-black text-cream">{state === "confirmed" ? "Sign in to continue" : "Back to sign in"}</Link>}
      </div>
    </main>
  );
}
