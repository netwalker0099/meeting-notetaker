import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { UNAUTHORIZED_EVENT, type Me, type Role } from "./api";
import "./auth.css";

/**
 * Sign-in gate. On load it asks the server who is signed in (GET /api/me):
 * 200 renders the app with that person and their roles (with sign-in off the server answers a
 * synthetic admin, "Single-user mode", so there is one code path), 401 renders the sign-in screen,
 * a signed-in person with no role gets the "no access" screen, and anything else (server
 * unreachable) renders the app without a person. Any later 401, or a transcript WebSocket closing,
 * triggers a re-check (api.ts / useTranscript.ts dispatch UNAUTHORIZED_EVENT).
 */

export type User = Me;

interface AuthState {
  /** true: sign-in on; false: the server says it is off; null: not known (server unreachable). */
  enabled: boolean | null;
  user: User | null;
  signOut: () => void;
}

const ROLE_LABEL: Record<Role, string> = {
  "Notetaker.Admin": "Admin",
  "Notetaker.Manager": "Manager",
  "Notetaker.User": "User",
};

const AuthContext = createContext<AuthState>({ enabled: null, user: null, signOut: () => {} });

type Phase = "loading" | "signin" | "noaccess" | "ready";
const RECHECK_MS = 5000;

function applyStoredTheme() {
  try {
    if (localStorage.getItem("notetaker-theme") === "light") document.documentElement.dataset.theme = "light";
  } catch {
    /* storage blocked: dark default */
  }
}

export function AuthGate({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [user, setUser] = useState<User | null>(null);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const lastCheck = useRef(0);

  const check = useCallback(async () => {
    lastCheck.current = Date.now();
    let res: Response;
    try {
      res = await fetch("/api/me", { cache: "no-store" });
    } catch {
      setPhase((p) => (p === "loading" ? "ready" : p)); // offline: let the app show it
      return;
    }
    if (res.status === 401) {
      setUser(null);
      setEnabled(true);
      setPhase("signin");
      return;
    }
    if (res.ok) {
      const me = (await res.json()) as User;
      setUser(me);
      setEnabled(me.auth_enabled);
      setPhase(me.auth_enabled && me.roles.length === 0 ? "noaccess" : "ready");
      return;
    }
    setUser(null);
    setEnabled(null);
    setPhase("ready");
  }, []);

  useEffect(() => {
    applyStoredTheme();
    void check();
    const onUnauthorized = () => {
      if (Date.now() - lastCheck.current >= RECHECK_MS) void check();
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, [check]);

  const signOut = useCallback(() => {
    void fetch("/auth/logout", { method: "POST" }).finally(() => {
      setUser(null);
      setPhase("signin");
    });
  }, []);

  if (phase === "loading") return null;
  if (phase === "signin") return <SignIn />;
  if (phase === "noaccess" && user) return <NoAccess user={user} signOut={signOut} />;
  return <AuthContext.Provider value={{ enabled, user, signOut }}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  return useContext(AuthContext);
}

/** The person's highest role, short ("Admin", "Manager", "User"). */
export function roleLabel(user: User | null): string | null {
  if (!user) return null;
  for (const r of ["Notetaker.Admin", "Notetaker.Manager", "Notetaker.User"] as Role[]) if (user.roles.includes(r)) return ROLE_LABEL[r];
  return null;
}

/** Nav slot: the signed-in name, their highest role and Sign out, or a red chip when sign-in is off. */
export function AuthNav() {
  const { enabled, user, signOut } = useAuth();
  if (enabled === false) {
    return (
      <span className="chip red" title="Sign-in is off on the server: anyone who can reach it can use the app">
        No sign-in
      </span>
    );
  }
  if (!user) return null;
  const role = roleLabel(user);
  return (
    <span className="auth-user">
      <span className="auth-name hide-sm" title={user.email}>
        {user.name}
      </span>
      {role && (
        <span className={"chip" + (role === "Admin" ? " info" : "")} title={user.roles.join(", ")}>
          {role}
        </span>
      )}
      <button className="btn" onClick={signOut}>
        Sign out
      </button>
    </span>
  );
}

const ERRORS: Record<string, string> = {
  denied: "Sign-in was cancelled.",
  expired: "The sign-in took too long or was started in another tab. Try again.",
  domain: "That account is not in the allowed sign-in domain.",
  tenant: "That account belongs to another organisation.",
  group: "Your account is not in the group allowed to use Meeting Notetaker. Ask your administrator for access.",
  failed: "Sign-in failed. Try again; if it keeps failing, tell your administrator.",
};

function readSigninError(): string | null {
  const code = new URLSearchParams(location.search).get("signin_error");
  if (!code) return null;
  history.replaceState(null, "", location.pathname); // a reload should not repeat the message
  return ERRORS[code] ?? ERRORS.failed;
}

/** Signed in, but no Notetaker role from the token, an override or ADMIN_EMAILS. */
function NoAccess({ user, signOut }: { user: User; signOut: () => void }) {
  return (
    <div className="signin">
      <main className="signin-card">
        <div className="brand">
          <span className="mark" aria-hidden />
          Meeting Notetaker
        </div>
        <p className="signin-lede">
          You are signed in as <strong>{user.email}</strong>, but your account has no Meeting Notetaker role.
        </p>
        <p className="muted small">
          Ask your administrator to assign you the Notetaker.User role on the Meeting Notetaker enterprise application. Roles from
          your sign-in: {user.token_roles.length ? user.token_roles.join(", ") : "none"}.
        </p>
        <button className="btn" onClick={signOut}>
          Sign out
        </button>
      </main>
    </div>
  );
}

export function SignIn() {
  const [error] = useState(readSigninError);
  return (
    <div className="signin">
      <main className="signin-card">
        <div className="brand">
          <span className="mark" aria-hidden />
          Meeting Notetaker
        </div>
        <p className="signin-lede">Meeting transcripts and notes for your team.</p>
        <a className="btn primary signin-btn" href="/auth/login">
          <MicrosoftMark />
          Sign in with Microsoft
        </a>
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
        <p className="muted small">Work accounts only</p>
      </main>
    </div>
  );
}

function MicrosoftMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 21 21" aria-hidden>
      <rect x="1" y="1" width="9" height="9" fill="#f25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7fba00" />
      <rect x="1" y="11" width="9" height="9" fill="#00a4ef" />
      <rect x="11" y="11" width="9" height="9" fill="#ffb900" />
    </svg>
  );
}
