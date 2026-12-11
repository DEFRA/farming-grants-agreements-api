import { vi } from 'vitest'
import grantModel from '#~/api/common/models/grant.js'
import versionsModel from '#~/api/common/models/versions.js'
import { headBucket, headObject } from '#~/api/common/helpers/s3-client.js'
import { startLegacyPdfVerification } from './verify-legacy-pdfs.js'

vi.mock('#~/api/common/helpers/s3-client.js', () => ({
  headBucket: vi.fn(),
  headObject: vi.fn()
}))
vi.mock('#~/api/common/models/grant.js', () => ({
  default: { find: vi.fn() }
}))
vi.mock('#~/api/common/models/versions.js', () => ({
  default: { find: vi.fn() }
}))

const mockConfig = { verifyLegacyPdfsOnStartup: true, bucket: 'test-bucket' }
vi.mock('#~/config/index.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    config: {
      ...actual.config,
      get: (key) => {
        if (key === 'featureFlags.verifyLegacyPdfsOnStartup') {
          return mockConfig.verifyLegacyPdfsOnStartup
        }
        if (key === 'files.s3.bucket') {
          return mockConfig.bucket
        }
        return actual.config.get(key)
      }
    }
  }
})

const TAG = 'FGP-1378 legacy PDF verification'
const AGREEMENT = 'FPTT123456789'
const OTHER = 'FPTT999999999'
const LAST_MODIFIED = new Date('2026-05-01T10:00:00.000Z')
const EMPTY_SUMMARY = {
  expected: 0,
  found: 0,
  foundUnderOtherVersion: 0,
  missing: 0,
  accessDenied: 0,
  errors: 0
}

const s3Error = (name, httpStatusCode) =>
  Object.assign(new Error(`${name} for key containing ${AGREEMENT}`), {
    name,
    $metadata: { httpStatusCode }
  })

const notFound = () => s3Error('NotFound', 404)
const found = () =>
  Promise.resolve({ ContentLength: 1234, LastModified: LAST_MODIFIED })
const keyFor = (prefix, agreementNumber, version) =>
  `${prefix}/${agreementNumber}/${version}/${agreementNumber}-${version}.pdf`
const headedKeys = () => headObject.mock.calls.map(([{ key }]) => key)

const lean = (value) => ({
  select: () => ({ lean: () => Promise.resolve(value) }),
  sort: () => ({ select: () => ({ lean: () => Promise.resolve(value) }) })
})

const givenGrants = (versionsByGrant) => {
  grantModel.find.mockReturnValue(
    lean(
      Object.keys(versionsByGrant).map((agreementNumber) => ({
        _id: `grant-${agreementNumber}`,
        agreementNumber
      }))
    )
  )
  versionsModel.find.mockImplementation(({ grant }) =>
    lean(
      versionsByGrant[grant.replace('grant-', '')].map((status) => ({
        status
      }))
    )
  )
}

const createLogger = () => ({ info: vi.fn(), error: vi.fn() })
const loggedText = (logger) =>
  [...logger.info.mock.calls, ...logger.error.mock.calls].flat().join('\n')
const linesTagged = (logger, kind) =>
  logger.info.mock.calls
    .map(([line]) => line)
    .filter((line) => line.startsWith(`${TAG} ${kind} `))
    .map((line) => JSON.parse(line.slice(`${TAG} ${kind} `.length)))
const resultLines = (logger) => linesTagged(logger, 'result')

describe('startLegacyPdfVerification', () => {
  let logger

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
    mockConfig.verifyLegacyPdfsOnStartup = true
    mockConfig.bucket = 'test-bucket'
    headBucket.mockResolvedValue({})
    headObject.mockRejectedValue(notFound())
    logger = createLogger()
  })

  describe('VERIFY_LEGACY_PDFS_ON_STARTUP', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
      vi.resetModules()
    })

    const loadFlag = async () => {
      vi.resetModules()
      const { config } = await vi.importActual('#~/config/index.js')
      return config.get('featureFlags.verifyLegacyPdfsOnStartup')
    }

    it('defaults to true so the check runs on every start', async () => {
      vi.stubEnv('VERIFY_LEGACY_PDFS_ON_STARTUP', undefined)

      expect(await loadFlag()).toBe(true)
    })

    it('is false when set to false', async () => {
      vi.stubEnv('VERIFY_LEGACY_PDFS_ON_STARTUP', 'false')

      expect(await loadFlag()).toBe(false)
    })
  })

  describe('startup wiring', () => {
    it('does not run when the flag is false', () => {
      mockConfig.verifyLegacyPdfsOnStartup = false

      expect(startLegacyPdfVerification(logger)).toBeUndefined()
      expect(grantModel.find).not.toHaveBeenCalled()
      expect(logger.info).not.toHaveBeenCalled()
    })

    it('runs by default in the background without blocking', async () => {
      let releaseGrants
      grantModel.find.mockReturnValue({
        select: () => ({
          lean: () =>
            new Promise((resolve) => {
              releaseGrants = resolve
            })
        })
      })

      const running = startLegacyPdfVerification(logger)

      // Returns straight away while the DB query is still pending
      expect(running).toBeInstanceOf(Promise)
      expect(grantModel.find).toHaveBeenCalledWith({
        code: 'frps-private-beta'
      })
      expect(linesTagged(logger, 'summary')).toEqual([])

      releaseGrants([])
      await running
      expect(linesTagged(logger, 'summary')).toEqual([EMPTY_SUMMARY])
    })

    it('catches and logs a failure without the error message', async () => {
      grantModel.find.mockReturnValue({
        select: () => ({
          lean: () => Promise.reject(new Error(`Mongo down ${AGREEMENT}`))
        })
      })

      await expect(startLegacyPdfVerification(logger)).resolves.toBeUndefined()

      expect(logger.error).toHaveBeenCalledWith(
        `${TAG} failed {"errorName":"Error"}`
      )
      expect(loggedText(logger)).not.toContain(AGREEMENT)
    })

    it('skips quietly when the bucket is not configured (local and CI)', async () => {
      mockConfig.bucket = ''

      await startLegacyPdfVerification(logger)

      expect(logger.info).toHaveBeenCalledWith(
        `${TAG} skipped: FILES_S3_BUCKET not set`
      )
      expect(logger.error).not.toHaveBeenCalled()
      expect(grantModel.find).not.toHaveBeenCalled()
      expect(headBucket).not.toHaveBeenCalled()
      expect(headObject).not.toHaveBeenCalled()
    })

    it("looks up each agreement's versions one at a time", async () => {
      const agreements = [AGREEMENT, OTHER, 'FPTT555555555']
      grantModel.find.mockReturnValue(
        lean(agreements.map((agreementNumber) => ({ _id: agreementNumber })))
      )
      let inFlight = 0
      let maxInFlight = 0
      versionsModel.find.mockImplementation(() => ({
        sort: () => ({
          select: () => ({
            lean: async () => {
              inFlight++
              maxInFlight = Math.max(maxInFlight, inFlight)
              await new Promise((resolve) => setImmediate(resolve))
              inFlight--
              return [{ status: 'offered' }]
            }
          })
        })
      }))

      await startLegacyPdfVerification(logger)

      expect(versionsModel.find).toHaveBeenCalledTimes(3)
      expect(maxInFlight).toBe(1)
    })

    it('does nothing in S3 when there are no accepted frps-private-beta agreements', async () => {
      givenGrants({ [AGREEMENT]: ['offered'] })

      const summary = await startLegacyPdfVerification(logger)

      expect(headBucket).not.toHaveBeenCalled()
      expect(headObject).not.toHaveBeenCalled()
      expect(resultLines(logger)).toEqual([])
      expect(summary).toEqual(EMPTY_SUMMARY)
    })
  })

  describe('verification', () => {
    it('heads each prefix for the accepted version and stops when found under extended', async () => {
      givenGrants({ [AGREEMENT]: ['offered', 'accepted'] })
      headObject.mockRejectedValueOnce(notFound()).mockImplementationOnce(found)

      const summary = await startLegacyPdfVerification(logger)

      expect(headedKeys()).toEqual([
        keyFor('base', AGREEMENT, 2),
        keyFor('extended', AGREEMENT, 2)
      ])
      expect(headObject).toHaveBeenCalledWith(
        { bucket: 'test-bucket', key: keyFor('base', AGREEMENT, 2) },
        { abortSignal: expect.any(AbortSignal) }
      )
      expect(resultLines(logger)).toEqual([
        {
          agreement: 'FPTT...6789',
          version: 2,
          versions: 2,
          status: 'accepted',
          reason: 'FOUND',
          prefix: 'extended',
          foundVersion: 2,
          size: 1234,
          lastModified: LAST_MODIFIED.toISOString()
        }
      ])
      expect(summary).toEqual({ ...EMPTY_SUMMARY, expected: 1, found: 1 })
    })

    it('logs one line per agreement, using the latest accepted or terminated version', async () => {
      givenGrants({
        [AGREEMENT]: ['accepted', 'accepted'],
        [OTHER]: ['accepted', 'terminated', 'offered']
      })
      headObject.mockImplementation(found)

      const summary = await startLegacyPdfVerification(logger)

      expect(
        resultLines(logger).map(({ agreement, version, status }) => [
          agreement,
          version,
          status
        ])
      ).toEqual([
        ['FPTT...6789', 2, 'accepted'],
        ['FPTT...9999', 2, 'terminated']
      ])
      expect(summary).toMatchObject({ expected: 2, found: 2 })
    })

    it('tries the other version numbers when the accepted one is not there', async () => {
      givenGrants({ [AGREEMENT]: ['accepted', 'accepted'] })
      headObject
        .mockRejectedValueOnce(notFound())
        .mockRejectedValueOnce(notFound())
        .mockRejectedValueOnce(notFound())
        .mockImplementationOnce(found)

      const summary = await startLegacyPdfVerification(logger)

      expect(headedKeys()).toEqual([
        keyFor('base', AGREEMENT, 2),
        keyFor('extended', AGREEMENT, 2),
        keyFor('maximum', AGREEMENT, 2),
        keyFor('base', AGREEMENT, 1)
      ])
      expect(resultLines(logger)[0]).toMatchObject({
        agreement: 'FPTT...6789',
        version: 2,
        reason: 'FOUND',
        prefix: 'base',
        foundVersion: 1
      })
      expect(summary).toMatchObject({
        expected: 1,
        found: 1,
        foundUnderOtherVersion: 1
      })
    })

    it('reports MISSING when no prefix and no version number has the PDF', async () => {
      givenGrants({ [AGREEMENT]: ['offered', 'accepted'] })

      const summary = await startLegacyPdfVerification(logger)

      expect(headObject).toHaveBeenCalledTimes(6)
      expect(resultLines(logger)[0]).toMatchObject({
        reason: 'MISSING',
        prefix: null,
        foundVersion: null,
        size: null,
        lastModified: null
      })
      expect(resultLines(logger)[0]).not.toHaveProperty('errorName')
      expect(summary).toEqual({ ...EMPTY_SUMMARY, expected: 1, missing: 1 })
    })

    it('reports a 403 as ACCESS_DENIED, separately from MISSING', async () => {
      givenGrants({ [AGREEMENT]: ['accepted'] })
      headObject.mockRejectedValue(s3Error('Forbidden', 403))

      const summary = await startLegacyPdfVerification(logger)

      expect(headObject).toHaveBeenCalledTimes(3)
      expect(resultLines(logger)[0]).toMatchObject({
        reason: 'ACCESS_DENIED',
        errorName: 'Forbidden'
      })
      expect(summary).toMatchObject({ missing: 0, accessDenied: 1 })
    })

    it('reports any other S3 error as ERROR with its name', async () => {
      givenGrants({ [AGREEMENT]: ['accepted'] })
      headObject.mockRejectedValue(s3Error('InternalError', 500))

      const summary = await startLegacyPdfVerification(logger)

      expect(resultLines(logger)[0]).toMatchObject({
        reason: 'ERROR',
        errorName: 'InternalError'
      })
      expect(summary).toMatchObject({ errors: 1 })
    })

    it('still finds the PDF under a later prefix after an earlier error', async () => {
      givenGrants({ [AGREEMENT]: ['accepted'] })
      headObject
        .mockRejectedValueOnce(s3Error('InternalError', 500))
        .mockImplementationOnce(found)

      await startLegacyPdfVerification(logger)

      expect(resultLines(logger)[0]).toMatchObject({
        reason: 'FOUND',
        prefix: 'extended'
      })
    })

    it('logs masked agreement numbers and never a full one, a key or an error message', async () => {
      const SFI = 'SFI879400001'
      givenGrants({
        [AGREEMENT]: ['accepted'],
        [OTHER]: ['accepted'],
        [SFI]: ['accepted']
      })
      headObject
        .mockImplementationOnce(found)
        .mockRejectedValue(s3Error('AccessDenied', 403))

      await startLegacyPdfVerification(logger)

      expect(resultLines(logger).map(({ agreement }) => agreement)).toEqual([
        'FPTT...6789',
        'FPTT...9999',
        'SFI...0001'
      ])
      const logs = loggedText(logger)
      for (const agreementNumber of [AGREEMENT, OTHER, SFI]) {
        expect(logs).not.toContain(agreementNumber)
      }
      expect(logs).not.toContain('.pdf')
      expect(logs).not.toContain('for key containing')
    })
  })

  describe('missing bucket', () => {
    it('reports ERROR NoSuchBucket, not MISSING, when the bucket does not exist', async () => {
      givenGrants({ [AGREEMENT]: ['accepted'], [OTHER]: ['accepted'] })
      headBucket.mockRejectedValue(s3Error('NotFound', 404))

      const summary = await startLegacyPdfVerification(logger)

      expect(headBucket).toHaveBeenCalledTimes(1)
      expect(headBucket).toHaveBeenCalledWith(
        { bucket: 'test-bucket' },
        { abortSignal: expect.any(AbortSignal) }
      )
      expect(headObject).not.toHaveBeenCalled()
      expect(linesTagged(logger, 'bucket check')).toEqual([
        { result: 'NOT_FOUND', errorName: 'NotFound' }
      ])
      expect(
        resultLines(logger).map(({ reason, errorName }) => [reason, errorName])
      ).toEqual([
        ['ERROR', 'NoSuchBucket'],
        ['ERROR', 'NoSuchBucket']
      ])
      expect(summary).toMatchObject({ expected: 2, missing: 0, errors: 2 })
    })

    it('still checks the PDFs when the bucket check is denied', async () => {
      givenGrants({ [AGREEMENT]: ['accepted'] })
      headBucket.mockRejectedValue(s3Error('Forbidden', 403))
      headObject.mockImplementation(found)

      await startLegacyPdfVerification(logger)

      expect(linesTagged(logger, 'bucket check')).toEqual([
        { result: 'ACCESS_DENIED', errorName: 'Forbidden' }
      ])
      expect(resultLines(logger)[0]).toMatchObject({ reason: 'FOUND' })
    })

    it('reports a NoSuchBucket from HeadObject as ERROR, not MISSING', async () => {
      givenGrants({ [AGREEMENT]: ['accepted'] })
      headObject.mockRejectedValue(s3Error('NoSuchBucket', 404))

      await startLegacyPdfVerification(logger)

      expect(resultLines(logger)[0]).toMatchObject({
        reason: 'ERROR',
        errorName: 'NoSuchBucket'
      })
    })
  })

  describe('timeouts', () => {
    const hang = (_params, { abortSignal }) =>
      new Promise((_resolve, reject) => {
        abortSignal.addEventListener('abort', () =>
          reject(new Error('aborted by SDK'))
        )
      })

    it('aborts a request after 30 seconds and carries on', async () => {
      vi.useFakeTimers()
      givenGrants({ [AGREEMENT]: ['accepted'], [OTHER]: ['accepted'] })
      headObject.mockImplementationOnce(hang).mockImplementation(found)

      const running = startLegacyPdfVerification(logger)
      await vi.advanceTimersByTimeAsync(30_000)
      const summary = await running

      expect(headObject.mock.calls[0][1].abortSignal.aborted).toBe(true)
      expect(resultLines(logger).map(({ reason }) => reason)).toEqual([
        'FOUND',
        'FOUND'
      ])
      expect(summary).toMatchObject({ expected: 2, found: 2 })
    })

    it('reports ERROR TIMEOUT when every request for an agreement times out', async () => {
      vi.useFakeTimers()
      givenGrants({ [AGREEMENT]: ['accepted'] })
      // A request that ignores the abort signal is still given up on
      headObject.mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(resolve, 24 * 60 * 60_000)
          })
      )

      const running = startLegacyPdfVerification(logger)
      await vi.advanceTimersByTimeAsync(3 * 30_000)
      const summary = await running

      expect(resultLines(logger)[0]).toMatchObject({
        reason: 'ERROR',
        errorName: 'TIMEOUT'
      })
      expect(summary).toMatchObject({ expected: 1, errors: 1, missing: 0 })
    })

    it('reports ERROR TIMEOUT, not an earlier 403, when later requests time out', async () => {
      vi.useFakeTimers()
      givenGrants({ [AGREEMENT]: ['accepted'] })
      headObject
        .mockRejectedValueOnce(s3Error('Forbidden', 403))
        .mockImplementation(hang)

      const running = startLegacyPdfVerification(logger)
      await vi.advanceTimersByTimeAsync(2 * 30_000)
      const summary = await running

      expect(headObject).toHaveBeenCalledTimes(3)
      expect(resultLines(logger)[0]).toMatchObject({
        reason: 'ERROR',
        errorName: 'TIMEOUT'
      })
      expect(summary).toMatchObject({ errors: 1, accessDenied: 0 })
    })

    it('stops making requests once the 5 minute budget is spent', async () => {
      vi.useFakeTimers()
      givenGrants({ [AGREEMENT]: ['accepted'], [OTHER]: ['accepted'] })
      headObject.mockImplementation(() => {
        vi.setSystemTime(Date.now() + 6 * 60_000)
        return Promise.reject(notFound())
      })

      const summary = await startLegacyPdfVerification(logger)

      expect(headObject).toHaveBeenCalledTimes(1)
      expect(
        resultLines(logger).map(({ reason, errorName }) => [reason, errorName])
      ).toEqual([
        ['ERROR', 'TIMEOUT'],
        ['ERROR', 'TIMEOUT']
      ])
      expect(summary).toMatchObject({ expected: 2, errors: 2 })
    })
  })
})
