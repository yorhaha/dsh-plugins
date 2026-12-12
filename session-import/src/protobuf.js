/**
 * The small protobuf wire reader the agy conversation database needs.
 *
 * The agy CLI stores each trajectory step as an opaque protobuf blob. There is
 * no published `.proto` in the installation, but the fields this importer reads
 * are stable across the versions observed on this machine: field 19.2 carries a
 * user prompt, field 20.1 an assistant reply, 20.3 its reasoning, and 20.7 a
 * tool call. The reader is deliberately structural and bounded: malformed input
 * yields an empty field list or undefined rather than throwing, and a missing
 * field only loses that piece of text.
 *
 * @module dsh-session-import/src/protobuf
 */

/**
 * Read one base-128 varint.
 * @param buffer - source bytes.
 * @param offset - byte offset to start at.
 * @returns the value and the next offset, or null at an incomplete varint.
 */
export function readVarint(buffer, offset) {
  let value = 0
  let shift = 0
  let position = offset
  while (position < buffer.length) {
    const byte = buffer[position++]
    value += (byte & 0x7f) * 2 ** shift
    if (!Number.isSafeInteger(value)) return null
    shift += 7
    if ((byte & 0x80) === 0) return { value, next: position }
    if (shift > 35) return null
  }
  return null
}

/**
 * Decode one flat protobuf message into fields.
 *
 * Wire type 2 values are returned as byte slices, wire type 0 values as
 * numbers. Fixed-width values are skipped with their bytes; they are not used
 * by the fields this importer reads.
 *
 * @param buffer - complete message bytes.
 * @returns fields in wire order.
 */
export function readFields(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return []
  const fields = []
  let position = 0
  while (position < buffer.length) {
    const tag = readVarint(buffer, position)
    if (tag === null) break
    position = tag.next
    const number = Math.floor(tag.value / 8)
    const wire = tag.value & 0x07
    if (wire === 0) {
      const value = readVarint(buffer, position)
      if (value === null) break
      position = value.next
      fields.push({ number, wire, value: value.value })
    } else if (wire === 2) {
      const length = readVarint(buffer, position)
      if (length === null) break
      position = length.next
      if (length.value < 0 || position + length.value > buffer.length) break
      fields.push({ number, wire, value: buffer.subarray(position, position + length.value) })
      position += length.value
    } else if (wire === 1) {
      if (position + 8 > buffer.length) break
      position += 8
    } else if (wire === 5) {
      if (position + 4 > buffer.length) break
      position += 4
    } else {
      break
    }
  }
  return fields
}

/**
 * Read the first byte field with a given number.
 * @param fields - decoded fields.
 * @param number - field number.
 * @returns the bytes, or undefined.
 */
export function bytesField(fields, number) {
  const field = fields.find(item => item.number === number && item.wire === 2)
  return field === undefined ? undefined : field.value
}

/**
 * Read the first numeric field with a given number.
 * @param fields - decoded fields.
 * @param number - field number.
 * @returns the number, or undefined.
 */
export function numberField(fields, number) {
  const field = fields.find(item => item.number === number && item.wire === 0)
  return field === undefined ? undefined : field.value
}

/**
 * Decode a UTF-8 byte slice without throwing on bad input.
 * @param bytes - bytes, or undefined.
 * @returns the text, or an empty string.
 */
export function textOf(bytes) {
  return bytes === undefined ? '' : Buffer.from(bytes).toString('utf8')
}
