import { describe, it, expect, vi, beforeEach } from 'vitest'
import mongoose from 'mongoose'
import { checkFileExists } from '#~/api/common/helpers/s3-client.js'
import { config } from '#~/config/index.js'
import {
  toOpaqueRecordId,
  parseClaimSequence,
  parseInvoiceNumber,
  findLargestSafeRange,
  isValidIsoDate,
  toFiniteNumber,
  toMapEntries,
  summariseVersionTypes,
  summariseVersionStatuses,
  summariseIssues
} from './fptt-migration-primitives.js'
import { analyzeFpttAgreement } from './fptt-migration-validators.js'
import {
  collectAgreementGrants,
  orderIndexedVersionsByGrantRefs,
  runWithConcurrency
} from './fptt-migration-discovery.js'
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

  describe('primitives helpers', () => {
    it('generates stable opaque record IDs without exposing raw agreement numbers', () => {
      const id1 = toOpaqueRecordId('FPTT900000001')
      const id2 = toOpaqueRecordId('FPTT900000001')
      expect(id1).toMatch(/^fptt-[a-f0-9]{8}$/)
      expect(id1).toBe(id2)
      expect(id1).not.toContain('900000001')
    })

    it('validates ISO calendar dates and rejects impossible dates', () => {
      expect(isValidIsoDate(new Date('2025-02-28T00:00:00Z'))).toBe(true)
      expect(isValidIsoDate(new Date('invalid'))).toBe(false)
      expect(isValidIsoDate(123)).toBe(false)
      expect(isValidIsoDate('not-a-date')).toBe(false)
      expect(isValidIsoDate('2025-02-28')).toBe(true)
      expect(isValidIsoDate('2025-02-31')).toBe(false)
      expect(isValidIsoDate('2025-04-31')).toBe(false)
    })

    it('parses numbers, maps, claim IDs, invoice numbers, and safe ranges', () => {
      expect(toFiniteNumber(null)).toBeNull()
      expect(toFiniteNumber(5)).toBe(5)
      expect(toFiniteNumber(Infinity)).toBeNull()
      expect(toFiniteNumber('  ')).toBeNull()
      expect(toFiniteNumber('12.5')).toBe(12.5)
      expect(toMapEntries(null)).toEqual([])
      expect(toMapEntries(42)).toEqual([])
      expect(toMapEntries(new Map([['a', 1]]))).toEqual([['a', 1]])
      expect(toMapEntries({ a: 1 })).toEqual([['a', 1]])

      expect(parseClaimSequence(null)).toBeNull()
      expect(parseClaimSequence('R00000042')).toBe(42)
      expect(parseInvoiceNumber(null)).toBeNull()
      expect(parseInvoiceNumber('FRPS123')).toEqual({
        claimId: null,
        paymentRequestNumber: 123
      })
      expect(parseInvoiceNumber('R00000042_2_Q1')).toEqual({
        claimId: 'R00000042',
        paymentRequestNumber: 2
      })
      expect(parseInvoiceNumber('BAD')).toBeNull()
      expect(findLargestSafeRange([])).toEqual({
        min: 100_000_000,
        max: 999_999_999,
        size: 900_000_000
      })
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

    it('maps unknown version codes, schemes, and statuses to other in summaries', () => {
      expect(summariseVersionTypes([])).toBe('none')
      expect(summariseVersionStatuses([])).toBe('none')
      expect(summariseIssues([])).toBe('none')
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

    it('passes repeat offers with distinct claimIds and historical invoice formats', () => {
      const v1 = createValidOfferedVersion({
        _id: 'ver-1',
        status: 'withdrawn',
        claimId: 'R00000010',
        createdAt: new Date('2025-01-01T10:00:00.000Z')
      })
      const v2 = createValidAcceptedVersion({
        _id: 'ver-2',
        claimId: 'R00000042',
        originalInvoiceNumber: 'FRPS12345',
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
          { claimId: 'R00000042', invoiceNumber: 'R00000042_1_Q1' },
          { claimId: 'R00000042', invoiceNumber: 'R00000042-V002Q2' }
        ]
      })

      expect(result.issues).toEqual([])
    })

    it('flags missing agreement, grants, versions, and non-FPTT-only agreements', () => {
      expect(
        analyzeFpttAgreement({ agreement: null, grantDetails: [] }).issues
      ).toEqual(
        expect.arrayContaining([
          { path: 'agreement', reason: 'MISSING_AGREEMENT' },
          { path: 'grantDetails', reason: 'MISSING_GRANTS' }
        ])
      )

      expect(
        analyzeFpttAgreement({
          agreement: { agreementNumber: 'BAD' },
          grantDetails: [{ _id: 'g1' }],
          versions: []
        }).issues
      ).toEqual(
        expect.arrayContaining([
          {
            path: 'agreement.agreementNumber',
            reason: 'INVALID_AGREEMENT_NUMBER'
          },
          { path: 'versions', reason: 'MISSING_VERSIONS' }
        ])
      )

      expect(
        analyzeFpttAgreement({
          agreement: { agreementNumber: 'FPTT900000001' },
          grantDetails: [{ _id: 'g1' }],
          versions: [
            {
              _id: 'v1',
              code: 'woodland-management-plan',
              scheme: 'WMP',
              createdAt: '2025-01-01T00:00:00Z'
            }
          ]
        }).issues
      ).toEqual(
        expect.arrayContaining([
          {
            path: 'versions',
            reason: 'NON_FPTT_VERSION_LINKED',
            versionIndex: 0
          },
          { path: 'versions', reason: 'MISSING_FPTT_VERSIONS' }
        ])
      )
    })

    it('flags missing core, applicant, parcel, action, and grant version reference issues', () => {
      const broken = {
        _id: 'ver-1',
        code: 'frps-private-beta',
        scheme: 'SFI',
        status: 'Accepted',
        createdAt: 'bad-date',
        updatedAt: 'bad-date',
        identifiers: {},
        applicant: { business: { address: {} }, customer: { name: {} } },
        application: {
          parcel: [
            {
              sheetId: 'BAD',
              parcelId: 'BAD',
              area: { quantity: 0, unit: '' },
              actions: []
            },
            {
              sheetId: 'AA1234',
              parcelId: '1001',
              area: { quantity: 5, unit: 'ha' },
              actions: [
                {
                  code: '',
                  durationYears: 0,
                  appliedFor: { quantity: 10, unit: 'ha' }
                },
                {
                  code: 'CMOR1',
                  durationYears: 3,
                  appliedFor: { quantity: -1, unit: '' }
                }
              ]
            }
          ]
        }
      }

      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000002' },
        grantDetails: [
          {
            _id: 'g1',
            versions: ['ver-1', 'ver-1', 'missing-ver']
          }
        ],
        versions: [
          broken,
          createValidOfferedVersion({
            _id: 'unlisted-ver',
            application: { parcel: [] }
          })
        ],
        invoices: []
      })

      const reasons = new Set(result.issues.map((i) => i.reason))
      expect(reasons).toEqual(
        expect.objectContaining({
          size: expect.any(Number)
        })
      )
      for (const expected of [
        'DUPLICATE_GRANT_VERSION_REF',
        'MISSING_STORED_VERSION',
        'VERSION_NOT_IN_GRANT_VERSIONS',
        'STATUS_UNMAPPABLE',
        'INVALID_DATE',
        'SHEET_ID_UNPARSEABLE',
        'PARCEL_ID_UNPARSEABLE',
        'INVALID_AREA_QUANTITY',
        'MISSING_ACTIONS',
        'INVALID_DURATION',
        'QUANTITY_EXCEEDS_PARCEL_AREA',
        'INVALID_QUANTITY',
        'MISSING_PARCELS'
      ]) {
        expect(reasons.has(expected)).toBe(true)
      }
    })

    it('flags payment schedule, inverted dates, dangling refs, and claim/invoice errors on terminated versions', () => {
      const terminated = createValidAcceptedVersion({
        _id: 'ver-1',
        status: 'terminated',
        claimId: 'BAD',
        originalInvoiceNumber: 'BAD',
        signatureDate: '2025-02-31',
        payment: {
          agreementStartDate: '2028-04-01',
          agreementEndDate: '2025-03-31',
          annualTotalPence: -1,
          agreementTotalPence: 50000,
          parcelItems: {},
          agreementLevelItems: {},
          payments: [
            {
              paymentDate: '2025-10-01',
              totalPaymentPence: 10000,
              lineItems: [
                { paymentPence: -5 },
                { parcelItemId: 99, paymentPence: 1000 },
                { agreementLevelItemId: 88, paymentPence: 2000 }
              ]
            },
            {
              paymentDate: '2025-10-01',
              totalPaymentPence: -1,
              lineItems: []
            },
            {
              paymentDate: '2025-07-01',
              totalPaymentPence: 1000,
              lineItems: [{ parcelItemId: 99, paymentPence: 1000 }]
            },
            {
              paymentDate: '2025-02-31',
              totalPaymentPence: 1000,
              lineItems: [{ parcelItemId: 99, paymentPence: 1000 }]
            }
          ]
        }
      })

      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000005' },
        grantDetails: [
          { _id: 'grant-5', claimId: 'BAD-GRANT', versions: ['ver-1'] }
        ],
        versions: [terminated],
        invoices: [
          { claimId: 'R00000042', invoiceNumber: 'R00000099-V001QX' },
          { claimId: 'R00000042', invoiceNumber: 'R00000042-V001QX' },
          { claimId: 'R00000042', invoiceNumber: 'R00000042-V001QX' },
          { claimId: 'BAD', invoiceNumber: 'BAD' }
        ]
      })

      const reasons = new Set(result.issues.map((i) => i.reason))
      for (const expected of [
        'INVERTED_DATE_RANGE',
        'INVALID_AMOUNT',
        'MISSING_PARCEL_ITEMS',
        'INVALID_LINE_ITEM_REF',
        'DANGLING_LINE_ITEM_REF',
        'INSTALMENT_TOTAL_MISMATCH',
        'DUPLICATE_PAYMENT_DATE',
        'MISSING_LINE_ITEMS',
        'PAYMENT_DATE_ORDER_INVALID',
        'AGREEMENT_TOTAL_MISMATCH',
        'INVALID_CLAIM_ID',
        'INVALID_ORIGINAL_INVOICE_NUMBER',
        'CLAIM_ID_MISMATCH',
        'INVALID_PAYMENT_REQUEST_NUMBER',
        'INVALID_INVOICE_NUMBER'
      ]) {
        expect(reasons.has(expected)).toBe(true)
      }
    })

    it('flags missing payment, missing schedule, and missing claimId on terminated versions', () => {
      const v1 = createValidOfferedVersion({
        _id: 'ver-1',
        status: 'terminated',
        payment: undefined
      })
      const v2 = createValidAcceptedVersion({
        _id: 'ver-2',
        claimId: undefined,
        payment: {
          agreementStartDate: 'bad',
          agreementEndDate: 'bad',
          annualTotalPence: 100,
          agreementTotalPence: 100,
          parcelItems: { 1: { code: 'CMOR1' } },
          payments: []
        }
      })

      const result = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000006' },
        grantDetails: [{ _id: 'g6' }],
        versions: [v1, v2],
        invoices: []
      })

      const reasons = new Set(result.issues.map((i) => i.reason))
      expect(reasons.has('MISSING_PAYMENT')).toBe(true)
      expect(reasons.has('MISSING_PAYMENT_SCHEDULE')).toBe(true)
      expect(reasons.has('MISSING_CLAIM_ID')).toBe(true)
    })

    it('flags descending dates in grant.versions order, empty grant.versions, mismatched originalInvoiceNumber, and preserves original versionIndex', () => {
      const wmpVersion = {
        _id: 'ver-0',
        code: 'woodland-management-plan',
        scheme: 'WMP',
        createdAt: new Date('2025-05-01T00:00:00.000Z')
      }
      const fpttVersion = createValidAcceptedVersion({
        _id: 'ver-1',
        claimId: 'R00000042',
        originalInvoiceNumber: 'R00000099-V001QX',
        createdAt: new Date('2025-04-01T00:00:00.000Z')
      })

      const orderedResult = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000007' },
        grantDetails: [{ _id: 'g7', versions: ['ver-0', 'ver-1'] }],
        versions: [wmpVersion, fpttVersion],
        invoices: []
      })

      expect(orderedResult.issues).toEqual(
        expect.arrayContaining([
          {
            path: 'grants[0].versions[1].createdAt',
            reason: 'VERSION_ORDERING_INVALID'
          },
          {
            path: 'version.originalInvoiceNumber',
            reason: 'CLAIM_ID_MISMATCH',
            versionIndex: 1
          }
        ])
      )

      const emptyGrantVersions = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000008' },
        grantDetails: [{ _id: 'g8', versions: [] }],
        versions: [createValidOfferedVersion({ _id: 'ver-1' })],
        invoices: []
      })

      expect(emptyGrantVersions.issues).toEqual(
        expect.arrayContaining([
          {
            path: 'versions[0]',
            reason: 'VERSION_NOT_IN_GRANT_VERSIONS',
            versionIndex: 0
          }
        ])
      )
    })

    it('supports legacy invoice fallback for finalised version without claimId and flags version-grant mismatch', () => {
      const legacyFallback = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000009' },
        grantDetails: [{ _id: 'g9', versions: ['ver-1'] }],
        versions: [
          createValidAcceptedVersion({
            _id: 'ver-1',
            grant: 'g9',
            claimId: undefined,
            originalInvoiceNumber: 'R00000042-V001QX'
          })
        ],
        invoices: [{ claimId: 'R00000042', invoiceNumber: 'R00000042-V001QX' }]
      })
      expect(legacyFallback.issues).toEqual([])

      const crossGrant = analyzeFpttAgreement({
        agreement: { agreementNumber: 'FPTT900000010' },
        grantDetails: [{ _id: 'g10', versions: ['ver-1'] }],
        versions: [
          createValidOfferedVersion({ _id: 'ver-1', grant: 'other-grant' })
        ],
        invoices: []
      })
      expect(crossGrant.issues).toEqual(
        expect.arrayContaining([
          { path: 'grants[0].versions[0]', reason: 'VERSION_GRANT_MISMATCH' }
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
      expect(loggedLines.join('\n')).not.toContain('FPTT900000001')
      expect(loggedLines.join('\n')).not.toContain('River Meadow Farm')
    })

    it('reports orphan grants, orphan versions, and unlinked grants as BAD / NO_GO', async () => {
      const agreement = {
        _id: 'agr-1',
        agreementNumber: 'FPTT900000001',
        grants: []
      }
      const unlinkedGrant = {
        _id: 'grant-1',
        code: 'frps-private-beta',
        agreementNumber: 'FPTT900000001',
        versions: ['ver-1']
      }
      const orphanGrant = {
        _id: 'grant-orphan',
        code: 'frps-private-beta',
        agreementNumber: 'FPTT900000999',
        versions: []
      }
      const orphanVersion = createValidAcceptedVersion({
        _id: 'ver-orphan',
        grant: null
      })

      mongoose.connection.db.collection.mockReturnValue({
        findOne: vi.fn().mockResolvedValue({ _id: 'claimIds', seq: 50 })
      })

      mongoose.connection.collection.mockImplementation((name) => {
        if (name === 'agreements') {
          return {
            find: vi.fn((query) =>
              query.agreementNumber?.$in
                ? createFindMock([])
                : createFindMock([agreement])
            )
          }
        }
        if (name === 'grants') {
          return {
            find: vi.fn(() => createFindMock([unlinkedGrant, orphanGrant]))
          }
        }
        if (name === 'versions') {
          return {
            find: vi.fn((query) =>
              query.claimId
                ? createFindMock([])
                : createFindMock([createValidAcceptedVersion(), orphanVersion])
            )
          }
        }
        return { find: vi.fn(() => createFindMock([])) }
      })

      await runFPTTAgreementDataAnalysis()

      const allLogs = mockLogger.info.mock.calls
        .map((args) => args.join(' '))
        .join('\n')
      expect(allLogs).toContain('GRANT_NOT_LINKED_ON_AGREEMENT')
      expect(allLogs).toContain('MISSING_AGREEMENT')
      expect(allLogs).toContain('DANGLING_GRANT_LINK')
      expect(allLogs).toContain('decision=NO_GO')
    })

    it('logs errors cleanly without throwing when MongoDB fails', async () => {
      const err = new Error('DB down')
      mongoose.connection.db.collection.mockReturnValue({
        findOne: vi.fn().mockRejectedValue(err)
      })
      mongoose.connection.collection.mockReturnValue({
        find: vi.fn(() => createFindMock([]))
      })

      await expect(runFPTTAgreementDataAnalysis()).resolves.toBeUndefined()
      expect(mockLogger.error).toHaveBeenCalledWith(
        err,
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

    it('skips when FILES_S3_BUCKET is not set', async () => {
      const spy = mockConfigGet({ 'files.s3.bucket': '' })
      await runFPTTAgreementPDFAnalysis()
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'FILES_S3_BUCKET not set - skipping FPTT PDF check'
      )
      spy.mockRestore()
    })

    it('classifies PDFs as found, missing, duplicated, and unreadable across terminated and historical versions', async () => {
      const spy = mockConfigGet()
      const agreements = [
        { _id: 'a1', agreementNumber: 'FPTT900000001', grants: ['g1'] },
        { _id: 'a2', agreementNumber: 'FPTT900000002', grants: ['g2'] },
        { _id: 'a3', agreementNumber: 'FPTT900000003', grants: ['g3'] },
        { _id: 'a4', agreementNumber: 'FPTT900000004', grants: ['g4'] }
      ]
      const grants = [
        {
          _id: 'g1',
          code: 'frps-private-beta',
          agreementNumber: 'FPTT900000001',
          versions: ['v1', 'v1b']
        },
        {
          _id: 'g2',
          code: 'frps-private-beta',
          agreementNumber: 'FPTT900000002',
          versions: ['v2']
        },
        {
          _id: 'g3',
          code: 'frps-private-beta',
          agreementNumber: 'FPTT900000003',
          versions: ['v3']
        },
        {
          _id: 'g4',
          code: 'frps-private-beta',
          agreementNumber: 'FPTT900000004',
          versions: ['v4']
        }
      ]
      const versionsByGrant = {
        g1: [
          createValidAcceptedVersion({
            _id: 'v1',
            grant: 'g1',
            status: 'terminated'
          }),
          createValidOfferedVersion({
            _id: 'v1b',
            grant: 'g1',
            status: 'offered'
          })
        ],
        g2: [createValidAcceptedVersion({ _id: 'v2', grant: 'g2' })],
        g3: [createValidAcceptedVersion({ _id: 'v3', grant: 'g3' })],
        g4: [createValidAcceptedVersion({ _id: 'v4', grant: 'g4' })]
      }

      mongoose.connection.collection.mockImplementation((name) => {
        if (name === 'agreements') {
          return { find: vi.fn(() => createFindMock(agreements)) }
        }
        if (name === 'grants') {
          return { find: vi.fn(() => createFindMock(grants)) }
        }
        if (name === 'versions') {
          return {
            find: vi.fn((query) => {
              const id = query.grant?.$in?.[0]
              return createFindMock(id ? versionsByGrant[id] : [])
            })
          }
        }
        return { find: vi.fn(() => createFindMock([])) }
      })

      vi.mocked(checkFileExists).mockImplementation(({ key }) => {
        if (key === 'base/FPTT900000001/1/FPTT900000001-1.pdf') {
          return Promise.resolve(true)
        }
        if (
          key === 'base/FPTT900000003/1/FPTT900000003-1.pdf' ||
          key === 'extended/FPTT900000003/1/FPTT900000003-1.pdf'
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
      expect(infoLogs).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            `FPTT_PDF_CHECK status=found record=${toOpaqueRecordId('FPTT900000001')} version=1 expectedPrefix=base foundLocation=base:v1`
          ),
          expect.stringContaining(
            'FPTT_PDF_CHECK_SUMMARY total_checks=4 found=1 missing=1 duplicated=1 unreadable=1'
          )
        ])
      )
      expect(errorLogs.join('\n')).toContain('status=missing')
      expect(errorLogs.join('\n')).toContain('status=duplicated')
      expect(errorLogs.join('\n')).toContain('status=unreadable')
      expect([...infoLogs, ...errorLogs].join('\n')).not.toContain(
        'FPTT900000001'
      )
      spy.mockRestore()
    })

    it('probes v1 fallback only when a single eligible version exists and suppresses it with multiple eligible versions', async () => {
      const spy = mockConfigGet()
      const agreements = [
        { _id: 'a1', agreementNumber: 'FPTT900000011', grants: ['g1'] },
        { _id: 'a2', agreementNumber: 'FPTT900000012', grants: ['g2'] }
      ]
      const grants = [
        {
          _id: 'g1',
          code: 'frps-private-beta',
          agreementNumber: 'FPTT900000011',
          versions: ['v1a', 'v1b']
        },
        {
          _id: 'g2',
          code: 'frps-private-beta',
          agreementNumber: 'FPTT900000012',
          versions: ['v2a', 'v2b']
        }
      ]
      const versionsByGrant = {
        g1: [
          createValidOfferedVersion({
            _id: 'v1a',
            grant: 'g1',
            status: 'withdrawn'
          }),
          createValidAcceptedVersion({
            _id: 'v1b',
            grant: 'g1',
            status: 'accepted'
          })
        ],
        g2: [
          createValidAcceptedVersion({
            _id: 'v2a',
            grant: 'g2',
            status: 'terminated'
          }),
          createValidAcceptedVersion({
            _id: 'v2b',
            grant: 'g2',
            status: 'accepted'
          })
        ]
      }

      mongoose.connection.collection.mockImplementation((name) => {
        if (name === 'agreements') {
          return { find: vi.fn(() => createFindMock(agreements)) }
        }
        if (name === 'grants') {
          return { find: vi.fn(() => createFindMock(grants)) }
        }
        if (name === 'versions') {
          return {
            find: vi.fn((query) => {
              const id = query.grant?.$in?.[0]
              return createFindMock(id ? versionsByGrant[id] : [])
            })
          }
        }
        return { find: vi.fn(() => createFindMock([])) }
      })

      vi.mocked(checkFileExists).mockImplementation(({ key }) =>
        Promise.resolve(
          key === 'base/FPTT900000011/1/FPTT900000011-1.pdf' ||
            key === 'base/FPTT900000012/1/FPTT900000012-1.pdf'
        )
      )

      await runFPTTAgreementPDFAnalysis()

      const infoLogs = mockLogger.info.mock.calls.map((args) => args.join(' '))
      expect(infoLogs).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            'FPTT_PDF_CHECK_SUMMARY total_checks=3 found=2 missing=1 duplicated=0 unreadable=0'
          )
        ])
      )
      spy.mockRestore()
    })
  })

  describe('discovery and fallback edge cases', () => {
    it('flags dangling grant refs, grant agreementNumber mismatch, loads linked non-FPTT grants, and sorts grants deterministically', () => {
      const agreement = {
        _id: 'a1',
        agreementNumber: 'FPTT900000020',
        grants: ['g-z', 'g-a', 'g-missing']
      }
      const allGrantsById = new Map([
        [
          'g-z',
          { _id: 'g-z', code: 'other-scheme', agreementNumber: 'FPTT900000020' }
        ],
        [
          'g-a',
          {
            _id: 'g-a',
            code: 'frps-private-beta',
            agreementNumber: 'FPTT900000999'
          }
        ]
      ])

      const { grantDetails, linkageIssues } = collectAgreementGrants(
        agreement,
        allGrantsById
      )

      expect(grantDetails.map((g) => g._id)).toEqual(['g-a', 'g-z'])
      expect(linkageIssues).toEqual(
        expect.arrayContaining([
          { path: 'agreement.grants', reason: 'DANGLING_GRANT_REF' },
          {
            path: 'grant.agreementNumber',
            reason: 'GRANT_AGREEMENT_NUMBER_MISMATCH'
          }
        ])
      )
      expect(
        linkageIssues.filter((i) => i.reason === 'DANGLING_GRANT_REF')
      ).toHaveLength(1)
    })

    it('preserves version slot indexes when grant.versions contains a missing reference and caps concurrency at 4', async () => {
      const indexed = orderIndexedVersionsByGrantRefs(
        [{ _id: 'g1', versions: ['v-missing', 'v-2'] }],
        [{ _id: 'v-2', status: 'accepted' }]
      )
      expect(indexed).toEqual([
        { version: { _id: 'v-2', status: 'accepted' }, versionIndex: 1 }
      ])

      let inFlight = 0
      let maxInFlight = 0
      const items = [1, 2, 3, 4, 5, 6, 7, 8]
      const results = await runWithConcurrency(items, async (item) => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 5))
        inFlight -= 1
        return item * 2
      })

      expect(maxInFlight).toBeLessThanOrEqual(4)
      expect(results).toEqual([2, 4, 6, 8, 10, 12, 14, 16])
    })

    it('selects earliest legacy invoice for claimless finalised version and flags originalInvoiceNumber mismatch', () => {
      const agreement = {
        _id: 'a-earliest',
        agreementNumber: 'FPTT900000021',
        grants: ['g-earliest']
      }
      const grant = {
        _id: 'g-earliest',
        code: 'frps-private-beta',
        agreementNumber: 'FPTT900000021',
        versions: ['v-earliest']
      }
      const version = createValidAcceptedVersion({
        _id: 'v-earliest',
        grant: 'g-earliest',
        claimId: undefined,
        originalInvoiceNumber: 'R00000020-V001Q1'
      })
      const laterInvoice = {
        _id: 'inv-2',
        agreementNumber: 'FPTT900000021',
        invoiceNumber: 'R00000020-V001Q1',
        claimId: 'R00000020',
        createdAt: new Date('2025-06-01T10:00:00.000Z')
      }
      const earliestInvoice = {
        _id: 'inv-1',
        agreementNumber: 'FPTT900000021',
        invoiceNumber: 'R00000010-V001Q1',
        claimId: 'R00000010',
        createdAt: new Date('2025-03-01T10:00:00.000Z')
      }

      const result = analyzeFpttAgreement({
        agreement,
        grantDetails: [grant],
        versions: [version],
        invoices: [laterInvoice, earliestInvoice]
      })

      expect(result.issues.map((i) => i.reason)).toContain('CLAIM_ID_MISMATCH')
    })
  })
})
