import { createHash } from 'node:crypto'
import { BSON } from 'mongodb'
import mongoose from 'mongoose'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { createServer } from '#~/api/index.js'
import agreementsModel from '#~/api/common/models/agreements.js'
import countersModel from '#~/api/common/models/counters.js'
import grantModel from '#~/api/common/models/grant.js'
import invoicesModel from '#~/api/common/models/invoices.js'
import versionsModel from '#~/api/common/models/versions.js'
import { config } from '#~/config/index.js'

const token = 'fptt-migration-test-token'
const tokenHash = createHash('sha256').update(token).digest('hex')

describe('migration-source route', () => {
  let server

  beforeAll(async () => {
    config.set('migrationSourceTokenHash', tokenHash)
    server = await createServer({ disableSQS: true })
    await server.initialize()
  })

  afterEach(async () => {
    await Promise.all([
      agreementsModel.collection.deleteMany({}),
      grantModel.collection.deleteMany({}),
      versionsModel.collection.deleteMany({}),
      invoicesModel.collection.deleteMany({}),
      countersModel.collection.deleteMany({})
    ])
  })

  afterAll(async () => {
    config.set('migrationSourceTokenHash', '')
    if (server) {
      await server.stop({ timeout: 0 })
    }
  })

  it('rejects requests without a valid migration token', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta'
    })

    expect(response.statusCode).toBe(401)
  })

  it('exports agreements sorted by number, versions in grant.versions order, and preserves canonical EJSON numeric types', async () => {
    await countersModel.collection.insertOne({ _id: 'claimIds', seq: 42 })

    const grantBId = new mongoose.Types.ObjectId()
    const grantAId = new mongoose.Types.ObjectId()
    const version1Id = new mongoose.Types.ObjectId()
    const version2Id = new mongoose.Types.ObjectId()
    const versionBId = new mongoose.Types.ObjectId()

    // Insert B before A to verify deterministic agreementNumber sorting
    await agreementsModel.collection.insertMany([
      {
        _id: new mongoose.Types.ObjectId(),
        agreementNumber: 'FPTT900000002',
        clientRef: 'ref-fptt-900000002',
        grants: [grantBId]
      },
      {
        _id: new mongoose.Types.ObjectId(),
        agreementNumber: 'FPTT900000001',
        clientRef: 'ref-fptt-900000001',
        grants: [grantAId]
      }
    ])

    await grantModel.collection.insertMany([
      {
        _id: grantBId,
        code: 'frps-private-beta',
        agreementNumber: 'FPTT900000002',
        versions: [versionBId]
      },
      {
        _id: grantAId,
        code: 'frps-private-beta',
        agreementNumber: 'FPTT900000001',
        claimId: 'R00000042',
        versions: [version1Id, version2Id]
      }
    ])

    // Insert version2 before version1 to verify grant.versions ordering is preserved
    await versionsModel.collection.insertMany([
      {
        _id: version2Id,
        grant: grantAId,
        code: 'frps-private-beta',
        notificationMessageId: 'msg-900000001-2',
        status: 'accepted',
        claimId: 'R00000042',
        area: BSON.Decimal128.fromString('10.50'),
        createdAt: new Date('2025-03-02T10:00:00.000Z')
      },
      {
        _id: version1Id,
        grant: grantAId,
        code: 'frps-private-beta',
        notificationMessageId: 'msg-900000001-1',
        status: 'offered',
        area: BSON.Decimal128.fromString('10.50'),
        createdAt: new Date('2025-03-01T10:00:00.000Z')
      },
      {
        _id: versionBId,
        grant: grantBId,
        code: 'frps-private-beta',
        notificationMessageId: 'msg-900000002-1',
        status: 'offered',
        createdAt: new Date('2025-03-01T10:00:00.000Z')
      }
    ])

    // Insert later invoice before earlier invoice to verify deterministic chronological sorting
    await invoicesModel.collection.insertMany([
      {
        _id: new mongoose.Types.ObjectId(),
        agreementNumber: 'FPTT900000001',
        invoiceNumber: 'R00000042-V001Q1',
        claimId: 'R00000042',
        correlationId: 'corr-900000001-2',
        createdAt: new Date('2025-06-02T10:00:00.000Z')
      },
      {
        _id: new mongoose.Types.ObjectId(),
        agreementNumber: 'FPTT900000001',
        invoiceNumber: 'R00000042-V001QX',
        claimId: 'R00000042',
        correlationId: 'corr-900000001-1',
        createdAt: new Date('2025-03-02T10:00:00.000Z')
      }
    ])

    const response = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })

    expect(response.statusCode).toBe(200)
    // Verify canonical Extended JSON encoding before deserializing
    expect(response.result.agreements[0].versions[0].area).toEqual({
      $numberDecimal: '10.50'
    })
    expect(response.result.claimIdCounter.seq).toEqual({ $numberInt: '42' })

    const parsed = BSON.EJSON.deserialize(response.result)
    expect(parsed.agreements.map((a) => a.agreement.agreementNumber)).toEqual([
      'FPTT900000001',
      'FPTT900000002'
    ])
    expect(parsed.agreements[0].versions.map((v) => v.status)).toEqual([
      'offered',
      'accepted'
    ])
    expect(parsed.agreements[0].invoices.map((i) => i.invoiceNumber)).toEqual([
      'R00000042-V001QX',
      'R00000042-V001Q1'
    ])
  })

  it('fails closed with 404 when claimIds counter is missing and 409 when malformed', async () => {
    const missing = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })
    expect(missing.statusCode).toBe(404)

    await countersModel.collection.insertOne({ _id: 'claimIds', seq: -5 })
    const malformed = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })
    expect(malformed.statusCode).toBe(409)
  })

  it('fails closed with 409 when an agreement contains versions from another grant code', async () => {
    await countersModel.collection.insertOne({ _id: 'claimIds', seq: 1 })
    const grantId = new mongoose.Types.ObjectId()
    const version1Id = new mongoose.Types.ObjectId()
    const version2Id = new mongoose.Types.ObjectId()

    await agreementsModel.collection.insertOne({
      _id: new mongoose.Types.ObjectId(),
      agreementNumber: 'FPTT900000003',
      grants: [grantId]
    })
    await grantModel.collection.insertOne({
      _id: grantId,
      code: 'frps-private-beta',
      agreementNumber: 'FPTT900000003',
      versions: [version1Id, version2Id]
    })
    await versionsModel.collection.insertMany([
      {
        _id: version1Id,
        grant: grantId,
        code: 'frps-private-beta',
        notificationMessageId: 'msg-mixed-1',
        status: 'offered'
      },
      {
        _id: version2Id,
        grant: grantId,
        code: 'woodland-management-plan',
        notificationMessageId: 'msg-mixed-2',
        status: 'offered'
      }
    ])

    const mixedCodes = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })
    expect(mixedCodes.statusCode).toBe(409)
  })

  it('fails closed with 409 when a version has the requested code but its grant has a different code', async () => {
    await countersModel.collection.insertOne({ _id: 'claimIds', seq: 1 })
    const grantId = new mongoose.Types.ObjectId()
    const versionId = new mongoose.Types.ObjectId()

    await agreementsModel.collection.insertOne({
      _id: new mongoose.Types.ObjectId(),
      agreementNumber: 'FPTT900000004',
      grants: [grantId]
    })
    await grantModel.collection.insertOne({
      _id: grantId,
      code: 'other-grant',
      agreementNumber: 'FPTT900000004',
      versions: [versionId]
    })
    await versionsModel.collection.insertOne({
      _id: versionId,
      grant: grantId,
      code: 'frps-private-beta',
      notificationMessageId: 'msg-mismatch-1',
      status: 'offered'
    })

    const mismatch = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })
    expect(mismatch.statusCode).toBe(409)
  })

  it('fails closed with 409 when a grant has no linked agreement or duplicate version references', async () => {
    await countersModel.collection.insertOne({ _id: 'claimIds', seq: 1 })
    const grantId = new mongoose.Types.ObjectId()
    await grantModel.collection.insertOne({
      _id: grantId,
      code: 'frps-private-beta',
      agreementNumber: 'FPTT900000005',
      versions: []
    })

    const unlinked = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })
    expect(unlinked.statusCode).toBe(409)

    const versionId = new mongoose.Types.ObjectId()
    await agreementsModel.collection.insertOne({
      _id: new mongoose.Types.ObjectId(),
      agreementNumber: 'FPTT900000005',
      grants: [grantId]
    })
    await grantModel.collection.updateOne(
      { _id: grantId },
      { $set: { versions: [versionId, versionId] } }
    )
    await versionsModel.collection.insertOne({
      _id: versionId,
      grant: grantId,
      code: 'frps-private-beta',
      notificationMessageId: 'msg-dup-1',
      status: 'offered'
    })

    const dupHistory = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })
    expect(dupHistory.statusCode).toBe(409)
  })

  it('fails closed with 409 when a matching version has a null or missing grant', async () => {
    await countersModel.collection.insertOne({ _id: 'claimIds', seq: 1 })
    await versionsModel.collection.insertOne({
      _id: new mongoose.Types.ObjectId(),
      grant: null,
      code: 'frps-private-beta',
      notificationMessageId: 'msg-null-grant',
      status: 'offered'
    })

    const nullGrant = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })
    expect(nullGrant.statusCode).toBe(409)

    await versionsModel.collection.deleteMany({})
    await versionsModel.collection.insertOne({
      _id: new mongoose.Types.ObjectId(),
      grant: new mongoose.Types.ObjectId(),
      code: 'frps-private-beta',
      notificationMessageId: 'msg-dangling-grant',
      status: 'offered'
    })

    const missingGrant = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })
    expect(missingGrant.statusCode).toBe(409)
  })

  it('fails closed with 409 when a grant or version code is stored under a case or whitespace variant', async () => {
    await countersModel.collection.insertOne({ _id: 'claimIds', seq: 1 })
    const grantId = new mongoose.Types.ObjectId()

    await agreementsModel.collection.insertOne({
      _id: new mongoose.Types.ObjectId(),
      agreementNumber: 'FPTT900000006',
      grants: [grantId]
    })
    await grantModel.collection.insertOne({
      _id: grantId,
      code: ' FRPS-PRIVATE-BETA ',
      agreementNumber: 'FPTT900000006',
      versions: []
    })

    const grantVariant = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })
    expect(grantVariant.statusCode).toBe(409)

    await grantModel.collection.updateOne(
      { _id: grantId },
      { $set: { code: 'other-grant' } }
    )
    const versionId = new mongoose.Types.ObjectId()
    await grantModel.collection.updateOne(
      { _id: grantId },
      { $set: { versions: [versionId] } }
    )
    await versionsModel.collection.insertOne({
      _id: versionId,
      grant: grantId,
      code: 'FRPS-PRIVATE-BETA',
      notificationMessageId: 'msg-case-variant',
      status: 'offered'
    })

    const versionVariant = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })
    expect(versionVariant.statusCode).toBe(409)
  })

  it('fails closed with 409 on mismatched agreement-grant linkage or multiple grants', async () => {
    await countersModel.collection.insertOne({ _id: 'claimIds', seq: 1 })
    const grantId = new mongoose.Types.ObjectId()
    const extraGrantId = new mongoose.Types.ObjectId()

    await agreementsModel.collection.insertOne({
      _id: new mongoose.Types.ObjectId(),
      agreementNumber: 'FPTT900000007',
      grants: [extraGrantId]
    })
    await grantModel.collection.insertOne({
      _id: grantId,
      code: 'frps-private-beta',
      agreementNumber: 'FPTT900000007',
      versions: []
    })

    const mismatchedLinkage = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })
    expect(mismatchedLinkage.statusCode).toBe(409)

    // Fix primary linkage and add an unlinked second grant sharing the same agreementNumber
    await agreementsModel.collection.updateOne(
      { agreementNumber: 'FPTT900000007' },
      { $set: { grants: [grantId] } }
    )
    await grantModel.collection.insertOne({
      _id: extraGrantId,
      code: 'other-grant',
      agreementNumber: 'FPTT900000007',
      clientRef: 'extra-unlinked-grant',
      versions: []
    })

    const multipleGrants = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })
    expect(multipleGrants.statusCode).toBe(409)
  })

  it('fails closed with 409 when a grant has missing or unlisted versions', async () => {
    await countersModel.collection.insertOne({ _id: 'claimIds', seq: 1 })
    const grantId = new mongoose.Types.ObjectId()
    const versionId = new mongoose.Types.ObjectId()
    const unlistedVersionId = new mongoose.Types.ObjectId()

    await agreementsModel.collection.insertOne({
      _id: new mongoose.Types.ObjectId(),
      agreementNumber: 'FPTT900000008',
      grants: [grantId]
    })
    await grantModel.collection.insertOne({
      _id: grantId,
      code: 'frps-private-beta',
      agreementNumber: 'FPTT900000008',
      versions: [versionId]
    })

    const missingVersion = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })
    expect(missingVersion.statusCode).toBe(409)

    await versionsModel.collection.insertMany([
      {
        _id: versionId,
        grant: grantId,
        code: 'frps-private-beta',
        notificationMessageId: 'msg-listed-1',
        status: 'offered'
      },
      {
        _id: unlistedVersionId,
        grant: grantId,
        code: 'frps-private-beta',
        notificationMessageId: 'msg-unlisted-2',
        status: 'accepted'
      }
    ])

    const unlistedVersion = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })
    expect(unlistedVersion.statusCode).toBe(409)
  })
})

describe('migration-source route registration and config validation', () => {
  it('leaves the route unregistered when migrationSourceTokenHash is empty and rejects malformed hashes', async () => {
    config.set('migrationSourceTokenHash', '')
    const disabledServer = await createServer({ disableSQS: true })
    await disabledServer.initialize()

    const response = await disabledServer.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta'
    })
    expect(response.statusCode).toBe(404)
    await disabledServer.stop({ timeout: 0 })

    expect(() => {
      config.set('migrationSourceTokenHash', 'not-a-sha256-hash')
      config.validate({ allowed: 'strict' })
    }).toThrow('must be empty or a lowercase SHA-256 hash')

    config.set('migrationSourceTokenHash', '')
  })
})
