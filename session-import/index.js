/**
 * Sync agy and pi session history into DeepSeek Harness.
 *
 * The plugin reads two local-first agent stores and writes ordinary DSH
 * Sessions through the persistence service, so imported history behaves like
 * any other Session: it appears in the sidebar, resumes with the normal agent
 * loop, and can be renamed or archived by the user. A durable ledger
 * distinguishes an unchanged source, an in-place rewrite, and a new Session
 * after local DSH messages were appended.
 *
 * @module dsh-session-import
 */

import { registerBridge } from './src/bridge.js'
import { resolveConfig } from './src/config.js'
import { SessionImportService } from './src/sync.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'session-import'

/** Services this plugin cannot run without. */
export const inject = ['sessionPersistence']

/**
 * Register the sync service and its page route.
 *
 * @param ctx - plugin context.
 * @param raw - the loader row's config.
 * @returns the effect that owns the service lifetime.
 */
export function apply(ctx, raw) {
  const config = resolveConfig(raw)
  if (!config.enabled) return
  return ctx.effect(async () => {
    const service = new SessionImportService(ctx, config, ctx.logger)
    service.initialize()
    registerBridge(ctx, service)
    return async () => {
      await service.dispose()
    }
  }, 'session-import: lifecycle')
}
