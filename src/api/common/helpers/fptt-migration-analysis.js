import mongoose from 'mongoose'
import { checkFileExists } from '#~/api/common/helpers/s3-client.js'
import { getRetentionPrefix } from '#~/api/common/helpers/retention-period.js'
import { createLogger } from '#~/api/common/helpers/logging/logger.js'
import { config } from '#~/config/index.js'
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

async function ensureMongoConnection() {
  if (mongoose.connection.readyState !== mongoose.ConnectionStates.connected) {
    await mongoose.connect(config.get('mongoUri'), {
      dbName: config.get('mongoDatabase')
    })
  }
}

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

const orderVersionsByGrantRefs = (grantDetails, storedVersions) => {
  const byId = new Map(storedVersions.map((v) => [String(v._id), v]))
  const ordered = []
  const seen = new Set()

  grantDetails.forEach((grant) => {
    const refs = Array.isArray(grant.versions) ? grant.versions : []
    refs.forEach((rawId) => {
      const id = String(rawId)
      if (!seen.has(id) && byId.has(id)) {
        seen.add(id)
        ordered.push(byId.get(id))
      }
    })
  })

  storedVersions.forEach((v) => {
    const id = String(v._id)
    if (!seen.has(id)) {
      seen.add(id)
      ordered.push(v)
    }
  })

  return ordered
}

async function loadExtraGrantsAndAgreements({
  fpttGrants,
  fpttVersions,
  fpttPrefixAgreements
}) {
  const knownGrantIds = new Set(fpttGrants.map((g) => String(g._id)))
  const missingGrantIds = fpttVersions
    .filter((v) => v.grant && !knownGrantIds.has(String(v.grant)))
    .map((v) => v.grant)

  const extraGrants =
    missingGrantIds.length > 0
      ? await mongoose.connection
          .collection('grants')
          .find({ _id: { $in: missingGrantIds } })
          .toArray()
      : []

  const allGrantsById = new Map(
    [...fpttGrants, ...extraGrants].map((g) => [String(g._id), g])
  )

  const knownAgreementNumbers = new Set(
    fpttPrefixAgreements.map((a) => a.agreementNumber)
  )
  const missingAgreementNumbers = Array.from(
    new Set(
      Array.from(allGrantsById.values())
        .map((g) => g.agreementNumber)
        .filter((num) => num && !knownAgreementNumbers.has(num))
    )
  )

  const extraAgreements =
    missingAgreementNumbers.length > 0
      ? await mongoose.connection
          .collection('agreements')
          .find({ agreementNumber: { $in: missingAgreementNumbers } })
          .toArray()
      : []

  return { allGrantsById, extraAgreements }
}

async function discoverFpttAgreementRecords() {
  const [fpttPrefixAgreements, fpttGrants, fpttVersions] = await Promise.all([
    mongoose.connection
      .collection('agreements')
      .find({ agreementNumber: { $regex: /^FPTT/ } })
      .sort({ agreementNumber: 1, _id: 1 })
      .toArray(),
    mongoose.connection
      .collection('grants')
      .find({
        $or: [{ code: FPTT_CODE }, { agreementNumber: { $regex: /^FPTT/ } }]
      })
      .toArray(),
    mongoose.connection
      .collection('versions')
      .find({ $or: [{ code: FPTT_CODE }, { scheme: FPTT_SCHEME }] })
      .toArray()
  ])

  const { allGrantsById, extraAgreements } = await loadExtraGrantsAndAgreements(
    { fpttGrants, fpttVersions, fpttPrefixAgreements }
  )

  const allAgreements = [...fpttPrefixAgreements, ...extraAgreements].sort(
    (a, b) =>
      String(a.agreementNumber ?? '').localeCompare(
        String(b.agreementNumber ?? '')
      )
  )
  const agreementsByNumber = new Map(
    allAgreements.map((a) => [a.agreementNumber, a])
  )

  return {
    allAgreements,
    allGrantsById,
    orphanGrants: Array.from(allGrantsById.values()).filter(
      (g) => !g.agreementNumber || !agreementsByNumber.has(g.agreementNumber)
    ),
    orphanVersions: fpttVersions.filter(
      (v) => !v.grant || !allGrantsById.has(String(v.grant))
    )
  }
}

function collectAgreementGrants(agreement, allGrantsById) {
  const linkedGrantIds = new Set(
    (agreement.grants ?? []).map((id) => String(id))
  )
  const grantDetails = []
  const linkageIssues = []

  for (const grant of allGrantsById.values()) {
    const linkedById = linkedGrantIds.has(String(grant._id))
    const linkedByNumber = grant.agreementNumber === agreement.agreementNumber
    if (linkedById || linkedByNumber) {
      grantDetails.push(grant)
      if (linkedByNumber && !linkedById) {
        linkageIssues.push({
          path: 'agreement.grants',
          reason: 'GRANT_NOT_LINKED_ON_AGREEMENT'
        })
      }
    }
  }

  return { grantDetails, linkageIssues }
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

    const results = await Promise.all(
      discovered.allAgreements.map((agreement) =>
        analyzeAndLogAgreement(agreement, discovered.allGrantsById)
      )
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

function getCandidateVersionNumbers(versionIndex, totalVersionsCount) {
  const candidates = new Set([versionIndex + 1, 1, totalVersionsCount])
  for (let v = 1; v <= totalVersionsCount; v++) {
    candidates.add(v)
  }
  return Array.from(candidates).filter((v) => v >= 1)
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
  totalVersionsCount,
  bucket,
  stats
}) {
  stats.inspected++
  const recordId = toOpaqueRecordId(agreementId)
  const { expectedPrefix, prefixes } = getCandidateRetentionPrefixes(version)
  const candidateVersions = getCandidateVersionNumbers(
    versionIndex,
    totalVersionsCount
  )

  const probes = candidateVersions.flatMap((candidateVersion) =>
    prefixes.map((prefix) =>
      probePdfLocation({
        bucket,
        agreementId,
        recordId,
        candidateVersion,
        prefix
      })
    )
  )
  const results = await Promise.all(probes)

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

const isPdfEligibleVersion = (version) =>
  (typeof version?.status === 'string' &&
    FINALIZED_PDF_STATUSES.has(version.status)) ||
  isValidIsoDate(version?.signatureDate)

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
  const versions = orderVersionsByGrantRefs(grantDetails, rawVersions)

  const eligible = versions
    .map((version, versionIndex) => ({ version, versionIndex }))
    .filter(({ version }) => isPdfEligibleVersion(version))

  await Promise.all(
    eligible.map(({ version, versionIndex }) =>
      checkSingleVersionPdf({
        agreementId: agreement.agreementNumber,
        version,
        versionIndex,
        totalVersionsCount: versions.length,
        bucket,
        stats
      })
    )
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

    await Promise.all(
      discovered.allAgreements.map((agreement) =>
        checkAgreementPdfs(agreement, discovered.allGrantsById, bucket, stats)
      )
    )

    logger.info(
      `FPTT_PDF_CHECK_SUMMARY total_checks=${stats.inspected} found=${stats.found} missing=${stats.missing} duplicated=${stats.duplicated} unreadable=${stats.unreadable}`
    )
  } catch (error) {
    logger.error(error, 'FPTT PDF check failed with error:')
  }
}
