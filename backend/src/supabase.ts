import "./config";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || "").trim();

if (!url || !key) {
  if (!process.env.VERCEL) {
    throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in backend/.env");
  }
}

const authOptions = {
  persistSession: false,
  autoRefreshToken: false,
  detectSessionInUrl: false,
};

function requireClient(): SupabaseClient {
  if (!url || !key) {
    throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in backend/.env");
  }
  return createClient(url, key, { auth: authOptions });
}

const eagerClient: SupabaseClient | null = url && key ? createClient(url, key, { auth: authOptions }) : null;

export const db: SupabaseClient = eagerClient ?? new Proxy({} as SupabaseClient, {
  get(_target, prop, receiver) {
    const client = requireClient();
    const value = Reflect.get(client, prop, receiver);
    return typeof value === "function" ? value.bind(client) : value;
  },
});

export const authClient = (): SupabaseClient => requireClient();

// Compatibility client for previously issued email confirmation links.
export const codeFlowAuthClient = (): SupabaseClient =>
  url && key ? createClient(url, key, { auth: { ...authOptions, flowType: "code" } }) : requireClient();

export function googlePkceClient(verifier: string | null = null) {
  if (!url || !key) throw new Error("Supabase Auth is not configured");
  const storageKey = "kb-google-oauth";
  const verifierKey = `${storageKey}-code-verifier`;
  const storage = new Map<string, string>();
  if (verifier) storage.set(verifierKey, JSON.stringify(verifier));

  // The SDK keeps its session in request-local memory. Only the verifier
  // crosses the redirect, in the site's short-lived HttpOnly cookie.
  const { auth } = createClient(url, key, {
    auth: {
      ...authOptions,
      persistSession: true,
      flowType: "pkce",
      storageKey,
      storage: {
        getItem: name => storage.get(name) ?? null,
        setItem: (name, value) => { storage.set(name, value); },
        removeItem: name => { storage.delete(name); },
      },
    },
  });
  return { auth, getVerifier: (): string | null => JSON.parse(storage.get(verifierKey) ?? "null") };
}

export function must<T>(result: { data: T | null; error: { message: string } | null }): T {
  if (result.error) throw new Error(result.error.message);
  if (result.data === null) throw new Error("not found");
  return result.data;
}

export function logActivity(actorName: string, actorRole: string, message: string): void {
  void Promise.resolve(db.from("activity_log").insert({
    actor_name: actorName.slice(0, 120),
    actor_role: actorRole.slice(0, 40),
    action: message.slice(0, 120),
    details: { message: message.slice(0, 500) },
  })).then(({ error }) => {
    if (error) console.error(`audit.write: ${error.message}`);
  }).catch((error: unknown) => {
    console.error(`audit.write: ${error instanceof Error ? error.message : "unknown"}`);
  });
}
