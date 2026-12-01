import { createHash } from 'node:crypto'

const MIN_NINE_DIGIT_SUFFIX = 100_000_000
const MAX_NINE_DIGIT_SUFFIX = 999_999_999
const FPTT_AGREEMENT_NUMBER_PATTERN = /^FPTT(\d{9})$/
const SHEET_ID_PATTERN = /^[A-Z]{2}\d{4}$/
const PARCEL_ID_PATTERN = /^\d+$/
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
    .slice(0, 8)
  return `fptt-${digest}`
}

export const parseClaimSequence = (claimId) => {
  if (typeof claimId !== 'string') {
    return null
  }
  const match = CLAIM_ID_PATTERN.exec(claimId)
  return match ? Number(match[1]) : null
}

const parseInvoiceNumber = (invoiceNumber) => {
  if (typeof invoiceNumber !== 'string') {
    return null
  }

  const vQuarter = INVOICE_V_QUARTER_PATTERN.exec(invoiceNumber)
  if (vQuarter) {
    return {
      format: 'standard',
      claimId: vQuarter[1],
      paymentRequestNumber: Number(vQuarter[2])
    }
  }

  const underscore = INVOICE_UNDERSCORE_PATTERN.exec(invoiceNumber)
  if (underscore) {
    return {
      format: 'legacy_underscore',
      claimId: underscore[1],
      paymentRequestNumber: Number(underscore[2])
    }
  }

  const frps = INVOICE_FRPS_PATTERN.exec(invoiceNumber)
  if (frps) {
    return {
      format: 'legacy_frps',
      claimId: null,
      paymentRequestNumber: Number(frps[1])
    }
  }

  return null
}

export const findLargestSafeRange = (agreementNumbers = []) => {
  const used = Array.from(
    new Set(
      agreementNumbers
        .map((num) => FPTT_AGREEMENT_NUMBER_PATTERN.exec(String(num ?? '')))
        .filter(Boolean)
        .map((match) => Number(match[1]))
        .filter(
          (suffix) =>
            suffix >= MIN_NINE_DIGIT_SUFFIX && suffix <= MAX_NINE_DIGIT_SUFFIX
        )
    )
  ).sort((a, b) => a - b)

  let best = { min: null, max: null, size: 0 }
  let cursor = MIN_NINE_DIGIT_SUFFIX

  for (const suffix of used) {
    if (suffix > cursor) {
      const candidateSize = suffix - cursor
      if (candidateSize > best.size) {
        best = { min: cursor, max: suffix - 1, size: candidateSize }
      }
    }
    cursor = suffix + 1
  }

  if (cursor <= MAX_NINE_DIGIT_SUFFIX) {
    const tailSize = MAX_NINE_DIGIT_SUFFIX - cursor + 1
    if (tailSize > best.size) {
      best = { min: cursor, max: MAX_NINE_DIGIT_SUFFIX, size: tailSize }
    }
  }

  return best
}

const isNonEmptyString = (value) =>
  typeof value === 'string' && value.trim().length > 0

const toFiniteNumber = (raw) => {
  if (raw === null || raw === undefined) {
    return null
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null
  }
  if (typeof raw === 'object' && typeof raw.toString === 'function') {
    const parsed = Number(raw.toString())
    return Number.isFinite(parsed) ? parsed : null
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

const isNonNegativeInteger = (value) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0

export const isValidIsoDate = (value) => {
  if (value instanceof Date) {
    return !Number.isNaN(value.getTime())
  }
  if (typeof value !== 'string') {
    return false
  }
  const match = ISO_DATE_PREFIX_PATTERN.exec(value)
  if (!match) {
    return false
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const calendarDate = new Date(Date.UTC(year, month - 1, day))
  if (
    calendarDate.getUTCFullYear() !== year ||
    calendarDate.getUTCMonth() !== month - 1 ||
    calendarDate.getUTCDate() !== day
  ) {
    return false
  }
  const parsed = new Date(value)
  return !Number.isNaN(parsed.getTime())
}

const toIsoDateOnly = (value) => {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10)
  }
  const match = ISO_DATE_PREFIX_PATTERN.exec(String(value ?? ''))
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null
}

const toMapEntries = (value) => {
  if (!value) {
    return []
  }
  if (value instanceof Map) {
    return Array.from(value.entries())
  }
  if (typeof value === 'object') {
    return Object.entries(value)
  }
  return []
}

const isFpttVersion = (version) =>
  version?.code === 'frps-private-beta' || version?.scheme === 'SFI'

const isValidExactStatus = (status) =>
  typeof status === 'string' && VALID_FPTT_STATUSES.has(status)

const isFinalizedVersion = (version) =>
  typeof version?.status === 'string' &&
  FINALIZED_FPTT_STATUSES.has(version.status)

const pushIssue = (issues, path, reason, versionIndex) => {
  issues.push({
    path,
    reason,
    ...(versionIndex !== undefined && { versionIndex })
  })
}

const validateCoreVersionFields = (
  agreement,
  version,
  versionIndex,
  issues
) => {
  if (!isNonEmptyString(version.code)) {
    pushIssue(issues, 'version.code', 'MISSING_PROPERTY', versionIndex)
  }
  if (!isNonEmptyString(version.clientRef || agreement?.clientRef)) {
    pushIssue(issues, 'version.clientRef', 'MISSING_PROPERTY', versionIndex)
  }
  if (!isNonEmptyString(version.correlationId)) {
    pushIssue(issues, 'version.correlationId', 'MISSING_PROPERTY', versionIndex)
  }

  if (!isValidExactStatus(version.status)) {
    pushIssue(issues, 'version.status', 'STATUS_UNMAPPABLE', versionIndex)
  }

  if (!isValidIsoDate(version.createdAt)) {
    pushIssue(issues, 'version.createdAt', 'INVALID_DATE', versionIndex)
  }
  if (!isValidIsoDate(version.updatedAt)) {
    pushIssue(issues, 'version.updatedAt', 'INVALID_DATE', versionIndex)
  }

  if (isFinalizedVersion(version) && !isValidIsoDate(version.signatureDate)) {
    pushIssue(issues, 'version.signatureDate', 'MISSING_PROPERTY', versionIndex)
  }
}

const validateIdentifiersAndApplicant = (version, versionIndex, issues) => {
  const ids = version.identifiers
  for (const field of ['sbi', 'frn', 'crn']) {
    if (!isNonEmptyString(ids?.[field])) {
      pushIssue(
        issues,
        `version.identifiers.${field}`,
        'MISSING_PROPERTY',
        versionIndex
      )
    }
  }

  const business = version.applicant?.business
  if (!isNonEmptyString(business?.name)) {
    pushIssue(
      issues,
      'version.applicant.business.name',
      'MISSING_PROPERTY',
      versionIndex
    )
  }
  for (const field of ['line1', 'city', 'postalCode']) {
    if (!isNonEmptyString(business?.address?.[field])) {
      pushIssue(
        issues,
        `version.applicant.business.address.${field}`,
        'MISSING_PROPERTY',
        versionIndex
      )
    }
  }

  const customerName = version.applicant?.customer?.name
  for (const field of ['first', 'last']) {
    if (!isNonEmptyString(customerName?.[field])) {
      pushIssue(
        issues,
        `version.applicant.customer.name.${field}`,
        'MISSING_PROPERTY',
        versionIndex
      )
    }
  }
}

const validateParcelAction = (
  action,
  parcelIndex,
  actionIndex,
  parcelAreaQty,
  parcelAreaUnit,
  versionIndex,
  issues
) => {
  const basePath = `version.application.parcel[${parcelIndex}].actions[${actionIndex}]`
  if (!isNonEmptyString(action?.code)) {
    pushIssue(issues, `${basePath}.code`, 'MISSING_PROPERTY', versionIndex)
  }

  const duration = toFiniteNumber(action?.durationYears)
  if (duration === null || !Number.isInteger(duration) || duration < 1) {
    pushIssue(
      issues,
      `${basePath}.durationYears`,
      'INVALID_DURATION',
      versionIndex
    )
  }

  const appliedQty = toFiniteNumber(action?.appliedFor?.quantity)
  if (appliedQty === null || appliedQty < 0) {
    pushIssue(
      issues,
      `${basePath}.appliedFor.quantity`,
      'INVALID_QUANTITY',
      versionIndex
    )
  }
  if (!isNonEmptyString(action?.appliedFor?.unit)) {
    pushIssue(
      issues,
      `${basePath}.appliedFor.unit`,
      'MISSING_PROPERTY',
      versionIndex
    )
  }

  if (
    appliedQty !== null &&
    parcelAreaQty !== null &&
    action?.appliedFor?.unit === 'ha' &&
    parcelAreaUnit === 'ha' &&
    appliedQty > parcelAreaQty
  ) {
    pushIssue(
      issues,
      `${basePath}.appliedFor.quantity`,
      'QUANTITY_EXCEEDS_PARCEL_AREA',
      versionIndex
    )
  }
}

const validateParcels = (version, versionIndex, issues) => {
  const parcels = version.application?.parcel
  if (!Array.isArray(parcels) || parcels.length === 0) {
    pushIssue(
      issues,
      'version.application.parcel',
      'MISSING_PARCELS',
      versionIndex
    )
    return
  }

  parcels.forEach((parcel, parcelIndex) => {
    const basePath = `version.application.parcel[${parcelIndex}]`
    if (
      !isNonEmptyString(parcel?.sheetId) ||
      !SHEET_ID_PATTERN.test(parcel.sheetId)
    ) {
      pushIssue(
        issues,
        `${basePath}.sheetId`,
        'SHEET_ID_UNPARSEABLE',
        versionIndex
      )
    }
    if (
      !isNonEmptyString(parcel?.parcelId) ||
      !PARCEL_ID_PATTERN.test(parcel.parcelId)
    ) {
      pushIssue(
        issues,
        `${basePath}.parcelId`,
        'PARCEL_ID_UNPARSEABLE',
        versionIndex
      )
    }

    const areaQty = toFiniteNumber(parcel?.area?.quantity)
    if (areaQty === null || areaQty <= 0) {
      pushIssue(
        issues,
        `${basePath}.area.quantity`,
        'INVALID_AREA_QUANTITY',
        versionIndex
      )
    }
    if (!isNonEmptyString(parcel?.area?.unit)) {
      pushIssue(
        issues,
        `${basePath}.area.unit`,
        'MISSING_PROPERTY',
        versionIndex
      )
    }

    if (!Array.isArray(parcel?.actions) || parcel.actions.length === 0) {
      pushIssue(issues, `${basePath}.actions`, 'MISSING_ACTIONS', versionIndex)
      return
    }

    parcel.actions.forEach((action, actionIndex) =>
      validateParcelAction(
        action,
        parcelIndex,
        actionIndex,
        areaQty,
        parcel?.area?.unit,
        versionIndex,
        issues
      )
    )
  })
}

const validatePaymentSchedule = (
  payment,
  parcelItemKeys,
  agreementItemKeys,
  versionIndex,
  issues
) => {
  const instalments = payment.payments
  if (!Array.isArray(instalments) || instalments.length === 0) {
    pushIssue(
      issues,
      'version.payment.payments',
      'MISSING_PAYMENT_SCHEDULE',
      versionIndex
    )
    return
  }

  let instalmentsTotal = 0
  let previousDateOnly = null
  const seenDates = new Set()

  instalments.forEach((instalment, instIndex) => {
    const basePath = `version.payment.payments[${instIndex}]`
    if (!isValidIsoDate(instalment?.paymentDate)) {
      pushIssue(issues, `${basePath}.paymentDate`, 'INVALID_DATE', versionIndex)
    } else {
      const dateOnly = toIsoDateOnly(instalment.paymentDate)
      if (seenDates.has(dateOnly)) {
        pushIssue(
          issues,
          `${basePath}.paymentDate`,
          'DUPLICATE_PAYMENT_DATE',
          versionIndex
        )
      } else if (previousDateOnly !== null && dateOnly < previousDateOnly) {
        pushIssue(
          issues,
          `${basePath}.paymentDate`,
          'PAYMENT_DATE_ORDER_INVALID',
          versionIndex
        )
      } else {
        // Strictly increasing payment date
      }
      seenDates.add(dateOnly)
      previousDateOnly = dateOnly
    }

    if (!isNonNegativeInteger(instalment?.totalPaymentPence)) {
      pushIssue(
        issues,
        `${basePath}.totalPaymentPence`,
        'INVALID_AMOUNT',
        versionIndex
      )
    } else {
      instalmentsTotal += instalment.totalPaymentPence
    }

    const lines = instalment?.lineItems
    if (!Array.isArray(lines) || lines.length === 0) {
      pushIssue(
        issues,
        `${basePath}.lineItems`,
        'MISSING_LINE_ITEMS',
        versionIndex
      )
      return
    }

    let lineSum = 0
    lines.forEach((line, lineIndex) => {
      const linePath = `${basePath}.lineItems[${lineIndex}]`
      if (!isNonNegativeInteger(line?.paymentPence)) {
        pushIssue(
          issues,
          `${linePath}.paymentPence`,
          'INVALID_AMOUNT',
          versionIndex
        )
      } else {
        lineSum += line.paymentPence
      }

      const hasParcelRef =
        line?.parcelItemId !== undefined && line?.parcelItemId !== null
      const hasAgreementRef =
        line?.agreementLevelItemId !== undefined &&
        line?.agreementLevelItemId !== null

      if (hasParcelRef === hasAgreementRef) {
        pushIssue(issues, linePath, 'INVALID_LINE_ITEM_REF', versionIndex)
      } else if (
        hasParcelRef &&
        !parcelItemKeys.has(String(line.parcelItemId))
      ) {
        pushIssue(
          issues,
          `${linePath}.parcelItemId`,
          'DANGLING_LINE_ITEM_REF',
          versionIndex
        )
      } else if (
        hasAgreementRef &&
        !agreementItemKeys.has(String(line.agreementLevelItemId))
      ) {
        pushIssue(
          issues,
          `${linePath}.agreementLevelItemId`,
          'DANGLING_LINE_ITEM_REF',
          versionIndex
        )
      } else {
        // Valid line item reference
      }
    })

    if (
      isNonNegativeInteger(instalment?.totalPaymentPence) &&
      lineSum !== instalment.totalPaymentPence
    ) {
      pushIssue(
        issues,
        `${basePath}.totalPaymentPence`,
        'INSTALMENT_TOTAL_MISMATCH',
        versionIndex
      )
    }
  })

  if (
    isNonNegativeInteger(payment.agreementTotalPence) &&
    instalmentsTotal !== payment.agreementTotalPence
  ) {
    pushIssue(
      issues,
      'version.payment.agreementTotalPence',
      'AGREEMENT_TOTAL_MISMATCH',
      versionIndex
    )
  }
}

const validatePaymentData = (version, versionIndex, issues) => {
  const finalized = isFinalizedVersion(version)
  const payment = version.payment
  if (!finalized && !payment) {
    return
  }

  if (!payment) {
    pushIssue(issues, 'version.payment', 'MISSING_PAYMENT', versionIndex)
    return
  }

  if (finalized) {
    const startValid = isValidIsoDate(payment.agreementStartDate)
    const endValid = isValidIsoDate(payment.agreementEndDate)
    if (!startValid) {
      pushIssue(
        issues,
        'version.payment.agreementStartDate',
        'INVALID_DATE',
        versionIndex
      )
    }
    if (!endValid) {
      pushIssue(
        issues,
        'version.payment.agreementEndDate',
        'INVALID_DATE',
        versionIndex
      )
    }
    if (
      startValid &&
      endValid &&
      toIsoDateOnly(payment.agreementStartDate) >
        toIsoDateOnly(payment.agreementEndDate)
    ) {
      pushIssue(
        issues,
        'version.payment.agreementEndDate',
        'INVERTED_DATE_RANGE',
        versionIndex
      )
    }
  }

  if (!isNonNegativeInteger(payment.annualTotalPence)) {
    pushIssue(
      issues,
      'version.payment.annualTotalPence',
      'INVALID_AMOUNT',
      versionIndex
    )
  }
  if (!isNonNegativeInteger(payment.agreementTotalPence)) {
    pushIssue(
      issues,
      'version.payment.agreementTotalPence',
      'INVALID_AMOUNT',
      versionIndex
    )
  }

  const parcelItemEntries = toMapEntries(payment.parcelItems)
  if (parcelItemEntries.length === 0) {
    pushIssue(
      issues,
      'version.payment.parcelItems',
      'MISSING_PARCEL_ITEMS',
      versionIndex
    )
  }
  const parcelItemKeys = new Set(parcelItemEntries.map(([key]) => String(key)))
  const agreementItemEntries = toMapEntries(payment.agreementLevelItems)
  const agreementItemKeys = new Set(
    agreementItemEntries.map(([key]) => String(key))
  )

  if (finalized) {
    validatePaymentSchedule(
      payment,
      parcelItemKeys,
      agreementItemKeys,
      versionIndex,
      issues
    )
  }
}

const validatePaymentAndClaimIdentities = (
  grantDetails,
  fpttEntries,
  invoices,
  issues
) => {
  const finalizedEntries = fpttEntries.filter(({ version }) =>
    isFinalizedVersion(version)
  )
  if (finalizedEntries.length === 0) {
    return
  }

  const validKnownClaimIds = new Set()

  grantDetails.forEach((grant) => {
    if (grant.claimId !== undefined && grant.claimId !== null) {
      if (parseClaimSequence(grant.claimId) === null) {
        pushIssue(issues, 'grant.claimId', 'INVALID_CLAIM_ID')
      } else {
        validKnownClaimIds.add(grant.claimId)
      }
    }
  })

  fpttEntries.forEach(({ version, index }) => {
    if (version.claimId !== undefined && version.claimId !== null) {
      if (parseClaimSequence(version.claimId) === null) {
        pushIssue(issues, 'version.claimId', 'INVALID_CLAIM_ID', index)
      } else {
        validKnownClaimIds.add(version.claimId)
      }
    }
    if (
      version.originalInvoiceNumber !== undefined &&
      version.originalInvoiceNumber !== null &&
      version.originalInvoiceNumber !== '' &&
      parseInvoiceNumber(version.originalInvoiceNumber) === null
    ) {
      pushIssue(
        issues,
        'version.originalInvoiceNumber',
        'INVALID_ORIGINAL_INVOICE_NUMBER',
        index
      )
    }
  })

  const seenRequestNumbersByClaim = new Map()
  invoices.forEach((invoice, invoiceIndex) => {
    const basePath = `invoices[${invoiceIndex}]`
    const invoiceClaimValid = parseClaimSequence(invoice.claimId) !== null
    if (!invoiceClaimValid) {
      pushIssue(issues, `${basePath}.claimId`, 'INVALID_CLAIM_ID')
    } else if (
      validKnownClaimIds.size > 0 &&
      !validKnownClaimIds.has(invoice.claimId)
    ) {
      pushIssue(issues, `${basePath}.claimId`, 'CLAIM_ID_MISMATCH')
    } else {
      validKnownClaimIds.add(invoice.claimId)
    }

    const parsedInvoice = parseInvoiceNumber(invoice.invoiceNumber)
    if (!parsedInvoice) {
      pushIssue(issues, `${basePath}.invoiceNumber`, 'INVALID_INVOICE_NUMBER')
      return
    }

    if (
      parsedInvoice.claimId &&
      invoice.claimId &&
      parsedInvoice.claimId !== invoice.claimId
    ) {
      pushIssue(issues, `${basePath}.invoiceNumber`, 'CLAIM_ID_MISMATCH')
    }

    const scopeKey = parsedInvoice.claimId ?? invoice.claimId ?? 'legacy'
    const seenForClaim = seenRequestNumbersByClaim.get(scopeKey) || new Set()
    if (
      parsedInvoice.paymentRequestNumber < 1 ||
      seenForClaim.has(parsedInvoice.paymentRequestNumber)
    ) {
      pushIssue(
        issues,
        `${basePath}.invoiceNumber`,
        'INVALID_PAYMENT_REQUEST_NUMBER'
      )
    }
    seenForClaim.add(parsedInvoice.paymentRequestNumber)
    seenRequestNumbersByClaim.set(scopeKey, seenForClaim)
  })

  if (validKnownClaimIds.size === 0) {
    pushIssue(issues, 'claimId', 'MISSING_CLAIM_ID')
  }
}

const checkGrantVersionLinksAndOrder = (grantDetails, versions, issues) => {
  const storedById = new Map(versions.map((v) => [String(v._id), v]))
  const referencedIds = new Set()

  grantDetails.forEach((grant, grantIndex) => {
    const grantVersionIds = Array.isArray(grant.versions) ? grant.versions : []
    const seenInGrant = new Set()
    let previousTimestamp = null

    grantVersionIds.forEach((rawId, pos) => {
      const id = String(rawId)
      if (seenInGrant.has(id)) {
        pushIssue(
          issues,
          `grants[${grantIndex}].versions[${pos}]`,
          'DUPLICATE_GRANT_VERSION_REF'
        )
        return
      }
      seenInGrant.add(id)
      referencedIds.add(id)

      const stored = storedById.get(id)
      if (!stored) {
        pushIssue(
          issues,
          `grants[${grantIndex}].versions[${pos}]`,
          'MISSING_STORED_VERSION'
        )
        return
      }

      const ts = stored.createdAt ? new Date(stored.createdAt).getTime() : NaN
      if (Number.isNaN(ts)) {
        pushIssue(
          issues,
          `grants[${grantIndex}].versions[${pos}].createdAt`,
          'VERSION_ORDERING_INVALID'
        )
        return
      }
      if (previousTimestamp !== null && ts < previousTimestamp) {
        pushIssue(
          issues,
          `grants[${grantIndex}].versions[${pos}].createdAt`,
          'VERSION_ORDERING_INVALID'
        )
      }
      previousTimestamp = ts
    })
  })

  if (referencedIds.size > 0) {
    versions.forEach((version, index) => {
      if (version._id && !referencedIds.has(String(version._id))) {
        pushIssue(
          issues,
          `versions[${index}]`,
          'VERSION_NOT_IN_GRANT_VERSIONS',
          index
        )
      }
    })
  } else {
    let previousTimestamp = null
    versions.forEach((version, index) => {
      const ts = version.createdAt ? new Date(version.createdAt).getTime() : NaN
      if (Number.isNaN(ts)) {
        pushIssue(
          issues,
          `versions[${index}].createdAt`,
          'VERSION_ORDERING_INVALID'
        )
        return
      }
      if (previousTimestamp !== null && ts < previousTimestamp) {
        pushIssue(
          issues,
          `versions[${index}].createdAt`,
          'VERSION_ORDERING_INVALID'
        )
      }
      previousTimestamp = ts
    })
  }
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

export const analyzeFpttAgreement = ({
  agreement,
  grantDetails = [],
  versions = [],
  invoices = [],
  linkageIssues = []
}) => {
  const issues = [...linkageIssues]
  const recordId = toOpaqueRecordId(
    agreement?.agreementNumber ?? agreement?._id ?? 'orphan'
  )

  if (!agreement) {
    pushIssue(issues, 'agreement', 'MISSING_AGREEMENT')
  } else if (
    !FPTT_AGREEMENT_NUMBER_PATTERN.test(String(agreement.agreementNumber ?? ''))
  ) {
    pushIssue(issues, 'agreement.agreementNumber', 'INVALID_AGREEMENT_NUMBER')
  } else {
    // Valid FPTT agreement number
  }

  if (grantDetails.length === 0) {
    pushIssue(issues, 'grantDetails', 'MISSING_GRANTS')
    return { recordId, issues, versions: [], fpttVersions: [] }
  }

  if (versions.length === 0) {
    pushIssue(issues, 'versions', 'MISSING_VERSIONS')
    return { recordId, issues, versions: [], fpttVersions: [] }
  }

  checkGrantVersionLinksAndOrder(grantDetails, versions, issues)

  const fpttEntries = []
  versions.forEach((version, index) => {
    if (!isFpttVersion(version)) {
      pushIssue(issues, 'versions', 'NON_FPTT_VERSION_LINKED', index)
      return
    }
    fpttEntries.push({ version, index })
  })

  if (fpttEntries.length === 0) {
    pushIssue(issues, 'versions', 'MISSING_FPTT_VERSIONS')
    return { recordId, issues, versions, fpttVersions: [] }
  }

  fpttEntries.forEach(({ version, index }) => {
    validateCoreVersionFields(agreement, version, index, issues)
    validateIdentifiersAndApplicant(version, index, issues)
    validateParcels(version, index, issues)
    validatePaymentData(version, index, issues)
  })

  validatePaymentAndClaimIdentities(grantDetails, fpttEntries, invoices, issues)

  return {
    recordId,
    issues,
    versions,
    fpttVersions: fpttEntries.map(({ version }) => version)
  }
}
