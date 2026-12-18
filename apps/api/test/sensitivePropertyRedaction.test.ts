import { describe, it, expect } from "vitest";
import { redactSensitiveProperties } from "../src/lib/sensitivePropertyRedaction.js";

describe("redactSensitiveProperties", () => {
  it("redacts common sensitive key names, case-insensitively", () => {
    const result = redactSensitiveProperties({
      Password: "hunter2",
      ssn: "123-45-6789",
      cardNumber: "4111111111111111",
      CVV: "123",
      apiKey: "sk_live_abc",
      plan: "pro",
    });

    expect(result.Password).toBe("[redacted]");
    expect(result.ssn).toBe("[redacted]");
    expect(result.cardNumber).toBe("[redacted]");
    expect(result.CVV).toBe("[redacted]");
    expect(result.apiKey).toBe("[redacted]");
    expect(result.plan).toBe("pro");
  });

  it("redacts sensitive keys nested inside objects and arrays", () => {
    const result = redactSensitiveProperties({
      billing: { cardNumber: "4111111111111111", zip: "94105" },
      items: [{ password: "x" }, { sku: "ABC-1" }],
    });

    const billing = result.billing as Record<string, unknown>;
    expect(billing.cardNumber).toBe("[redacted]");
    expect(billing.zip).toBe("94105");

    const items = result.items as Record<string, unknown>[];
    expect(items[0].password).toBe("[redacted]");
    expect(items[1].sku).toBe("ABC-1");
  });

  it("passes through an empty or non-object input safely", () => {
    expect(redactSensitiveProperties({})).toEqual({});
    expect(redactSensitiveProperties(null as unknown as Record<string, unknown>)).toEqual({});
  });

  it("never drops a key — redacts the value in place so the field's existence stays visible", () => {
    const result = redactSensitiveProperties({ password: "x" });
    expect(Object.keys(result)).toEqual(["password"]);
  });
});
