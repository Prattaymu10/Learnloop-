/**
 * Client-side mirror of the server's under-18 check (FR-1.13). The API remains
 * the source of truth; this only drives consent UI and early validation.
 */
export function isMinorDateOfBirth(dateOfBirth: string | null | undefined, now = new Date()): boolean {
  if (!dateOfBirth) return false
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateOfBirth.trim())
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return false
  }
  const eighteenth = new Date(Date.UTC(year + 18, month - 1, day))
  return now.getTime() < eighteenth.getTime()
}
