/**
 * Cross-machine cwd rewriting, mirroring dsh-chat-import's `cwdRemap`.
 *
 * The source transcript is untrusted input: a rewritten cwd decides which
 * Workspace a Session attaches to, so `..` segments are refused rather than
 * letting the transcript escape the configured destination.
 *
 * @module dsh-session-import/src/cwd
 */

import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

const FULL_DATE_RE = /^(?:19|20)\d{2}[-_.]?(?:0[1-9]|1[0-2])[-_.]?(?:0[1-9]|[12]\d|3[01])$/u
const EPHEMERAL_SEG_RE = /^(?:(?:19|20)\d{2}[-_.]?(?:0[1-9]|1[0-2])[-_.]?(?:0[1-9]|[12]\d|3[01])(?:[-_.T ]?[0-9]{1,2}[-_.:]?[0-9]{1,2}(?:[-_.:]?[0-9]{1,2})?)?|[0-9]{13})$/u
const HEX_8_RE = /^[0-9a-fA-F]{8}$/u

function normPath(value) {
  return String(value ?? '').replace(/[\\/]+$/u, '').replace(/\\/gu, '/')
}

/**
 * Whether `path` points to the user's home directory (whose ACLs cause
 * DSH workspace sandboxes to fail on temp/shell paths).
 *
 * @param path - candidate workspace path.
 * @returns true when `path` equals `os.homedir()`.
 */
export function isHomePath(path) {
  if (typeof path !== 'string' || path === '') return false
  const home = normPath(homedir())
  return Boolean(home) && normPath(path).toLowerCase() === home.toLowerCase()
}

/**
 * Whether `path` looks like an ephemeral per-session working directory
 * (timestamp/date leaf or `<date>/<8-hex>` two-segment directory).
 *
 * @param path - candidate workspace path.
 * @returns true when `path` should not be turned into a dedicated Workspace.
 */
export function isEphemeralRunDir(path) {
  if (typeof path !== 'string' || path === '') return false
  const segments = normPath(path).split('/').filter(Boolean)
  const segment = segments.pop()
  if (!segment) return false
  if (EPHEMERAL_SEG_RE.test(segment)) return true
  if (segments.length >= 1 && HEX_8_RE.test(segment) && FULL_DATE_RE.test(segments[segments.length - 1])) return true
  return false
}

/**
 * Rewrite one source cwd with the longest matching `from` prefix.
 *
 * @param cwd - the source working directory.
 * @param rules - normalized rules from `resolveConfig` (longest first).
 * @returns `{ cwd, remapped, reason? }`.
 */
export function remapCwd(cwd, rules) {
  if (typeof cwd !== 'string' || cwd === '' || !Array.isArray(rules) || rules.length === 0) {
    return { cwd, remapped: false }
  }
  for (const { from, to } of rules) {
    if (cwd !== from && !cwd.startsWith(`${from}/`) && !cwd.startsWith(`${from}\\`)) continue
    const rest = cwd.slice(from.length).replace(/^[\\/]+/u, '')
    const segments = rest === '' ? [] : rest.split(/[\\/]+/u)
    if (segments.includes('..')) {
      return { cwd, remapped: false, reason: 'parent-traversal' }
    }
    const mapped = segments.length === 0 ? to : join(to, ...segments)
    return { cwd: mapped, remapped: true, ...(isAbsolute(mapped) ? {} : { reason: 'not-absolute' }) }
  }
  return { cwd, remapped: false }
}
