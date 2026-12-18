// Pure helpers for the first-time "set up your workspace" stepper
// (OnboardingPage.tsx). Kept separate so they're unit-testable.

export const GOAL_OPTIONS = [
  "Get more qualified leads",
  "Grow website traffic",
  "Turn more leads into customers",
  "Launch outreach campaigns",
  "Understand my market and competitors",
  "Improve marketing return on spend",
] as const;

export const INDUSTRY_SUGGESTIONS = ["SaaS / Software", "Agency", "Education", "Local services", "E-commerce", "Professional services", "Healthcare", "Manufacturing"];

export function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
}

/** The workspace `goals` text saved with PATCH /tenants/:id — chosen goals one per line, then any notes. Null when empty. */
export function goalsText(selected: string[], notes: string): string | null {
  const lines = selected.map((g) => `- ${g}`);
  const extra = notes.trim();
  const text = [lines.join("\n"), extra].filter(Boolean).join("\n\n");
  return text ? text.slice(0, 5000) : null;
}

/** Empty is fine (the website is optional); otherwise it must be a full http(s) address. */
export function isValidWebsite(value: string): boolean {
  const v = value.trim();
  if (!v) return true;
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/** Adds https:// when someone types just "acme.com". */
export function normalizeWebsite(value: string): string {
  const v = value.trim();
  if (!v || /^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return v;
  return `https://${v}`;
}

export interface OnboardingDraft {
  step: number;
  name: string;
  industry: string;
  slug: string;
  slugTouched: boolean;
  websiteUrl: string;
  goals: string[];
  notes: string;
}

export const EMPTY_DRAFT: OnboardingDraft = {
  step: 0,
  name: "",
  industry: "",
  slug: "",
  slugTouched: false,
  websiteUrl: "",
  goals: [],
  notes: "",
};

export const draftKey = (userId: string) => `devlauch.onboardingDraft.${userId}`;

export function readDraft(userId: string): OnboardingDraft {
  try {
    const raw = localStorage.getItem(draftKey(userId));
    if (!raw) return EMPTY_DRAFT;
    const d = JSON.parse(raw) as Partial<OnboardingDraft>;
    return {
      ...EMPTY_DRAFT,
      ...d,
      goals: Array.isArray(d.goals) ? d.goals.filter((g): g is string => typeof g === "string") : [],
      step: typeof d.step === "number" ? Math.min(Math.max(0, d.step), 4) : 0,
    };
  } catch {
    return EMPTY_DRAFT;
  }
}
