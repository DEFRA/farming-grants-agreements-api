import mongoose from 'mongoose'
import { checkFileExists } from '#~/api/common/helpers/s3-client.js'
import { getRetentionPrefix } from '#~/api/common/helpers/retention-period.js'
import { createLogger } from '#~/api/common/helpers/logging/logger.js'
import { config } from '#~/config/index.js'
import {
  toOpaqueRecordId,
  parseClaimSequence,
  findLargestSafeRange,
  isValidIsoDate,
  summariseVersionTypes,
  summariseVersionStatuses,
  summariseIssues,
  analyzeFpttAgreement
} from '#~/api/common/helpers/fptt-migration-validators.js'

const logger = createLogger()

const CLAIM_ID_COUNTER = 'claimIds'

async function ensureMongoConnection() {
  if (mongoose.connection.readyState !== mongoose.ConnectionStates.connected) {
    await mongoose.connect(config.get('mongoUri'), {
      dbName: config.get('mongoDatabase')
    })
  }
}

async function findMaxObservedClaimSequence() {
  let maxSeq = 0
  const consider = (claimId) => {
    const seq = parseClaimSequence(claimId)
    if (seq !== null && seq > maxSeq) {
      maxSeq = seq
    }
  }

  const [invoiceDocs, grantDocs, versionDocs] = await Promise.all([
    mongoose.connection
      .collection('invoices')
      .find(
        { claimId: { $exists: true, $ne: null } },
        { projection: { claimId: 1 } }
      )
      .toArray(),
    mongoose.connection
      .collection('grants')
      .find(
        { claimId: { $exists: true, $ne: null } },
        { projection: { claimId: 1 } }
      )
      .toArray(),
    mongoose.connection
      .collection('versions')
      .find(
        { claimId: { $exists: true, $ne: null } },
        { projection: { claimId: 1 } }
      )
      .toArray()
  ])

  invoiceDocs.forEach((doc) => consider(doc.claimId))
  grantDocs.forEach((doc) => consider(doc.claimId))
  versionDocs.forEach((doc) => consider(doc.claimId))

  return maxSeq
}

export async function runFPTTAgreementDataAnalysis() {
  try {
    await ensureMongoConnection()

    const [claimIdCounter, maxObservedClaimSeq] = await Promise.all([
      mongoose.connection.db
        .collection('counters')
        .findOne({ _id: CLAIM_ID_COUNTER }),
      findMaxObservedClaimSequence()
    ])

    const counterSeq =
      typeof claimIdCounter?.seq === 'number' ? claimIdCounter.seq : null
    const counterConsistent =
      counterSeq !== null && counterSeq >= maxObservedClaimSeq
    const recommendedClaimSeed =
      Math.max(counterSeq ?? 0, maxObservedClaimSeq) + 1

    logger.info(
      `FPTT_MIGRATION_ANALYSIS timestamp=${new Date().toISOString()} claimIdCounter=${counterSeq ?? 'missing'} maxObservedClaimSeq=${maxObservedClaimSeq} recommendedClaimSeed=${recommendedClaimSeed} counterConsistent=${counterConsistent}`
    )

    const fpttAgreements = mongoose.connection
      .collection('agreements')
      .aggregate([
        {
          $match: {
            agreementNumber: { $regex: /^FPTT/ }
          }
        },
        {
          $sort: { agreementNumber: 1, _id: 1 }
        },
        {
          $lookup: {
            from: 'grants',
            localField: 'grants',
            foreignField: '_id',
            as: 'grantDetails'
          }
        }
      ])

    const stats = { inspected: 0, passed: 0, failed: 0 }
    const agreementNumbers = []

    for await (const agreement of fpttAgreements) {
      stats.inspected++
      agreementNumbers.push(agreement.agreementNumber)

      const grantDetails = agreement.grantDetails ?? []
      const grantIds = grantDetails.map((g) => g._id)
      const [versions, invoices] = await Promise.all([
        grantIds.length > 0
          ? mongoose.connection
              .collection('versions')
              .find({ grant: { $in: grantIds } })
              .sort({ createdAt: 1, _id: 1 })
              .toArray()
          : [],
        mongoose.connection
          .collection('invoices')
          .find({ agreementNumber: agreement.agreementNumber })
          .sort({ createdAt: 1, _id: 1 })
          .toArray()
      ])

      const { recordId, issues, fpttVersions } = analyzeFpttAgreement({
        agreement,
        grantDetails,
        versions,
        invoices
      })

      const migration = issues.length === 0 ? 'GOOD' : 'BAD'
      logger.info(
        `FPTT_MIGRATION migration=${migration} record=${recordId} versions=${versions.length} fpttVersions=${fpttVersions.length} invoices=${invoices.length} versionTypes=${summariseVersionTypes(versions)} versionStatuses=${summariseVersionStatuses(versions)} issues=${summariseIssues(issues)}`
      )

      if (issues.length === 0) {
        stats.passed++
      } else {
        stats.failed++
      }
    }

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
  ].filter((prefix) => prefix !== null && prefix !== undefined)

  return {
    expectedPrefix: expectedPrefix ?? 'unknown',
    prefixes: Array.from(new Set(configuredPrefixes))
  }
}

async function checkSingleAgreementPdf(agreement, bucket, stats) {
  stats.inspected++
  const agreementId = agreement.agreementNumber
  const recordId = toOpaqueRecordId(agreementId)
  const version = agreement.latestAcceptedVersion
  const versionCount = agreement.totalVersionsCount || 1
  const filename = `${agreementId}-${versionCount}.pdf`
  const { expectedPrefix, prefixes } = getCandidateRetentionPrefixes(version)

  const foundPrefixes = []
  let hadError = false

  for (const prefix of prefixes) {
    const key = [prefix, agreementId, versionCount, filename]
      .filter(Boolean)
      .join('/')
    try {
      const exists = await checkFileExists({ bucket, key })
      if (exists) {
        foundPrefixes.push(prefix || 'root')
      }
    } catch (err) {
      hadError = true
      logger.error(
        err,
        `FPTT_PDF_CHECK status=unreadable record=${recordId} version=${versionCount} retentionPrefix=${prefix || 'root'}`
      )
    }
  }

  if (hadError) {
    stats.unreadable++
    return
  }

  if (foundPrefixes.length === 0) {
    stats.missing++
    logger.error(
      `FPTT_PDF_CHECK status=missing record=${recordId} version=${versionCount} expectedPrefix=${expectedPrefix}`
    )
    return
  }

  if (foundPrefixes.length > 1) {
    stats.duplicated++
    logger.error(
      `FPTT_PDF_CHECK status=duplicated record=${recordId} version=${versionCount} expectedPrefix=${expectedPrefix} foundPrefixes=${foundPrefixes.join(',')}`
    )
    return
  }

  stats.found++
  logger.info(
    `FPTT_PDF_CHECK status=found record=${recordId} version=${versionCount} expectedPrefix=${expectedPrefix} foundPrefix=${foundPrefixes[0]}`
  )
}

function fetchFpttAgreementsWithLatestAcceptedVersion() {
  return mongoose.connection.collection('agreements').aggregate([
    {
      $match: {
        agreementNumber: { $regex: /^FPTT/ }
      }
    },
    {
      $sort: { agreementNumber: 1, _id: 1 }
    },
    {
      $lookup: {
        from: 'grants',
        localField: 'grants',
        foreignField: '_id',
        as: 'grantDetails'
      }
    },
    {
      $lookup: {
        from: 'versions',
        let: { grantIds: '$grantDetails._id' },
        pipeline: [
          {
            $match: {
              $expr: {
                $in: ['$grant', '$$grantIds']
              }
            }
          }
        ],
        as: 'allVersions'
      }
    },
    {
      $addFields: {
        totalVersionsCount: { $size: '$allVersions' },
        latestAcceptedVersion: {
          $filter: {
            input: '$allVersions',
            as: 'v',
            cond: { $eq: ['$$v.status', 'accepted'] }
          }
        }
      }
    },
    {
      $addFields: {
        latestAcceptedVersion: {
          $slice: [
            {
              $sortArray: {
                input: '$latestAcceptedVersion',
                sortBy: { createdAt: -1, _id: -1 }
              }
            },
            1
          ]
        }
      }
    },
    {
      $unwind: '$latestAcceptedVersion'
    },
    {
      $project: {
        allVersions: 0
      }
    }
  ])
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

    const allAgreements =
      await fetchFpttAgreementsWithLatestAcceptedVersion().toArray()
    const stats = {
      inspected: 0,
      found: 0,
      missing: 0,
      duplicated: 0,
      unreadable: 0
    }

    for (const agreement of allAgreements) {
      await checkSingleAgreementPdf(agreement, bucket, stats)
    }

    logger.info(
      `FPTT_PDF_CHECK_SUMMARY total_checks=${stats.inspected} found=${stats.found} missing=${stats.missing} duplicated=${stats.duplicated} unreadable=${stats.unreadable}`
    )
  } catch (error) {
    logger.error(error, 'FPTT PDF check failed with error:')
  }
}
