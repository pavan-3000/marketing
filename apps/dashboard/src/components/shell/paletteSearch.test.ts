import { describe, expect, it } from "vitest";
import type { Campaign, Company, Lead } from "../../api/types";
import { searchRecords } from "./paletteSearch";

const P = "/tenants/t1/projects/p1";
const lead = (id: string, name: string | null, email: string | null, company: string | null): Lead => ({
  id, name, email, company, message: null, source: "import", status: "new", created_at: "2026-01-01T00:00:00Z",
});
const company = (id: string, name: string, domain: string | null): Company => ({
  id, tenant_id: "t1", project_id: "p1", name, domain, industry: null, size_range: null, notes: null, created_by: null,
  created_at: "", updated_at: "",
});
const campaign = (id: string, name: string): Campaign => ({
  id, tenant_id: "t1", project_id: "p1", name, channel: "email", objective: null, audience_description: null,
  status: "draft", scheduled_at: null, created_by: null, created_at: "", updated_at: "",
});

describe("Ctrl+K record search", () => {
  it("needs at least 2 characters", () => {
    expect(searchRecords({ leads: [lead("1", "Ana", null, null)] }, "a", P)).toEqual([]);
  });

  it("finds leads by name, email or company and links to the lead page", () => {
    const hits = searchRecords({ leads: [lead("1", "Ana Ruiz", "ana@acme.io", "Acme"), lead("2", "Bo", "bo@x.io", "Other")] }, "acme", P);
    expect(hits.map((h) => h.to)).toEqual([`${P}/leads/1`]);
  });

  it("finds companies by domain and campaigns by name", () => {
    const hits = searchRecords(
      { companies: [company("c1", "Northwind", "northwind.com")], campaigns: [campaign("k1", "Northwind spring launch")] },
      "northwind",
      P,
    );
    expect(hits.map((h) => [h.category, h.to])).toEqual([
      ["companies", `${P}/companies`],
      ["campaigns", `${P}/campaigns/k1`],
    ]);
  });

  it("shows at most 5 results per category", () => {
    const leads = Array.from({ length: 9 }, (_, i) => lead(String(i), `Lead ${i}`, null, "Acme"));
    expect(searchRecords({ leads }, "acme", P)).toHaveLength(5);
  });
});
