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

  it('exports legacy agreements, grants, ordered versions, invoices, and claimId counter in canonical EJSON', async () => {
    await countersModel.collection.insertOne({ _id: 'claimIds', seq: 42 })

    const grantId = new mongoose.Types.ObjectId()
    const version1Id = new mongoose.Types.ObjectId()
    const version2Id = new mongoose.Types.ObjectId()

    await agreementsModel.collection.insertOne({
      _id: new mongoose.Types.ObjectId(),
      agreementNumber: 'FPTT900000001',
      clientRef: 'ref-fptt-900000001',
      grants: [grantId]
    })

    await grantModel.collection.insertOne({
      _id: grantId,
      code: 'frps-private-beta',
      agreementNumber: 'FPTT900000001',
      claimId: 'R00000042',
      versions: [version1Id, version2Id]
    })

    await versionsModel.collection.insertMany([
      {
        _id: version1Id,
        grant: grantId,
        code: 'frps-private-beta',
        notificationMessageId: 'msg-900000001-1',
        status: 'offered',
        area: BSON.Decimal128.fromString('10.50'),
        createdAt: new Date('2025-03-01T10:00:00.000Z')
      },
      {
        _id: version2Id,
        grant: grantId,
        code: 'frps-private-beta',
        notificationMessageId: 'msg-900000001-2',
        status: 'accepted',
        claimId: 'R00000042',
        area: BSON.Decimal128.fromString('10.50'),
        createdAt: new Date('2025-03-02T10:00:00.000Z')
      }
    ])

    await invoicesModel.collection.insertOne({
      _id: new mongoose.Types.ObjectId(),
      agreementNumber: 'FPTT900000001',
      invoiceNumber: 'R00000042-V001QX',
      claimId: 'R00000042',
      correlationId: 'corr-900000001',
      createdAt: new Date('2025-03-02T10:00:00.000Z')
    })

    const response = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })

    expect(response.statusCode).toBe(200)
    const parsed = BSON.EJSON.deserialize(response.result)
    expect(parsed.code).toBe('frps-private-beta')
    expect(parsed.claimIdCounter).toEqual({ counter: 'claimIds', seq: 42 })
    expect(parsed.agreements).toHaveLength(1)
    expect(parsed.agreements[0].agreement.agreementNumber).toBe('FPTT900000001')
    expect(parsed.agreements[0].versions.map((v) => v.status)).toEqual([
      'offered',
      'accepted'
    ])
    expect(parsed.agreements[0].versions[0].area.toString()).toBe('10.50')
    expect(parsed.agreements[0].invoices).toHaveLength(1)
    expect(parsed.agreements[0].invoices[0].invoiceNumber).toBe(
      'R00000042-V001QX'
    )
  })

  it('fails closed with 404 when claimIds counter is missing', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })

    expect(response.statusCode).toBe(404)
  })

  it('fails closed with 409 when agreement-to-grant linkage is inconsistent', async () => {
    await countersModel.collection.insertOne({ _id: 'claimIds', seq: 1 })
    const grantId = new mongoose.Types.ObjectId()
    await grantModel.collection.insertOne({
      _id: grantId,
      code: 'frps-private-beta',
      agreementNumber: 'FPTT900000002',
      versions: []
    })

    const response = await server.inject({
      method: 'GET',
      url: '/internal/migrations/agreements?code=frps-private-beta',
      headers: { authorization: `Bearer ${token}` }
    })

    expect(response.statusCode).toBe(409)
  })
})
