/**
 * Resolve vendored IR image blocks before a Session log is written.
 *
 * dsh-chat-import's converters emit `{ type:'image', data:<base64>, mediaType }`
 * blocks. The DSH host only understands attachment references, and storing raw
 * base64 inside an append-only Session log is both wasteful and unreadable by
 * the conversation UI. This module mirrors dsh-chat-import's materialization:
 * inline bytes go through `ctx.attachments.saveImage`, already-referenced
 * blocks pass through, and everything else degrades to an `[image]` text
 * placeholder. Base64 never reaches the log.
 *
 * @module dsh-session-import/src/images
 */

import {
  IMAGE_PLACEHOLDER, normalizeImageMediaType,
} from './vendor/dsh-chat-import/convert/image.mjs'

/** Maximum number of images stored for one imported Session. */
export const MAX_IMAGES_PER_SESSION = 500

/**
 * Replace inline image blocks in a shaped event list. Mutates and returns the
 * same array so callers can keep using the validated log object.
 *
 * @param ctx - plugin context, used for the optional `attachments` service.
 * @param events - shaped DSH events (mutated in place).
 * @param options - `{ storeImages }`.
 * @returns `{ events, stored, degraded, warnings }`.
 */
export async function materializeImages(ctx, events, options = {}) {
  const list = Array.isArray(events) ? events : []
  const store = options.storeImages !== false
  const service = store ? attachmentService(ctx) : null
  const tally = { stored: 0, degraded: 0 }
  const warnings = []
  const limit = MAX_IMAGES_PER_SESSION

  const replace = async (block) => {
    if (block.attachment !== null && typeof block.attachment === 'object') {
      tally.stored += 1
      return block
    }
    const data = typeof block.data === 'string' ? block.data : null
    const mediaType = normalizeImageMediaType(block.mediaType)
    if (data === null || mediaType === null) {
      tally.degraded += 1
      warnings.push('图片块缺少可落地字节或媒体类型')
      return placeholder(block)
    }
    if (tally.stored >= limit) {
      tally.degraded += 1
      warnings.push(`单会话图片超过 ${limit} 张，其余降级为占位`)
      return placeholder(block)
    }
    if (service === null) {
      tally.degraded += 1
      warnings.push(store ? '宿主未提供 attachments 服务，图片降级为占位' : '已关闭图片落地，图片降级为占位')
      return placeholder(block)
    }
    try {
      const ref = await service.saveImage({
        data: Buffer.from(data, 'base64'),
        mediaType,
        ...(typeof block.name === 'string' && block.name !== '' ? { name: block.name } : {}),
      })
      tally.stored += 1
      return { type: 'image', attachment: ref }
    } catch (error) {
      tally.degraded += 1
      warnings.push(`附件保存失败：${errorText(error)}`)
      return placeholder(block)
    }
  }

  const walk = async (value) => {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        const item = value[index]
        if (item !== null && typeof item === 'object' && item.type === 'image') {
          value[index] = await replace(item)
        } else {
          await walk(item)
        }
      }
      return
    }
    if (value === null || typeof value !== 'object') return
    for (const key of Object.keys(value)) await walk(value[key])
  }

  for (const event of list) await walk(event && event.data)
  return { events: list, ...tally, warnings: [...new Set(warnings)] }
}

/** Read the optional host attachment store. */
function attachmentService(ctx) {
  const service = typeof ctx?.get === 'function' ? ctx.get('attachments') : null
  return service !== null && service !== undefined && typeof service.saveImage === 'function'
    ? service
    : null
}

/** Convert an unusable image block into a diagnostic text block. */
function placeholder(block) {
  const name = typeof block.name === 'string' && block.name !== '' ? block.name : ''
  return { type: 'text', text: name === '' ? IMAGE_PLACEHOLDER : `${IMAGE_PLACEHOLDER} ${name}` }
}

/** Read one error's text. */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}
