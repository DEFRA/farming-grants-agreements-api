import { createHash } from 'node:crypto'
import { config } from '#~/config/index.js'
import grantModel from '#~/api/common/models/grant.js'
import versionsModel from '#~/api/common/models/versions.js'
import { getObject } from '#~/api/common/helpers/s3-client.js'
import { statusCodes } from '#~/api/common/constants/status-codes.js'

// FGP-1378: one-off, PII-free check that each accepted legacy FPTT agreement
// version has its PDF in S3. Removed with the service (FGP-1707).
const TAG = 'FGP-1378 legacy PDF verification'
const FPTT_CODE = 'frps-private-beta'
// A terminated version was accepted first, so it has a PDF too
const STATUSES_WITH_PDF = new Set(['accepted', 'terminated'])
const RULE =
  'expected = every version with status accepted or terminated on a frps-private-beta grant; ' +
  'version number = 1-based position of the version in the grant ordered by createdAt; ' +
  'other positions on the same grant are also probed and logged with expected=false'

const sha256 = (value) => createHash('sha256').update(value).digest('hex')

/**
 * Opaque, non-reversible id for a PDF so log lines carry no agreement number.
 * @param {string} agreementNumber
 * @param {number|string} version
 * @returns {string}
 */
const opaqueId = (agreementNumber, version) =>
  sha256(`${agreementNumber}:${version}`).slice(0, 12)

const getPrefixes = () => [
  config.get('files.s3.baseTermPrefix'),
  config.get('files.s3.extendedTermPrefix'),
  config.get('files.s3.maximumTermPrefix')
]

const hashBody = async (body) => {
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of body) {
    hash.update(chunk)
    size += chunk.length
  }
  return { size, checksum: hash.digest('hex') }
}

// Only NoSuchKey is MISSING: a wrong bucket (NoSuchBucket, also a 404) is an ERROR
const reasonForError = (err) => {
  if (err?.name === 'NoSuchKey') {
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

/**
 * Fetch the PDF under each retention prefix and stop at the first one found.
 * @param {string} bucket
 * @param {string} agreementNumber
 * @param {number} version
 * @returns {Promise<{reason: string, prefix: string|null, size: number|null, checksum: string|null, errorName?: string}>}
 */
const checkPdf = async (bucket, agreementNumber, version) => {
  const filename = `${agreementNumber}-${version}.pdf`
  let failure = null

  for (const prefix of getPrefixes()) {
    try {
      const { Body } = await getObject({
        bucket,
        key: [prefix, agreementNumber, version, filename].join('/')
      })
      return { reason: 'FOUND', prefix, ...(await hashBody(Body)) }
    } catch (err) {
      const reason = reasonForError(err)
      // Keep the first ACCESS_DENIED or ERROR, but carry on to the other prefixes
      if (reason !== 'MISSING') {
        failure ??= { reason, errorName: err?.name ?? 'Error' }
      }
    }
  }

  return {
    reason: failure?.reason ?? 'MISSING',
    prefix: null,
    size: null,
    checksum: null,
    ...(failure && { errorName: failure.errorName })
  }
}

/**
 * Check every legacy FPTT PDF and log one PII-free line per PDF plus a summary.
 * @param {{info: Function, error: Function}} logger
 * @returns {Promise<object>} the summary
 */
const verifyLegacyPdfs = async (logger) => {
  const bucket = config.get('files.s3.bucket')
  logger.info(`${TAG} started ${JSON.stringify({ rule: RULE })}`)

  const summary = {
    expected: 0,
    found: 0,
    missing: 0,
    accessDenied: 0,
    errors: 0,
    unexpectedFound: 0
  }

  if (!bucket) {
    logger.info(`${TAG} skipped: FILES_S3_BUCKET not set`)
    return summary
  }

  const grants = await grantModel
    .find({ code: FPTT_CODE })
    .select('agreementNumber')
    .lean()

  for (const grant of grants) {
    const versions = await versionsModel
      .find({ grant: grant._id })
      .sort({ createdAt: 1, _id: 1 })
      .select('status')
      .lean()

    if (!versions.some((v) => STATUSES_WITH_PDF.has(v.status))) {
      continue
    }

    for (const [index, { status }] of versions.entries()) {
      const version = index + 1
      const expected = STATUSES_WITH_PDF.has(status)
      const result = await checkPdf(bucket, grant.agreementNumber, version)

      logger.info(
        `${TAG} result ${JSON.stringify({
          id: opaqueId(grant.agreementNumber, version),
          expected,
          status,
          ...result
        })}`
      )

      if (!expected) {
        summary.unexpectedFound += result.reason === 'FOUND' ? 1 : 0
        continue
      }
      summary.expected++
      if (result.reason === 'FOUND') summary.found++
      else if (result.reason === 'MISSING') summary.missing++
      else if (result.reason === 'ACCESS_DENIED') summary.accessDenied++
      else summary.errors++
    }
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
