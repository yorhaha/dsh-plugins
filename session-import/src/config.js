/**
 * Plugin configuration: defaults, validation, and the one place a configured
 * value becomes an absolute path.
 *
 * The bundle patch supplies `statePath`, `backupDir`, and `fallbackWorkspace`
 * through `dshHomePath()`, because those files must live under the same
 * `$DSH_HOME` whichever directory launched the Harness. The source roots have
 * ordinary defaults under the user's home; a caller may point them elsewhere for
 * a non-standard installation or a fixture.
 *
 * @module dsh-session-import/src/config
 */

import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { CONVERTER_VERSION } from './version.js'

/** The shape accepted by {@link resolveConfig}. */
export const DEFAULTS = Object.freeze({
  enabled: true,
  agyRoot: '~/.gemini/antigravity-cli',
  piRoot: '~/.pi/agent/sessions',
  maxTitleBytes: 120,
  maxSessionsPerSource: 5000,
  contextBudget: undefined,
  includePiToolCalls: true,
  storeImages: true,
  fullHistory: false,
  restamp: false,
  workspaceMode: 'auto',
  workspaceDir: undefined,
  cwdRemap: [],
  prefixes: { agy: '[agy]', pi: '[pi]' },
})

/**
 * Expand a leading `~` into the home directory.
 * @param value - a configured path.
 * @returns the path with `~` expanded; anything else is returned unchanged.
 */
export function expandHome(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2))
  return trimmed
}

/**
 * Resolve and validate the loader row's config.
 * @param raw - the row's `config` object, or undefined.
 * @returns every value the plugin uses, with no further defaulting downstream.
 * @throws when a required path is missing or a bound is unusable.
 */
export function resolveConfig(raw) {
  const input = raw === undefined || raw === null ? {} : raw
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('session-import: config must be an object')
  }

  const statePath = expandHome(input.statePath)
  const backupDir = expandHome(input.backupDir)
  const fallbackWorkspace = expandHome(input.fallbackWorkspace)
  for (const [field, value] of [
    ['statePath', statePath],
    ['backupDir', backupDir],
    ['fallbackWorkspace', fallbackWorkspace],
  ]) {
    if (value === '') throw new Error(`session-import: config.${field} must be a non-empty absolute path`)
    if (!isAbsolute(value)) throw new Error(`session-import: config.${field} must be an absolute path`)
  }

  const maxTitleBytes = integer(input.maxTitleBytes, DEFAULTS.maxTitleBytes, 'maxTitleBytes', 8, 4096)
  const maxSessionsPerSource = integer(
    input.maxSessionsPerSource,
    DEFAULTS.maxSessionsPerSource,
    'maxSessionsPerSource',
    1,
    100_000,
  )
  const contextBudget = input.contextBudget === undefined || input.contextBudget === null
    ? undefined
    : integer(input.contextBudget, 0, 'contextBudget', 1, 100_000_000)

  const prefixes = { ...DEFAULTS.prefixes }
  if (input.prefixes !== undefined) {
    if (typeof input.prefixes !== 'object' || input.prefixes === null || Array.isArray(input.prefixes)) {
      throw new Error('session-import: config.prefixes must be an object')
    }
    for (const source of ['agy', 'pi']) {
      const value = input.prefixes[source]
      if (value === undefined) continue
      if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(`session-import: config.prefixes.${source} must be a non-empty string`)
      }
      prefixes[source] = value.trim()
    }
  }

  const fullHistory = input.fullHistory === true
  const restamp = input.restamp === undefined ? false : input.restamp
  if (restamp !== false && restamp !== true && restamp !== 'end') {
    throw new Error('session-import: config.restamp must be false, true, or "end"')
  }
  const workspaceMode = input.workspaceMode === undefined ? DEFAULTS.workspaceMode : input.workspaceMode
  if (workspaceMode !== 'auto' && workspaceMode !== 'dedicated') {
    throw new Error('session-import: config.workspaceMode must be "auto" or "dedicated"')
  }
  const workspaceDir = input.workspaceDir === undefined || input.workspaceDir === null || input.workspaceDir === ''
    ? undefined
    : expandHome(input.workspaceDir)
  if (workspaceDir !== undefined && !isAbsolute(workspaceDir)) {
    throw new Error('session-import: config.workspaceDir must be an absolute path')
  }
  if (workspaceMode === 'dedicated' && workspaceDir === undefined) {
    throw new Error('session-import: config.workspaceDir is required when workspaceMode is "dedicated"')
  }

  // Strict validation: silently ignoring a malformed rule would make the user
  // believe a cross-machine path rewrite had been applied.
  const cwdRemap = normalizeCwdRemap(input.cwdRemap)

  const options = {
    enabled: input.enabled !== false,
    agyRoot: expandHome(input.agyRoot ?? DEFAULTS.agyRoot),
    piRoot: expandHome(input.piRoot ?? DEFAULTS.piRoot),
    statePath,
    backupDir,
    fallbackWorkspace,
    maxTitleBytes,
    maxSessionsPerSource,
    contextBudget,
    includePiToolCalls: input.includePiToolCalls !== false,
    storeImages: input.storeImages !== false,
    fullHistory,
    restamp,
    workspaceMode,
    workspaceDir,
    cwdRemap,
    prefixes,
  }

  // Every option that changes the stored Session log is part of the source
  // fingerprint. Toggling one of them re-imports on the next sync instead of
  // being silently skipped as "unchanged" (dsh-chat-import's argsChanged rule).
  options.signature = createHash('sha256').update(JSON.stringify({
    converterVersion: CONVERTER_VERSION,
    maxTitleBytes: options.maxTitleBytes,
    contextBudget: options.contextBudget ?? null,
    includePiToolCalls: options.includePiToolCalls,
    storeImages: options.storeImages,
    fullHistory: options.fullHistory,
    restamp: options.restamp,
    workspaceMode: options.workspaceMode,
    workspaceDir: options.workspaceDir ?? '',
    cwdRemap: options.cwdRemap,
    prefixes: options.prefixes,
  })).digest('hex').slice(0, 24)

  return options
}

/** Validate and normalize `[{ from, to }]` cwd rewrite rules. */
export function normalizeCwdRemap(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error('session-import: config.cwdRemap must be an array of { from, to }')
  return value.map((rule, index) => {
    if (rule === null || typeof rule !== 'object' || Array.isArray(rule)
      || typeof rule.from !== 'string' || rule.from.trim() === ''
      || typeof rule.to !== 'string' || rule.to.trim() === '') {
      throw new Error(`session-import: config.cwdRemap[${index}] needs non-empty from and to strings`)
    }
    return {
      from: rule.from.trim().replace(/[\\/]+$/u, ''),
      to: rule.to.trim().replace(/[\\/]+$/u, ''),
    }
  }).filter(rule => rule.from !== '' && rule.to !== '')
    .sort((left, right) => right.from.length - left.from.length)
}

/**
 * Read one bounded integer.
 * @param value - the configured value, if any.
 * @param fallback - the default.
 * @param field - the config key for diagnostics.
 * @param min - smallest accepted value.
 * @param max - largest accepted value.
 * @returns the accepted number.
 */
function integer(value, fallback, field, min, max) {
  const actual = value === undefined ? fallback : value
  if (!Number.isInteger(actual) || actual < min || actual > max) {
    throw new Error(`session-import: config.${field} must be an integer from ${min} to ${max}`)
  }
  return actual
}
