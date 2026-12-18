import { readFile } from "node:fs/promises";
import type {
  OfficialDirectorySource,
  DirectoryLookupOutcome,
  DirectoryLookupGeography,
  DirectoryRecordFields,
} from "./officialDirectorySource.js";

/**
 * AISHE (All India Survey on Higher Education) Higher Education Directory
 * connector — the first concrete implementation of OfficialDirectorySource.
 *
 * ============================================================================
 * PHASE A RESEARCH FINDING (recorded here so the access method this code
 * depends on is never mistaken for an assumption — including why UGC and
 * AICTE have NO connector at all):
 *
 *   - AISHE itself (aishe.gov.in) publishes survey reports/time-series as
 *     PDFs/spreadsheets and states explicitly that "Unit level data is not
 *     accessible for Public" for its underlying survey microdata.
 *   - Separately, AISHE's own "Higher Education Directory" — an institution
 *     IDENTITY directory (AISHE Code, Name, State, District, Year of
 *     Establishment, Location, College Type, Management, Affiliated
 *     University Name/Type), distinct from survey microdata and intended
 *     for public lookup ("Know your AISHE Code") — is republished by the
 *     Government of India's AIKosh dataset platform
 *     (https://aikosh.indiaai.gov.in/home/datasets/details/
 *     all_colleges_as_per_aishe_dashboard_3.html, and sibling "all
 *     universities"/"all standalone institutions" datasets) as a
 *     structured, "Open Government License, India"-licensed bulk download,
 *     sourced from https://dashboard.aishe.gov.in/hedirectory/.
 *   - AIKosh also advertises real "Fetch Dataset Metadata" and "Fetch File
 *     Download URL" platform APIs, but its own toolkit page gives no
 *     published endpoint/request-shape documentation, and both the
 *     dataset's web download button and ugc/aicte-equivalent portals are
 *     client-rendered SPAs with no API callable without either a
 *     registered AIKosh API key (self-service account registration, not
 *     obtainable autonomously within this task) or a real browser (no
 *     browser-automation tool was available in this task's environment).
 *     Guessing at an unpublished endpoint shape was deliberately NOT done
 *     here — that would itself be a form of fabrication.
 *
 * CONCLUSION / WHAT THIS CONNECTOR ACTUALLY DOES: it operates on a locally
 * provided snapshot of that real, OGL-licensed bulk dataset (CSV, with the
 * exact columns AIKosh's page documents), rather than performing a live
 * HTTP call against an unconfirmed endpoint. This matches Phase A's own
 * finding that AISHE's genuinely accessible method is "a downloadable bulk
 * dataset", not a documented live API. Until an operator has (a) downloaded
 * the real file from the AIKosh dataset page above (a manual step — the
 * download button requires JavaScript, which this task's tools could not
 * execute) and (b) set AISHE_DIRECTORY_SNAPSHOT_PATH to point at it, this
 * connector honestly reports `status: "not_configured"` and performs no
 * fabricated lookup — exactly the same convention hunterProvider.ts /
 * clearbitProvider.ts use for "no credential configured".
 * ============================================================================
 */

const AISHE_DATASET_PAGE_URL =
  "https://aikosh.indiaai.gov.in/home/datasets/details/all_colleges_as_per_aishe_dashboard_3.html";
const AISHE_DIRECTORY_SOURCE_URL = "https://dashboard.aishe.gov.in/hedirectory/";

/** The exact columns documented on the AIKosh dataset page for "All Colleges
 * as per AISHE Dashboard" — never invented, never reordered. */
interface AisheDirectoryRow {
  aisheCode: string;
  name: string;
  state: string;
  district: string;
  yearOfEstablishment: string;
  location: string;
  collegeType: string;
  management: string;
  affiliatedUniversityName: string;
  affiliatedUniversityType: string;
}

/** Sidecar metadata an operator records alongside the manually-downloaded
 * snapshot — e.g. `{ "datasetUpdatedLabel": "27 Nov 2026", "downloadedAt":
 * "2026-12-02T10:00:00Z" }`. Both fields are optional; when absent,
 * sourceVersion/freshnessNote say so honestly rather than guessing. */
interface AisheSnapshotMeta {
  datasetUpdatedLabel?: string;
  downloadedAt?: string;
}

/** Minimal CSV line parser handling double-quoted fields that may contain
 * commas (institution names routinely do) — deliberately small and
 * dependency-free rather than pulling in a CSV library for one file. */
function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (inQuotes) {
      if (char === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (char === '"') {
        inQuotes = false;
      } else {
        current += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      fields.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  fields.push(current);
  return fields.map((f) => f.trim());
}

const EXPECTED_HEADER_LABELS = [
  "aishe code",
  "name of the institution",
  "state",
  "district",
  "year of establishment",
  "location",
  "college type",
  "management",
  "affiliated university name",
  "affiliated university type",
];

function parseAisheCsv(content: string): AisheDirectoryRow[] {
  const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];

  const header = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
  const indexOf = (label: string): number => header.indexOf(label);

  const idx = {
    aisheCode: indexOf("aishe code"),
    name: indexOf("name of the institution"),
    state: indexOf("state"),
    district: indexOf("district"),
    yearOfEstablishment: indexOf("year of establishment"),
    location: indexOf("location"),
    collegeType: indexOf("college type"),
    management: indexOf("management"),
    affiliatedUniversityName: indexOf("affiliated university name"),
    affiliatedUniversityType: indexOf("affiliated university type"),
  };

  const missing = Object.entries(idx).filter(([, i]) => i === -1);
  if (missing.length > 0) {
    throw new Error(
      `AISHE directory snapshot CSV is missing expected column(s): ${missing.map(([k]) => k).join(", ")}. ` +
        `Expected header labels (case-insensitive): ${EXPECTED_HEADER_LABELS.join(", ")}.`,
    );
  }

  const get = (fields: string[], i: number): string => fields[i] ?? "";

  return lines.slice(1).map((line) => {
    const fields = parseCsvLine(line);
    return {
      aisheCode: get(fields, idx.aisheCode),
      name: get(fields, idx.name),
      state: get(fields, idx.state),
      district: get(fields, idx.district),
      yearOfEstablishment: get(fields, idx.yearOfEstablishment),
      location: get(fields, idx.location),
      collegeType: get(fields, idx.collegeType),
      management: get(fields, idx.management),
      affiliatedUniversityName: get(fields, idx.affiliatedUniversityName),
      affiliatedUniversityType: get(fields, idx.affiliatedUniversityType),
    };
  });
}

function normalizeForMatch(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Loose-but-not-fabricated name match: the normalized candidate name must
 * either contain, or be contained by, the normalized directory entry name.
 * This intentionally does not do fuzzy/edit-distance matching — a wrong
 * "close enough" match here would corroborate the WRONG institution, which
 * is worse than reporting no_match. */
function namesLikelyMatch(candidate: string, directoryName: string): boolean {
  const a = normalizeForMatch(candidate);
  const b = normalizeForMatch(directoryName);
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

export interface AisheDirectoryConnectorOptions {
  /** Defaults to process.env.AISHE_DIRECTORY_SNAPSHOT_PATH. */
  snapshotPath?: string;
  /** Injectable for tests; defaults to node:fs/promises readFile. */
  readFileImpl?: (path: string) => Promise<string>;
}

export class AisheDirectoryConnector implements OfficialDirectorySource {
  readonly name = "aishe_aikosh";
  readonly displayName = "AISHE Higher Education Directory (via Government of India AIKosh)";
  readonly category = "india_higher_education";

  private readonly snapshotPath: string | null;
  private readonly readFileImpl: (path: string) => Promise<string>;
  private cachedRows: AisheDirectoryRow[] | null = null;
  private cachedMeta: AisheSnapshotMeta | null = null;

  constructor(options: AisheDirectoryConnectorOptions = {}) {
    this.snapshotPath = options.snapshotPath ?? process.env.AISHE_DIRECTORY_SNAPSHOT_PATH ?? null;
    this.readFileImpl = options.readFileImpl ?? ((path: string) => readFile(path, "utf-8"));
  }

  private async loadIfNeeded(): Promise<{ rows: AisheDirectoryRow[]; meta: AisheSnapshotMeta } | null> {
    if (!this.snapshotPath) return null;
    if (this.cachedRows) return { rows: this.cachedRows, meta: this.cachedMeta ?? {} };

    let csvContent: string;
    try {
      csvContent = await this.readFileImpl(this.snapshotPath);
    } catch {
      return null;
    }

    let meta: AisheSnapshotMeta = {};
    try {
      const metaRaw = await this.readFileImpl(`${this.snapshotPath}.meta.json`);
      meta = JSON.parse(metaRaw) as AisheSnapshotMeta;
    } catch {
      meta = {};
    }

    const rows = parseAisheCsv(csvContent);
    this.cachedRows = rows;
    this.cachedMeta = meta;
    return { rows, meta };
  }

  async lookup(
    institutionName: string,
    geography?: DirectoryLookupGeography,
  ): Promise<DirectoryLookupOutcome> {
    const retrievedAt = new Date().toISOString();
    const freshnessNote =
      "AISHE institutional directory data republished via AIKosh (Government of India dataset " +
      "platform), under the Open Government License, India. This is a periodically-refreshed " +
      "government snapshot, not a real-time registry — treat any match as corroborating historical " +
      "identity/affiliation data, not a live current-status check.";

    const loaded = await this.loadIfNeeded();
    if (!loaded) {
      return {
        status: "not_configured",
        record: null,
        sourceUrl: AISHE_DATASET_PAGE_URL,
        sourceVersion: null,
        retrievedAt,
        freshnessNote,
        reason:
          "AISHE_DIRECTORY_SNAPSHOT_PATH is not set, or the file it points to could not be read. " +
          "No network call was made and no match was fabricated. To enable this source, download the " +
          `real "All Colleges as per AISHE Dashboard" dataset from ${AISHE_DATASET_PAGE_URL} and set ` +
          "AISHE_DIRECTORY_SNAPSHOT_PATH to the downloaded CSV's path (optionally with a " +
          "<path>.meta.json sidecar recording { datasetUpdatedLabel, downloadedAt }).",
      };
    }

    const { rows, meta } = loaded;
    const stateFilter = geography?.state ? normalizeForMatch(geography.state) : null;

    const candidates = rows.filter((row) => {
      if (!namesLikelyMatch(institutionName, row.name)) return false;
      if (stateFilter && row.state && normalizeForMatch(row.state) !== stateFilter) return false;
      return true;
    });

    const sourceVersion = meta.datasetUpdatedLabel ?? null;
    const sourceUrl = AISHE_DATASET_PAGE_URL;

    if (candidates.length === 0) {
      return {
        status: "no_match",
        record: null,
        sourceUrl,
        sourceVersion,
        retrievedAt,
        freshnessNote,
        reason: `No AISHE directory entry matched name "${institutionName}"${
          geography?.state ? ` in state "${geography.state}"` : ""
        } in the loaded snapshot (${rows.length} rows).`,
      };
    }

    // Multiple candidates (e.g. a common institution name across states with
    // no geography filter applied): report the first as inconclusive-leaning
    // match data, but be explicit about the ambiguity in `reason` rather than
    // silently picking one — the evidence writer maps this to a lower
    // confidence, never "high".
    const match = candidates[0];
    const record: DirectoryRecordFields = {
      publishedName: match.name,
      category: match.collegeType || null,
      location: [match.location, match.district, match.state].filter(Boolean).join(", ") || null,
      officialWebsite: null, // AISHE's directory columns documented here do not publish a website field.
      recognitionStatus:
        match.affiliatedUniversityName
          ? `Affiliated to: ${match.affiliatedUniversityName}${
              match.affiliatedUniversityType ? ` (${match.affiliatedUniversityType})` : ""
            }`
          : null,
      sourceIdentifier: match.aisheCode || null,
    };

    return {
      status: "matched",
      record,
      sourceUrl,
      sourceVersion,
      retrievedAt,
      freshnessNote,
      reason:
        candidates.length > 1
          ? `${candidates.length} directory entries matched this name; returning the first. Ambiguous — ` +
            "treat as medium/low confidence corroboration, not a definitive single-institution match."
          : null,
    };
  }
}

export { AISHE_DIRECTORY_SOURCE_URL, AISHE_DATASET_PAGE_URL };
