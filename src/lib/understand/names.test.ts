import { describe, expect, it } from "vitest";
import { categoryFromKeywords } from "./categories.ts";
import { cleanBusinessName, closeBusinessName, hasWholeWords, sameBusinessName, stateCodeFromGstin } from "./names.ts";

describe("Round 5: names", () => {
  it("the same business written differently is the same; a different business is not", () => {
    expect(cleanBusinessName("M/s Shree Shyam Traders Pvt. Ltd.")).toBe("shri shyam traders");
    expect(sameBusinessName("M/s. Shree Shyam Traders", "SHRI SHYAM TRADERS PRIVATE LIMITED")).toBe(true);
    expect(sameBusinessName("Sri Balaji Agencies & Co", "Shree  Balaji Agencies")).toBe(true);
    expect(sameBusinessName("Gupta and Sons", "GUPTA & SONS")).toBe(true);
    expect(sameBusinessName("Messrs Rathi Steel LLP", "Rathi Steel")).toBe(true);
    // The cases measured in the owner's test: these must never be taken as the same.
    expect(sameBusinessName("Shree Shyam Traders", "Shree Ram Traders")).toBe(false);
    expect(sameBusinessName("Sharma Medical Store", "Sharma General Store")).toBe(false);
    // They are close, so the user is asked.
    expect(closeBusinessName("Shree Shyam Traders", "Shree Ram Traders")).toBe(true);
    expect(closeBusinessName("Sharma Medical Store", "Sharma General Store")).toBe(true);
    expect(closeBusinessName("Sharma Medical Store", "Gupta Wholesale Mart")).toBe(false);
    expect(closeBusinessName("Shree Shyam Traders", "Shri Shyam Traders Pvt Ltd")).toBe(false); // the same, not merely close
  });

  it("the state comes from the first two digits of a GSTIN", () => {
    expect(stateCodeFromGstin("27ABCDE1234F1Z5")).toBe("27");
    expect(stateCodeFromGstin("07aabcu9603r1zm")).toBe("07");
    expect(stateCodeFromGstin("ABCDE1234F")).toBeNull();
  });

  it("keywords match whole words only", () => {
    expect(hasWholeWords("UPI-RAMESH KUMAR-ramesh@okaxis", "ram")).toBe(false);
    expect(hasWholeWords("PAYMENT TO PARAMOUNT LOGISTICS", "ram")).toBe(false);
    expect(hasWholeWords("UPI/DR/1234/ZOMATO/HDFC", "zomato")).toBe(true);
    expect(categoryFromKeywords("UPI/DR/40212/SWIGGY/ICIC/swiggy@icici", "out")?.key).toBe("food");
    expect(categoryFromKeywords("POS 4321 HP PETROL PUMP SHIVAJI NAGAR", "out")?.key).toBe("fuel");
    expect(categoryFromKeywords("ACH D- LIC OF INDIA-1234567", "out")?.key).toBe("insurance");
    expect(categoryFromKeywords("NEFT-SBIN0001234-FUTURA POLYMERS LTD", "in")).toBeNull();
    // "vi" is a phone company only as a whole word, never inside "service" or "vivek".
    expect(categoryFromKeywords("UPI-VIVEK SINGH-vivek@ybl", "out")).toBeNull();
  });
});
