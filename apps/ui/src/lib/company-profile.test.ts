import { describe, expect, test } from "bun:test";
import { companyDomain, isValidEmail } from "./company-profile";

describe("email domain helpers", () => {
  test("companyDomain skips free mail", () => {
    expect(companyDomain("ada@acme.com")).toBe("acme.com");
    expect(companyDomain("ada@gmail.com")).toBeNull();
    expect(companyDomain("ada@proton.me")).toBeNull();
  });

  test("isValidEmail applies the API's email rule", () => {
    expect(isValidEmail("ada@acme.com")).toBe(true);
    expect(isValidEmail(" ada.lovelace+swarm@acme.co.uk ")).toBe(true);
    expect(isValidEmail("ada smith@acme.com")).toBe(false);
    expect(isValidEmail("ada@acme.io1")).toBe(false);
    expect(isValidEmail("ada@acme.c")).toBe(false);
    expect(isValidEmail("ada@acme")).toBe(false);
    expect(isValidEmail("")).toBe(false);
  });
});
