"use client";
import { motion } from "framer-motion";
import { useEffect, useRef, useState } from "react";
import { apiForgotPassword, apiResendConfirmation } from "@/lib/api";
import { describeAuthError, EMAIL_RE, PASSWORD_MIN_LENGTH, passwordOk, passwordRules, passwordStrength, PHONE_RE, STRENGTH_LABELS } from "@/lib/authErrors";
import { cx } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { useShop } from "@/lib/store";
import PasswordInput from "./PasswordInput";

type Mode = "login" | "register" | "forgot";
type FieldKey = "name" | "email" | "phone" | "pass" | "confirm";
type FieldErrors = Partial<Record<FieldKey, string>>;

/** Segmented strength meter + live rules checklist, in the site palette. */
export function PasswordStrength({ pass }: { pass: string }) {
  const score = passwordStrength(pass);
  const colors = ["bg-cherry/15", "bg-cherry-bright", "bg-gold", "bg-gold", "bg-[#2e7d32]"];
  return (
    <div aria-live="polite">
      <div className="mt-2 flex items-center gap-2" role="meter" aria-valuemin={0} aria-valuemax={4} aria-valuenow={score} aria-label={`Password strength: ${STRENGTH_LABELS[score]}`}>
        <div className="flex flex-1 gap-1">
          {[0, 1, 2, 3].map((i) => (
            <span key={i} className={cx("h-1.5 flex-1 rounded-full transition-colors", pass && i < Math.max(score, 1) ? colors[score] : "bg-cherry/15")} />
          ))}
        </div>
        <span className="text-[11px] font-black uppercase tracking-wide text-cherry/60">{pass ? STRENGTH_LABELS[score] : ""}</span>
      </div>
      <ul className="mt-2 space-y-1">
        {passwordRules(pass).map((rule) => (
          <li key={rule.key} className={cx("flex items-center gap-2 text-xs font-bold", rule.ok ? "text-[#2e7d32]" : "text-cherry/55")}>
            <span aria-hidden="true" className={cx("grid h-4 w-4 place-items-center rounded-full text-[10px]", rule.ok ? "bg-[#2e7d32]/15" : "bg-cherry/10")}>{rule.ok ? "✓" : "·"}</span>
            {rule.label}
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function AuthForm({ onDone, initialMode = "login" }: { onDone?: () => void; initialMode?: Exclude<Mode, "forgot"> }) {
  const { login, register, toast } = useShop();
  const { t } = useLang();
  const [mode, setMode] = useState<Mode>(initialMode);
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState({ name: "", email: "", pass: "", confirmPass: "", phone: "", remember: true });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [banner, setBanner] = useState<{ kind: "error" | "ok"; text: string; resend?: boolean } | null>(null);
  const [googleStatus, setGoogleStatus] = useState<"failed" | "cancelled" | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const phoneRef = useRef<HTMLInputElement>(null);
  const passRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);
  const refs: Record<FieldKey, React.RefObject<HTMLInputElement | null>> = { name: nameRef, email: emailRef, phone: phoneRef, pass: passRef, confirm: confirmRef };

  useEffect(() => {
    const url = new URL(window.location.href);
    const status = url.searchParams.get("google");
    if (status !== "failed" && status !== "cancelled") return;
    setGoogleStatus(status);
    url.searchParams.delete("google");
    url.hash = "";
    window.history.replaceState(window.history.state, "", url);
  }, []);

  const set = (patch: Partial<typeof f>) => setF((current) => ({ ...current, ...patch }));
  const switchMode = (next: Mode) => {
    if (busy || next === mode) return;
    set({ pass: "", confirmPass: "" });
    setMode(next);
    setErrors({});
    setBanner(null);
  };

  const focusFirstError = (list: FieldErrors) => {
    const first = (["name", "email", "phone", "pass", "confirm"] as FieldKey[]).find((key) => list[key]);
    if (first) refs[first].current?.focus();
  };

  /* Client-side mirror of the server rules — the server validates again. */
  const validate = (): FieldErrors => {
    const next: FieldErrors = {};
    if (!EMAIL_RE.test(f.email.trim())) next.email = "Enter a valid email address.";
    if (mode === "register") {
      if (f.name.trim().length < 2) next.name = "Enter your full name.";
      if (f.phone.trim() && !PHONE_RE.test(f.phone.trim())) next.phone = "Enter a valid phone number, e.g. +358 44 123 4567.";
      if (!passwordOk(f.pass)) next.pass = `Password must be at least ${PASSWORD_MIN_LENGTH} characters and include a letter and a number.`;
      if (f.confirmPass !== f.pass) next.confirm = "Passwords do not match.";
    } else if (mode === "login" && !f.pass) {
      next.pass = "Enter your password.";
    }
    return next;
  };

  const mapError = (code: string): void => {
    if (code === "auth.unavailable") {
      setBanner({ kind: "error", text: t("auth.unavailable") });
      return;
    }
    if (code === "auth.badCredentials" || code === "auth.tooManyAttempts" || /^http 4\d\d$/.test(code)) {
      setBanner({ kind: "error", text: describeAuthError(code), resend: false });
      passRef.current?.focus();
      return;
    }
    if (code === "auth.emailNotConfirmed") {
      setBanner({ kind: "error", text: describeAuthError(code), resend: true });
      return;
    }
    setBanner({ kind: "error", text: describeAuthError(code) });
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBanner(null);
    const found = validate();
    setErrors(found);
    if (Object.keys(found).length) { focusFirstError(found); return; }
    setBusy(true);
    try {
      if (mode === "forgot") {
        try {
          await apiForgotPassword(f.email.trim());
          setBanner({ kind: "ok", text: t("auth.resetRequested") });
        } catch (error) {
          mapError((error as Error).message);
        }
        return;
      }
      const error = mode === "login"
        ? await login(f.email.trim(), f.pass, f.remember)
        : await register({ name: f.name.trim(), email: f.email.trim(), pass: f.pass, phone: f.phone.trim() || undefined });
      if (mode === "register" && (error === "auth.confirmationSent" || error === "auth.emailInUse")) {
        setBanner({ kind: "ok", text: t("auth.signupNext"), resend: true });
        return;
      }
      if (error) { mapError(error); return; }
      toast(mode === "login" ? "Welcome back! 👋" : "Account created — tervetuloa!");
      onDone?.();
    } finally {
      setBusy(false);
    }
  };

  const resend = async () => {
    if (busy) return;
    if (!EMAIL_RE.test(f.email.trim())) {
      setErrors({ email: "Enter a valid email address." });
      emailRef.current?.focus();
      return;
    }
    setBusy(true);
    try {
      await apiResendConfirmation(f.email.trim());
      setBanner({ kind: "ok", text: t("auth.confirmRequested") });
    } catch (error) {
      mapError((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const field = "min-h-[48px] w-full rounded-2xl border bg-cream px-4 text-sm font-bold placeholder:text-cherry/40 focus:border-cherry-bright";
  const fieldCls = (key: FieldKey) => cx(field, errors[key] ? "border-cherry-bright" : "border-cherry/20");
  const describedBy = (key: FieldKey) => (errors[key] ? `auth-err-${key}` : undefined);
  const fieldError = (key: FieldKey) => errors[key] ? <p id={`auth-err-${key}`} className="text-xs font-bold text-cherry-bright">{errors[key]}</p> : null;

  return <div className="rounded-3xl border border-cherry/10 bg-cream-deep p-6 shadow-card">
    {mode !== "forgot" && <div className="flex rounded-full bg-cream p-1" role="group" aria-label="Choose sign in or create account">
      {(["login", "register"] as const).map((m) => <button type="button" aria-pressed={mode === m} key={m} onClick={() => switchMode(m)} className={cx("relative min-h-[44px] flex-1 rounded-full text-sm font-black capitalize transition", mode === m ? "text-cream" : "text-cherry")}>
        {mode === m && <motion.span layoutId="auth-pill" className="absolute inset-0 rounded-full bg-cherry-bright" transition={{ type: "spring", bounce: 0.25, duration: 0.5 }} />}<span className="relative">{m === "login" ? "Sign in" : "Create account"}</span>
      </button>)}
    </div>}
    {mode === "forgot" && <button type="button" onClick={() => switchMode("login")} className="text-sm font-black text-cherry-bright underline decoration-gold underline-offset-4 hover:text-cherry">← Back to sign in</button>}

    {mode !== "forgot" && (
      <>
        {googleStatus && <p role="status" className="mb-3 text-sm font-bold text-cherry">
          {t(googleStatus === "cancelled" ? "auth.googleCancelled" : "auth.googleFailed")}
        </p>}
        <a
          href="/api/auth/google"
          className="flex min-h-[48px] w-full items-center justify-center gap-3 rounded-full border border-cherry/25 bg-white font-black text-cherry transition hover:bg-cream active:scale-[0.98]"
        >
          <svg viewBox="0 0 48 48" width={20} height={20} aria-hidden="true" focusable="false">
            <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
            <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
            <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
            <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
          </svg>
          {t("auth.continueGoogle")}
        </a>
        <div className="my-5 flex items-center gap-3 text-xs font-black uppercase tracking-wide text-cherry/40">
          <span className="h-px flex-1 bg-cherry/15" />
          {t("auth.orEmail")}
          <span className="h-px flex-1 bg-cherry/15" />
        </div>
      </>
    )}

    <form onSubmit={submit} className="mt-5 space-y-3" autoComplete="on" noValidate>
      {mode === "forgot" && <>
        <h2 className="font-display text-xl font-black text-cherry">Reset your password</h2>
        <p className="text-sm text-cherry/70">Enter your account email and we'll send you a secure reset link.</p>
      </>}

      {mode === "register" && <>
        <div>
          <input ref={nameRef} required autoComplete="name" aria-invalid={Boolean(errors.name)} aria-describedby={describedBy("name")} className={fieldCls("name")} placeholder="Full name" value={f.name} onChange={(e) => set({ name: e.target.value })} />
          {fieldError("name")}
        </div>
        <div>
          <input ref={phoneRef} autoComplete="tel" inputMode="tel" aria-invalid={Boolean(errors.phone)} aria-describedby={describedBy("phone")} className={fieldCls("phone")} placeholder="Phone (optional), e.g. +358 44 123 4567" value={f.phone} onChange={(e) => set({ phone: e.target.value })} />
          {fieldError("phone")}
        </div>
      </>}

      <div>
        <input ref={emailRef} required type="email" autoComplete="email" inputMode="email" aria-invalid={Boolean(errors.email)} aria-describedby={describedBy("email")} className={fieldCls("email")} placeholder="Email" value={f.email} onChange={(e) => set({ email: e.target.value })} />
        {fieldError("email")}
      </div>

      {mode !== "forgot" && <>
        <div>
          <PasswordInput required inputRef={passRef} minLength={mode === "register" ? PASSWORD_MIN_LENGTH : 1} autoComplete={mode === "register" ? "new-password" : "current-password"} aria-invalid={Boolean(errors.pass)} aria-describedby={describedBy("pass")} className={fieldCls("pass")} placeholder={mode === "register" ? "Password" : "Password"} value={f.pass} onChange={(e) => set({ pass: e.target.value })} />
          {fieldError("pass")}
          {mode === "register" && <PasswordStrength pass={f.pass} />}
        </div>
        {mode === "register" && <div>
          <PasswordInput required inputRef={confirmRef} minLength={PASSWORD_MIN_LENGTH} label="Confirm password" autoComplete="new-password" aria-invalid={Boolean(errors.confirm)} aria-describedby={describedBy("confirm")} className={fieldCls("confirm")} placeholder="Confirm password" value={f.confirmPass} onChange={(e) => set({ confirmPass: e.target.value })} />
          {fieldError("confirm")}
        </div>}
      </>}

      {banner && <div role={banner.kind === "error" ? "alert" : "status"} className={cx("rounded-2xl px-4 py-3 text-sm font-bold", banner.kind === "error" ? "bg-cherry-bright/10 text-cherry-bright" : "bg-[#2e7d32]/10 text-[#2e7d32]")}>
        {banner.text}
        {banner.resend && <button type="button" disabled={busy} onClick={resend} className="mt-1 block font-black underline underline-offset-2">Resend confirmation email</button>}
      </div>}

      {mode === "register" && <button type="button" disabled={busy} onClick={() => switchMode("forgot")} className="min-h-[44px] text-sm font-black text-cherry-bright underline decoration-gold underline-offset-4 hover:text-cherry">
        {t("auth.recover")}
      </button>}

      {mode === "login" && <div className="flex items-center justify-between gap-3">
        <label className="flex cursor-pointer items-center gap-2 text-xs font-black text-cherry">
          <input type="checkbox" checked={f.remember} onChange={(e) => set({ remember: e.target.checked })} className="h-5 w-5 rounded accent-cherry-bright" />
          Remember me
        </label>
        <button type="button" onClick={() => switchMode("forgot")} className="text-xs font-black text-cherry-bright underline decoration-gold underline-offset-4 hover:text-cherry">Forgot password?</button>
      </div>}

      <button disabled={busy} aria-busy={busy} className="min-h-[48px] w-full rounded-full bg-cherry-bright font-black text-cream transition hover:bg-cherry active:scale-[0.98] disabled:opacity-60">
        {busy ? "One moment…" : mode === "login" ? "Sign in" : mode === "register" ? "Create account" : "Send reset link"}
      </button>
      {mode !== "forgot" && <p className="text-center text-xs text-cherry/60">Ordering requires an account so we can save your addresses & order history.</p>}
    </form>
  </div>;
}
