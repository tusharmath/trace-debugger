/** UTF-8 lengths without encoding: the debugger measures and redacts multi-MB traces. */

/** Bytes the UTF-16 code unit at `i` (and its pair) takes in UTF-8, and how many units it spans. */
function unit(text: string, i: number): [bytes: number, units: number] {
  const c = text.charCodeAt(i)
  if (c < 0x80) return [1, 1]
  if (c < 0x800) return [2, 1]
  if (c >= 0xd800 && c <= 0xdbff) {
    const next = text.charCodeAt(i + 1)
    // A valid pair is one 4-byte character; a lone surrogate encodes as U+FFFD.
    if (next >= 0xdc00 && next <= 0xdfff) return [4, 2]
  }
  return [3, 1]
}

/** The UTF-8 byte length of `text`, as `TextEncoder` would produce. */
export function utf8Length(text: string): number {
  let n = 0
  for (let i = 0; i < text.length; ) {
    const c = text.charCodeAt(i)
    if (c < 0x80) {
      n++
      i++
      continue
    }
    const [bytes, units] = unit(text, i)
    n += bytes
    i += units
  }
  return n
}

/**
 * A placeholder with the same UTF-8 byte length: `x` per byte, with line
 * breaks kept so the line structure survives. Built in runs, not per
 * character, so redacting a large trace stays fast.
 */
export function placeholder(text: string): string {
  let out = ''
  let run = 0
  for (let i = 0; i < text.length; ) {
    const c = text.charCodeAt(i)
    if (c === 10 || c === 13) {
      if (run > 0) out += 'x'.repeat(run)
      run = 0
      out += c === 10 ? '\n' : '\r'
      i++
    } else if (c < 0x80) {
      run++
      i++
    } else {
      const [bytes, units] = unit(text, i)
      run += bytes
      i += units
    }
  }
  if (run > 0) out += 'x'.repeat(run)
  return out
}
