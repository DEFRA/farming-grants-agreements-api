import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { vi } from 'vitest'
import grantModel from '#~/api/common/models/grant.js'
import versionsModel from '#~/api/common/models/versions.js'
import { getObject } from '#~/api/common/helpers/s3-client.js'
import { startLegacyPdfVerification } from './verify-legacy-pdfs.js'

vi.mock('#~/api/common/helpers/s3-client.js', () => ({
  getObject: vi.fn()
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
const PDF = Buffer.from('%PDF-1.4 test')
const PDF_SHA = createHash('sha256').update(PDF).digest('hex')

const opaqueId = (agreementNumber, version) =>
  createHash('sha256')
    .update(`${agreementNumber}:${version}`)
    .digest('hex')
    .slice(0, 12)

const s3Error = (name, httpStatusCode) =>
  Object.assign(new Error(`${name} for key containing ${AGREEMENT}`), {
    name,
    $metadata: { httpStatusCode }
  })

const noSuchKey = () => s3Error('NoSuchKey', 404)
const found = () => Promise.resolve({ Body: Readable.from([PDF]) })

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
const resultLines = (logger) =>
  logger.info.mock.calls
    .map(([line]) => line)
    .filter((line) => line.startsWith(`${TAG} result `))
    .map((line) => JSON.parse(line.slice(`${TAG} result `.length)))

describe('startLegacyPdfVerification', () => {
  let logger

  beforeEach(() => {
    vi.clearAllMocks()
    mockConfig.verifyLegacyPdfsOnStartup = true
    mockConfig.bucket = 'test-bucket'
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
      expect(logger.info).not.toHaveBeenCalledWith(
        expect.stringContaining(`${TAG} summary`)
      )

      releaseGrants([])
      await running
      expect(logger.info).toHaveBeenCalledWith(
        `${TAG} summary ${JSON.stringify({
          expected: 0,
          found: 0,
          missing: 0,
          accessDenied: 0,
          errors: 0,
          unexpectedFound: 0
        })}`
      )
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
      expect(getObject).not.toHaveBeenCalled()
    })

    it('does nothing in S3 when there are no frps-private-beta agreements', async () => {
      givenGrants({})

      const summary = await startLegacyPdfVerification(logger)

      expect(getObject).not.toHaveBeenCalled()
      expect(logger.error).not.toHaveBeenCalled()
      expect(summary).toMatchObject({ expected: 0, found: 0 })
    })
  })

  describe('verification', () => {
    it('fetches each prefix in turn and stops when found under extended', async () => {
      givenGrants({ [AGREEMENT]: ['accepted'] })
      getObject.mockRejectedValueOnce(noSuchKey()).mockImplementationOnce(found)

      const summary = await startLegacyPdfVerification(logger)

      expect(getObject).toHaveBeenCalledTimes(2)
      expect(getObject).toHaveBeenNthCalledWith(1, {
        bucket: 'test-bucket',
        key: `base/${AGREEMENT}/1/${AGREEMENT}-1.pdf`
      })
      expect(getObject).toHaveBeenNthCalledWith(2, {
        bucket: 'test-bucket',
        key: `extended/${AGREEMENT}/1/${AGREEMENT}-1.pdf`
      })
      expect(resultLines(logger)).toEqual([
        {
          id: opaqueId(AGREEMENT, 1),
          expected: true,
          status: 'accepted',
          reason: 'FOUND',
          prefix: 'extended',
          size: PDF.length,
          checksum: PDF_SHA
        }
      ])
      expect(summary).toMatchObject({ expected: 1, found: 1 })
    })

    it('reports MISSING when no prefix has the PDF', async () => {
      givenGrants({ [AGREEMENT]: ['accepted'] })
      getObject.mockRejectedValue(noSuchKey())

      const summary = await startLegacyPdfVerification(logger)

      expect(getObject).toHaveBeenCalledTimes(3)
      expect(getObject).toHaveBeenLastCalledWith({
        bucket: 'test-bucket',
        key: `maximum/${AGREEMENT}/1/${AGREEMENT}-1.pdf`
      })
      expect(resultLines(logger)[0]).toMatchObject({
        reason: 'MISSING',
        prefix: null,
        size: null,
        checksum: null
      })
      expect(summary).toMatchObject({ expected: 1, found: 0, missing: 1 })
    })

    it('reports a 403 as ACCESS_DENIED, separately from MISSING', async () => {
      givenGrants({ [AGREEMENT]: ['accepted'] })
      getObject.mockRejectedValue(s3Error('AccessDenied', 403))

      const summary = await startLegacyPdfVerification(logger)

      expect(getObject).toHaveBeenCalledTimes(3)
      expect(resultLines(logger)[0]).toMatchObject({
        reason: 'ACCESS_DENIED',
        errorName: 'AccessDenied'
      })
      expect(summary).toMatchObject({ missing: 0, accessDenied: 1 })
    })

    it('reports a missing bucket as ERROR, not MISSING, although S3 sends a 404', async () => {
      givenGrants({ [AGREEMENT]: ['accepted'] })
      getObject.mockRejectedValue(s3Error('NoSuchBucket', 404))

      const summary = await startLegacyPdfVerification(logger)

      expect(resultLines(logger)[0]).toMatchObject({
        reason: 'ERROR',
        errorName: 'NoSuchBucket'
      })
      expect(summary).toMatchObject({ missing: 0, errors: 1 })
    })

    it('reports MISSING only when every prefix says NoSuchKey', async () => {
      givenGrants({ [AGREEMENT]: ['accepted'] })
      getObject
        .mockRejectedValueOnce(noSuchKey())
        .mockRejectedValueOnce(s3Error('NoSuchBucket', 404))
        .mockRejectedValueOnce(noSuchKey())

      await startLegacyPdfVerification(logger)

      expect(resultLines(logger)[0]).toMatchObject({
        reason: 'ERROR',
        errorName: 'NoSuchBucket'
      })
    })

    it('reports any other S3 error as ERROR', async () => {
      givenGrants({ [AGREEMENT]: ['accepted'] })
      getObject.mockRejectedValue(s3Error('InternalError', 500))

      const summary = await startLegacyPdfVerification(logger)

      expect(resultLines(logger)[0]).toMatchObject({
        reason: 'ERROR',
        errorName: 'InternalError'
      })
      expect(summary).toMatchObject({ errors: 1 })
    })

    it('still finds the PDF under a later prefix after an earlier error', async () => {
      givenGrants({ [AGREEMENT]: ['accepted'] })
      getObject
        .mockRejectedValueOnce(s3Error('InternalError', 500))
        .mockImplementationOnce(found)

      await startLegacyPdfVerification(logger)

      expect(resultLines(logger)[0]).toMatchObject({
        reason: 'FOUND',
        prefix: 'extended'
      })
    })

    it('numbers versions by position, probes non-accepted ones and skips grants with nothing accepted', async () => {
      givenGrants({
        [AGREEMENT]: ['offered', 'accepted'],
        FPTT999999999: ['offered']
      })
      getObject
        // version 1 (offered): found under base
        .mockImplementationOnce(found)
        // version 2 (accepted): found under base
        .mockImplementationOnce(found)

      const summary = await startLegacyPdfVerification(logger)

      expect(
        resultLines(logger).map(({ id, expected }) => [id, expected])
      ).toEqual([
        [opaqueId(AGREEMENT, 1), false],
        [opaqueId(AGREEMENT, 2), true]
      ])
      expect(summary).toEqual({
        expected: 1,
        found: 1,
        missing: 0,
        accessDenied: 0,
        errors: 0,
        unexpectedFound: 1
      })
    })

    it('treats terminated versions as expected, since they were accepted first', async () => {
      givenGrants({
        [AGREEMENT]: ['terminated'],
        FPTT999999999: ['accepted', 'terminated']
      })
      getObject.mockImplementation(found)

      const summary = await startLegacyPdfVerification(logger)

      expect(
        resultLines(logger).map(({ id, expected, status }) => [
          id,
          expected,
          status
        ])
      ).toEqual([
        [opaqueId(AGREEMENT, 1), true, 'terminated'],
        [opaqueId('FPTT999999999', 1), true, 'accepted'],
        [opaqueId('FPTT999999999', 2), true, 'terminated']
      ])
      expect(summary).toMatchObject({ expected: 3, found: 3 })
    })

    it('uses opaque ids and never logs agreement numbers', async () => {
      givenGrants({ [AGREEMENT]: ['accepted', 'accepted'] })
      getObject
        .mockImplementationOnce(found)
        .mockRejectedValue(s3Error('AccessDenied', 403))

      await startLegacyPdfVerification(logger)

      const ids = resultLines(logger).map(({ id }) => id)
      expect(ids).toEqual([opaqueId(AGREEMENT, 1), opaqueId(AGREEMENT, 2)])
      ids.forEach((id) => expect(id).toMatch(/^[0-9a-f]{12}$/))
      const logs = loggedText(logger)
      expect(logs).not.toContain(AGREEMENT)
      expect(logs).not.toContain('123456789')
    })
  })
})
