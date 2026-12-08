/**
 * Quotes one argument for a command we print for the user to copy.
 *
 * Folder names come from video titles, so a printed path can hold `$(...)`,
 * backticks or `!`. Double quotes (JSON.stringify) still expand those in bash
 * and zsh, so anything outside a plain safe set goes in single quotes, where
 * POSIX shells expand nothing. A single quote inside becomes '\''.
 */
export function shellArg(value: string): string {
  if (value !== "" && /^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
