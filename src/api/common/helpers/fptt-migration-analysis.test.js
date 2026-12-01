import { describe, it, expect, vi, beforeEach } from 'vitest'
import mongoose from 'mongoose'
import { checkFileExists } from '#~/api/common/helpers/s3-client.js'
import { config } from '#~/config/index.js'
import {
  toOpaqueRecordId,
  parseClaimSequence,
  findLargestSafeRange,
  analyzeFpttAgreement
} from './fptt-migration-validators.js'
import {
  runFPTTAgreementDataAnalysis,
  runFPTTAgreementPDFAnalysis
} from './fptt-migration-analysis.js'

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
}))

vi.mock('#~/api/common/helpers/logging/logger.js', () => ({
  createLogger: () => mockLogger
}))

vi.mock('#~/api/common/helpers/s3-client.js', () => ({
  checkFileExists: vi.fn()
}))

vi.mock('mongoose', () => ({
  default: {
    ConnectionStates: { connected: 1, disconnected: 0 },
    connect: vi.fn().mockResolvedValue(undefined),
    connection: {
      readyState: 1,
      collection: vi.fn(),
      db: {
        collection: vi.fn()
      }
    }
  }
}))

const createValidAcceptedVersion = (overrides = {}) => ({
  _id: 'ver-1',
  code: 'frps-private-beta',
  scheme: 'SFI',
  clientRef: 'ref-fptt-900000001',
  correlationId: 'corr-900000001',
  status: 'accepted',
  claimId: 'R00000042',
  originalInvoiceNumber: 'R00000042-V001QX',
  createdAt: new Date('2025-03-01T10:00:00.000Z'),
  updatedAt: new Date('2025-03-02T10:00:00.000Z'),
  signatureDate: '2025-03-02T10:00:00.000Z',
  identifiers: {
    sbi: '900000101',
    frn: '9000000001',
    crn: '900000202'
  },
  applicant: {
    business: {
      name: 'River Meadow Farm',
      address: {
        line1: '1 Meadow Lane',
        city: 'Testford',
        postalCode: 'ZZ99 1AA'
      }
    },
    customer: {
      name: {
        first: 'Alex',
        last: 'Farmer'
      }
    }
  },
  application: {
    parcel: [
      {
        sheetId: 'AA1234',
        parcelId: '1001',
        area: {
          quantity: { toString: () => '10.5' },
          unit: 'ha'
        },
        actions: [
          {
            code: 'CMOR1',
            durationYears: 3,
            appliedFor: {
              quantity: { toString: () => '8.25' },
              unit: 'ha'
            }
          }
        ]
      }
    ]
  },
  payment: {
    agreementStartDate: '2025-04-01',
    agreementEndDate: '2028-03-31',
    annualTotalPence: 10000,
    agreementTotalPence: 30000,
    parcelItems: new Map([['1', { code: 'CMOR1', annualPaymentPence: 8000 }]]),
    agreementLevelItems: new Map([
      ['1', { code: 'CMOR1', annualPaymentPence: 2000 }]
    ]),
    payments: [
      {
        paymentDate: '2025-07-01',
        totalPaymentPence: 15000,
        lineItems: [
          { parcelItemId: 1, paymentPence: 12000 },
          { agreementLevelItemId: 1, paymentPence: 3000 }
        ]
      },
      {
        paymentDate: '2025-10-01',
        totalPaymentPence: 15000,
        lineItems: [
          { parcelItemId: 1, paymentPence: 12000 },
          { agreementLevelItemId: 1, paymentPence: 3000 }
        ]
      }
    ]
  },
  ...overrides
})

const createValidOfferedVersion = (overrides = {}) => ({
  ...createValidAcceptedVersion(),
  status: 'offered',
  signatureDate: undefined,
  claimId: undefined,
  originalInvoiceNumber: undefined,
  payment: {
    annualTotalPence: 10000,
    agreementTotalPence: 30000,
    parcelItems: { 1: { code: 'CMOR1', annualPaymentPence: 10000 } }
  },
  ...overrides
})

const createAsyncCursor = (items) => ({
  [Symbol.asyncIterator]() {
    let index = 0
    return {
      next: () =>
        index < items.length
          ? Promise.resolve({ value: items[index++], done: false })
          : Promise.resolve({ value: undefined, done: true })
    }
  }
})

const createFindMock = (docs) => ({
  sort: vi.fn().mockReturnValue({
    toArray: vi.fn().mockResolvedValue(docs)
  }),
  toArray: vi.fn().mockResolvedValue(docs)
})

describe('fptt-migration-analysis', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mongoose.connection.readyState = mongoose.ConnectionStates.connected
  })

  describe('toOpaqueRecordId', () => {
    it('returns a stable opaque hash without exposing the raw agreement number', () => {
      const id1 = toOpaqueRecordId('FPTT900000001')
      const id2 = toOpaqueRecordId('FPTT900000001')
      const id3 = toOpaqueRecordId('FPTT900000002')

      expect(id1).toMatch(/^fptt-[a-f0-9]{8}$/)
      expect(id1).toBe(id2)
      expect(id1).not.toBe(id3)
      expect(id1).not.toContain('900000001')
    })
  })

  describe('parseClaimSequence', () => {
    it('parses valid R-prefixed 8-digit claim IDs', () => {
      expect(parseClaimSequence('R00000001')).toBe(1)
      expect(parseClaimSequence('R00001234')).toBe(1234)
    })

    it('returns null for invalid or non-string claim IDs', () => {
      expect(parseClaimSequence(null)).toBeNull()
      expect(parseClaimSequence(123)).toBeNull()
      expect(parseClaimSequence('R123')).toBeNull()
      expect(parseClaimSequence('X00000001')).toBeNull()
    })
  })

  describe('findLargestSafeRange', () => {
    it('returns the full 9-digit range when no agreements exist', () => {
      expect(findLargestSafeRange([])).toEqual({
        min: 100_000_000,
        max: 999_999_999,
        size: 900_000_000
      })
    })

    it('finds the largest contiguous collision-safe gap across existing agreements', () => {
      const result = findLargestSafeRange([
        'FPTT100000000',
        'FPTT300000000',
        'FPTT300000000',
        'FPTT800000000',
        'INVALID'
      ])
      expect(result).toEqual({
        min: 300_000_001,
        max: 799_999_999,
        size: 499_999_999
      })
    })

    it('chooses the trailing gap when it is largest', () => {
      const result = findLargestSafeRange(['FPTT150000000'])
      expect(result).toEqual({
        min: 150_000_001,
        max: 999_999_999,
        size: 849_999_999
      })
    })
  })

  describe('analyzeFpttAgreement', () => {
    it('passes a valid accepted FPTT agreement with Decimal128 quantities and Map items', () => {
      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000001' },
        grantDetails: [{ _id: 'grant-1', claimId: 'R00000042' }],
        versions: [createValidAcceptedVersion()],
        invoices: [
          {
            agreementNumber: 'FPTT900000001',
            claimId: 'R00000042',
            invoiceNumber: 'R00000042-V001QX'
          }
        ]
      })

      expect(result.issues).toEqual([])
      expect(result.fpttVersions).toHaveLength(1)
    })

    it.each(['offered', 'withdrawn', 'cancelled', 'terminated'])(
      'passes a valid %s FPTT agreement without requiring invoices or schedule',
      (status) => {
        const result = analyzeFpttAgreement({
          agreement: { agreementNumber: 'FPTT900000002' },
          grantDetails: [{ _id: 'grant-2' }],
          versions: [createValidOfferedVersion({ status })],
          invoices: []
        })

        expect(result.issues).toEqual([])
      }
    )

    it('flags missing grants and invalid agreement numbers', () => {
      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT-BAD' },
        grantDetails: [],
        versions: [],
        invoices: []
      })

      expect(result.issues).toEqual([
        {
          path: 'agreement.agreementNumber',
          reason: 'INVALID_AGREEMENT_NUMBER'
        },
        { path: 'grantDetails', reason: 'MISSING_GRANTS' }
      ])
    })

    it('flags missing versions', () => {
      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000001' },
        grantDetails: [{ _id: 'grant-1' }],
        versions: [],
        invoices: []
      })

      expect(result.issues).toEqual([
        { path: 'versions', reason: 'MISSING_VERSIONS' }
      ])
    })

    it('flags non-FPTT versions and version ordering violations', () => {
      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000001' },
        grantDetails: [{ _id: 'grant-1' }],
        versions: [
          createValidOfferedVersion({
            createdAt: new Date('2025-05-01T00:00:00.000Z')
          }),
          {
            code: 'woodland-management-plan',
            scheme: 'WMP',
            createdAt: new Date('2025-04-01T00:00:00.000Z')
          }
        ],
        invoices: []
      })

      expect(result.issues).toEqual(
        expect.arrayContaining([
          {
            path: 'versions[1].createdAt',
            reason: 'VERSION_ORDERING_INVALID'
          },
          {
            path: 'versions',
            reason: 'NON_FPTT_VERSION_LINKED',
            versionIndex: 1
          }
        ])
      )
    })

    it('flags parcel ID, sheet ID, and quantity exceeding parcel area', () => {
      const badVersion = createValidOfferedVersion({
        application: {
          parcel: [
            {
              sheetId: 'BAD-SHEET',
              parcelId: 'ABC',
              area: { quantity: 5, unit: 'ha' },
              actions: [
                {
                  code: 'CMOR1',
                  durationYears: 0,
                  appliedFor: { quantity: 9.5, unit: 'ha' }
                }
              ]
            }
          ]
        }
      })

      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000003' },
        grantDetails: [{ _id: 'grant-3' }],
        versions: [badVersion],
        invoices: []
      })

      expect(result.issues).toEqual(
        expect.arrayContaining([
          {
            path: 'version.application.parcel[0].sheetId',
            reason: 'SHEET_ID_UNPARSEABLE',
            versionIndex: 0
          },
          {
            path: 'version.application.parcel[0].parcelId',
            reason: 'PARCEL_ID_UNPARSEABLE',
            versionIndex: 0
          },
          {
            path: 'version.application.parcel[0].actions[0].durationYears',
            reason: 'INVALID_DURATION',
            versionIndex: 0
          },
          {
            path: 'version.application.parcel[0].actions[0].appliedFor.quantity',
            reason: 'QUANTITY_EXCEEDS_PARCEL_AREA',
            versionIndex: 0
          }
        ])
      )
    })

    it('flags payment schedule totals, dangling line item refs, and inverted dates', () => {
      const badVersion = createValidAcceptedVersion({
        payment: {
          agreementStartDate: '2028-04-01',
          agreementEndDate: '2025-03-31',
          annualTotalPence: 10000,
          agreementTotalPence: 30000,
          parcelItems: { 1: { code: 'CMOR1' } },
          agreementLevelItems: {},
          payments: [
            {
              paymentDate: '2025-07-01',
              totalPaymentPence: 10000,
              lineItems: [
                { parcelItemId: 999, paymentPence: 5000 },
                { agreementLevelItemId: 888, paymentPence: 1000 }
              ]
            }
          ]
        }
      })

      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000004' },
        grantDetails: [{ _id: 'grant-4', claimId: 'R00000042' }],
        versions: [badVersion],
        invoices: [
          {
            agreementNumber: 'FPTT900000004',
            claimId: 'R00000042',
            invoiceNumber: 'R00000042-V001QX'
          }
        ]
      })

      expect(result.issues).toEqual(
        expect.arrayContaining([
          {
            path: 'version.payment.agreementEndDate',
            reason: 'INVERTED_DATE_RANGE',
            versionIndex: 0
          },
          {
            path: 'version.payment.payments[0].lineItems[0].parcelItemId',
            reason: 'DANGLING_LINE_ITEM_REF',
            versionIndex: 0
          },
          {
            path: 'version.payment.payments[0].lineItems[1].agreementLevelItemId',
            reason: 'DANGLING_LINE_ITEM_REF',
            versionIndex: 0
          },
          {
            path: 'version.payment.payments[0].totalPaymentPence',
            reason: 'INSTALMENT_TOTAL_MISMATCH',
            versionIndex: 0
          },
          {
            path: 'version.payment.agreementTotalPence',
            reason: 'AGREEMENT_TOTAL_MISMATCH',
            versionIndex: 0
          }
        ])
      )
    })

    it('flags missing, invalid, duplicated, and mismatched claim/invoice identities', () => {
      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000005' },
        grantDetails: [{ _id: 'grant-5', claimId: 'R00000042' }],
        versions: [
          createValidAcceptedVersion({
            claimId: 'R00000099',
            originalInvoiceNumber: 'BAD-INVOICE'
          })
        ],
        invoices: [
          {
            agreementNumber: 'FPTT900000005',
            claimId: 'R00000042',
            invoiceNumber: 'R00000099-V001QX'
          },
          {
            agreementNumber: 'FPTT900000005',
            claimId: 'R00000042',
            invoiceNumber: 'R00000042-V001QX'
          }
        ]
      })

      expect(result.issues).toEqual(
        expect.arrayContaining([
          {
            path: 'version.originalInvoiceNumber',
            reason: 'INVALID_ORIGINAL_INVOICE_NUMBER',
            versionIndex: 0
          },
          {
            path: 'invoices[0].invoiceNumber',
            reason: 'CLAIM_ID_MISMATCH'
          },
          {
            path: 'invoices[1].invoiceNumber',
            reason: 'INVALID_PAYMENT_REQUEST_NUMBER'
          },
          {
            path: 'claimId',
            reason: 'CLAIM_ID_MISMATCH'
          }
        ])
      )
    })
  })

  describe('runFPTTAgreementDataAnalysis', () => {
    it('logs GO summary with consistent claim counter and zero PII', async () => {
      const version = createValidAcceptedVersion()
      const agreement = {
        _id: 'agr-1',
        agreementNumber: 'FPTT900000001',
        grantDetails: [{ _id: 'grant-1', claimId: 'R00000042' }]
      }
      const invoice = {
        agreementNumber: 'FPTT900000001',
        claimId: 'R00000042',
        invoiceNumber: 'R00000042-V001QX'
      }

      mongoose.connection.db.collection.mockImplementation((name) => {
        if (name === 'counters') {
          return {
            findOne: vi.fn().mockResolvedValue({ _id: 'claimIds', seq: 50 })
          }
        }
        return {}
      })

      mongoose.connection.collection.mockImplementation((name) => {
        if (name === 'agreements') {
          return {
            aggregate: vi.fn().mockReturnValue(createAsyncCursor([agreement]))
          }
        }
        if (name === 'versions') {
          return {
            find: vi.fn((query) =>
              query.grant
                ? createFindMock([version])
                : createFindMock([{ claimId: 'R00000042' }])
            )
          }
        }
        if (name === 'invoices') {
          return {
            find: vi.fn((query) =>
              query.agreementNumber
                ? createFindMock([invoice])
                : createFindMock([{ claimId: 'R00000042' }])
            )
          }
        }
        if (name === 'grants') {
          return {
            find: vi.fn(() => createFindMock([{ claimId: 'R00000042' }]))
          }
        }
        return {}
      })

      await runFPTTAgreementDataAnalysis()

      const loggedLines = mockLogger.info.mock.calls.map((args) =>
        args.join(' ')
      )
      expect(loggedLines[0]).toContain('claimIdCounter=50')
      expect(loggedLines[0]).toContain('maxObservedClaimSeq=42')
      expect(loggedLines[0]).toContain('recommendedClaimSeed=51')
      expect(loggedLines[0]).toContain('counterConsistent=true')
      expect(loggedLines[1]).toContain('FPTT_MIGRATION migration=GOOD')
      expect(loggedLines[1]).toContain(
        `record=${toOpaqueRecordId('FPTT900000001')}`
      )
      expect(loggedLines[2]).toContain(
        'FPTT_MIGRATION_SUMMARY agreements=1 good=1 bad=0'
      )
      expect(loggedLines[2]).toContain('decision=GO')

      // Verify zero PII or raw source values appear in any log line
      const allLogs = loggedLines.join('\n')
      for (const forbidden of [
        'FPTT900000001',
        '900000101',
        '9000000001',
        '900000202',
        'River Meadow Farm',
        'Alex',
        'Farmer',
        'ZZ99 1AA',
        '1 Meadow Lane'
      ]) {
        expect(allLogs).not.toContain(forbidden)
      }
    })

    it('logs NO_GO when counter is behind observed claim sequence', async () => {
      mongoose.connection.db.collection.mockReturnValue({
        findOne: vi.fn().mockResolvedValue({ _id: 'claimIds', seq: 10 })
      })

      mongoose.connection.collection.mockImplementation((name) => {
        if (name === 'agreements') {
          return { aggregate: vi.fn().mockReturnValue(createAsyncCursor([])) }
        }
        if (name === 'invoices') {
          return {
            find: vi.fn(() => createFindMock([{ claimId: 'R00000042' }]))
          }
        }
        return { find: vi.fn(() => createFindMock([])) }
      })

      await runFPTTAgreementDataAnalysis()

      const loggedLines = mockLogger.info.mock.calls.map((args) =>
        args.join(' ')
      )
      expect(loggedLines[0]).toContain('counterConsistent=false')
      expect(loggedLines[0]).toContain('recommendedClaimSeed=43')
      expect(loggedLines[1]).toContain('decision=NO_GO')
    })

    it('logs error without throwing when MongoDB query fails', async () => {
      const dbError = new Error('Mongo read failure')
      mongoose.connection.db.collection.mockReturnValue({
        findOne: vi.fn().mockRejectedValue(dbError)
      })
      mongoose.connection.collection.mockReturnValue({
        find: vi.fn(() => createFindMock([]))
      })

      await expect(runFPTTAgreementDataAnalysis()).resolves.toBeUndefined()
      expect(mockLogger.error).toHaveBeenCalledWith(
        dbError,
        'FPTT migration analysis failed with error:'
      )
    })
  })

  describe('runFPTTAgreementPDFAnalysis', () => {
    const mockConfigGet = (overrides = {}) => {
      const defaults = {
        'files.s3.bucket': 'fptt-pdfs-bucket',
        'files.s3.retentionBaseYears': 7,
        'files.s3.baseTermThreshold': 10,
        'files.s3.extendedTermThreshold': 15,
        'files.s3.baseTermPrefix': 'base',
        'files.s3.extendedTermPrefix': 'extended',
        'files.s3.maximumTermPrefix': 'maximum',
        ...overrides
      }
      return vi.spyOn(config, 'get').mockImplementation((key) => defaults[key])
    }

    it('skips PDF check when FILES_S3_BUCKET is not set', async () => {
      const spy = mockConfigGet({ 'files.s3.bucket': '' })

      await runFPTTAgreementPDFAnalysis()

      expect(mockLogger.warn).toHaveBeenCalledWith(
        'FILES_S3_BUCKET not set - skipping FPTT PDF check'
      )
      expect(checkFileExists).not.toHaveBeenCalled()
      spy.mockRestore()
    })

    it('classifies PDFs as found, missing, duplicated, and unreadable without logging PII', async () => {
      const spy = mockConfigGet()
      const makeAgr = (num) => ({
        agreementNumber: num,
        totalVersionsCount: 2,
        latestAcceptedVersion: {
          payment: {
            agreementStartDate: '2025-04-01',
            agreementEndDate: '2028-03-31'
          }
        }
      })

      mongoose.connection.collection.mockReturnValue({
        aggregate: vi.fn().mockReturnValue({
          toArray: vi
            .fn()
            .mockResolvedValue([
              makeAgr('FPTT900000001'),
              makeAgr('FPTT900000002'),
              makeAgr('FPTT900000003'),
              makeAgr('FPTT900000004')
            ])
        })
      })

      vi.mocked(checkFileExists).mockImplementation(({ key }) => {
        if (key === 'base/FPTT900000001/2/FPTT900000001-2.pdf') {
          return Promise.resolve(true)
        }
        if (
          key === 'base/FPTT900000003/2/FPTT900000003-2.pdf' ||
          key === 'extended/FPTT900000003/2/FPTT900000003-2.pdf'
        ) {
          return Promise.resolve(true)
        }
        if (key.includes('FPTT900000004')) {
          return Promise.reject(new Error('AccessDenied'))
        }
        return Promise.resolve(false)
      })

      await runFPTTAgreementPDFAnalysis()

      const infoLogs = mockLogger.info.mock.calls.map((args) => args.join(' '))
      const errorLogs = mockLogger.error.mock.calls.map((args) =>
        args.join(' ')
      )
      const allLogs = [...infoLogs, ...errorLogs].join('\n')

      expect(infoLogs).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            `FPTT_PDF_CHECK status=found record=${toOpaqueRecordId('FPTT900000001')} version=2 expectedPrefix=base foundPrefix=base`
          ),
          expect.stringContaining(
            'FPTT_PDF_CHECK_SUMMARY total_checks=4 found=1 missing=1 duplicated=1 unreadable=1'
          )
        ])
      )
      expect(errorLogs).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            `FPTT_PDF_CHECK status=missing record=${toOpaqueRecordId('FPTT900000002')}`
          ),
          expect.stringContaining(
            `FPTT_PDF_CHECK status=duplicated record=${toOpaqueRecordId('FPTT900000003')}`
          ),
          expect.stringContaining(
            `FPTT_PDF_CHECK status=unreadable record=${toOpaqueRecordId('FPTT900000004')}`
          )
        ])
      )

      for (const rawId of [
        'FPTT900000001',
        'FPTT900000002',
        'FPTT900000003',
        'FPTT900000004'
      ]) {
        expect(allLogs).not.toContain(rawId)
      }

      spy.mockRestore()
    })
  })
})
