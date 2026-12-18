// Short, plain-language help for module pages, shown in the shared
// PageHeader: what the page does, why it matters, when to use it, what you
// need first, what you get, and where it sits in the product. Keyed by the
// navConfig.ts item id so the header can also link back to its area.
import type { JourneyStageKey } from "../../api/types";
import type { AreaId } from "../../pages/workspace/areaConfig";

export interface PageGuide {
  title: string;
  description: string;
  why: string;
  when: string;
  needs: string;
  result: string;
  /** Honest caveats about how the page works today. */
  notes?: string[];
  area: AreaId;
  stage: JourneyStageKey;
}

export const PAGE_GUIDES: Record<string, PageGuide> = {
  discovery: {
    title: "Prospect Discovery",
    description: "Find and qualify your next customers.",
    why: "Only prospects with verified identity, decision-maker and contact evidence are safe to act on.",
    when: "When you need more businesses to contact, or you're starting in a new industry or city.",
    needs: "An approved ICP, plus an industry and location to search.",
    result: "A list of discovered organizations moving through a structured qualification process — company identity verification, decision-maker relevance and contact verification — with the evidence behind each step.",
    notes: [
      "Running a source searches live and saves exactly what it finds. Results depend on what's configured and available for that industry and location today.",
      "Pick a listed industry, or type a custom term if yours isn't on the list — a custom term outside the built-in category list may return fewer or no results.",
      "Only prospects that pass all three checks — a verified company, a relevant decision-maker and a usable verified contact — qualify to advance on Qualified Leads.",
      "Score, fit (high/medium/low) and a \"why\" explanation show once a prospect is promoted to a lead and scored. Edit the scoring rubric from the \"Scoring rubric\" button in this page's header.",
    ],
    area: "acquisition",
    stage: "lead_generation",
  },
  "qualified-leads": {
    title: "Qualified Leads",
    description: "Every discovered organization that genuinely passes all three real qualification requirements — a verified company, a relevant decision-maker, and a usable verified contact.",
    why: "A strict pass/fail gate, not a score, is what tells you a prospect is actually ready to promote to the CRM.",
    when: "Whenever weekly discovery automation runs, or after promoting a batch of discovered organizations.",
    needs: "An approved ICP and at least one completed discovery run.",
    result: "A clear queue of qualified, disqualified and already-promoted prospects with the backend's own reasons for each.",
    notes: [
      "This is a separate concept from the 0–100 lead-fit score on Lead Discovery — a lead can be high-fit but still not \"qualified\" if its contact was never verified.",
      "\"Promote to CRM\" uses the same existing promote-to-lead action as Lead Discovery — there is no separate promotion path here.",
    ],
    area: "acquisition",
    stage: "lead_generation",
  },
  "icp-builder": {
    title: "ICP Workspace",
    description: "Create, review and approve the ideal customer profiles that prospect discovery and qualification target.",
    why: "Discovery and qualification only run against an APPROVED ICP — an unreviewed draft never silently goes live.",
    when: "Before turning on weekly discovery automation, and any time your ideal customer changes.",
    needs: "Nothing extra to start manually. An AI-suggested starting point is available from Market Intelligence's Growth Analysis when a provider is configured.",
    result: "A clear list of draft, approved and archived ICP profiles, with the one currently used by weekly discovery automation clearly marked.",
    notes: [
      "Editing an approved profile returns it to draft — a human must re-approve the new criteria before automation uses it again.",
      "Archiving the ICP currently wired to weekly automation pauses that automation rather than silently switching it to a different ICP.",
    ],
    area: "acquisition",
    stage: "icp",
  },
  "priority-queue": {
    title: "Priority Queue",
    description: "Your leads ranked by score, best fit first, so you always know who to contact next.",
    why: "Your time goes to the leads most likely to become customers.",
    when: "Every day, before outreach.",
    needs: "Leads, ideally scored using the scoring rubric (open it from this page's header, or from Lead Discovery).",
    result: "A short list of today's top leads, plus every lead sorted by score and fit.",
    notes: [
      "Leads without a score are still listed, after scored ones, marked \"Score unavailable\" — never given a made-up number.",
      "The scoring rubric itself (what makes a lead a good fit) no longer has its own page — edit it from the \"Scoring rubric\" button here or on Lead Discovery.",
    ],
    area: "acquisition",
    stage: "lead_generation",
  },
  campaigns: {
    title: "Campaigns",
    description: "Plan, launch and measure campaigns that turn attention into customers.",
    why: "A campaign keeps the message, the audience and the approval in one place.",
    when: "When you're ready to contact a group of leads.",
    needs: "Leads to target. For email, a sending setup. AI generation also needs an LLM provider configured.",
    result: "A draft campaign that a teammate can approve.",
    notes: [
      "Approving a campaign doesn't send or publish anything by itself. Every send asks you to confirm first.",
      "An AI-generated proposal is never auto-approved — it's a draft like any other, and you can edit, regenerate or reject it before submitting.",
    ],
    area: "engagement",
    stage: "marketing_engagement",
  },
  pipeline: {
    title: "Sales Conversion",
    description:
      "Turn a qualified lead into a deal, move it through your pipeline, schedule meetings and tasks, and track it to won or lost revenue — all in one workspace.",
    why: "This is where a qualified prospect actually becomes a paying customer.",
    when: "Whenever a lead is qualified, and each time a deal needs to move forward.",
    needs: "A qualified lead.",
    result: "A live pipeline, meetings, follow-up tasks, deal health, and real revenue reporting.",
    notes: [
      "Moving a deal or recording a meeting outcome can create follow-up tasks automatically.",
      "Calendar booking isn't connected, so meetings are recorded by hand.",
    ],
    area: "sales",
    stage: "sales_conversion",
  },
  prospecting: {
    title: "Prospecting Campaigns",
    description: "Group your discovery work into named campaigns with a goal, so you can see what each one actually found.",
    why: "You can tell which searches bring in useful leads and which don't.",
    when: "When you start a new push for prospects, such as a new industry, city or offer.",
    needs: "A campaign name. A goal and target customer profile are optional.",
    result: "Each campaign's results, counted from the businesses, contacts and leads it really found.",
    notes: ["Result counts are worked out live from your real records, never estimated."],
    area: "acquisition",
    stage: "lead_generation",
  },
  "landing-pages": {
    title: "Landing Pages",
    description: "Build simple pages with a sign-up form that turn visitors into leads.",
    why: "A focused page with one clear offer converts more visitors than a general website.",
    when: "When you launch an offer or campaign and need a place to send people.",
    needs: "A page address (slug) and the copy you want on the page.",
    result: "A page you can publish, with form sign-ups arriving as leads.",
    notes: [
      "Sections are built from fixed templates filled with your business profile and the copy you enter. They are not written by AI.",
      "A custom domain is only saved here. Its DNS isn't set up for you.",
    ],
    area: "marketing",
    stage: "marketing_engagement",
  },
  seo: {
    title: "Technical SEO",
    description: "Check your website for broken links, missing page titles and descriptions, and sitemap or robots problems.",
    why: "Search engines rank pages lower when they're broken or poorly described.",
    when: "After launching or changing your website, and every so often after that.",
    needs: "Your website's domain.",
    result: "A list of the problems found on each page, so you know what to fix.",
    notes: [
      "Reads your sitemap.xml and robots.txt, checks every listed page (or just the homepage without a sitemap), and reviews titles and descriptions.",
      "Page speed scores appear only when Google PageSpeed Insights is set up. They are never made up.",
    ],
    area: "marketing",
    stage: "market_intelligence",
  },
  "sending-setup": {
    title: "Sending Setup",
    description: "Check that your email sending domains are set up correctly before you send anything.",
    why: "Emails from a badly set up domain land in spam or get blocked.",
    when: "Before your first email campaign, and whenever you add a new sending domain.",
    needs: "A domain you send email from. The DKIM selector comes from your email provider.",
    result: "Real SPF, DKIM and DMARC checks, warm-up limits and bounce/complaint tracking for each domain.",
    notes: [
      "This page only checks whether a domain is ready. It never sends email.",
      "The DKIM selector depends on your email provider and can't be guessed.",
    ],
    area: "engagement",
    stage: "marketing_engagement",
  },
  "email-outreach": {
    title: "Email Outreach",
    description: "Draft a personalized message for a lead from its own real evidence, then send it for approval.",
    why: "Personalized outreach converts better than generic copy, but nothing goes out without a human reviewing it first.",
    when: "After a lead has a score, a buying signal, or an ICP match — or whenever you want to reach out by hand.",
    needs: "A lead. A score, buying signal or ICP match on file (or your own evidence summary).",
    result: "A reviewable draft per channel, with any eligibility problem (suppressed, no consent, blocked country) shown up front.",
    notes: [
      "Approving a draft here only clears the approval gate. It never sends anything — only Follow-up Sequences' engine sends, and only when a real provider confirms it.",
      "A claim that can't be backed by this lead's real evidence is dropped, never fabricated.",
    ],
    area: "engagement",
    stage: "marketing_engagement",
  },
  "follow-ups": {
    title: "Outreach & Client Acquisition",
    description: "Turn qualified prospects into meaningful business conversations and revenue opportunities.",
    why: "Context-aware, AI-assisted personalization and follow-ups reach more qualified prospects than a single one-off message, while human approval, consent management and suppression controls keep every message safe to send.",
    when: "Once you've described your ideal customer and want qualified leads moved through a tracked, multi-step outreach cadence.",
    needs: "At least one lead to enroll. An approved message draft per enrolled lead (auto-generated from their real evidence, then reviewed) before any email/WhatsApp step can send.",
    result: "Leads enrolled and advancing step by step, call/LinkedIn steps as CRM tasks, and a real send only when a provider is configured, the draft is approved, and eligibility checks pass.",
    notes: [
      "A sequence is draft -> pending approval -> active — never live until a human (owner/admin/marketer) approves it, same as campaigns.",
      "Every step's day offset, type and order is yours to set — nothing about the cadence is fixed, and AI generation proposes structure only, never fabricated message copy.",
      "A step with no approved draft, no configured provider, or a suppressed/ineligible contact is skipped, never faked as sent.",
      "Any reply from the lead halts the whole sequence, no matter how it's classified — replies are automatically classified to recommend the next best action, not to act on their own.",
      "Bounces and unsubscribes feed this project's suppression list, and every conversation stays connected to your CRM and acquisition analytics — including meeting bookings, opportunity creation and revenue attribution back to the sequence that drove them.",
    ],
    area: "engagement",
    stage: "outreach",
  },
  companies: {
    title: "Companies",
    description: "Keep one record per company you work with, and see the contacts that belong to it.",
    why: "Deals and conversations make more sense when you can see the whole company, not just one person.",
    when: "When you start working with a business, or want to group contacts by company.",
    needs: "A company name. The website domain is optional.",
    result: "A company list with each company's contacts.",
    notes: ["These are separate from the company name a lead may have typed into a form."],
    area: "sales",
    stage: "sales_conversion",
  },
  "lead-intelligence": {
    title: "Lead Intelligence",
    description:
      "Understand which companies are most likely to become your customers. Explore company fit, decision-makers, buying signals, and evidence-backed recommendations before reaching out.",
    why: "You know why a company is worth your time before you reach out — and who to talk to.",
    when: "Before contacting an important lead, or when a score surprises you.",
    needs: "At least one lead in this project, and an ideal customer profile for the fit check.",
    result: "A plain explanation of why each company is or isn't a good fit, who the decision-makers are, and what to do next.",
    notes: [
      "Every company here is a real lead in this project — select one from the list, no internal ID needed.",
      "Works alongside Lead Scoring rubrics. It doesn't replace them — ICP fit and rubric score are shown separately.",
      "Buying signals come only from public pages already collected. Nothing is guessed.",
      "No leads yet? Find real businesses that match your ICP in Prospect Discovery first.",
    ],
    area: "acquisition",
    stage: "icp",
  },
  "market-intelligence": {
    title: "Market Intelligence",
    description: "Understand your business, competitors and market opportunities in one workspace.",
    why: "Knowing what you sell, who else sells it, and what they say helps you decide what to build, say and target next.",
    when: "When setting up a new project, after big changes to your website, and regularly to catch what competitors change.",
    needs: "Your website's domain to start. Adding competitors and running their analysis unlocks keyword comparisons and discovery.",
    result: "A website analysis with your products, value propositions and audience; a tracked competitor list with analysis status; discovered candidate competitors; keyword gaps between your site and competitors; and real, evidence-backed positioning insights.",
    notes: [
      "Combines what used to be two separate pages (Growth Analyzer and Competitor Intelligence) into five tabs: Overview, Website Analysis, Competitors, Keyword Opportunities, and Insights & Reports.",
      "Website analysis and competitor crawling use fixed text rules, not AI writing — only the optional per-competitor AI brief genuinely calls an AI provider, and says so honestly when one isn't configured.",
      "Keyword numbers are real term frequency counted from crawled pages, never search-volume or ranking data from a paid SEO tool.",
      "Discovery never invents or auto-adds a candidate — you review and choose what to track.",
    ],
    area: "marketing",
    stage: "market_intelligence",
  },
  "content-strategy": {
    title: "Content Strategy",
    description: "Create a 30-day plan of LinkedIn posts, blogs and emails from your business profile.",
    why: "A steady plan keeps you visible without deciding what to post every day.",
    when: "At the start of each month, or when you start talking to a new kind of customer.",
    needs: "Your value proposition and industry. Picking an ideal customer profile adds its real pain points.",
    result: "A dated content plan you can review and edit.",
    notes: [
      "Plans are built from templates using your own data. No AI is used by default.",
      "Optional AI polishing of blog posts only works when an AI key is set up and your monthly budget allows. Otherwise the template text stays.",
    ],
    area: "marketing",
    stage: "marketing_engagement",
  },
  crm: {
    title: "CRM Dashboard",
    description: "Totals for your deals, meetings, follow-up tasks and won customers in one place.",
    why: "See how sales are going at a glance.",
    when: "At the start of the day or week, to check on sales.",
    needs: "Deals and meetings recorded in Sales Pipeline.",
    result: "Real totals and your list of customers.",
    notes: ["Every number is counted from your records. Nothing is estimated."],
    area: "sales",
    stage: "sales_conversion",
  },
  "competitor-monitoring": {
    title: "Competitor Monitoring",
    description: "Pull pricing plans, products and customer stories from any web page, yours or a competitor's.",
    why: "See exactly how competitors price and present themselves, with proof.",
    when: "When planning your pricing or offer, or checking what a competitor changed.",
    needs: "The address of the page to read.",
    result: "Pricing, products and case studies, each with the exact source text, page and time it was read.",
    notes: [
      "Reading runs in the background, so results can take a moment.",
      "If a page fails to load or has no matching content, it says so. Nothing is guessed.",
    ],
    area: "marketing",
    stage: "market_intelligence",
  },
  conversion: {
    title: "Conversion Optimization",
    description: "Check a landing page for a clear sign-up path, such as a button or form, and basic content.",
    why: "Visitors who can't easily act won't become leads.",
    when: "Before sending traffic to a page, or when a page isn't bringing in leads.",
    needs: "The page's web address.",
    result: "What the page is missing, plus experiments you can record results for.",
    notes: ["Uses simple text checks on the live page. If the page can't be reached, it says so."],
    area: "marketing",
    stage: "growth_optimization",
  },
  "social-calendar": {
    title: "Social Content Calendar",
    description: "Plan and draft social posts that are published through Postiz.",
    why: "Regular posting keeps your business in front of the right people.",
    when: "When planning the coming weeks of social posts.",
    needs: "Postiz connected, plus the post text and date.",
    result: "A calendar of drafted posts waiting for approval.",
    notes: [
      "Every post needs a person to approve it in the approvals queue before it's published.",
      "This page never publishes directly.",
    ],
    area: "marketing",
    stage: "marketing_engagement",
  },
  revenue: {
    title: "Revenue Intelligence",
    description: "See each campaign's path from leads to meetings, deals won and recorded revenue, with cost and return.",
    why: "You learn which campaigns actually make money.",
    when: "When deciding where to spend more time or budget.",
    needs: "Campaigns with recorded spend, and deals marked as won.",
    result: "Revenue, cost per customer and return for each campaign.",
    notes: ["A campaign without recorded spend or won deals shows \"Not available\" instead of a guessed number."],
    area: "sales",
    stage: "sales_conversion",
  },
  widget: {
    title: "Website Lead Capture Studio",
    description: "Create a simple contact form for your website. Visitors can share their details, tell you what they need and become leads in your DevLauch workspace. No coding required.",
    why: "Visitors to your site can become leads without leaving the page.",
    when: "Before adding a form to your website, or to change what it asks or how it looks.",
    needs: "A booking link if you want visitors to book a call after signing up.",
    result: "Leads from your website, each tagged with the campaign and site they came from.",
    notes: ["Campaign tags come from the web address and referring site of the page the form sits on."],
    area: "engagement",
    stage: "marketing_engagement",
  },
  chatbot: {
    title: "AI Chatbot",
    description: "A chat box for your website that answers visitor questions from your approved answers and captures interested visitors as leads.",
    why: "Visitors get answers at any hour, and interested ones become leads.",
    when: "Once you have common questions and answers ready to share.",
    needs: "A few approved questions and answers, and the qualifying question you want to ask.",
    result: "Website conversations and, with the visitor's consent, new leads.",
    notes: [
      "It only answers from the approved entries on this page, by matching keywords. It doesn't make up answers.",
      "A visitor becomes a lead only after they agree.",
    ],
    area: "engagement",
    stage: "marketing_engagement",
  },
  listmonk: {
    title: "Listmonk",
    description: "Connect your Listmonk email service so your email lists and campaigns can be used here.",
    why: "Email campaigns need a real sending service behind them.",
    when: "Before running email campaigns.",
    needs: "Your own Listmonk server address and login details.",
    result: "Your Listmonk lists and campaigns shown in this project.",
    notes: ["Listmonk runs as your own separate service. Connecting asks you to confirm first."],
    area: "engagement",
    stage: "marketing_engagement",
  },
  chatwoot: {
    title: "Chatwoot",
    description: "Connect Chatwoot live chat so contacts from website conversations show up in your Leads.",
    why: "People who chat with you are often your warmest leads.",
    when: "When you use Chatwoot for live chat on your website.",
    needs: "Your own Chatwoot server and its access details.",
    result: "Chatwoot contacts synced into this project's Leads, plus a chat snippet for your site.",
    notes: ["Chatwoot runs as its own separate service and is never merged into DevLauch."],
    area: "engagement",
    stage: "marketing_engagement",
  },
  postiz: {
    title: "Postiz",
    description: "Connect Postiz so approved social posts can be scheduled and published.",
    why: "Social posts from your content calendar need a service that publishes them.",
    when: "Before using the Social Content Calendar.",
    needs: "The API key of a Postiz organization you've already created.",
    result: "Your connected social accounts, ready for approved posts.",
    notes: [
      "Postiz runs as your own separate service. One Postiz organization links to one workspace.",
      "Posts are only published after someone approves them.",
    ],
    area: "engagement",
    stage: "marketing_engagement",
  },
  // Note: "integrations" intentionally has no entry here. navConfig.ts
  // places that nav item under the "Settings" group (not inside a tagged
  // My Workspace section — see withSections()/WORKSPACE_SECTIONS there),
  // so it structurally doesn't fit this file's "belongs to a My Workspace
  // area" contract (enforced by pageGuides.test.ts: every guide's item
  // must have `item.section === guide.area`). IntegrationsPage.tsx builds
  // its own header instead of using PageHeader/moduleCrumbs for this
  // reason — navConfig.ts is owned by concurrent work this session and is
  // not touched here to force it into a section it isn't in.
};
