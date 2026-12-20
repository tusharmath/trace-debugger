/**
 * The session id inside Claude Code's `metadata.user_id`, shared by
 * grouping (`vendors/index.ts`) and redaction (`redact/index.ts`) so a
 * redacted file groups exactly like the original.
 *
 * Accepted forms:
 * - JSON: `{"device_id":…,"account_uuid":…,"session_id":"<uuid>"}`
 * - the older underscore-joined form: `user_<hash>_account_<uuid>_session_<uuid>`
 * - what redaction writes: `{"session_id":"session-<n>"}`
 */
export function userIdSession(userId: string): string | undefined {
  if (userId.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(userId)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const session = (parsed as Record<string, unknown>).session_id
        if (typeof session === 'string' && session !== '') return session
      }
    } catch {
      // Not JSON after all: fall through.
    }
    return undefined
  }
  return /(?:^|_)session_([0-9a-z][0-9a-z-]{3,})$/i.exec(userId)?.[1]
}

/** The `metadata.user_id` value redaction writes for a pseudonymised session. */
export function userIdFor(session: string): string {
  return JSON.stringify({ session_id: session })
}

/**
 * True for a value a recorder or a proxy wrote in place of the real one
 * (`[removed]`, `<redacted>`, `***`). Every call carries the same
 * placeholder, so it identifies no session.
 */
export function isScrubbed(value: string): boolean {
  const v = value.trim()
  return v === '' || /^(\[[^\]]*\]|<[^>]*>|\*+|x+|redacted|removed|masked|hidden)$/i.test(v)
}
