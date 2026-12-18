import { useEffect, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  ArrowRight,
  BarChart3,
  CircleCheck,
  Play,
  Radar,
  ShieldCheck,
  TrendingUp,
  Workflow,
  Zap,
} from "lucide-react";
import { BACKDROP_URL, GrowthDashboardIllustration, LogoMark } from "../components/brand/GrowthGraphics";

/*
  Public home page ("/" for signed-out visitors), laid out after the user's
  reference picture. The dashboard on the right is a decorative picture with
  sample numbers, labelled "Sample data". No customer claims.
  Sign In -> /login, Get Started Free -> /signup.
*/

const BENEFITS = [
  "Find & attract ideal customers",
  "Automate campaigns and follow-ups",
  "Track growth with actionable insights",
];

const NAV = [
  { href: "#features", label: "Features" },
  { href: "#how-it-works", label: "How It Works" },
  { href: "#pricing", label: "Pricing" },
  { href: "#about", label: "About" },
];

const FEATURES: { icon: ReactNode; title: string; body: string }[] = [
  {
    icon: <Radar />,
    title: "Find the right prospects",
    body: "Discover organizations from permitted public sources and capture visitors with a small widget on your website.",
  },
  {
    icon: <Workflow />,
    title: "Draft outreach, approve it first",
    body: "Campaigns are drafted for you, but nothing goes out until a person on your team approves it.",
  },
  {
    icon: <BarChart3 />,
    title: "See what is working",
    body: "Real counts of leads, campaigns and agent runs for each project — no guessed numbers.",
  },
];

const STEPS = [
  { title: "Set up your workspace", body: "Create your workspace and add a project for each website or product." },
  { title: "Collect and score leads", body: "Leads arrive from your website widget and Discovery, then get scored with evidence." },
  { title: "Approve and track", body: "Review drafted outreach, approve what should happen, and follow your pipeline." },
];

const PLANS = ["Free", "Starter", "Growth", "Enterprise"];

/* Growth line across the bottom of the photo (percent coordinates of the panel). */
const CURVE_POINTS: [number, number][] = [
  [13, 91], [22, 88], [38, 83.5], [46, 80.5], [53, 77], [74, 74.5], [81, 71], [87, 66.5], [96.5, 57],
];
const DOTS = CURVE_POINTS.slice(1);

function curvePath(points: [number, number][]) {
  // Catmull-Rom -> cubic bezier, in a 1000x1000 box.
  const p = points.map(([x, y]) => [x * 10, y * 10] as const);
  let d = `M${p[0]![0]},${p[0]![1]}`;
  for (let i = 0; i < p.length - 1; i++) {
    const p0 = p[i - 1] ?? p[i]!;
    const p1 = p[i]!;
    const p2 = p[i + 1]!;
    const p3 = p[i + 2] ?? p2;
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    d += ` C${c1[0]},${c1[1]} ${c2[0]},${c2[1]} ${p2[0]},${p2[1]}`;
  }
  return d;
}

/* ---------------- Page ---------------- */

export function HomePage() {
  useEffect(() => {
    document.title = "DevLauch Growth Engine — Grow your business smarter, faster";
    const desc =
      "Discover customers, automate marketing and turn leads into revenue with DevLauch Growth Engine. Nothing is sent without your approval.";
    let meta = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "description";
      document.head.appendChild(meta);
    }
    meta.content = desc;
  }, []);

  return (
    <div data-ui className="ui-root min-h-screen overflow-x-hidden bg-surface">
      {/* Curve used to cut the photo on large screens */}
      <svg width="0" height="0" className="absolute" aria-hidden="true">
        <clipPath id="home-curve" clipPathUnits="objectBoundingBox">
          <path d="M0.3,0 C0.12,0.14 0.005,0.32 0.005,0.52 C0.005,0.72 0.08,0.88 0.2,1 L1,1 L1,0 Z" />
        </clipPath>
      </svg>

      <div className="relative overflow-hidden lg:min-h-[max(100vh,760px)]">
        {/* Soft background washes */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{
            background:
              "radial-gradient(55% 50% at 0% 0%, var(--ui-surface-sunken), transparent 70%), radial-gradient(40% 45% at 42% 105%, color-mix(in srgb, var(--primary) 30%, transparent), transparent 70%)",
          }}
        />

        {/* Photo panel with dashboard (decorative) */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 hidden w-[57%] lg:block"
        >
          <div
            className="absolute inset-0 bg-cover bg-center"
            style={{ backgroundImage: `url(${BACKDROP_URL})`, clipPath: "url(#home-curve)" }}
          >
            <div className="absolute inset-0 bg-sidebar/45" />
            <div
              className="absolute inset-0"
              style={{
                background:
                  "radial-gradient(45% 40% at 100% 100%, color-mix(in srgb, var(--primary) 70%, transparent), transparent 75%)",
              }}
            />
          </div>
          {/* Glowing green edge */}
          <svg viewBox="0 0 1 1" preserveAspectRatio="none" className="absolute inset-0 h-full w-full overflow-visible">
            <path
              d="M0.3,0 C0.12,0.14 0.005,0.32 0.005,0.52 C0.005,0.72 0.08,0.88 0.2,1"
              fill="none"
              stroke="var(--primary)"
              strokeOpacity="0.35"
              strokeWidth="22"
              vectorEffect="non-scaling-stroke"
              style={{ filter: "blur(10px)" }}
            />
            <path
              d="M0.3,0 C0.12,0.14 0.005,0.32 0.005,0.52 C0.005,0.72 0.08,0.88 0.2,1"
              fill="none"
              stroke="var(--primary)"
              strokeWidth="7"
              vectorEffect="non-scaling-stroke"
            />
          </svg>

          {/* Growth line + dots */}
          <svg viewBox="0 0 1000 1000" preserveAspectRatio="none" className="absolute inset-0 h-full w-full">
            <path d={curvePath(CURVE_POINTS)} fill="none" stroke="var(--ui-info)" strokeOpacity="0.35" strokeWidth="14" vectorEffect="non-scaling-stroke" style={{ filter: "blur(6px)" }} />
            <path d={curvePath(CURVE_POINTS)} fill="none" stroke="var(--primary)" strokeWidth="3.5" vectorEffect="non-scaling-stroke" />
          </svg>
          {DOTS.map(([x, y]) => (
            <span
              key={x}
              className="absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-surface/70 bg-primary shadow-[0_0_14px_var(--primary)]"
              style={{ left: `${x}%`, top: `${y}%` }}
            />
          ))}
          <span className="absolute size-6 -translate-x-1/2 -translate-y-1/2 rounded-full bg-surface shadow-[0_0_22px_var(--ui-info)]" style={{ left: "96.5%", top: "57%" }} />
          <span
            className="absolute flex -translate-x-1/2 flex-col items-center rounded-full border-2 border-primary bg-sidebar/80 px-6 py-2 text-sidebar-text backdrop-blur-sm"
            style={{ left: "60%", top: "82%" }}
          >
            <TrendingUp className="size-5 text-primary" />
            <span className="text-title-sm font-semibold">Growth</span>
          </span>

          <div
            className="absolute top-[18%] left-[9%] w-[68%]"
            style={{ transform: "perspective(1600px) rotateY(-12deg) rotateX(6deg) rotateZ(-4deg)" }}
          >
            <GrowthDashboardIllustration />
          </div>
        </div>

        {/* Header */}
        <header className="relative z-10 mx-auto flex max-w-[1600px] items-center gap-6 px-5 py-6 sm:px-8 lg:px-14">
          <Link to="/" className="focus-ring flex items-center gap-2.5 rounded-control no-underline" aria-label="DevLauch home">
            <LogoMark className="h-9 w-11" />
            <span className="text-[1.6rem] font-extrabold tracking-[-0.02em] text-foreground sm:text-[2rem]">DevLauch</span>
          </Link>
          <nav aria-label="Main" className="ml-auto hidden items-center gap-7 md:flex lg:mr-auto lg:ml-[3%] lg:gap-6 xl:gap-10 2xl:ml-[9%]">
            {NAV.map((n) => (
              <a
                key={n.href}
                href={n.href}
                className="focus-ring rounded-[4px] text-title-sm font-medium text-foreground no-underline hover:text-primary-text"
              >
                {n.label}
              </a>
            ))}
          </nav>
          <Link
            to="/login"
            className="focus-ring ml-auto inline-flex h-12 items-center rounded-full border-2 border-primary px-7 text-title-sm font-semibold text-foreground no-underline transition-colors hover:bg-primary-soft md:ml-0 lg:bg-sidebar/70 lg:text-sidebar-text lg:hover:bg-sidebar"
          >
            Sign In
          </Link>
        </header>

        {/* Hero */}
        <main className="relative z-10 mx-auto max-w-[1600px] px-5 pt-8 pb-16 sm:px-8 lg:px-14 lg:pt-14 lg:pb-24">
          <section aria-labelledby="hero-title" className="flex max-w-[680px] flex-col items-start gap-6 lg:max-w-[44%]">
            <span className="inline-flex items-center gap-2 rounded-full bg-primary-soft px-5 py-2.5 text-title-sm font-medium text-foreground">
              <Zap className="size-5 fill-primary text-primary" aria-hidden="true" />
              AI-Powered Growth Engine
            </span>
            <h1
              id="hero-title"
              className="m-0 text-[2.6rem] leading-[1.05] font-extrabold tracking-[-0.035em] text-foreground sm:text-[3.4rem] lg:text-[3.3rem] 2xl:text-[4.4rem]"
            >
              Grow Your Business
              <br />
              <span className="text-primary-text">Smarter, Faster</span>
            </h1>
            <p className="m-0 max-w-[600px] text-title-sm leading-7 text-muted-foreground sm:text-[1.4rem] sm:leading-[1.5]">
              Discover customers, automate marketing, and turn leads into revenue — all in one powerful platform.
            </p>
            <ul className="m-0 flex list-none flex-col gap-3 p-0">
              {BENEFITS.map((b) => (
                <li key={b} className="flex items-center gap-3 text-title-sm text-foreground sm:text-[1.2rem]">
                  <CircleCheck className="size-6 shrink-0 fill-primary-text text-surface" aria-hidden="true" />
                  {b}
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap items-center gap-7 pt-3">
              <Link
                to="/signup"
                className="focus-ring inline-flex h-16 items-center gap-2 rounded-full bg-primary-text px-10 text-[1.2rem] font-semibold text-surface no-underline shadow-overlay transition-opacity hover:opacity-90"
              >
                Get Started Free
                <ArrowRight className="size-5" aria-hidden="true" />
              </Link>
              <a
                href="#how-it-works"
                className="focus-ring inline-flex items-center gap-3 rounded-full text-[1.2rem] font-semibold text-foreground no-underline hover:text-primary-text"
              >
                <span className="flex size-12 items-center justify-center rounded-full border-2 border-foreground">
                  <Play className="ml-0.5 size-5 fill-foreground" aria-hidden="true" />
                </span>
                See How It Works
              </a>
            </div>
            <div className="mt-6 flex items-center gap-4">
              <span className="flex size-12 items-center justify-center rounded-full bg-primary-soft text-primary-text">
                <ShieldCheck className="size-6" aria-hidden="true" />
              </span>
              <span className="h-12 w-px bg-border-strong" aria-hidden="true" />
              <span className="text-body leading-6 text-muted-foreground sm:text-title-sm">
                Nothing is sent without
                <br />
                your approval
              </span>
            </div>
          </section>

          {/* Small screens: photo + dashboard below the text */}
          <div
            aria-hidden="true"
            className="relative mt-12 overflow-hidden rounded-[24px] bg-cover bg-center p-4 sm:p-8 lg:hidden"
            style={{ backgroundImage: `url(${BACKDROP_URL})` }}
          >
            <div className="absolute inset-0 bg-sidebar/50" />
            <div className="relative">
              <GrowthDashboardIllustration />
            </div>
          </div>
        </main>
      </div>

      {/* Features */}
      <section id="features" aria-labelledby="features-title" className="scroll-mt-6 border-t border-border bg-background">
        <div className="mx-auto max-w-[1200px] px-5 py-16 sm:px-8">
          <h2 id="features-title" className="m-0 text-center text-page-title font-extrabold tracking-tight text-foreground sm:text-[2rem]">
            Features
          </h2>
          <p className="mx-auto mt-2 mb-10 max-w-xl text-center text-body text-muted-foreground">What DevLauch does for your team today.</p>
          <div className="grid gap-5 md:grid-cols-3">
            {FEATURES.map((f) => (
              <article key={f.title} className="rounded-card border border-border bg-surface p-6 shadow-card">
                <span className="mb-4 flex size-10 items-center justify-center rounded-control bg-primary-soft text-primary-text [&_svg]:size-5" aria-hidden="true">
                  {f.icon}
                </span>
                <h3 className="m-0 text-title-sm font-semibold text-foreground">{f.title}</h3>
                <p className="mt-2 mb-0 text-body text-muted-foreground">{f.body}</p>
              </article>
            ))}
          </div>
        </div>
      </section>

      {/* How it works */}
      <section id="how-it-works" aria-labelledby="how-title" className="scroll-mt-6 bg-surface">
        <div className="mx-auto max-w-[1200px] px-5 py-16 sm:px-8">
          <h2 id="how-title" className="m-0 text-center text-page-title font-extrabold tracking-tight text-foreground sm:text-[2rem]">
            How It Works
          </h2>
          <p className="mx-auto mt-2 mb-10 max-w-xl text-center text-body text-muted-foreground">
            Three steps, with a person approving anything that leaves your workspace.
          </p>
          <ol className="m-0 grid list-none gap-5 p-0 md:grid-cols-3">
            {STEPS.map((s, i) => (
              <li key={s.title} className="flex gap-4 rounded-card border border-border bg-surface p-6">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary-text text-body font-bold text-surface">{i + 1}</span>
                <div>
                  <h3 className="m-0 text-title-sm font-semibold text-foreground">{s.title}</h3>
                  <p className="mt-1.5 mb-0 text-body text-muted-foreground">{s.body}</p>
                </div>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {/* Pricing */}
      <section id="pricing" aria-labelledby="pricing-title" className="scroll-mt-6 border-t border-border bg-background">
        <div className="mx-auto max-w-[1200px] px-5 py-16 sm:px-8">
          <h2 id="pricing-title" className="m-0 text-center text-page-title font-extrabold tracking-tight text-foreground sm:text-[2rem]">
            Pricing
          </h2>
          <p className="mx-auto mt-2 mb-10 max-w-xl text-center text-body text-muted-foreground">
            Four plans, each with its own usage limits. After you sign in, Plan &amp; Usage shows your plan and your real usage.
          </p>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {PLANS.map((p) => (
              <div key={p} className="flex flex-col items-start gap-3 rounded-card border border-border bg-surface p-6 shadow-card">
                <h3 className="m-0 text-title font-bold text-foreground">{p}</h3>
                <p className="m-0 text-body-sm text-muted-foreground">Plan details and limits are shown in your workspace.</p>
              </div>
            ))}
          </div>
          <div className="mt-10 flex justify-center">
            <Link
              to="/signup"
              className="focus-ring inline-flex h-12 items-center gap-2 rounded-full bg-primary-text px-7 text-title-sm font-semibold text-surface no-underline hover:opacity-90"
            >
              Get Started Free
              <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </div>
        </div>
      </section>

      {/* About */}
      <section id="about" aria-labelledby="about-title" className="scroll-mt-6 bg-surface">
        <div className="mx-auto max-w-[820px] px-5 py-16 text-center sm:px-8">
          <h2 id="about-title" className="m-0 text-page-title font-extrabold tracking-tight text-foreground sm:text-[2rem]">
            About
          </h2>
          <p className="mx-auto mt-4 mb-0 text-title-sm leading-7 text-muted-foreground">
            DevLauch Growth Engine is a growth workspace for teams. Capture leads with a website widget, discover prospects
            from permitted public sources, run AI research for each project, and approve every outreach before it goes
            out. Important actions are recorded in an audit log.
          </p>
        </div>
      </section>

      <footer className="border-t border-border bg-background">
        <div className="mx-auto flex max-w-[1200px] flex-wrap items-center justify-between gap-3 px-5 py-6 text-body-sm text-muted-foreground sm:px-8">
          <span className="flex items-center gap-2 font-semibold text-foreground">
            <LogoMark className="h-4 w-5" />
            DevLauch Growth Engine
          </span>
          <span>© {new Date().getFullYear()} DevLauch</span>
        </div>
      </footer>
    </div>
  );
}
