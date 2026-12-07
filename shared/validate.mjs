/** Shared strict runtime validation primitives for local contract modules. */

export const UUID4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export const SHA256_PATTERN = /^[a-f0-9]{64}$/
export const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
export const DAY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

export function fail(path, expected) {
  throw new TypeError(`${path}: se esperaba ${expected}`)
}

export function plainObject(value, path) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'objeto')
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) fail(path, 'objeto plano')
  return value
}

export function exactObject(value, keys, path, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${path}: objeto requerido`)
  if (keys.some((k) => !Object.hasOwn(value, k)) || Object.keys(value).some((k) => !keys.includes(k) && !optional.includes(k))) {
    throw new TypeError(`${path}: campos inválidos`)
  }
  return value
}

export function exactShape(value, shape, path, optionalShape = {}) {
  const item = plainObject(value, path)
  for (const key of Object.keys(shape)) {
    if (!Object.hasOwn(item, key)) fail(`${path}.${key}`, 'campo presente')
    shape[key](item[key], `${path}.${key}`)
  }
  for (const key of Object.keys(optionalShape)) {
    if (Object.hasOwn(item, key)) optionalShape[key](item[key], `${path}.${key}`)
  }
  for (const key of Object.keys(item)) {
    if (!Object.hasOwn(shape, key) && !Object.hasOwn(optionalShape, key)) fail(`${path}.${key}`, 'clave permitida')
  }
  return item
}

export function trimmedText(value, path, max = 200) {
  if (typeof value !== 'string' || !value.length || value.length > max || value.trim() !== value) {
    throw new TypeError(`${path}: texto inválido`)
  }
}

export function safeInteger(value, path, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`${path}: entero inválido`)
  }
}

export function denseList(value, path, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Array.isArray(value) || value.length < min || value.length > max || value.some((item) => item === undefined)) {
    throw new TypeError(`${path}: lista inválida`)
  }
  return value
}

export function uniqueTexts(value, path, min = 0, max = Number.MAX_SAFE_INTEGER, textMax = 200) {
  denseList(value, path, min, max).forEach((item) => trimmedText(item, path, textMax))
  if (new Set(value).size !== value.length) throw new TypeError(`${path}: valores repetidos`)
}

export function sha256Hex(value, path) {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) throw new TypeError(`${path}: huella inválida`)
}

export function uuidV4(value, path) {
  if (typeof value !== 'string' || !UUID4_PATTERN.test(value)) throw new TypeError(`${path}: identificador inválido`)
}

export function parseableMoment(value, path) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new TypeError(`${path}: fecha inválida`)
}

export function canonicalInstant(value, path) {
  if (typeof value !== 'string' || !ISO_UTC_PATTERN.test(value)) fail(path, 'instante UTC YYYY-MM-DDTHH:mm:ss.sssZ')
  const parsed = new Date(value)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) fail(path, 'instante UTC real')
}

export function validCalendarDate(value, path) {
  if (typeof value !== 'string' || !DAY_DATE_PATTERN.test(value)) fail(path, 'fecha YYYY-MM-DD')
  const parsed = new Date(`${value}T00:00:00.000Z`)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) fail(path, 'fecha real YYYY-MM-DD')
}

export function validateDayInterval(value) {
  exactObject(value, ['day', 'startMinute', 'endMinute'], 'interval')
  safeInteger(value.day, 'day', 1, 7)
  safeInteger(value.startMinute, 'startMinute', 0, 1439)
  safeInteger(value.endMinute, 'endMinute', value.startMinute + 1, 1440)
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'undefined'
}

export function deepFreeze(value) {
  if (value && typeof value === 'object') Object.values(value).forEach(deepFreeze)
  return Object.freeze(value)
}

export function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}
