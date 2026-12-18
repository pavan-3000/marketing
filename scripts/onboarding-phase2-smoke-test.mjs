#!/usr/bin/env node
// Real, honest smoke test for Phase 2 of the onboarding wizard work — exercises
// real HTTP requests against a REAL running stack (same pattern as
// scripts/e2e-smoke-test.mjs). No mocking.
//
// Covers:
//   - A brand-new workspace applying the richer Step 1 fields end-to-end.
//   - GET /profile round-trips company_name/target_markets/goals/metadata.
//   - GET /ai-recommendations is honest when no provider is configured.
//   - Re-apply (idempotent) keeps ICP/rubric/sequence counts stable.
//   - A non-member hitting these routes gets 403/404, not a crash.
//   - Cross-tenant isolation: switching workspaces never leaks data.
//
// Run: node scripts/onboarding-phase2-smoke-test.mjs

const BASE = process.env.API_BASE_URL ?? "http://localhost:4000/api/v1";
let failed = false;

function pass(name, detail) {
  console.log(`PASS - ${name}${detail ? " (" + detail + ")" : ""}`);
}
function fail(name, detail) {
  failed = true;
  console.log(`FAIL - ${name}`);
  if (detail) console.log(`       ${detail}`);
}
function expect(cond, name, detail) {
  if (cond) pass(name);
  else fail(name, detail);
}
function rand(n = 8) {
  return Math.random().toString(36).slice(2, 2 + n);
}

async function call(method, path, { body, headers = {} } = {}) {
  const h = { "content-type": "application/json", ...headers };
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  const text = await res.text();
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
}

async function main() {
  console.log(`Target API: ${BASE}\n`);

  // 1. Register two users: A (owner, two tenants) and B (never a member of either).
  const emailA = `p2-${rand()}@example.com`;
  const emailB = `p2-${rand()}@example.com`;

  const regA = await call("POST", "/auth/register", {
    body: { email: emailA, password: "correct horse battery staple", fullName: "Phase2 User A" },
  });
  expect(regA.status === 201, "register user A", JSON.stringify(regA.body));
  const tokenA = regA.body?.accessToken;
  const authA = { Authorization: `Bearer ${tokenA}` };

  const regB = await call("POST", "/auth/register", {
    body: { email: emailB, password: "correct horse battery staple", fullName: "Phase2 User B" },
  });
  expect(regB.status === 201, "register user B (non-member)", JSON.stringify(regB.body));
  const tokenB = regB.body?.accessToken;
  const authB = { Authorization: `Bearer ${tokenB}` };

  if (!tokenA || !tokenB) {
    console.log("Cannot continue without both users. Aborting.");
    process.exit(1);
  }

  // 2. Workspace A (brand new) + project.
  const tenA = await call("POST", "/tenants", {
    headers: authA,
    body: { slug: `p2-a-${rand()}`, name: "Phase2 Workspace A", industry: "testing" },
  });
  expect(tenA.status === 201, "create tenant A", JSON.stringify(tenA.body));
  const tenantA = tenA.body?.tenant?.id;

  // Free plan allows only 1 project per tenant, and tenant creation appears
  // to auto-provision one — try creating one, and fall back to the
  // tenant's existing (auto-created) project if the plan limit says so.
  let projectA;
  const projA = await call("POST", `/tenants/${tenantA}/projects`, {
    headers: authA,
    body: { name: "Phase2 Project A", slug: `p2-proj-a-${rand()}` },
  });
  if (projA.status === 201) {
    pass("create project A");
    projectA = projA.body?.project?.id;
  } else {
    const listA = await call("GET", `/tenants/${tenantA}/projects`, { headers: authA });
    projectA = listA.body?.projects?.[0]?.id;
    expect(!!projectA, "fall back to tenant A's auto-created project (free-plan 1-project limit)", JSON.stringify(listA.body));
  }

  if (!tenantA || !projectA) {
    console.log("Cannot continue without tenant/project A. Aborting.");
    process.exit(1);
  }

  const applyBodyA = {
    website: "https://acme-smoke.example",
    offer: "We help B2B SaaS teams find their ICP faster.",
    industryTemplate: "saas",
    businessName: "Acme Smoke Co",
    businessDescription: "A revenue intelligence platform for B2B SaaS.",
    productsServices: "Forecasting, pipeline analytics, ICP scoring",
    targetGeography: ["United States", "Canada"],
    businessGoals: "Grow qualified pipeline 2x in 2 quarters",
    customerSegments: "RevOps leaders, VP Sales",
    marketInformation: "Competitive, crowded B2B SaaS analytics space",
  };

  // 3. Apply — brand-new workspace, no existing records.
  const applyA1 = await call("POST", `/tenants/${tenantA}/projects/${projectA}/onboarding/apply`, {
    headers: authA,
    body: applyBodyA,
  });
  expect(applyA1.status === 201, "POST /apply (first run, brand-new workspace)", JSON.stringify(applyA1.body));
  expect(
    (applyA1.body?.icpProfilesCreated ?? []).length === 3,
    "first apply creates 3 ICP profiles (saas template)",
    JSON.stringify(applyA1.body?.icpProfilesCreated),
  );

  // 4. GET /profile round-trips the richer fields honestly.
  const profileA = await call("GET", `/tenants/${tenantA}/projects/${projectA}/profile`, { headers: authA });
  expect(profileA.status === 200, "GET /profile succeeds", JSON.stringify(profileA.body));
  const p = profileA.body?.profile;
  expect(p?.company_name === "Acme Smoke Co", "profile.company_name saved", JSON.stringify(p));
  expect(
    Array.isArray(p?.target_markets) && p.target_markets.join(",") === "United States,Canada",
    "profile.target_markets saved as an array",
    JSON.stringify(p?.target_markets),
  );
  expect(p?.goals?.description === applyBodyA.businessGoals, "profile.goals.description saved", JSON.stringify(p?.goals));
  expect(
    p?.metadata?.businessDescription === applyBodyA.businessDescription &&
      p?.metadata?.productsServices === applyBodyA.productsServices &&
      p?.metadata?.customerSegments === applyBodyA.customerSegments &&
      p?.metadata?.marketInformation === applyBodyA.marketInformation,
    "profile.metadata carries description/products/segments/market info",
    JSON.stringify(p?.metadata),
  );

  // 5. GET /ai-recommendations — honest when no LLM provider is configured
  // in this running stack (confirmed separately: docker-compose.yml's api
  // service does not pass any *_API_KEY through to the container).
  const aiRec = await call("GET", `/tenants/${tenantA}/projects/${projectA}/onboarding/ai-recommendations`, {
    headers: authA,
  });
  expect(aiRec.status === 200, "GET /ai-recommendations succeeds", JSON.stringify(aiRec.body));
  expect(
    aiRec.body?.status === "not_configured" && Array.isArray(aiRec.body?.recommendations) && aiRec.body.recommendations.length === 0,
    "ai-recommendations honestly reports not_configured with no fabricated list",
    JSON.stringify(aiRec.body),
  );

  // 6. Re-apply (idempotent path) — counts must stay stable, no duplicates.
  const icpBefore = await call("GET", `/tenants/${tenantA}/projects/${projectA}/icp-profiles`, { headers: authA });
  const rubricsBefore = await call("GET", `/tenants/${tenantA}/projects/${projectA}/scoring-rubrics`, { headers: authA });
  const seqBefore = await call("GET", `/tenants/${tenantA}/projects/${projectA}/sequences`, { headers: authA });

  const applyA2 = await call("POST", `/tenants/${tenantA}/projects/${projectA}/onboarding/apply`, {
    headers: authA,
    body: { ...applyBodyA, businessGoals: "Grow qualified pipeline 3x in 2 quarters" }, // slightly different re-entry
  });
  expect(applyA2.status === 201, "POST /apply (re-apply / revisit)", JSON.stringify(applyA2.body));
  expect(
    (applyA2.body?.icpProfilesCreated ?? []).length === 0,
    "re-apply creates 0 NEW ICPs (all 3 already exist by name)",
    JSON.stringify(applyA2.body?.icpProfilesCreated),
  );

  const icpAfter = await call("GET", `/tenants/${tenantA}/projects/${projectA}/icp-profiles`, { headers: authA });
  const rubricsAfter = await call("GET", `/tenants/${tenantA}/projects/${projectA}/scoring-rubrics`, { headers: authA });
  const seqAfter = await call("GET", `/tenants/${tenantA}/projects/${projectA}/sequences`, { headers: authA });

  expect(
    icpBefore.body?.icpProfiles?.length === icpAfter.body?.icpProfiles?.length,
    "re-apply: ICP row count unchanged",
    `before=${icpBefore.body?.icpProfiles?.length} after=${icpAfter.body?.icpProfiles?.length}`,
  );
  expect(
    rubricsBefore.body?.scoringRubrics?.length === rubricsAfter.body?.scoringRubrics?.length,
    "re-apply: scoring rubric row count unchanged",
    `before=${rubricsBefore.body?.scoringRubrics?.length} after=${rubricsAfter.body?.scoringRubrics?.length}`,
  );
  expect(
    seqBefore.body?.sequences?.length === seqAfter.body?.sequences?.length,
    "re-apply: sequence row count unchanged",
    `before=${seqBefore.body?.sequences?.length} after=${seqAfter.body?.sequences?.length}`,
  );

  // Re-apply should also update the free-text profile fields (goals changed above).
  const profileA2 = await call("GET", `/tenants/${tenantA}/projects/${projectA}/profile`, { headers: authA });
  expect(
    profileA2.body?.profile?.goals?.description === "Grow qualified pipeline 3x in 2 quarters",
    "re-apply updates profile fields (goals) without duplicating rows",
    JSON.stringify(profileA2.body?.profile?.goals),
  );

  // 7. Workspace B: a tenant can only have one owner per account (confirmed
  // above), so a third user (C) owns it, invites user A in, and activates
  // that membership (owner/admin-only) — then every workspace-B check below
  // runs as user A, the same user who just used workspace A, to genuinely
  // test switching between two workspaces as one person.
  const emailC = `p2-${rand()}@example.com`;
  const regC = await call("POST", "/auth/register", {
    body: { email: emailC, password: "correct horse battery staple", fullName: "Phase2 User C (owns workspace B)" },
  });
  expect(regC.status === 201, "register user C (owns workspace B)", JSON.stringify(regC.body));
  const authC = { Authorization: `Bearer ${regC.body?.accessToken}` };

  const tenB = await call("POST", "/tenants", {
    headers: authC,
    body: { slug: `p2-b-${rand()}`, name: "Phase2 Workspace B", industry: "testing" },
  });
  expect(tenB.status === 201, "create tenant B (owned by user C)", JSON.stringify(tenB.body));
  const tenantB = tenB.body?.tenant?.id;

  const inviteA = await call("POST", `/tenants/${tenantB}/memberships`, {
    headers: authC,
    body: { email: emailA, role: "admin" },
  });
  expect(inviteA.status === 201, "user C invites user A into workspace B", JSON.stringify(inviteA.body));
  const membershipAinB = inviteA.body?.membership?.id;

  const activateA = await call("PATCH", `/tenants/${tenantB}/memberships/${membershipAinB}`, {
    headers: authC,
    body: { status: "active" },
  });
  expect(activateA.status === 200, "user C activates user A's membership in workspace B", JSON.stringify(activateA.body));

  let projectB;
  const projB = await call("POST", `/tenants/${tenantB}/projects`, {
    headers: authC,
    body: { name: "Phase2 Project B", slug: `p2-proj-b-${rand()}` },
  });
  if (projB.status === 201) {
    pass("create project B");
    projectB = projB.body?.project?.id;
  } else {
    const listB = await call("GET", `/tenants/${tenantB}/projects`, { headers: authC });
    projectB = listB.body?.projects?.[0]?.id;
    expect(!!projectB, "fall back to tenant B's auto-created project (free-plan 1-project limit)", JSON.stringify(listB.body));
  }

  // No profile/ICPs applied yet in workspace B — confirm it never sees workspace A's data.
  const profileB = await call("GET", `/tenants/${tenantB}/projects/${projectB}/profile`, { headers: authA });
  expect(profileB.status === 200 && profileB.body?.profile === null, "workspace B has no profile of its own yet", JSON.stringify(profileB.body));

  const icpB = await call("GET", `/tenants/${tenantB}/projects/${projectB}/icp-profiles`, { headers: authA });
  expect(
    icpB.status === 200 && (icpB.body?.icpProfiles ?? []).length === 0,
    "workspace B's ICP list is empty (no leak from workspace A)",
    JSON.stringify(icpB.body),
  );

  // Attempting to reach project A's data through tenant B's URL segment must not leak it either.
  const crossReach = await call("GET", `/tenants/${tenantB}/projects/${projectA}/profile`, { headers: authA });
  expect(
    crossReach.status === 404 || crossReach.status === 403,
    "project A is not reachable under tenant B's URL (no cross-tenant project lookup)",
    `status=${crossReach.status} body=${JSON.stringify(crossReach.body)}`,
  );

  // 8. Permissions: user B (never added to tenant A) must get 403/404, not a crash or a data leak.
  const bTemplates = await call("GET", `/tenants/${tenantA}/projects/${projectA}/onboarding/templates`, { headers: authB });
  expect(
    bTemplates.status === 403 || bTemplates.status === 404,
    "non-member user B is denied on GET /onboarding/templates",
    `status=${bTemplates.status} body=${JSON.stringify(bTemplates.body)}`,
  );

  const bApply = await call("POST", `/tenants/${tenantA}/projects/${projectA}/onboarding/apply`, {
    headers: authB,
    body: applyBodyA,
  });
  expect(
    bApply.status === 403 || bApply.status === 404,
    "non-member user B is denied on POST /onboarding/apply",
    `status=${bApply.status} body=${JSON.stringify(bApply.body)}`,
  );

  const bAi = await call("GET", `/tenants/${tenantA}/projects/${projectA}/onboarding/ai-recommendations`, { headers: authB });
  expect(
    bAi.status === 403 || bAi.status === 404,
    "non-member user B is denied on GET /ai-recommendations",
    `status=${bAi.status} body=${JSON.stringify(bAi.body)}`,
  );

  console.log(`\n${failed ? "SOME CHECKS FAILED" : "ALL CHECKS PASSED"}`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
