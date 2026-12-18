import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  getImapMailboxProvider,
  getConfiguredMailboxIdentity,
  NotConfiguredImapMailboxProvider,
  ImapFlowMailboxProvider,
  NotConfiguredError,
} from "../src/lib/imapMailboxProvider.js";

const ENV_KEYS = ["IMAP_HOST", "IMAP_PORT", "IMAP_USER", "IMAP_PASS", "IMAP_SECURE"] as const;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe("getImapMailboxProvider", () => {
  it("returns the honest NotConfiguredImapMailboxProvider when IMAP vars are unset", () => {
    const provider = getImapMailboxProvider();
    expect(provider).toBeInstanceOf(NotConfiguredImapMailboxProvider);
  });

  it("never fabricates an empty poll result -- NotConfiguredImapMailboxProvider always throws", async () => {
    const provider = new NotConfiguredImapMailboxProvider();
    await expect(provider.fetchNewMessages(0)).rejects.toThrow(NotConfiguredError);
  });

  it("returns a real ImapFlowMailboxProvider once all four required vars are set", () => {
    process.env.IMAP_HOST = "imap.example.com";
    process.env.IMAP_PORT = "993";
    process.env.IMAP_USER = "inbox@example.com";
    process.env.IMAP_PASS = "secret";

    const provider = getImapMailboxProvider();
    expect(provider).toBeInstanceOf(ImapFlowMailboxProvider);
  });

  it("stays NotConfigured when even one of the four required vars is missing", () => {
    process.env.IMAP_HOST = "imap.example.com";
    process.env.IMAP_PORT = "993";
    process.env.IMAP_USER = "inbox@example.com";
    // IMAP_PASS deliberately left unset

    const provider = getImapMailboxProvider();
    expect(provider).toBeInstanceOf(NotConfiguredImapMailboxProvider);
  });
});

describe("getConfiguredMailboxIdentity", () => {
  it("returns null when IMAP is not configured", () => {
    expect(getConfiguredMailboxIdentity()).toBeNull();
  });

  it("returns a stable user@host identity once configured", () => {
    process.env.IMAP_HOST = "imap.example.com";
    process.env.IMAP_USER = "inbox@example.com";
    expect(getConfiguredMailboxIdentity()).toBe("inbox@example.com@imap.example.com");
  });
});
