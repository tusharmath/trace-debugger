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

/** Words that stand for "no value here". */
const PLACEHOLDER_WORDS = /^\W*(redacted|removed|masked|hidden|scrubbed|null|undefined|none|n\/a)\W*$/i

/**
 * True for a value a recorder or a proxy wrote in place of the real one:
 * a bracketed note (`[removed]`, `<redacted>`), a mask (`***`,
 * `xxxx-xxxx`, an all-zero uuid) or a word for nothing (`null`, `none`).
 * Every call carries the same placeholder, so it identifies no session.
 */
export function isScrubbed(value: string): boolean {
  const v = value.trim()
  return (
    // A mask; zeros only as a long run, since `0` is a fair id.
    /^[x*#._-]*$/i.test(v) || /^[0-]{8,}$/.test(v) || /^(\[[^\]]*\]|<[^>]*>)$/.test(v) || PLACEHOLDER_WORDS.test(v)
  )
}
