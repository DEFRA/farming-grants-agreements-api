import { config } from '#~/config/index.js'
import grantModel from '#~/api/common/models/grant.js'
import versionsModel from '#~/api/common/models/versions.js'
import { headBucket, headObject } from '#~/api/common/helpers/s3-client.js'
import { statusCodes } from '#~/api/common/constants/status-codes.js'

// FGP-1378: one-off check that each accepted legacy FPTT agreement has its PDF
// in S3. Logs only a masked agreement number, never the full number, an S3 key
// or an S3 error message. Removed with the service (FGP-1707).
const TAG = 'FGP-1378 legacy PDF verification'
const FPTT_CODE = 'frps-private-beta'
// A terminated version was accepted first, so it has a PDF too
const STATUSES_WITH_PDF = new Set(['accepted', 'terminated'])
const REQUEST_TIMEOUT_MS = 30_000
const RUN_BUDGET_MS = 300_000 // 5 minutes
const SUMMARY_KEYS = {
  FOUND: 'found',
  MISSING: 'missing',
  ACCESS_DENIED: 'accessDenied',
  ERROR: 'errors'
}
const RULE =
  'one expected PDF per frps-private-beta agreement with an accepted or terminated version; ' +
  'version number = 1-based position of the latest such version, ordered by createdAt; ' +
  'HeadObject under base, extended and maximum for that number, then for the other version numbers'

/**
 * Mask an agreement number to its letter prefix and last 4 digits, for
 * example FPTT...6244, so log lines identify the agreement without carrying
 * the full number.
 * @param {string} agreementNumber
 * @returns {string}
 */
const maskAgreementNumber = (agreementNumber) => {
  const match = /^([A-Za-z]*)\d*(\d{4})$/.exec(String(agreementNumber))
  return match ? `${match[1]}...${match[2]}` : '...'
}

const getPrefixes = () => [
  config.get('files.s3.baseTermPrefix'),
  config.get('files.s3.extendedTermPrefix'),
  config.get('files.s3.maximumTermPrefix')
]

const timeoutError = () =>
  Object.assign(new Error('Timed out'), { name: 'TIMEOUT' })

/**
 * Run one S3 request, aborting it after REQUEST_TIMEOUT_MS or when the run's
 * budget is spent, whichever comes first.
 * @param {number} deadline - when the run's budget ends (ms since epoch)
 * @param {(options: {abortSignal: AbortSignal}) => Promise<any>} send
 */
const withTimeout = async (deadline, send) => {
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    throw timeoutError()
  }
  const controller = new AbortController()
  const aborted = new Promise((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(timeoutError()))
  })
  const timer = setTimeout(
    () => controller.abort(),
    Math.min(REQUEST_TIMEOUT_MS, remaining)
  )
  try {
    return await Promise.race([
      send({ abortSignal: controller.signal }),
      aborted
    ])
  } finally {
    clearTimeout(timer)
  }
}

const isNotFound = (err) =>
  err?.$metadata?.httpStatusCode === statusCodes.notFound ||
  ['NotFound', 'NoSuchKey'].includes(err?.name)

// A missing bucket is an ERROR, never MISSING
const reasonForError = (err) => {
  if (err?.name === 'NoSuchBucket') {
    return 'ERROR'
  }
  if (isNotFound(err)) {
    return 'MISSING'
  }
  if (
    err?.name === 'AccessDenied' ||
    err?.$metadata?.httpStatusCode === statusCodes.forbidden
  ) {
    return 'ACCESS_DENIED'
  }
  return 'ERROR'
}

const notFoundResult = (failure) => ({
  reason: failure?.reason ?? 'MISSING',
  prefix: null,
  foundVersion: null,
  size: null,
  lastModified: null,
  ...(failure && { errorName: failure.errorName })
})

/**
 * Run fn on each item one after another (never in parallel), so only one S3
 * call is in flight at a time within the run's time budget.
 * @template T
 * @param {T[]} items
 * @param {(item: T) => Promise<void>} fn
 */
const inSequence = (items, fn) =>
  items.reduce((chain, item) => chain.then(() => fn(item)), Promise.resolve())

/**
 * HeadObject one key. Resolves to the FOUND result, or to the failure to keep
 * (null when the key is simply missing).
 */
const headPdf = async ({
  bucket,
  agreementNumber,
  candidate,
  prefix,
  deadline
}) => {
  const key = [
    prefix,
    agreementNumber,
    candidate,
    `${agreementNumber}-${candidate}.pdf`
  ].join('/')
  try {
    const head = await withTimeout(deadline, (options) =>
      headObject({ bucket, key }, options)
    )
    return {
      found: {
        reason: 'FOUND',
        prefix,
        foundVersion: candidate,
        size: head?.ContentLength ?? null,
        lastModified: head?.LastModified?.toISOString?.() ?? null
      }
    }
  } catch (err) {
    const reason = reasonForError(err)
    return {
      failure:
        reason === 'MISSING'
          ? null
          : { reason, errorName: err?.name ?? 'Error' }
    }
  }
}

// Keep the first failure, but a TIMEOUT wins: the search was cut short, so
// an earlier failure does not describe the whole search
const keepFailure = (kept, next) =>
  next?.errorName === 'TIMEOUT' ? next : (kept ?? next)

/**
 * Try each attempt in order and stop at the first PDF found, keeping the first
 * ACCESS_DENIED or ERROR (or any TIMEOUT) in case none is found.
 */
const firstFound = async (attempts, failure = null) => {
  if (attempts.length === 0) {
    return notFoundResult(failure)
  }
  const [attempt, ...rest] = attempts
  const outcome = await headPdf(attempt)
  return (
    outcome.found ?? firstFound(rest, keepFailure(failure, outcome.failure))
  )
}

/**
 * HeadObject the PDF for the accepted version number under each retention
 * prefix, then for the agreement's other version numbers, and stop at the
 * first one found.
 * @param {object} params
 * @param {string} params.bucket
 * @param {string} params.agreementNumber
 * @param {number} params.version - the accepted version number
 * @param {number} params.versionCount
 * @param {number} params.deadline
 */
const checkAgreement = ({
  bucket,
  agreementNumber,
  version,
  versionCount,
  deadline
}) => {
  const others = Array.from({ length: versionCount }, (_v, i) => i + 1).filter(
    (n) => n !== version
  )
  const attempts = [version, ...others].flatMap((candidate) =>
    getPrefixes().map((prefix) => ({
      bucket,
      agreementNumber,
      candidate,
      prefix,
      deadline
    }))
  )
  return firstFound(attempts)
}

/**
 * Check the bucket exists, since HeadObject cannot tell a missing bucket from
 * a missing key. Only a 404 counts as missing: without s3:ListBucket the
 * service may get a 403 here even though the bucket is there.
 * @returns {Promise<{result: string, errorName?: string}>}
 */
const checkBucket = async (bucket, deadline) => {
  try {
    await withTimeout(deadline, (options) => headBucket({ bucket }, options))
    return { result: 'OK' }
  } catch (err) {
    const result =
      err?.name === 'NoSuchBucket' || isNotFound(err)
        ? 'NOT_FOUND'
        : reasonForError(err)
    return { result, errorName: err?.name ?? 'Error' }
  }
}

/**
 * The agreement's expected PDF: its latest accepted or terminated version, or
 * null if it has none.
 */
const findExpectedPdf = async (grant) => {
  const versions = await versionsModel
    .find({ grant: grant._id })
    .sort({ createdAt: 1, _id: 1 })
    .select('status')
    .lean()

  const acceptedIndex = versions.findLastIndex((v) =>
    STATUSES_WITH_PDF.has(v.status)
  )
  if (acceptedIndex === -1) {
    return null
  }
  return {
    agreementNumber: grant.agreementNumber,
    version: acceptedIndex + 1,
    versionCount: versions.length,
    status: versions[acceptedIndex].status
  }
}

const addToSummary = (summary, result, version) => {
  summary.expected++
  summary[SUMMARY_KEYS[result.reason]]++
  if (result.reason === 'FOUND' && result.foundVersion !== version) {
    summary.foundUnderOtherVersion++
  }
}

/**
 * Check every legacy FPTT agreement's PDF and log one PII-free line per
 * agreement plus a summary.
 * @param {{info: Function, error: Function}} logger
 * @returns {Promise<object>} the summary
 */
const verifyLegacyPdfs = async (logger) => {
  const bucket = config.get('files.s3.bucket')
  const deadline = Date.now() + RUN_BUDGET_MS
  logger.info(`${TAG} started ${JSON.stringify({ rule: RULE })}`)

  const summary = {
    expected: 0,
    found: 0,
    foundUnderOtherVersion: 0,
    missing: 0,
    accessDenied: 0,
    errors: 0
  }

  if (!bucket) {
    logger.info(`${TAG} skipped: FILES_S3_BUCKET not set`)
    return summary
  }

  const grants = await grantModel
    .find({ code: FPTT_CODE })
    .select('agreementNumber')
    .lean()
  // One versions query at a time, so this never competes with live traffic
  // for the Mongo pool
  const expectedPdfs = []
  await inSequence(grants, async (grant) => {
    const pdf = await findExpectedPdf(grant)
    if (pdf) {
      expectedPdfs.push(pdf)
    }
  })

  if (expectedPdfs.length > 0) {
    const bucketCheck = await checkBucket(bucket, deadline)
    logger.info(`${TAG} bucket check ${JSON.stringify(bucketCheck)}`)

    await inSequence(expectedPdfs, async (pdf) => {
      const result =
        bucketCheck.result === 'NOT_FOUND'
          ? notFoundResult({ reason: 'ERROR', errorName: 'NoSuchBucket' })
          : await checkAgreement({ bucket, deadline, ...pdf })

      logger.info(
        `${TAG} result ${JSON.stringify({
          agreement: maskAgreementNumber(pdf.agreementNumber),
          version: pdf.version,
          versions: pdf.versionCount,
          status: pdf.status,
          ...result
        })}`
      )
      addToSummary(summary, result, pdf.version)
    })
  }

  logger.info(`${TAG} summary ${JSON.stringify(summary)}`)
  return summary
}

/**
 * Start the verification in the background unless VERIFY_LEGACY_PDFS_ON_STARTUP
 * is false. It runs once per instance start, is read only, and does nothing
 * where there is no bucket or no frps-private-beta agreement. Never throws and
 * never blocks startup: callers do not await the returned promise, which
 * always resolves.
 * @param {{info: Function, error: Function}} logger
 * @returns {Promise<object|undefined>|undefined} the summary, once done
 */
export const startLegacyPdfVerification = (logger) => {
  if (!config.get('featureFlags.verifyLegacyPdfsOnStartup')) {
    return undefined
  }
  return verifyLegacyPdfs(logger).catch((err) => {
    logger.error(`${TAG} failed ${JSON.stringify({ errorName: err?.name })}`)
  })
}
