import { createHash } from 'node:crypto'

const MIN_NINE_DIGIT_SUFFIX = 100_000_000
const MAX_NINE_DIGIT_SUFFIX = 999_999_999
const RECORD_ID_HEX_LENGTH = 8
const ISO_DATE_ONLY_LENGTH = 10
const YEAR_GROUP = 1
const MONTH_GROUP = 2
const DAY_GROUP = 3
const CLAIM_GROUP = 1
const REQUEST_NUMBER_GROUP = 2

export const FPTT_AGREEMENT_NUMBER_PATTERN = /^FPTT(\d{9})$/
const CLAIM_ID_PATTERN = /^R(\d{8})$/
const INVOICE_V_QUARTER_PATTERN = /^(R\d{8})-V(\d{3})Q([X1-4])$/
const INVOICE_UNDERSCORE_PATTERN = /^(R\d{8})_(\d+)_Q(\d+)$/
const INVOICE_FRPS_PATTERN = /^FRPS(\d+)$/
const ISO_DATE_PREFIX_PATTERN = /^(\d{4})-(\d{2})-(\d{2})/

const VALID_FPTT_STATUSES = new Set([
  'offered',
  'accepted',
  'withdrawn',
  'cancelled',
  'terminated'
])
const FINALIZED_FPTT_STATUSES = new Set(['accepted', 'terminated'])
const KNOWN_VERSION_CODES = new Set([
  'frps-private-beta',
  'woodland-management-plan'
])
const KNOWN_VERSION_SCHEMES = new Set(['SFI', 'WMP'])

export const toOpaqueRecordId = (identifier) => {
  const digest = createHash('sha256')
    .update(String(identifier ?? ''))
    .digest('hex')
    .slice(0, RECORD_ID_HEX_LENGTH)
  return `fptt-${digest}`
}

export const parseClaimSequence = (claimId) => {
  if (typeof claimId !== 'string') {
    return null
  }
  const match = CLAIM_ID_PATTERN.exec(claimId)
  return match ? Number(match[CLAIM_GROUP]) : null
}

export const parseInvoiceNumber = (invoiceNumber) => {
  if (typeof invoiceNumber !== 'string') {
    return null
  }

  const vQuarter = INVOICE_V_QUARTER_PATTERN.exec(invoiceNumber)
  if (vQuarter) {
    return {
      claimId: vQuarter[CLAIM_GROUP],
      paymentRequestNumber: Number(vQuarter[REQUEST_NUMBER_GROUP])
    }
  }

  const underscore = INVOICE_UNDERSCORE_PATTERN.exec(invoiceNumber)
  if (underscore) {
    return {
      claimId: underscore[CLAIM_GROUP],
      paymentRequestNumber: Number(underscore[REQUEST_NUMBER_GROUP])
    }
  }

  const frps = INVOICE_FRPS_PATTERN.exec(invoiceNumber)
  if (frps) {
    return {
      claimId: null,
      paymentRequestNumber: Number(frps[CLAIM_GROUP])
    }
  }

  return null
}

const extractValidSuffixes = (agreementNumbers) =>
  Array.from(
    new Set(
      agreementNumbers
        .map((num) => FPTT_AGREEMENT_NUMBER_PATTERN.exec(String(num ?? '')))
        .filter(Boolean)
        .map((match) => Number(match[CLAIM_GROUP]))
        .filter(
          (suffix) =>
            suffix >= MIN_NINE_DIGIT_SUFFIX && suffix <= MAX_NINE_DIGIT_SUFFIX
        )
    )
  ).sort((a, b) => a - b)

export const findLargestSafeRange = (agreementNumbers = []) => {
  const used = extractValidSuffixes(agreementNumbers)
  let best = { min: null, max: null, size: 0 }
  let cursor = MIN_NINE_DIGIT_SUFFIX

  for (const suffix of used) {
    const candidateSize = suffix - cursor
    if (candidateSize > best.size) {
      best = { min: cursor, max: suffix - 1, size: candidateSize }
    }
    cursor = suffix + 1
  }

  const tailSize = MAX_NINE_DIGIT_SUFFIX - cursor + 1
  if (tailSize > best.size) {
    best = { min: cursor, max: MAX_NINE_DIGIT_SUFFIX, size: tailSize }
  }

  return best
}

export const isNonEmptyString = (value) =>
  typeof value === 'string' && value.trim().length > 0

export const toFiniteNumber = (raw) => {
  if (raw === null || raw === undefined) {
    return null
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null
  }
  const text = typeof raw === 'string' ? raw.trim() : String(raw)
  if (text === '') {
    return null
  }
  const parsed = Number(text)
  return Number.isFinite(parsed) ? parsed : null
}

export const isNonNegativeInteger = (value) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0

const matchesCalendarComponents = (match) => {
  const year = Number(match[YEAR_GROUP])
  const month = Number(match[MONTH_GROUP])
  const day = Number(match[DAY_GROUP])
  const calendarDate = new Date(Date.UTC(year, month - 1, day))
  return (
    calendarDate.getUTCFullYear() === year &&
    calendarDate.getUTCMonth() === month - 1 &&
    calendarDate.getUTCDate() === day
  )
}

export const isValidIsoDate = (value) => {
  if (value instanceof Date) {
    return !Number.isNaN(value.getTime())
  }
  if (typeof value !== 'string') {
    return false
  }
  const match = ISO_DATE_PREFIX_PATTERN.exec(value)
  if (!match || !matchesCalendarComponents(match)) {
    return false
  }
  return !Number.isNaN(new Date(value).getTime())
}

export const toIsoDateOnly = (value) => {
  if (value instanceof Date) {
    return value.toISOString().slice(0, ISO_DATE_ONLY_LENGTH)
  }
  const match = ISO_DATE_PREFIX_PATTERN.exec(String(value ?? ''))
  return match
    ? `${match[YEAR_GROUP]}-${match[MONTH_GROUP]}-${match[DAY_GROUP]}`
    : null
}

export const toMapEntries = (value) => {
  if (!value) {
    return []
  }
  if (value instanceof Map) {
    return Array.from(value.entries())
  }
  return typeof value === 'object' ? Object.entries(value) : []
}

export const isValidExactStatus = (status) =>
  typeof status === 'string' && VALID_FPTT_STATUSES.has(status)

export const isFinalizedVersion = (version) =>
  typeof version?.status === 'string' &&
  FINALIZED_FPTT_STATUSES.has(version.status)

export const pushIssue = (issues, path, reason, versionIndex) => {
  issues.push({
    path,
    reason,
    ...(versionIndex !== undefined && { versionIndex })
  })
}

export const summariseVersionTypes = (versions) => {
  if (versions.length === 0) {
    return 'none'
  }
  const counts = versions.reduce((acc, v) => {
    const code = KNOWN_VERSION_CODES.has(v.code) ? v.code : 'other'
    const scheme = KNOWN_VERSION_SCHEMES.has(v.scheme) ? v.scheme : 'other'
    const key = `${code}/${scheme}`
    acc[key] = (acc[key] || 0) + 1
    return acc
  }, {})
  return Object.entries(counts)
    .map(([k, count]) => `${k}:${count}`)
    .join(',')
}

export const summariseVersionStatuses = (versions) => {
  if (versions.length === 0) {
    return 'none'
  }
  const counts = versions.reduce((acc, v) => {
    const key = isValidExactStatus(v.status) ? v.status : 'other'
    acc[key] = (acc[key] || 0) + 1
    return acc
  }, {})
  return Object.entries(counts)
    .map(([k, count]) => `${k}:${count}`)
    .join(',')
}

export const summariseIssues = (issues) => {
  if (issues.length === 0) {
    return 'none'
  }
  const grouped = issues.reduce((map, issue) => {
    const key = `${issue.reason}:${issue.path}`
    const target =
      issue.versionIndex === undefined ? 'agreement' : `v${issue.versionIndex}`
    const set = map.get(key) || new Set()
    set.add(target)
    map.set(key, set)
    return map
  }, new Map())

  return Array.from(
    grouped,
    ([key, targets]) => `${key}@${Array.from(targets).join(',')}`
  ).join('|')
}
