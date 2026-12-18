import { describe, it, expect } from "vitest";
import { AisheDirectoryConnector } from "../src/connectors/aisheDirectoryConnector.js";

const SAMPLE_CSV = [
  "AISHE Code,Name of the Institution,State,District,Year of Establishment,Location,College Type,Management,Affiliated University Name,Affiliated University Type",
  'C-12345,"Indian Institute of Engineering, Pune",Maharashtra,Pune,1985,Urban,Engineering,Government,University of Pune,State University',
  "C-67890,National College of Arts,Karnataka,Bengaluru,1962,Urban,Arts,Private Aided,Bangalore University,State University",
  'C-11111,"Ambiguous Engineering College",Maharashtra,Nagpur,1990,Urban,Engineering,Private Unaided,Nagpur University,State University',
  'C-22222,"Ambiguous Engineering College",Gujarat,Surat,1992,Urban,Engineering,Private Unaided,Gujarat University,State University',
].join("\n");

function fakeReadFile(files: Record<string, string>): (path: string) => Promise<string> {
  return async (path: string) => {
    if (path in files) return files[path];
    throw Object.assign(new Error(`ENOENT: no such file ${path}`), { code: "ENOENT" });
  };
}

describe("AisheDirectoryConnector", () => {
  it("reports not_configured (no network call, no fabricated match) when no snapshot path is set", async () => {
    const connector = new AisheDirectoryConnector({ snapshotPath: undefined, readFileImpl: fakeReadFile({}) });
    const outcome = await connector.lookup("Any College");
    expect(outcome.status).toBe("not_configured");
    expect(outcome.record).toBeNull();
    expect(outcome.reason).toMatch(/AISHE_DIRECTORY_SNAPSHOT_PATH/);
  });

  it("reports not_configured when the configured snapshot path cannot be read", async () => {
    const connector = new AisheDirectoryConnector({
      snapshotPath: "/does/not/exist.csv",
      readFileImpl: fakeReadFile({}),
    });
    const outcome = await connector.lookup("Any College");
    expect(outcome.status).toBe("not_configured");
  });

  it("matches a real row by name and extracts only the fields the dataset actually publishes", async () => {
    const connector = new AisheDirectoryConnector({
      snapshotPath: "/snapshots/aishe.csv",
      readFileImpl: fakeReadFile({
        "/snapshots/aishe.csv": SAMPLE_CSV,
        "/snapshots/aishe.csv.meta.json": JSON.stringify({ datasetUpdatedLabel: "27 Nov 2026" }),
      }),
    });

    const outcome = await connector.lookup("Indian Institute of Engineering, Pune");
    expect(outcome.status).toBe("matched");
    expect(outcome.record).toMatchObject({
      publishedName: "Indian Institute of Engineering, Pune",
      category: "Engineering",
      sourceIdentifier: "C-12345",
    });
    expect(outcome.record?.location).toContain("Pune");
    expect(outcome.record?.recognitionStatus).toContain("University of Pune");
    // AISHE's documented columns do not include a website field — must stay null, never guessed.
    expect(outcome.record?.officialWebsite).toBeNull();
    expect(outcome.sourceVersion).toBe("27 Nov 2026");
    expect(outcome.sourceUrl).toMatch(/^https:\/\/aikosh\.indiaai\.gov\.in\//);
    expect(outcome.freshnessNote).toMatch(/not a real-time registry/);
  });

  it("filters candidates by state when geography is provided, resolving ambiguous same-name entries", async () => {
    const connector = new AisheDirectoryConnector({
      snapshotPath: "/snapshots/aishe.csv",
      readFileImpl: fakeReadFile({ "/snapshots/aishe.csv": SAMPLE_CSV }),
    });

    const outcome = await connector.lookup("Ambiguous Engineering College", { state: "Gujarat" });
    expect(outcome.status).toBe("matched");
    expect(outcome.record?.sourceIdentifier).toBe("C-22222");
    expect(outcome.reason).toBeNull();
  });

  it("flags ambiguity in `reason` rather than silently guessing when multiple entries match with no geography filter", async () => {
    const connector = new AisheDirectoryConnector({
      snapshotPath: "/snapshots/aishe.csv",
      readFileImpl: fakeReadFile({ "/snapshots/aishe.csv": SAMPLE_CSV }),
    });

    const outcome = await connector.lookup("Ambiguous Engineering College");
    expect(outcome.status).toBe("matched");
    expect(outcome.reason).toMatch(/Ambiguous/);
  });

  it("reports a real, settled no_match (never a fabricated match) for a name absent from the snapshot", async () => {
    const connector = new AisheDirectoryConnector({
      snapshotPath: "/snapshots/aishe.csv",
      readFileImpl: fakeReadFile({ "/snapshots/aishe.csv": SAMPLE_CSV }),
    });

    const outcome = await connector.lookup("Totally Nonexistent Institute of Nothing");
    expect(outcome.status).toBe("no_match");
    expect(outcome.record).toBeNull();
  });
});
