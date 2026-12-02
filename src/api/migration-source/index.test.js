import { createHash } from 'node:crypto'
import { Decimal128 } from 'mongodb'
import { Types } from 'mongoose'

import { createServer } from '#~/api/index.js'
import agreementsModel from '#~/api/common/models/agreements.js'
import grantModel from '#~/api/common/models/grant.js'
import invoicesModel from '#~/api/common/models/invoices.js'
import versionsModel from '#~/api/common/models/versions.js'
import { config } from '#~/config/index.js'

const token = 'migration-source-secret'
const authorization = `Bearer ${token}`
const code = 'frps-private-beta'

const get = (server, query = `code=${code}`, headers = { authorization }) =>
  server.inject({
    method: 'GET',
    url: `/internal/migrations/agreements?${query}`,
    headers
  })

const insertAgreement = async ({
  agreementNumber,
  grantCode = code,
  versionCount = 1,
  missingVersion = false
}) => {
  const grantId = new Types.ObjectId()
  const versionIds = Array.from(
    { length: versionCount },
    () => new Types.ObjectId()
  )

  await agreementsModel.collection.insertOne({
    agreementNumber,
    clientRef: `${agreementNumber}-ref`,
    sbi: '106284736',
    grants: [grantId]
  })
  await grantModel.collection.insertOne({
    _id: grantId,
    code: grantCode,
    name: 'Farm payments',
    agreementNumber,
    clientRef: `${agreementNumber}-ref`,
    sbi: '106284736',
    claimId: 'R00000001',
    versions: versionIds
  })
  // Stored newest first so the response must follow the grant's order.
  const storedVersions = versionIds
    .map((_id, index) => ({
      _id,
      grant: grantId,
      notificationMessageId: `${agreementNumber}-${index}`,
      status: index === versionCount - 1 ? 'accepted' : 'offered',
      application: {
        parcel: [
          {
            parcelId: '1234',
            area: { unit: 'ha', quantity: Decimal128.fromString('4.7575') }
          }
        ]
      }
    }))
    .reverse()
  await versionsModel.collection.insertMany(
    missingVersion ? storedVersions.slice(1) : storedVersions
  )
  await invoicesModel.collection.insertOne({
    agreementNumber,
    invoiceNumber: `${agreementNumber}-V001Q2`,
    correlationId: `${agreementNumber}-correlation`,
    claimId: 'R00000001'
  })

  return { grantId, versionIds }
}

const clearCollections = () =>
  Promise.all([
    agreementsModel.deleteMany({}),
    grantModel.deleteMany({}),
    versionsModel.deleteMany({}),
    invoicesModel.deleteMany({})
  ])

describe('GET /internal/migrations/agreements', () => {
  let server
  let previousTokenHash

  beforeAll(async () => {
    previousTokenHash = config.get('migrationSourceTokenHash')
    config.set(
      'migrationSourceTokenHash',
      createHash('sha256').update(token).digest('hex')
    )
    server = await createServer({ disableSQS: true })
    await server.initialize()
  })

  afterEach(clearCollections)

  afterAll(async () => {
    config.set('migrationSourceTokenHash', previousTokenHash)
    await server.stop({ timeout: 0 })
  })

  it('returns every agreement for the code with versions in grant order', async () => {
    const second = await insertAgreement({
      agreementNumber: 'FPTT000000002',
      versionCount: 2
    })
    await insertAgreement({ agreementNumber: 'FPTT000000001' })
    await insertAgreement({
      agreementNumber: 'WMP000000001',
      grantCode: 'woodland'
    })

    const response = await get(server)
    const body = JSON.parse(response.payload)

    expect(response.statusCode).toBe(200)
    expect(body.code).toBe(code)
    expect(
      body.agreements.map(({ agreement }) => agreement.agreementNumber)
    ).toEqual(['FPTT000000001', 'FPTT000000002'])

    const [, { agreement, grant, versions, invoices }] = body.agreements
    expect(agreement.clientRef).toBe('FPTT000000002-ref')
    expect(grant).toMatchObject({ code, claimId: 'R00000001' })
    expect(versions.map(({ _id }) => _id)).toEqual(
      second.versionIds.map(String)
    )
    expect(versions.map(({ status }) => status)).toEqual([
      'offered',
      'accepted'
    ])
    expect(versions[0].application.parcel[0].area.quantity).toBe(4.7575)
    expect(invoices).toEqual([
      expect.objectContaining({
        invoiceNumber: 'FPTT000000002-V001Q2',
        claimId: 'R00000001'
      })
    ])
  })

  it('returns no agreements for an unknown code', async () => {
    const response = await get(server, 'code=unknown')

    expect(response.statusCode).toBe(200)
    expect(response.result).toEqual({ code: 'unknown', agreements: [] })
  })

  it('rejects incomplete version history', async () => {
    await insertAgreement({
      agreementNumber: 'FPTT000000003',
      versionCount: 2,
      missingVersion: true
    })

    const response = await get(server)

    expect(response.statusCode).toBe(409)
    expect(JSON.parse(response.payload).errorMessage).toBe(
      'FPTT000000003: version history incomplete'
    )
  })

  it('rejects a grant with no version history', async () => {
    await insertAgreement({ agreementNumber: 'FPTT000000005' })
    await grantModel.collection.updateOne(
      { agreementNumber: 'FPTT000000005' },
      { $set: { versions: [] } }
    )

    const response = await get(server)

    expect(response.statusCode).toBe(409)
    expect(JSON.parse(response.payload).errorMessage).toBe(
      'FPTT000000005: version history incomplete'
    )
  })

  it('rejects a listed version that belongs to another grant', async () => {
    await insertAgreement({ agreementNumber: 'FPTT000000006' })
    const other = await insertAgreement({
      agreementNumber: 'WMP000000002',
      grantCode: 'woodland'
    })
    await grantModel.collection.updateOne(
      { agreementNumber: 'FPTT000000006' },
      { $set: { versions: other.versionIds } }
    )

    const response = await get(server)

    expect(response.statusCode).toBe(409)
    expect(JSON.parse(response.payload).errorMessage).toBe(
      'FPTT000000006: version history incomplete'
    )
  })

  it('rejects a grant without its agreement', async () => {
    await insertAgreement({ agreementNumber: 'FPTT000000004' })
    await agreementsModel.deleteMany({ agreementNumber: 'FPTT000000004' })

    const response = await get(server)

    expect(response.statusCode).toBe(409)
    expect(JSON.parse(response.payload).errorMessage).toBe(
      'FPTT000000004: agreement not found'
    )
  })

  it('requires the migration token', async () => {
    const response = await get(server, `code=${code}`, {
      authorization: 'Bearer wrong'
    })

    expect(response.statusCode).toBe(401)
  })

  it('requires a code', async () => {
    const response = await get(server, '')

    expect(response.statusCode).toBe(400)
  })
})

describe('migration source registration', () => {
  it('is not registered without a token hash', async () => {
    const server = await createServer({ disableSQS: true })
    await server.initialize()

    const response = await get(server)

    expect(response.statusCode).toBe(404)
    await server.stop({ timeout: 0 })
  })
})
