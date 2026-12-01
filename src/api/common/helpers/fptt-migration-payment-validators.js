import {
  isFinalizedVersion,
  isNonNegativeInteger,
  isValidIsoDate,
  parseClaimSequence,
  parseInvoiceNumber,
  pushIssue,
  toIsoDateOnly,
  toMapEntries
} from '#~/api/common/helpers/fptt-migration-primitives.js'

const validateScheduleLineItem = ({
  line,
  linePath,
  parcelItemKeys,
  agreementItemKeys,
  versionIndex,
  issues
}) => {
  let amount = 0
  if (!isNonNegativeInteger(line?.paymentPence)) {
    pushIssue(
      issues,
      `${linePath}.paymentPence`,
      'INVALID_AMOUNT',
      versionIndex
    )
  } else {
    amount = line.paymentPence
  }

  const hasParcelRef =
    line?.parcelItemId !== undefined && line?.parcelItemId !== null
  const hasAgreementRef =
    line?.agreementLevelItemId !== undefined &&
    line?.agreementLevelItemId !== null

  if (hasParcelRef === hasAgreementRef) {
    pushIssue(issues, linePath, 'INVALID_LINE_ITEM_REF', versionIndex)
  } else if (hasParcelRef && !parcelItemKeys.has(String(line.parcelItemId))) {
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

  return amount
}

const validateInstalmentDate = ({
  instalment,
  basePath,
  state,
  versionIndex,
  issues
}) => {
  if (!isValidIsoDate(instalment?.paymentDate)) {
    pushIssue(issues, `${basePath}.paymentDate`, 'INVALID_DATE', versionIndex)
    return
  }

  const dateOnly = toIsoDateOnly(instalment.paymentDate)
  if (state.seenDates.has(dateOnly)) {
    pushIssue(
      issues,
      `${basePath}.paymentDate`,
      'DUPLICATE_PAYMENT_DATE',
      versionIndex
    )
  } else if (state.previousDate !== null && dateOnly < state.previousDate) {
    pushIssue(
      issues,
      `${basePath}.paymentDate`,
      'PAYMENT_DATE_ORDER_INVALID',
      versionIndex
    )
  } else {
    // Strictly increasing payment date
  }
  state.seenDates.add(dateOnly)
  state.previousDate = dateOnly
}

const validateInstalment = ({
  instalment,
  instIndex,
  parcelItemKeys,
  agreementItemKeys,
  dateState,
  versionIndex,
  issues
}) => {
  const basePath = `version.payment.payments[${instIndex}]`
  validateInstalmentDate({
    instalment,
    basePath,
    state: dateState,
    versionIndex,
    issues
  })

  const totalValid = isNonNegativeInteger(instalment?.totalPaymentPence)
  if (!totalValid) {
    pushIssue(
      issues,
      `${basePath}.totalPaymentPence`,
      'INVALID_AMOUNT',
      versionIndex
    )
  }

  const lines = instalment?.lineItems
  if (!Array.isArray(lines) || lines.length === 0) {
    pushIssue(
      issues,
      `${basePath}.lineItems`,
      'MISSING_LINE_ITEMS',
      versionIndex
    )
    return totalValid ? instalment.totalPaymentPence : 0
  }

  const lineSum = lines.reduce(
    (sum, line, lineIndex) =>
      sum +
      validateScheduleLineItem({
        line,
        linePath: `${basePath}.lineItems[${lineIndex}]`,
        parcelItemKeys,
        agreementItemKeys,
        versionIndex,
        issues
      }),
    0
  )

  if (totalValid && lineSum !== instalment.totalPaymentPence) {
    pushIssue(
      issues,
      `${basePath}.totalPaymentPence`,
      'INSTALMENT_TOTAL_MISMATCH',
      versionIndex
    )
  }

  return totalValid ? instalment.totalPaymentPence : 0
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

  const dateState = { previousDate: null, seenDates: new Set() }
  const instalmentsTotal = instalments.reduce(
    (sum, instalment, instIndex) =>
      sum +
      validateInstalment({
        instalment,
        instIndex,
        parcelItemKeys,
        agreementItemKeys,
        dateState,
        versionIndex,
        issues
      }),
    0
  )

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

const validateFinalizedPaymentDates = (payment, versionIndex, issues) => {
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

export const validatePaymentData = (version, versionIndex, issues) => {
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
    validateFinalizedPaymentDates(payment, versionIndex, issues)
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

  if (finalized) {
    const parcelItemKeys = new Set(parcelItemEntries.map(([k]) => String(k)))
    const agreementItemKeys = new Set(
      toMapEntries(payment.agreementLevelItems).map(([k]) => String(k))
    )
    validatePaymentSchedule(
      payment,
      parcelItemKeys,
      agreementItemKeys,
      versionIndex,
      issues
    )
  }
}

const validateOriginalInvoiceNumber = ({
  version,
  index,
  effectiveClaimId,
  issues
}) => {
  if (!version.originalInvoiceNumber) {
    return
  }
  const parsedOriginal = parseInvoiceNumber(version.originalInvoiceNumber)
  if (!parsedOriginal) {
    pushIssue(
      issues,
      'version.originalInvoiceNumber',
      'INVALID_ORIGINAL_INVOICE_NUMBER',
      index
    )
    return
  }
  if (
    parsedOriginal.claimId &&
    effectiveClaimId &&
    parsedOriginal.claimId !== effectiveClaimId
  ) {
    pushIssue(
      issues,
      'version.originalInvoiceNumber',
      'CLAIM_ID_MISMATCH',
      index
    )
  }
}

const validateVersionClaimAndOriginalInvoice = ({
  version,
  index,
  validKnownClaimIds,
  earliestInvoiceClaimId,
  issues
}) => {
  const hasClaim = version.claimId !== undefined && version.claimId !== null
  const claimSeq = hasClaim ? parseClaimSequence(version.claimId) : null

  if (hasClaim && claimSeq === null) {
    pushIssue(issues, 'version.claimId', 'INVALID_CLAIM_ID', index)
  } else if (claimSeq !== null) {
    validKnownClaimIds.add(version.claimId)
  } else if (isFinalizedVersion(version) && !earliestInvoiceClaimId) {
    pushIssue(issues, 'version.claimId', 'MISSING_CLAIM_ID', index)
  } else {
    // Non-finalized version without claimId, or finalized with legacy invoice
  }

  const effectiveClaimId =
    claimSeq !== null ? version.claimId : earliestInvoiceClaimId
  validateOriginalInvoiceNumber({ version, index, effectiveClaimId, issues })
}

const collectClaimIdsFromGrantsAndVersions = (
  grantDetails,
  fpttEntries,
  validKnownClaimIds,
  earliestInvoiceClaimId,
  issues
) => {
  grantDetails.forEach((grant) => {
    if (grant.claimId === undefined || grant.claimId === null) {
      return
    }
    if (parseClaimSequence(grant.claimId) === null) {
      pushIssue(issues, 'grant.claimId', 'INVALID_CLAIM_ID')
    } else {
      validKnownClaimIds.add(grant.claimId)
    }
  })

  fpttEntries.forEach(({ version, index }) =>
    validateVersionClaimAndOriginalInvoice({
      version,
      index,
      validKnownClaimIds,
      earliestInvoiceClaimId,
      issues
    })
  )
}

const validateInvoiceClaimId = ({
  invoice,
  basePath,
  validKnownClaimIds,
  issues
}) => {
  if (parseClaimSequence(invoice.claimId) === null) {
    pushIssue(issues, `${basePath}.claimId`, 'INVALID_CLAIM_ID')
    return
  }
  if (validKnownClaimIds.size > 0 && !validKnownClaimIds.has(invoice.claimId)) {
    pushIssue(issues, `${basePath}.claimId`, 'CLAIM_ID_MISMATCH')
    return
  }
  validKnownClaimIds.add(invoice.claimId)
}

const validateInvoiceRequestNumber = ({
  parsed,
  invoice,
  basePath,
  seenRequestNumbersByClaim,
  issues
}) => {
  const scopeKey = parsed.claimId ?? invoice.claimId ?? 'legacy'
  const seenForClaim = seenRequestNumbersByClaim.get(scopeKey) || new Set()
  if (
    parsed.paymentRequestNumber < 1 ||
    seenForClaim.has(parsed.paymentRequestNumber)
  ) {
    pushIssue(
      issues,
      `${basePath}.invoiceNumber`,
      'INVALID_PAYMENT_REQUEST_NUMBER'
    )
  }
  seenForClaim.add(parsed.paymentRequestNumber)
  seenRequestNumbersByClaim.set(scopeKey, seenForClaim)
}

const validateSingleInvoice = ({
  invoice,
  invoiceIndex,
  validKnownClaimIds,
  seenRequestNumbersByClaim,
  issues
}) => {
  const basePath = `invoices[${invoiceIndex}]`
  validateInvoiceClaimId({ invoice, basePath, validKnownClaimIds, issues })

  const parsed = parseInvoiceNumber(invoice.invoiceNumber)
  if (!parsed) {
    pushIssue(issues, `${basePath}.invoiceNumber`, 'INVALID_INVOICE_NUMBER')
    return
  }
  if (parsed.claimId && invoice.claimId && parsed.claimId !== invoice.claimId) {
    pushIssue(issues, `${basePath}.invoiceNumber`, 'CLAIM_ID_MISMATCH')
  }

  validateInvoiceRequestNumber({
    parsed,
    invoice,
    basePath,
    seenRequestNumbersByClaim,
    issues
  })
}

export const validatePaymentAndClaimIdentities = (
  grantDetails,
  fpttEntries,
  invoices,
  issues
) => {
  if (!fpttEntries.some(({ version }) => isFinalizedVersion(version))) {
    return
  }

  const earliestValidInvoice = invoices.find(
    (inv) =>
      parseClaimSequence(inv.claimId) !== null &&
      parseInvoiceNumber(inv.invoiceNumber) !== null
  )
  const earliestInvoiceClaimId = earliestValidInvoice?.claimId ?? null
  const validKnownClaimIds = new Set()
  collectClaimIdsFromGrantsAndVersions(
    grantDetails,
    fpttEntries,
    validKnownClaimIds,
    earliestInvoiceClaimId,
    issues
  )

  const seenRequestNumbersByClaim = new Map()
  invoices.forEach((invoice, invoiceIndex) =>
    validateSingleInvoice({
      invoice,
      invoiceIndex,
      validKnownClaimIds,
      seenRequestNumbersByClaim,
      issues
    })
  )

  if (validKnownClaimIds.size === 0) {
    pushIssue(issues, 'claimId', 'MISSING_CLAIM_ID')
  }
}
