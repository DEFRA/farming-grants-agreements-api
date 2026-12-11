import { vi } from 'vitest'
import hapi from '@hapi/hapi'

const mockLoggerInfo = vi.fn()
const mockLoggerWarn = vi.fn()
const mockLoggerError = vi.fn()

const mockHapiLoggerInfo = vi.fn()
const mockHapiLoggerWarn = vi.fn()
const mockHapiLoggerError = vi.fn()

vi.mock('hapi-pino', () => ({
  __esModule: true,
  default: {
    register: (server) => {
      server.decorate('server', 'logger', {
        info: mockHapiLoggerInfo,
        warn: mockHapiLoggerWarn,
        error: mockHapiLoggerError
      })
    },
    name: 'mock-hapi-pino'
  }
}))
vi.mock('#~/api/common/helpers/logging/logger.js', () => ({
  createLogger: () => ({
    info: (...args) => mockLoggerInfo(...args),
    warn: (...args) => mockLoggerWarn(...args),
    error: (...args) => mockLoggerError(...args)
  })
}))

const mockStartLegacyPdfVerification = vi.fn()
vi.mock('#~/api/common/helpers/verify-legacy-pdfs.js', () => ({
  startLegacyPdfVerification: (...args) =>
    mockStartLegacyPdfVerification(...args)
}))

const mockFeatureFlags = {
  seedDb: false,
  testEndpoints: true,
  isJwtEnabled: false
}

vi.mock('#~/config/index.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    config: {
      ...actual.config,
      get: (key) => {
        if (key === 'featureFlags') {
          return mockFeatureFlags
        }
        if (key === 'port') {
          return 3098
        }
        return actual.config.get(key)
      }
    }
  }
})

describe('#startServer', () => {
  const PROCESS_ENV = process.env
  let createServerSpy
  let hapiServerSpy
  let startServerImport
  let createServerImport

  beforeAll(async () => {
    process.env = { ...PROCESS_ENV }
    process.env.PORT = '3098' // Set to obscure port to avoid conflicts

    // Explicitly disable DB seeding for test consistency
    const { config } = await import('#~/config/index.js')
    config.set('featureFlags.seedDb', false)

    createServerImport = await import('#~/api/index.js')
    startServerImport = await import('#~/api/common/helpers/start-server.js')

    createServerSpy = vi.spyOn(createServerImport, 'createServer')
    hapiServerSpy = vi.spyOn(hapi, 'server')
  })

  afterAll(() => {
    process.env = PROCESS_ENV
  })

  describe('When server starts', () => {
    let server

    afterAll(async () => {
      await server.stop({ timeout: 0 })
    })

    test('Should start up server as expected', async () => {
      server = await startServerImport.startServer({ disableSQS: true })

      expect(createServerSpy).toHaveBeenCalled()
      expect(hapiServerSpy).toHaveBeenCalled()
      expect(mockHapiLoggerInfo).toHaveBeenCalledWith(
        'Custom secure context is disabled'
      )
      expect(mockHapiLoggerInfo).toHaveBeenCalledWith(
        `Feature flags: ${JSON.stringify(mockFeatureFlags, null, 2)}`
      )
      expect(mockHapiLoggerInfo).toHaveBeenCalledWith('Setting up Mongoose')
      expect(mockHapiLoggerInfo).toHaveBeenCalledWith(
        'Mongoose connected to MongoDB'
      )
      expect(mockHapiLoggerInfo).toHaveBeenCalledWith(
        'Server started successfully'
      )
      expect(mockHapiLoggerInfo).toHaveBeenCalledWith(
        'Access your backend on http://localhost:3098'
      )
      expect(mockStartLegacyPdfVerification).toHaveBeenCalledWith(server.logger)
    })
  })

  describe('When server start fails', () => {
    beforeAll(() => {
      createServerSpy.mockRejectedValue(new Error('Server failed to start'))
    })

    test('Should log failed startup message', async () => {
      await startServerImport.startServer({ disableSQS: true })

      expect(mockLoggerInfo).toHaveBeenCalledWith('Server failed to start :(')
      expect(mockLoggerError).toHaveBeenCalledWith(
        Error('Server failed to start')
      )
    })
  })
})
