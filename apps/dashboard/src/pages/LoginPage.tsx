import { useEffect, useState, type FormEvent } from "react";
import { Link, Navigate } from "react-router-dom";
import { CircleCheck, Eye, EyeOff, LockKeyhole, Mail, ShieldCheck, User } from "lucide-react";
import { BACKDROP_URL, GrowthDashboardIllustration, LogoMark } from "../components/brand/GrowthGraphics";
import { useAuth } from "../auth/AuthContext";
import { ApiError } from "../api/client";
import { Button, Input } from "../ui";

/*
  Sign-in and sign-up, each on its own page, split in two halves on large
  screens: a decorative graphic (photo + sample-data dashboard) and the form.
  - "/" (signed-out visitors) and "/login" show the sign-in form
  - "/signup" shows the create-account form
  Auth calls and field names are unchanged (login(email, password),
  register(email, password, fullName)).
*/

type Mode = "login" | "register";

const COPY: Record<Mode, { title: string; subtitle: string; docTitle: string; docDesc: string }> = {
  login: {
    title: "Welcome back",
    subtitle: "Sign in to continue to DevLauch Growth Engine.",
    docTitle: "Sign in — DevLauch Growth Engine",
    docDesc: "Sign in to your DevLauch Growth Engine workspace.",
  },
  register: {
    title: "Create your account",
    subtitle: "Start with your own DevLauch workspace.",
    docTitle: "Create account — DevLauch Growth Engine",
    docDesc: "Create a DevLauch Growth Engine account and set up your workspace.",
  },
};

function useDocumentMeta(title: string, description: string) {
  useEffect(() => {
    document.title = title;
    let meta = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "description";
      document.head.appendChild(meta);
    }
    meta.content = description;
  }, [title, description]);
}

function AuthPage({ mode }: { mode: Mode }) {
  const { user, login, register } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fullName, setFullName] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const copy = COPY[mode];
  const isLogin = mode === "login";

  useDocumentMeta(copy.docTitle, copy.docDesc);

  if (user) return <Navigate to="/" replace />;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      if (isLogin) {
        await login(email, password);
      } else {
        await register(email, password, fullName || undefined);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div data-ui className="ui-root relative grid min-h-screen overflow-hidden bg-background lg:grid-cols-[1.08fr_1fr]">
      <svg width="0" height="0" className="absolute" aria-hidden="true">
        <clipPath id="auth-curve" clipPathUnits="objectBoundingBox">
          <path d="M0,0 L0.86,0 C1,0.28 1,0.72 0.86,1 L0,1 Z" />
        </clipPath>
      </svg>
      {/* Left half: decorative graphic (large screens) */}
      <aside
        aria-hidden="true"
        className="relative z-10 hidden overflow-hidden bg-sidebar bg-cover bg-center lg:flex lg:flex-col"
        style={{ backgroundImage: `url(${BACKDROP_URL})`, clipPath: "url(#auth-curve)" }}
      >
        <div className="absolute inset-0 bg-sidebar/60" />
        <div
          className="absolute inset-0"
          style={{
            background:
              "radial-gradient(55% 45% at 0% 100%, color-mix(in srgb, var(--primary) 55%, transparent), transparent 75%), radial-gradient(40% 35% at 100% 0%, color-mix(in srgb, var(--ui-info) 30%, transparent), transparent 75%)",
          }}
        />
        <svg viewBox="0 0 1 1" preserveAspectRatio="none" className="absolute inset-0 h-full w-full">
          <path d="M0.86,0 C1,0.28 1,0.72 0.86,1" fill="none" stroke="var(--primary)" strokeWidth="10" vectorEffect="non-scaling-stroke" />
        </svg>

        <div className="relative z-10 flex flex-1 flex-col px-12 py-10 xl:px-16">
          <div className="flex items-center gap-2.5">
            <LogoMark className="h-9 w-11" />
            <span className="text-[1.75rem] font-extrabold tracking-[-0.02em] text-sidebar-text">DevLauch</span>
          </div>

          <div className="mt-14 max-w-[540px]">
            <h2 className="m-0 text-[2.6rem] leading-[1.08] font-extrabold tracking-[-0.03em] text-sidebar-text xl:text-[3.1rem]">
              Grow Your Business
              <br />
              <span className="text-primary">Smarter, Faster</span>
            </h2>
            <ul className="mt-6 mb-0 flex list-none flex-col gap-3 p-0">
              {["Find & attract ideal customers", "Automate campaigns and follow-ups", "Track growth with actionable insights"].map((b) => (
                <li key={b} className="flex items-center gap-3 text-title-sm text-sidebar-text">
                  <CircleCheck className="size-5 shrink-0 fill-primary text-sidebar" />
                  {b}
                </li>
              ))}
            </ul>
          </div>

          <div
            className="mt-auto w-full max-w-[640px] pt-10"
            style={{ transform: "perspective(1600px) rotateY(10deg) rotateX(4deg) rotateZ(-2deg)" }}
          >
            <GrowthDashboardIllustration />
          </div>
        </div>
      </aside>

      {/* Right half: the form */}
      <div className="relative flex flex-col items-center justify-center overflow-hidden px-4 py-10 sm:px-8 lg:-ml-[8%] lg:overflow-visible lg:pl-[10%]">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 left-0 lg:-left-[60%]"
          style={{
            background:
              "radial-gradient(60% 45% at 100% 0%, color-mix(in srgb, var(--primary) 26%, transparent), transparent 70%), radial-gradient(55% 45% at 90% 100%, color-mix(in srgb, var(--ui-info) 22%, transparent), transparent 70%), radial-gradient(40% 35% at 0% 50%, color-mix(in srgb, var(--primary) 18%, transparent), transparent 70%), linear-gradient(160deg, var(--ui-surface-muted), var(--primary-soft))",
          }}
        />

        <main className="relative z-10 flex w-full max-w-[440px] flex-col items-center">
          <Link to="/" className="focus-ring mb-8 flex items-center gap-2.5 rounded-control no-underline lg:hidden" aria-label="DevLauch home">
            <LogoMark className="h-9 w-11" />
            <span className="text-[1.75rem] font-extrabold tracking-[-0.02em] text-foreground">DevLauch</span>
          </Link>

        <section
          aria-labelledby="auth-title"
          className="w-full rounded-[20px] border border-border bg-surface p-7 shadow-overlay sm:p-8"
        >
          <h1 id="auth-title" className="m-0 font-heading text-[1.75rem] font-bold text-foreground">
            {copy.title}
          </h1>
          <p className="mt-1 mb-6 text-body text-muted-foreground">{copy.subtitle}</p>

          {error ? (
            <p role="alert" className="mb-4 rounded-control bg-danger-bg px-3 py-2.5 text-body text-danger-fg">
              {error}
            </p>
          ) : null}

          <form onSubmit={handleSubmit} className="flex flex-col gap-3.5">
            {!isLogin ? (
              <div className="relative">
                <User className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-subtle-foreground" aria-hidden="true" />
                <Input
                  type="text"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Full name"
                  autoComplete="name"
                  aria-label="Full name"
                  autoFocus
                  className="h-12 pl-10 text-body"
                />
              </div>
            ) : null}
            <div className="relative">
              <Mail className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-subtle-foreground" aria-hidden="true" />
              <Input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="Email address"
                autoComplete="email"
                aria-label="Email address"
                autoFocus={isLogin}
                className="h-12 pl-10 text-body"
              />
            </div>
            <div className="relative">
              <LockKeyhole className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-subtle-foreground" aria-hidden="true" />
              <Input
                type={showPassword ? "text" : "password"}
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Password"
                autoComplete={isLogin ? "current-password" : "new-password"}
                aria-label="Password"
                className="h-12 pr-11 pl-10 text-body"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? "Hide password" : "Show password"}
                aria-pressed={showPassword}
                className="focus-ring absolute top-1/2 right-2 inline-flex size-8 -translate-y-1/2 items-center justify-center rounded-control text-muted-foreground hover:text-foreground"
              >
                {showPassword ? <EyeOff className="size-4" aria-hidden="true" /> : <Eye className="size-4" aria-hidden="true" />}
              </button>
            </div>
            {!isLogin ? <p className="-mt-1 mb-0 text-caption text-muted-foreground">At least 8 characters.</p> : null}
            <Button type="submit" size="lg" loading={submitting} className="mt-1 h-12 w-full text-title-sm">
              {submitting ? "Please wait…" : isLogin ? "Sign in" : "Create account"}
            </Button>
          </form>

          <p className="mt-6 mb-0 text-center text-body text-muted-foreground">
            {isLogin ? "Don’t have an account? " : "Already have an account? "}
            <Link
              to={isLogin ? "/signup" : "/login"}
              className="focus-ring rounded-[4px] font-semibold text-primary-text no-underline hover:underline"
            >
              {isLogin ? "Sign up" : "Sign in"}
            </Link>
          </p>
        </section>

        <p className="mt-6 mb-0 inline-flex items-center gap-2 text-body-sm text-muted-foreground">
          <ShieldCheck className="size-4 text-primary-text" aria-hidden="true" />
          Nothing is sent without your approval.
        </p>
        </main>
      </div>
    </div>
  );
}

export function LoginPage() {
  return <AuthPage mode="login" />;
}

export function SignupPage() {
  return <AuthPage mode="register" />;
}
