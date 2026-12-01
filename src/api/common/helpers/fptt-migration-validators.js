import {
  FPTT_AGREEMENT_NUMBER_PATTERN,
  isFinalizedVersion,
  isNonEmptyString,
  isValidExactStatus,
  isValidIsoDate,
  pushIssue,
  toFiniteNumber,
  toOpaqueRecordId
} from '#~/api/common/helpers/fptt-migration-primitives.js'
import {
  validatePaymentAndClaimIdentities,
  validatePaymentData
} from '#~/api/common/helpers/fptt-migration-payment-validators.js'

const SHEET_ID_PATTERN = /^[A-Z]{2}\d{4}$/
const PARCEL_ID_PATTERN = /^\d+$/

const isFpttVersion = (version) =>
  version?.code === 'frps-private-beta' || version?.scheme === 'SFI'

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

const validateRequiredFields = (obj, prefix, fields, versionIndex, issues) => {
  for (const field of fields) {
    if (!isNonEmptyString(obj?.[field])) {
      pushIssue(issues, `${prefix}.${field}`, 'MISSING_PROPERTY', versionIndex)
    }
  }
}

const validateIdentifiersAndApplicant = (version, versionIndex, issues) => {
  validateRequiredFields(
    version.identifiers,
    'version.identifiers',
    ['sbi', 'frn', 'crn'],
    versionIndex,
    issues
  )
  validateRequiredFields(
    version.applicant?.business,
    'version.applicant.business',
    ['name'],
    versionIndex,
    issues
  )
  validateRequiredFields(
    version.applicant?.business?.address,
    'version.applicant.business.address',
    ['line1', 'city', 'postalCode'],
    versionIndex,
    issues
  )
  validateRequiredFields(
    version.applicant?.customer?.name,
    'version.applicant.customer.name',
    ['first', 'last'],
    versionIndex,
    issues
  )
}

const validateActionAppliedQuantity = ({
  appliedFor,
  basePath,
  parcelAreaQty,
  parcelAreaUnit,
  versionIndex,
  issues
}) => {
  const appliedQty = toFiniteNumber(appliedFor?.quantity)
  if (appliedQty === null || appliedQty < 0) {
    pushIssue(
      issues,
      `${basePath}.appliedFor.quantity`,
      'INVALID_QUANTITY',
      versionIndex
    )
  }
  if (!isNonEmptyString(appliedFor?.unit)) {
    pushIssue(
      issues,
      `${basePath}.appliedFor.unit`,
      'MISSING_PROPERTY',
      versionIndex
    )
  }

  const comparableHa = appliedFor?.unit === 'ha' && parcelAreaUnit === 'ha'
  if (
    comparableHa &&
    appliedQty !== null &&
    parcelAreaQty !== null &&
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

const validateParcelAction = ({
  action,
  basePath,
  parcelAreaQty,
  parcelAreaUnit,
  versionIndex,
  issues
}) => {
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

  validateActionAppliedQuantity({
    appliedFor: action?.appliedFor,
    basePath,
    parcelAreaQty,
    parcelAreaUnit,
    versionIndex,
    issues
  })
}

const validateSingleParcel = (parcel, parcelIndex, versionIndex, issues) => {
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
    pushIssue(issues, `${basePath}.area.unit`, 'MISSING_PROPERTY', versionIndex)
  }

  if (!Array.isArray(parcel?.actions) || parcel.actions.length === 0) {
    pushIssue(issues, `${basePath}.actions`, 'MISSING_ACTIONS', versionIndex)
    return
  }

  parcel.actions.forEach((action, actionIndex) =>
    validateParcelAction({
      action,
      basePath: `${basePath}.actions[${actionIndex}]`,
      parcelAreaQty: areaQty,
      parcelAreaUnit: parcel?.area?.unit,
      versionIndex,
      issues
    })
  )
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
  parcels.forEach((parcel, parcelIndex) =>
    validateSingleParcel(parcel, parcelIndex, versionIndex, issues)
  )
}

const checkTimestampMonotonic = (version, path, previousTimestamp, issues) => {
  const ts = version.createdAt
    ? new Date(version.createdAt).getTime()
    : Number.NaN
  if (Number.isNaN(ts)) {
    pushIssue(issues, path, 'VERSION_ORDERING_INVALID')
    return previousTimestamp
  }
  if (previousTimestamp !== null && ts < previousTimestamp) {
    pushIssue(issues, path, 'VERSION_ORDERING_INVALID')
  }
  return ts
}

const validateGrantVersionsArray = ({
  grant,
  grantIndex,
  storedById,
  referencedIds,
  issues
}) => {
  const refs = Array.isArray(grant.versions) ? grant.versions : []
  const seenInGrant = new Set()
  let previousTimestamp = null

  refs.forEach((rawId, pos) => {
    const id = String(rawId)
    const basePath = `grants[${grantIndex}].versions[${pos}]`
    if (seenInGrant.has(id)) {
      pushIssue(issues, basePath, 'DUPLICATE_GRANT_VERSION_REF')
      return
    }
    seenInGrant.add(id)
    referencedIds.add(id)

    const stored = storedById.get(id)
    if (!stored) {
      pushIssue(issues, basePath, 'MISSING_STORED_VERSION')
      return
    }
    previousTimestamp = checkTimestampMonotonic(
      stored,
      `${basePath}.createdAt`,
      previousTimestamp,
      issues
    )
  })
}

const checkGrantVersionLinksAndOrder = (grantDetails, versions, issues) => {
  const storedById = new Map(versions.map((v) => [String(v._id), v]))
  const referencedIds = new Set()

  grantDetails.forEach((grant, grantIndex) =>
    validateGrantVersionsArray({
      grant,
      grantIndex,
      storedById,
      referencedIds,
      issues
    })
  )

  const hasAnyGrantVersionsField = grantDetails.some((grant) =>
    Array.isArray(grant.versions)
  )

  if (referencedIds.size > 0 || hasAnyGrantVersionsField) {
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
    return
  }

  let previousTimestamp = null
  versions.forEach((version, index) => {
    previousTimestamp = checkTimestampMonotonic(
      version,
      `versions[${index}].createdAt`,
      previousTimestamp,
      issues
    )
  })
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
