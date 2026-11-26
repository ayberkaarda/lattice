import {
  email,
  maxLength,
  minLength,
  required,
  type SchemaPath,
  validate,
} from '@angular/forms/signals';

/** Server rules mirrored on the client (see the accounts serializers and password policy). */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 1024;
export const EMAIL_MAX_LENGTH = 254;
export const DISPLAY_NAME_MAX_LENGTH = 100;

type TextPath = SchemaPath<string>;

/** True when every character is a decimal digit, which the server's numeric check rejects. */
export function isEntirelyNumeric(value: string): boolean {
  return /^\d+$/u.test(value);
}

/** True when the text contains control or format characters, which display names may not. */
export function hasControlCharacters(value: string): boolean {
  return /[\p{Cc}\p{Cf}]/u.test(value);
}

/** Required, well-formed email address within the server's length limit. */
export function emailRules(path: TextPath): void {
  required(path, {
    message: $localize`:@@auth.rules.emailRequired:Enter your email address.`,
  });
  email(path, {
    message: $localize`:@@auth.rules.emailInvalid:Enter an email address like name@example.com.`,
  });
  maxLength(path, EMAIL_MAX_LENGTH, {
    message: $localize`:@@auth.rules.emailTooLong:Use an email address of at most ${EMAIL_MAX_LENGTH}:MAX: characters.`,
  });
}

/**
 * The parts of the password policy a browser can check: at least 12 characters, at most 1024,
 * and not only digits. The server also rejects common passwords and ones similar to the name or
 * email address; those errors come back from the API and are shown on the same field.
 */
export function newPasswordRules(path: TextPath): void {
  required(path, {
    message: $localize`:@@auth.rules.passwordRequired:Choose a password.`,
  });
  minLength(path, PASSWORD_MIN_LENGTH, {
    message: $localize`:@@auth.rules.passwordTooShort:Use at least ${PASSWORD_MIN_LENGTH}:MIN: characters.`,
  });
  maxLength(path, PASSWORD_MAX_LENGTH, {
    message: $localize`:@@auth.rules.passwordTooLong:Use at most ${PASSWORD_MAX_LENGTH}:MAX: characters.`,
  });
  validate(path, ({ value }) =>
    isEntirelyNumeric(value())
      ? {
          kind: 'numeric',
          message: $localize`:@@auth.rules.passwordNumeric:Add letters or symbols; a password cannot be only numbers.`,
        }
      : null,
  );
}

/** A display name: required, at most 100 characters, no control characters. */
export function displayNameRules(path: TextPath): void {
  required(path, {
    message: $localize`:@@auth.rules.nameRequired:Enter the name others will see.`,
  });
  maxLength(path, DISPLAY_NAME_MAX_LENGTH, {
    message: $localize`:@@auth.rules.nameTooLong:Use at most ${DISPLAY_NAME_MAX_LENGTH}:MAX: characters.`,
  });
  validate(path, ({ value }) => {
    const name = value();
    if (name !== '' && name.trim() === '') {
      return {
        kind: 'blank',
        message: $localize`:@@auth.rules.nameBlank:Enter a name, not only spaces.`,
      };
    }
    return hasControlCharacters(name)
      ? {
          kind: 'controlCharacters',
          message: $localize`:@@auth.rules.nameCharacters:Remove invisible or control characters.`,
        }
      : null;
  });
}

/** Message shown when the server rejects a new password under its policy. */
export const PASSWORD_POLICY_MESSAGE = $localize`:@@auth.rules.passwordPolicy:This password is too easy to guess. Choose a less common one that does not resemble your name or email address.`;
