import { LIMITS, validatePassword } from "@dosya-dev/shared";
import { t } from "./i18n";

/**
 * validatePassword()'s verdict in the chosen language, or null when the
 * password is acceptable. The shared validator stays the single rule; only
 * its English sentence is replaced, with the same limits as arguments. Pass
 * the account's email where it is known so the password cannot be the email
 * itself (or the part before the @), the same refusal the API makes.
 */
export function passwordError(password: string, email?: string | null): string | null {
  if (validatePassword(password, email) === null) return null;
  if (password.length < LIMITS.PASSWORD_MIN) {
    return t("common.error.passwordMustBeAtLeastMinCharacters", { min: LIMITS.PASSWORD_MIN });
  }
  if (password.length > LIMITS.PASSWORD_MAX) {
    return t("common.error.passwordMustBeAtMostMaxCharacters", { max: LIMITS.PASSWORD_MAX });
  }
  return t("common.error.passwordCannotBeYourEmailAddress");
}
