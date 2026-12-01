import mongoose from 'mongoose'
import { checkFileExists } from '#~/api/common/helpers/s3-client.js'
import { getRetentionPrefix } from '#~/api/common/helpers/retention-period.js'
import { createLogger } from '#~/api/common/helpers/logging/logger.js'
import { config } from '#~/config/index.js'
import {
  collectAgreementGrants,
  discoverFpttAgreementRecords,
  ensureMongoConnection,
  orderIndexedVersionsByGrantRefs,
  orderVersionsByGrantRefs,
  runWithConcurrency
} from '#~/api/common/helpers/fptt-migration-discovery.js'
import {
  findLargestSafeRange,
  isValidIsoDate,
  parseClaimSequence,
  summariseIssues,
  summariseVersionStatuses,
  summariseVersionTypes,
  toOpaqueRecordId
} from '#~/api/common/helpers/fptt-migration-primitives.js'
import { analyzeFpttAgreement } from '#~/api/common/helpers/fptt-migration-validators.js'

const logger = createLogger()

const CLAIM_ID_COUNTER = 'claimIds'
const FPTT_CODE = 'frps-private-beta'
const FPTT_SCHEME = 'SFI'
const FINALIZED_PDF_STATUSES = new Set(['accepted', 'terminated'])

async function findMaxObservedClaimSequence() {
  const claimFilter = { claimId: { $exists: true, $ne: null } }
  const claimProjection = { projection: { claimId: 1 } }
  const [invoiceDocs, grantDocs, versionDocs] = await Promise.all([
    mongoose.connection
      .collection('invoices')
      .find(claimFilter, claimProjection)
      .toArray(),
    mongoose.connection
      .collection('grants')
      .find(claimFilter, claimProjection)
      .toArray(),
    mongoose.connection
      .collection('versions')
      .find(claimFilter, claimProjection)
      .toArray()
  ])

  let maxSeq = 0
  for (const doc of [...invoiceDocs, ...grantDocs, ...versionDocs]) {
    const seq = parseClaimSequence(doc.claimId)
    if (seq !== null && seq > maxSeq) {
      maxSeq = seq
    }
  }
  return maxSeq
}

async function analyzeAndLogAgreement(agreement, allGrantsById) {
  const { grantDetails, linkageIssues } = collectAgreementGrants(
    agreement,
    allGrantsById
  )
  const grantIds = grantDetails.map((g) => g._id)
  const [rawVersions, invoices] = await Promise.all([
    grantIds.length > 0
      ? mongoose.connection
          .collection('versions')
          .find({ grant: { $in: grantIds } })
          .toArray()
      : [],
    mongoose.connection
      .collection('invoices')
      .find({ agreementNumber: agreement.agreementNumber })
      .sort({ createdAt: 1, _id: 1 })
      .toArray()
  ])

  const versions = orderVersionsByGrantRefs(grantDetails, rawVersions)
  const { recordId, issues, fpttVersions } = analyzeFpttAgreement({
    agreement,
    grantDetails,
    versions,
    invoices,
    linkageIssues
  })

  const migration = issues.length === 0 ? 'GOOD' : 'BAD'
  logger.info(
    `FPTT_MIGRATION migration=${migration} record=${recordId} versions=${versions.length} fpttVersions=${fpttVersions.length} invoices=${invoices.length} versionTypes=${summariseVersionTypes(versions)} versionStatuses=${summariseVersionStatuses(versions)} issues=${summariseIssues(issues)}`
  )

  return issues.length === 0
}

function logOrphanRecords(discovered, stats) {
  for (const orphanGrant of discovered.orphanGrants) {
    stats.inspected++
    stats.failed++
    const recordId = toOpaqueRecordId(
      orphanGrant.agreementNumber ?? orphanGrant._id
    )
    logger.info(
      `FPTT_MIGRATION migration=BAD record=${recordId} versions=0 fpttVersions=0 invoices=0 versionTypes=none versionStatuses=none issues=MISSING_AGREEMENT:agreement@agreement`
    )
  }

  for (const orphanVersion of discovered.orphanVersions) {
    stats.inspected++
    stats.failed++
    const recordId = toOpaqueRecordId(orphanVersion._id)
    logger.info(
      `FPTT_MIGRATION migration=BAD record=${recordId} versions=1 fpttVersions=1 invoices=0 versionTypes=${summariseVersionTypes([orphanVersion])} versionStatuses=${summariseVersionStatuses([orphanVersion])} issues=DANGLING_GRANT_LINK:version.grant@v0`
    )
  }
}

export async function runFPTTAgreementDataAnalysis() {
  try {
    await ensureMongoConnection()

    const [claimIdCounter, maxObservedClaimSeq, discovered] = await Promise.all(
      [
        mongoose.connection.db
          .collection('counters')
          .findOne({ _id: CLAIM_ID_COUNTER }),
        findMaxObservedClaimSequence(),
        discoverFpttAgreementRecords()
      ]
    )

    const counterSeq =
      typeof claimIdCounter?.seq === 'number' ? claimIdCounter.seq : null
    const counterConsistent =
      counterSeq !== null && counterSeq >= maxObservedClaimSeq
    const recommendedClaimSeed =
      Math.max(counterSeq ?? 0, maxObservedClaimSeq) + 1

    logger.info(
      `FPTT_MIGRATION_ANALYSIS timestamp=${new Date().toISOString()} claimIdCounter=${counterSeq ?? 'missing'} maxObservedClaimSeq=${maxObservedClaimSeq} recommendedClaimSeed=${recommendedClaimSeed} counterConsistent=${counterConsistent}`
    )

    const results = await runWithConcurrency(
      discovered.allAgreements,
      (agreement) => analyzeAndLogAgreement(agreement, discovered.allGrantsById)
    )

    const stats = {
      inspected: results.length,
      passed: results.filter(Boolean).length,
      failed: results.filter((passed) => !passed).length
    }
    logOrphanRecords(discovered, stats)

    const agreementNumbers = discovered.allAgreements.map(
      (a) => a.agreementNumber
    )
    const safeRange = findLargestSafeRange(agreementNumbers)
    const decision = stats.failed === 0 && counterConsistent ? 'GO' : 'NO_GO'

    logger.info(
      `FPTT_MIGRATION_SUMMARY agreements=${stats.inspected} good=${stats.passed} bad=${stats.failed} safeRangeMin=${safeRange.min ?? 'none'} safeRangeMax=${safeRange.max ?? 'none'} safeRangeSize=${safeRange.size} decision=${decision}`
    )
  } catch (error) {
    logger.error(error, 'FPTT migration analysis failed with error:')
  }
}

function getCandidateRetentionPrefixes(version) {
  const expectedPrefix =
    isValidIsoDate(version.payment?.agreementStartDate) &&
    isValidIsoDate(version.payment?.agreementEndDate)
      ? getRetentionPrefix(
          version.payment.agreementStartDate,
          version.payment.agreementEndDate
        )
      : null

  const configuredPrefixes = [
    expectedPrefix,
    config.get('files.s3.baseTermPrefix'),
    config.get('files.s3.extendedTermPrefix'),
    config.get('files.s3.maximumTermPrefix'),
    ''
  ].filter((prefix) => typeof prefix === 'string')

  return {
    expectedPrefix: expectedPrefix ?? 'unknown',
    prefixes: Array.from(new Set(configuredPrefixes))
  }
}

function getCandidateVersionNumbers(versionIndex, allowV1Fallback) {
  const ownVersion = versionIndex + 1
  if (allowV1Fallback && ownVersion !== 1) {
    return [ownVersion, 1]
  }
  return [ownVersion]
}

async function probePdfLocation({
  bucket,
  agreementId,
  recordId,
  candidateVersion,
  prefix
}) {
  const filename = `${agreementId}-${candidateVersion}.pdf`
  const key = [prefix, agreementId, candidateVersion, filename]
    .filter(Boolean)
    .join('/')
  try {
    const exists = await checkFileExists({ bucket, key })
    return {
      found: exists ? `${prefix || 'root'}:v${candidateVersion}` : null,
      hadError: false
    }
  } catch (err) {
    logger.error(
      err,
      `FPTT_PDF_CHECK status=unreadable record=${recordId} version=${candidateVersion} retentionPrefix=${prefix || 'root'}`
    )
    return { found: null, hadError: true }
  }
}

async function checkSingleVersionPdf({
  agreementId,
  version,
  versionIndex,
  allowV1Fallback,
  bucket,
  stats
}) {
  stats.inspected++
  const recordId = toOpaqueRecordId(agreementId)
  const { expectedPrefix, prefixes } = getCandidateRetentionPrefixes(version)
  const candidateVersions = getCandidateVersionNumbers(
    versionIndex,
    allowV1Fallback
  )

  const probeSpecs = candidateVersions.flatMap((candidateVersion) =>
    prefixes.map((prefix) => ({ candidateVersion, prefix }))
  )
  const results = await runWithConcurrency(
    probeSpecs,
    ({ candidateVersion, prefix }) =>
      probePdfLocation({
        bucket,
        agreementId,
        recordId,
        candidateVersion,
        prefix
      })
  )

  if (results.some((r) => r.hadError)) {
    stats.unreadable++
    return
  }

  const foundLocations = results.map((r) => r.found).filter(Boolean)
  if (foundLocations.length === 0) {
    stats.missing++
    logger.error(
      `FPTT_PDF_CHECK status=missing record=${recordId} version=${versionIndex + 1} expectedPrefix=${expectedPrefix}`
    )
    return
  }

  if (foundLocations.length > 1) {
    stats.duplicated++
    logger.error(
      `FPTT_PDF_CHECK status=duplicated record=${recordId} version=${versionIndex + 1} expectedPrefix=${expectedPrefix} foundLocations=${foundLocations.join(',')}`
    )
    return
  }

  stats.found++
  logger.info(
    `FPTT_PDF_CHECK status=found record=${recordId} version=${versionIndex + 1} expectedPrefix=${expectedPrefix} foundLocation=${foundLocations[0]}`
  )
}

const isFpttPdfEligibleVersion = (version) => {
  const isFptt = version?.code === FPTT_CODE || version?.scheme === FPTT_SCHEME
  if (!isFptt) {
    return false
  }
  return (
    (typeof version?.status === 'string' &&
      FINALIZED_PDF_STATUSES.has(version.status)) ||
    isValidIsoDate(version?.signatureDate)
  )
}

async function checkAgreementPdfs(agreement, allGrantsById, bucket, stats) {
  const { grantDetails } = collectAgreementGrants(agreement, allGrantsById)
  const grantIds = grantDetails.map((g) => g._id)
  if (grantIds.length === 0) {
    return
  }

  const rawVersions = await mongoose.connection
    .collection('versions')
    .find({ grant: { $in: grantIds } })
    .toArray()
  const indexedVersions = orderIndexedVersionsByGrantRefs(
    grantDetails,
    rawVersions
  )

  const eligible = indexedVersions.filter(({ version }) =>
    isFpttPdfEligibleVersion(version)
  )

  const allowV1Fallback = eligible.length === 1

  await runWithConcurrency(eligible, ({ version, versionIndex }) =>
    checkSingleVersionPdf({
      agreementId: agreement.agreementNumber,
      version,
      versionIndex,
      allowV1Fallback,
      bucket,
      stats
    })
  )
}

export async function runFPTTAgreementPDFAnalysis() {
  logger.info(`FPTT_PDF_CHECK_START timestamp=${new Date().toISOString()}`)

  try {
    await ensureMongoConnection()

    const bucket = config.get('files.s3.bucket')
    if (!bucket) {
      logger.warn('FILES_S3_BUCKET not set - skipping FPTT PDF check')
      return
    }

    const discovered = await discoverFpttAgreementRecords()
    const stats = {
      inspected: 0,
      found: 0,
      missing: 0,
      duplicated: 0,
      unreadable: 0
    }

    await runWithConcurrency(discovered.allAgreements, (agreement) =>
      checkAgreementPdfs(agreement, discovered.allGrantsById, bucket, stats)
    )

    logger.info(
      `FPTT_PDF_CHECK_SUMMARY total_checks=${stats.inspected} found=${stats.found} missing=${stats.missing} duplicated=${stats.duplicated} unreadable=${stats.unreadable}`
    )
  } catch (error) {
    logger.error(error, 'FPTT PDF check failed with error:')
  }
}
