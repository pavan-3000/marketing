// Static copy for the four My Workspace overview pages (Acquisition,
// Marketing, Engagement, Sales & CRM): what each area is for, what each of
// its pages does, and the guided step-by-step flow through them. Only copy
// lives here — every number on the pages comes from existing GET endpoints.
// Module ids match navConfig.ts item ids, so the page lists exactly the
// pages the sidebar shows for that section (including "Coming soon" ones).

export type AreaId = "acquisition" | "marketing" | "engagement" | "sales";

export const AREA_IDS: AreaId[] = ["acquisition", "marketing", "engagement", "sales"];

/** Route segment of each overview page, relative to the project base path. */
export const AREA_SEGMENT: Record<AreaId, string> = {
  acquisition: "acquisition",
  marketing: "marketing",
  engagement: "engagement",
  sales: "sales-crm",
};

export function areaPath(area: AreaId, projectBasePath: string): string {
  return `${projectBasePath}/${AREA_SEGMENT[area]}`;
}

export interface AreaCopy {
  title: string;
  /** One sentence: what this area does for the business. */
  purpose: string;
  /** Heading + sentence for the "how it works together" flow. */
  flowTitle: string;
  flowIntro: string;
}

export const AREA_COPY: Record<AreaId, AreaCopy> = {
  acquisition: {
    title: "Acquisition",
    purpose: "Find the right businesses, learn about them, and line up the best ones for outreach.",
    flowTitle: "From ideal customer to a ready-to-contact list",
    flowIntro: "Follow these steps in order. Each one feeds the next, so you never have to jump between pages to finish one task.",
  },
  marketing: {
    title: "Marketing",
    purpose: "Bring people to you: understand your market, publish useful content, get found and turn visits into leads.",
    flowTitle: "How these pages work together to create inbound demand",
    flowIntro: "Research tells you what to say, content and SEO bring visitors, and landing pages turn them into leads.",
  },
  engagement: {
    title: "Engagement",
    purpose: "Talk to your leads by email, chat and social — always with your approval before anything is sent.",
    flowTitle: "Create a campaign, step by step",
    flowIntro: "Nothing is ever sent automatically. Every send, publish or connect step asks you to confirm first and shows exactly what will go out.",
  },
  sales: {
    title: "Sales & CRM",
    purpose: "Follow every lead on the way to becoming a customer: meetings, deals, and the revenue they bring.",
    flowTitle: "The journey from lead to customer",
    flowIntro: "Each count below comes from your own pipeline. Open a stage to see the people in it.",
  },
};

/** Plain-language description of each page, by navConfig item id. */
export const MODULE_DESCRIPTIONS: Record<string, string> = {
  // Acquisition
  discovery: "Search for businesses that match your ideal customer, see their score and fit, and add them as prospects.",
  prospecting: "Saved searches that keep finding new prospects for you.",
  leads: "Every prospect and lead in one list, with status and score.",
  "priority-queue": "Your best-fit leads for today, ready for outreach.",
  "lead-intelligence": "Enrich a lead with company facts, verify contacts and spot buying signals.",
  "icp-builder": "Describe your ideal customer in one place.",
  "qualified-leads": "Companies that passed every qualification check — a verified company, a real decision-maker and a usable verified contact.",
  // Marketing
  "market-intelligence": "Analyze your website, track competitors and find keyword opportunities in one workspace.",
  "landing-pages": "Build pages and forms that turn visitors into leads.",
  "content-strategy": "Plan the topics and articles your customers are searching for.",
  seo: "Find technical problems that stop search engines from showing your site.",
  "competitor-monitoring": "Get notified when a competitor changes their site or offer.",
  conversion: "Review a page and get changes that help more visitors sign up.",
  "social-calendar": "Plan and schedule social posts in one calendar.",
  "lead-magnets": "Guides and checklists people swap their email for.",
  // Engagement
  campaigns: "Write, review and send email campaigns to chosen leads.",
  "email-outreach": "One-to-one email outreach to single leads.",
  "follow-ups": "Automatic reminders and follow-up emails after no reply.",
  chatbot: "An AI assistant that answers visitor questions on your website.",
  widget: "Add the chat and lead form to your website.",
  listmonk: "Connect Listmonk to send newsletters and email campaigns.",
  chatwoot: "Connect Chatwoot to answer website chats in one inbox.",
  postiz: "Connect Postiz to publish your social posts.",
  "sending-setup": "Set up your sending domain and email account before anything goes out.",
  // Sales & CRM
  pipeline: "Move deals through stages and keep track of meetings.",
  companies: "All the companies you work with and their people.",
  crm: "Pipeline, deals won and lost, meetings and overdue tasks at a glance.",
  revenue: "See where revenue comes from and what to expect next.",
  contacts: "Every person you're in touch with.",
  meetings: "Upcoming meetings and follow-up tasks.",
  "deal-health": "Spot deals that are stuck or at risk.",
};

export interface WorkflowStepCopy {
  key: string;
  title: string;
  /** What the person does in this step. */
  what: string;
  /** What they get once the step is done. */
  result: string;
  /** navConfig item id of the page that does this step. */
  moduleId: string;
  /** Button label. */
  cta: string;
}

export const AREA_WORKFLOWS: Record<AreaId, WorkflowStepCopy[]> = {
  acquisition: [
    { key: "icp", title: "Describe your ideal customer", what: "Pick the industries, company sizes and roles you sell to.", result: "Every later step targets the same customers.", moduleId: "project-setup", cta: "Set up ideal customer" },
    { key: "discover", title: "Discover businesses", what: "Search sources for businesses that match.", result: "A list of new prospects.", moduleId: "discovery", cta: "Find businesses" },
    { key: "enrich", title: "Enrich prospects", what: "Add company facts and contact details to each prospect.", result: "Prospects you actually know something about.", moduleId: "lead-intelligence", cta: "Enrich leads" },
    { key: "verify", title: "Verify contacts", what: "Check the email addresses before anyone writes to them.", result: "Fewer bounced emails and a safer sender reputation.", moduleId: "lead-intelligence", cta: "Verify contacts" },
    { key: "score", title: "Score leads", what: "Rate each lead against your ideal customer.", result: "You know which leads are worth your time.", moduleId: "discovery", cta: "Score leads" },
    { key: "prioritize", title: "Work the Priority Queue", what: "Start with today's best-fit leads.", result: "A short, ready-to-contact list every day.", moduleId: "priority-queue", cta: "Open Priority Queue" },
  ],
  marketing: [
    { key: "research", title: "Understand your market", what: "Analyze your website, then add competitors and see how they position themselves.", result: "Clear ideas on what to say differently.", moduleId: "market-intelligence", cta: "Research your market" },
    { key: "plan", title: "Plan your content", what: "Choose topics your customers search for.", result: "A content plan you can follow week by week.", moduleId: "content-strategy", cta: "Plan content" },
    { key: "found", title: "Get found in search", what: "Run a technical SEO check on your site.", result: "Problems fixed that hide you from search results.", moduleId: "seo", cta: "Check SEO" },
    { key: "capture", title: "Capture leads", what: "Publish a landing page with a sign-up form.", result: "Visitors become leads you can follow up.", moduleId: "landing-pages", cta: "Build a landing page" },
    { key: "share", title: "Share it on social", what: "Schedule posts that point people to your pages.", result: "Steady traffic without posting by hand.", moduleId: "social-calendar", cta: "Plan social posts" },
    { key: "improve", title: "Improve conversion", what: "Review a page and apply the suggested changes.", result: "More of the same visitors sign up.", moduleId: "conversion", cta: "Review a page" },
  ],
  engagement: [
    { key: "sending", title: "Set up sending", what: "Connect your sending domain and email account.", result: "Emails come from you and reach the inbox.", moduleId: "sending-setup", cta: "Set up sending" },
    { key: "channels", title: "Connect your channels", what: "Connect the email, chat and social tools you use.", result: "Campaigns can go out on those channels.", moduleId: "integrations", cta: "Open integrations" },
    { key: "create", title: "Create a campaign", what: "Pick the leads and write the message.", result: "A draft campaign — nothing is sent yet.", moduleId: "campaigns", cta: "Create a campaign" },
    { key: "approve", title: "Review and approve", what: "Check the content, recipients and sender, then approve.", result: "Only approved campaigns can be sent.", moduleId: "campaigns", cta: "Review drafts" },
    { key: "send", title: "Send when you're ready", what: "Confirm the send in the final check.", result: "Your message goes out and replies start coming in.", moduleId: "campaigns", cta: "Open campaigns" },
  ],
  sales: [],
};

/** Workflow pages that live outside the area's own sidebar section. */
export const EXTRA_MODULE_LABELS: Record<string, string> = {
  "project-setup": "Project Setup",
  integrations: "Integrations",
};
