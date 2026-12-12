/**
 * The plugin page's Host surface.
 *
 * The page talks to this route over the Harness's authenticated `/api` channel;
 * a profile-installed bundle cannot declare a Remote namespace of its own. The
 * route exposes only states, counts, and Titles — never a Session body — and its
 * only mutation is starting a sync.
 *
 * @module dsh-session-import/src/bridge
 */

import { defineCodeError, errorCode, readJsonBody, sendJson } from '../../shared/route.js'

/** Exact path below the authenticated API channel. */
export const BRIDGE_PATH = '/api/plugin-session-import'

/** Browser-relative form of {@link BRIDGE_PATH}. */
export const BRIDGE_ROUTE = BRIDGE_PATH.slice(1)

/** A settings request is small; a larger body is not one. */
const MAX_BODY_BYTES = 32 * 1024

/** A caller-caused body defect. */
const BodyError = defineCodeError('SessionImportBodyError')

/** Dispatch one settings request. */
async function dispatch(service, request) {
  const url = new URL(request.url)
  let body
  try {
    body = request.method === 'GET' ? {} : await readJsonBody(request, MAX_BODY_BYTES, BodyError)
  } catch (error) {
    return sendJson(errorCode(error) === 'body_too_large' ? 413 : 400, {
      ok: false,
      error: { code: errorCode(error), message: error?.message ?? '' },
    })
  }
  const action = typeof body.action === 'string' ? body.action : (url.searchParams.get('action') ?? 'status')
  try {
    switch (action) {
      case 'status':
        return sendJson(200, {
          ok: true,
          value: await service.status({ scan: url.searchParams.get('scan') === '1' || body.scan === true }),
        })
      case 'sync': {
        const value = service.start({ sources: body.sources })
        return sendJson(200, { ok: true, value })
      }
      default:
        return sendJson(400, { ok: false, error: { code: 'unknown_action', message: action } })
    }
  } catch (error) {
    return sendJson(500, { ok: false, error: { code: errorCode(error), message: error?.message ?? '' } })
  }
}

/**
 * Register the page route on the shared connection channel.
 * @param ctx - plugin context.
 * @param service - the sync service.
 * @returns the registration fiber.
 */
export function registerBridge(ctx, service) {
  return ctx.inject(['connection'], (connectionCtx) => {
    connectionCtx.effect(
      () => connectionCtx.connection.fetch.register({
        path: BRIDGE_PATH,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: request => dispatch(service, request),
      }),
      'session-import: settings route',
    )
  })
}
