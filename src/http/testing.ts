/** Test helper: read a fixture from `src/http/__fixtures__`. Only imported by tests. */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { readTrace } from './reader'

export function fixtureText(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url)), 'utf8')
}

export function fixture(name: string) {
  return readTrace(fixtureText(name), name)
}
