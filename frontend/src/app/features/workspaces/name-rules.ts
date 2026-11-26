/** Longest workspace name the server accepts. */
export const WORKSPACE_NAME_MAX_LENGTH = 100;

/** Characters the server rejects in names: control and format characters. */
const UNSUPPORTED = /[\p{Cc}\p{Cf}]/u;

/** Shown when a name contains characters the server rejects. */
export const UNSUPPORTED_NAME = $localize`:@@workspaces.name.unsupported:This name contains characters that cannot be used. Try a simpler one.`;

/** Client-side check of a workspace name; returns the message to show, or null if it is fine. */
export function workspaceNameProblem(value: string): string | null {
  const name = value.trim();
  if (name === '') {
    return $localize`:@@workspaces.name.required:Enter a name for the workspace.`;
  }
  if (name.length > WORKSPACE_NAME_MAX_LENGTH) {
    return $localize`:@@workspaces.name.tooLong:Use at most ${WORKSPACE_NAME_MAX_LENGTH}:max: characters.`;
  }
  return UNSUPPORTED.test(name) ? UNSUPPORTED_NAME : null;
}
