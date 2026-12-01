import { describe, it, expect, vi, beforeEach } from 'vitest'
import mongoose from 'mongoose'
import { checkFileExists } from '#~/api/common/helpers/s3-client.js'
import { config } from '#~/config/index.js'
import {
  toOpaqueRecordId,
  parseClaimSequence,
  findLargestSafeRange,
  isValidIsoDate,
  summariseVersionTypes,
  summariseVersionStatuses,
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
  grant: 'grant-1',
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

  describe('validators helpers', () => {
    it('generates stable opaque record IDs without exposing raw agreement numbers', () => {
      const id1 = toOpaqueRecordId('FPTT900000001')
      const id2 = toOpaqueRecordId('FPTT900000001')
      expect(id1).toMatch(/^fptt-[a-f0-9]{8}$/)
      expect(id1).toBe(id2)
      expect(id1).not.toContain('900000001')
    })

    it('rejects impossible calendar dates such as 2025-02-31', () => {
      expect(isValidIsoDate('2025-02-28')).toBe(true)
      expect(isValidIsoDate('2025-02-31')).toBe(false)
      expect(isValidIsoDate('2025-02-30')).toBe(false)
      expect(isValidIsoDate('2025-04-31')).toBe(false)
    })

    it('maps unknown version codes, schemes, and statuses to other in summaries', () => {
      expect(
        summariseVersionTypes([
          { code: 'frps-private-beta', scheme: 'SFI' },
          { code: 'secret-raw-code', scheme: 'SECRET' }
        ])
      ).toBe('frps-private-beta/SFI:1,other/other:1')

      expect(
        summariseVersionStatuses([
          { status: 'accepted' },
          { status: 'Accepted' },
          { status: 123 }
        ])
      ).toBe('accepted:1,other:2')
    })

    it('parses claim sequences and finds largest collision-safe 9-digit range', () => {
      expect(parseClaimSequence('R00000042')).toBe(42)
      expect(parseClaimSequence('INVALID')).toBeNull()
      expect(
        findLargestSafeRange([
          'FPTT100000000',
          'FPTT300000000',
          'FPTT800000000'
        ])
      ).toEqual({
        min: 300_000_001,
        max: 799_999_999,
        size: 499_999_999
      })
    })
  })

  describe('analyzeFpttAgreement', () => {
    it('passes a post-March 2026 accepted agreement without an invoice doc when claimId is present', () => {
      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000001' },
        grantDetails: [
          { _id: 'grant-1', claimId: 'R00000042', versions: ['ver-1'] }
        ],
        versions: [createValidAcceptedVersion()],
        invoices: []
      })

      expect(result.issues).toEqual([])
    })

    it('passes repeat offers where v1 and v2 carry distinct valid claimIds and per-claim request numbers', () => {
      const v1 = createValidOfferedVersion({
        _id: 'ver-1',
        status: 'withdrawn',
        claimId: 'R00000010',
        createdAt: new Date('2025-01-01T10:00:00.000Z')
      })
      const v2 = createValidAcceptedVersion({
        _id: 'ver-2',
        claimId: 'R00000042',
        createdAt: new Date('2025-03-01T10:00:00.000Z')
      })

      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000001' },
        grantDetails: [
          { _id: 'grant-1', claimId: 'R00000010', versions: ['ver-1', 'ver-2'] }
        ],
        versions: [v1, v2],
        invoices: [
          { claimId: 'R00000010', invoiceNumber: 'R00000010-V001QX' },
          { claimId: 'R00000042', invoiceNumber: 'R00000042-V001QX' }
        ]
      })

      expect(result.issues).toEqual([])
    })

    it('recognises historical invoice number formats (FRPS<n>, underscore, Q1-Q4)', () => {
      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000001' },
        grantDetails: [
          { _id: 'grant-1', claimId: 'R00000042', versions: ['ver-1'] }
        ],
        versions: [
          createValidAcceptedVersion({ originalInvoiceNumber: 'FRPS12345' })
        ],
        invoices: [
          { claimId: 'R00000042', invoiceNumber: 'R00000042_1_Q1' },
          { claimId: 'R00000042', invoiceNumber: 'R00000042-V002Q2' }
        ]
      })

      expect(result.issues).toEqual([])
    })

    it('applies finalised payment and claim checks to terminated versions', () => {
      const terminated = createValidOfferedVersion({
        _id: 'ver-1',
        status: 'terminated',
        payment: undefined
      })

      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000002' },
        grantDetails: [{ _id: 'grant-2', versions: ['ver-1'] }],
        versions: [terminated],
        invoices: []
      })

      expect(result.issues).toEqual(
        expect.arrayContaining([
          {
            path: 'version.signatureDate',
            reason: 'MISSING_PROPERTY',
            versionIndex: 0
          },
          {
            path: 'version.payment',
            reason: 'MISSING_PAYMENT',
            versionIndex: 0
          },
          { path: 'claimId', reason: 'MISSING_CLAIM_ID' }
        ])
      )
    })

    it('rejects non-exact casing or non-string statuses without throwing', () => {
      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000003' },
        grantDetails: [{ _id: 'grant-3', versions: ['ver-1', 'ver-2'] }],
        versions: [
          createValidOfferedVersion({ _id: 'ver-1', status: 'Accepted' }),
          createValidOfferedVersion({ _id: 'ver-2', status: { bad: true } })
        ],
        invoices: []
      })

      expect(result.issues).toEqual(
        expect.arrayContaining([
          {
            path: 'version.status',
            reason: 'STATUS_UNMAPPABLE',
            versionIndex: 0
          },
          {
            path: 'version.status',
            reason: 'STATUS_UNMAPPABLE',
            versionIndex: 1
          }
        ])
      )
    })

    it('carries original versionIndex when a non-FPTT version precedes an FPTT version', () => {
      const wmpVersion = {
        _id: 'ver-0',
        code: 'woodland-management-plan',
        scheme: 'WMP',
        createdAt: new Date('2025-01-01T00:00:00.000Z')
      }
      const fpttVersion = createValidAcceptedVersion({
        _id: 'ver-1',
        claimId: 'BAD-CLAIM',
        createdAt: new Date('2025-02-01T00:00:00.000Z')
      })

      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000004' },
        grantDetails: [{ _id: 'grant-4', versions: ['ver-0', 'ver-1'] }],
        versions: [wmpVersion, fpttVersion],
        invoices: []
      })

      expect(result.issues).toEqual(
        expect.arrayContaining([
          {
            path: 'version.claimId',
            reason: 'INVALID_CLAIM_ID',
            versionIndex: 1
          }
        ])
      )
    })

    it('flags duplicate or out-of-order payment schedule dates', () => {
      const badSchedule = createValidAcceptedVersion({
        payment: {
          ...createValidAcceptedVersion().payment,
          payments: [
            {
              paymentDate: '2025-10-01',
              totalPaymentPence: 15000,
              lineItems: [
                { parcelItemId: 1, paymentPence: 12000 },
                { agreementLevelItemId: 1, paymentPence: 3000 }
              ]
            },
            {
              paymentDate: '2025-07-01',
              totalPaymentPence: 15000,
              lineItems: [
                { parcelItemId: 1, paymentPence: 12000 },
                { agreementLevelItemId: 1, paymentPence: 3000 }
              ]
            }
          ]
        }
      })

      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000005' },
        grantDetails: [{ _id: 'grant-5', versions: ['ver-1'] }],
        versions: [badSchedule],
        invoices: []
      })

      expect(result.issues).toEqual(
        expect.arrayContaining([
          {
            path: 'version.payment.payments[1].paymentDate',
            reason: 'PAYMENT_DATE_ORDER_INVALID',
            versionIndex: 0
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
        grants: ['grant-1']
      }
      const grant = {
        _id: 'grant-1',
        code: 'frps-private-beta',
        agreementNumber: 'FPTT900000001',
        claimId: 'R00000042',
        versions: ['ver-1']
      }
      const invoice = {
        agreementNumber: 'FPTT900000001',
        claimId: 'R00000042',
        invoiceNumber: 'R00000042-V001QX'
      }

      mongoose.connection.db.collection.mockReturnValue({
        findOne: vi.fn().mockResolvedValue({ _id: 'claimIds', seq: 50 })
      })

      mongoose.connection.collection.mockImplementation((name) => {
        if (name === 'agreements') {
          return { find: vi.fn(() => createFindMock([agreement])) }
        }
        if (name === 'grants') {
          return { find: vi.fn(() => createFindMock([grant])) }
        }
        if (name === 'versions') {
          return { find: vi.fn(() => createFindMock([version])) }
        }
        if (name === 'invoices') {
          return { find: vi.fn(() => createFindMock([invoice])) }
        }
        return { find: vi.fn(() => createFindMock([])) }
      })

      await runFPTTAgreementDataAnalysis()

      const loggedLines = mockLogger.info.mock.calls.map((args) =>
        args.join(' ')
      )
      expect(loggedLines[0]).toContain('counterConsistent=true')
      expect(loggedLines[1]).toContain('FPTT_MIGRATION migration=GOOD')
      expect(loggedLines[2]).toContain('decision=GO')

      const allLogs = loggedLines.join('\n')
      for (const forbidden of [
        'FPTT900000001',
        '900000101',
        'River Meadow Farm',
        'Alex',
        'Farmer',
        'ZZ99 1AA'
      ]) {
        expect(allLogs).not.toContain(forbidden)
      }
    })

    it('reports orphan FPTT versions with dangling grant links as BAD / NO_GO', async () => {
      mongoose.connection.db.collection.mockReturnValue({
        findOne: vi.fn().mockResolvedValue({ _id: 'claimIds', seq: 50 })
      })

      mongoose.connection.collection.mockImplementation((name) => {
        if (name === 'versions') {
          return {
            find: vi.fn((query) =>
              query.claimId
                ? createFindMock([])
                : createFindMock([
                    createValidAcceptedVersion({ _id: 'orphan-v', grant: null })
                  ])
            )
          }
        }
        return { find: vi.fn(() => createFindMock([])) }
      })

      await runFPTTAgreementDataAnalysis()

      const loggedLines = mockLogger.info.mock.calls.map((args) =>
        args.join(' ')
      )
      expect(loggedLines.join('\n')).toContain('DANGLING_GRANT_LINK')
      expect(loggedLines.at(-1)).toContain('decision=NO_GO')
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

    it('includes terminated agreements and probes historical PDF version numbers without logging PII', async () => {
      const spy = mockConfigGet()
      const agreement = {
        _id: 'agr-1',
        agreementNumber: 'FPTT900000001',
        grants: ['grant-1']
      }
      const grant = {
        _id: 'grant-1',
        code: 'frps-private-beta',
        agreementNumber: 'FPTT900000001',
        versions: ['ver-1', 'ver-2']
      }
      const versions = [
        createValidAcceptedVersion({ _id: 'ver-1', status: 'terminated' }),
        createValidOfferedVersion({ _id: 'ver-2', status: 'offered' })
      ]

      mongoose.connection.collection.mockImplementation((name) => {
        if (name === 'agreements') {
          return { find: vi.fn(() => createFindMock([agreement])) }
        }
        if (name === 'grants') {
          return { find: vi.fn(() => createFindMock([grant])) }
        }
        if (name === 'versions') {
          return { find: vi.fn(() => createFindMock(versions)) }
        }
        return { find: vi.fn(() => createFindMock([])) }
      })

      vi.mocked(checkFileExists).mockImplementation(({ key }) =>
        Promise.resolve(key === 'base/FPTT900000001/1/FPTT900000001-1.pdf')
      )

      await runFPTTAgreementPDFAnalysis()

      const infoLogs = mockLogger.info.mock.calls.map((args) => args.join(' '))
      expect(infoLogs).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            `FPTT_PDF_CHECK status=found record=${toOpaqueRecordId('FPTT900000001')} version=1 expectedPrefix=base foundLocation=base:v1`
          ),
          expect.stringContaining(
            'FPTT_PDF_CHECK_SUMMARY total_checks=1 found=1 missing=0 duplicated=0 unreadable=0'
          )
        ])
      )
      expect(infoLogs.join('\n')).not.toContain('FPTT900000001')
      spy.mockRestore()
    })
  })
})
