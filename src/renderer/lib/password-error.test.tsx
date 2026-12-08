// passwordError() mirrors the API's password rule in the chosen language.
import { describe, expect, it } from "vitest";
import { passwordError } from "./password-error";
import en from "../../i18n/messages/en.json";

describe("passwordError", () => {
  it("accepts a long enough password that is not the email", () => {
    expect(passwordError("correct horse battery", "alice@example.com")).toBeNull();
  });

  it("refuses the account's own email, ignoring case and spaces", () => {
    expect(passwordError(" Alice@Example.com ", "alice@example.com")).toBe(en["common.error.passwordCannotBeYourEmailAddress"]);
  });

  it("refuses the part before the @ when it is long enough to pass the length rule", () => {
    expect(passwordError("alicelongname", "alicelongname@example.com")).toBe(en["common.error.passwordCannotBeYourEmailAddress"]);
  });

  it("does not refuse a passphrase that only contains the name", () => {
    expect(passwordError("alicelongname-likes-walks", "alicelongname@example.com")).toBeNull();
  });

  it("without an email only the length rule applies", () => {
    expect(passwordError("alice@example.com")).toBeNull();
    expect(passwordError("short")).not.toBeNull();
    expect(passwordError("short")).not.toBe(en["common.error.passwordCannotBeYourEmailAddress"]);
  });
});
