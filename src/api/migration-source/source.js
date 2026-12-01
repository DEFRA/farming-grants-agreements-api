import Boom from '@hapi/boom'
import { BSON } from 'mongodb'

import agreementsModel from '#~/api/common/models/agreements.js'
import countersModel from '#~/api/common/models/counters.js'
import grantModel from '#~/api/common/models/grant.js'
import invoicesModel from '#~/api/common/models/invoices.js'
import versionsModel from '#~/api/common/models/versions.js'

const CLAIM_ID_COUNTER = 'claimIds'

const bsonReadOptions = { promoteValues: false }
const sourceDocumentOptions = {
  ...bsonReadOptions,
  projection: { __v: 0 }
}

const readClaimIdCounter = async () => {
  const counter = await countersModel.collection.findOne({
    _id: CLAIM_ID_COUNTER
  })

  if (!counter) {
    throw Boom.notFound('Claim ID counter not found')
  }

  const { seq } = counter
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
    throw Boom.conflict('Claim ID counter is malformed')
  }

  return { counter: CLAIM_ID_COUNTER, seq }
}

const requireLinkedAgreement = (grant, agreements) => {
  if (agreements.length !== 1) {
    throw Boom.conflict('Grant agreement linkage is inconsistent')
  }

  const [agreement] = agreements
  if (
    agreement.linkedGrantIds.length !== 1 ||
    agreement.agreementNumber !== grant.agreementNumber ||
    String(agreement.linkedGrantIds[0]) !== String(grant._id)
  ) {
    throw Boom.conflict('Grant agreement linkage is inconsistent')
  }

  return agreement.agreementNumber
}

const buildCaseInsensitiveCodeFilter = (code) => ({
  $expr: {
    $and: [
      { $eq: [{ $type: '$code' }, 'string'] },
      {
        $eq: [{ $toLower: { $trim: { input: '$code' } } }, code.toLowerCase()]
      }
    ]
  }
})

const findGrantIdsFromVersions = async (code) => {
  const versions = await versionsModel.collection
    .find(buildCaseInsensitiveCodeFilter(code), {
      ...bsonReadOptions,
      projection: { grant: 1, code: 1 }
    })
    .toArray()

  if (versions.some((v) => v.code !== code)) {
    throw Boom.conflict(
      'Version code has an unexpected case or whitespace variant'
    )
  }

  if (versions.some((v) => !v.grant)) {
    throw Boom.conflict('Version is missing linked grant')
  }

  return Array.from(
    new Map(versions.map((v) => [String(v.grant), v.grant])).values()
  )
}

const findGrantsWithRelatedAgreements = (grantFilter) =>
  grantModel.collection
    .aggregate(
      [
        { $match: grantFilter },
        { $project: { agreementNumber: 1, code: 1 } },
        {
          $lookup: {
            from: 'agreements',
            let: {
              grantId: '$_id',
              grantAgreementNumber: '$agreementNumber'
            },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $or: [
                      {
                        $eq: ['$agreementNumber', '$$grantAgreementNumber']
                      },
                      {
                        $in: ['$$grantId', { $ifNull: ['$grants', []] }]
                      }
                    ]
                  }
                }
              },
              {
                $project: {
                  agreementNumber: 1,
                  linkedGrantIds: { $ifNull: ['$grants', []] }
                }
              },
              { $limit: 2 }
            ],
            as: 'relatedAgreements'
          }
        },
        {
          $project: {
            agreementNumber: 1,
            code: 1,
            relatedAgreements: 1
          }
        }
      ],
      bsonReadOptions
    )
    .toArray()

const findAgreementNumbersByGrantCode = async (code) => {
  const versionGrantIds = await findGrantIdsFromVersions(code)
  const codeFilter = buildCaseInsensitiveCodeFilter(code)
  const grantFilter =
    versionGrantIds.length > 0
      ? { $or: [codeFilter, { _id: { $in: versionGrantIds } }] }
      : codeFilter

  const grants = await findGrantsWithRelatedAgreements(grantFilter)

  const loadedGrantIds = new Set(grants.map((grant) => String(grant._id)))
  if (versionGrantIds.some((id) => !loadedGrantIds.has(String(id)))) {
    throw Boom.conflict('Version references a missing grant')
  }

  if (grants.some((grant) => grant.code !== code)) {
    throw Boom.conflict('Grant code disagrees with linked version code')
  }

  const agreementNumbers = grants.map((grant) =>
    requireLinkedAgreement(grant, grant.relatedAgreements)
  )

  return agreementNumbers.sort((left, right) => left.localeCompare(right))
}

const findAgreement = async (agreementNumber) => {
  const agreement = await agreementsModel.collection.findOne(
    { agreementNumber },
    sourceDocumentOptions
  )

  if (!agreement) {
    throw Boom.notFound('Agreement not found')
  }

  return agreement
}

const findRelatedGrants = (agreementNumber, linkedGrantIds) =>
  grantModel.collection
    .aggregate(
      [
        {
          $match: {
            $or: [{ _id: { $in: linkedGrantIds } }, { agreementNumber }]
          }
        },
        { $sort: { createdAt: -1, _id: -1 } },
        { $limit: 2 },
        {
          $lookup: {
            from: 'versions',
            let: { grantId: '$_id' },
            pipeline: [
              { $match: { $expr: { $eq: ['$grant', '$$grantId'] } } },
              { $group: { _id: null, ids: { $addToSet: '$_id' } } }
            ],
            as: 'storedVersionHistory'
          }
        },
        {
          $set: {
            totalVersions: { $size: { $ifNull: ['$versions', []] } },
            uniqueVersionCount: {
              $size: { $setUnion: [{ $ifNull: ['$versions', []] }, []] }
            },
            historyIsComplete: {
              $setEquals: [
                { $ifNull: ['$versions', []] },
                {
                  $ifNull: [
                    { $arrayElemAt: ['$storedVersionHistory.ids', 0] },
                    []
                  ]
                }
              ]
            },
            versions: { $ifNull: ['$versions', []] }
          }
        },
        { $unset: ['__v', 'storedVersionHistory'] }
      ],
      bsonReadOptions
    )
    .toArray()

const requireLinkedGrant = (grants, linkedGrantIds, agreementNumber) => {
  if (grants.length === 0) {
    throw Boom.notFound('Grant not found for agreement')
  }

  if (grants.length > 1) {
    throw Boom.conflict('Agreement has multiple related grants')
  }

  const [grant] = grants
  if (
    linkedGrantIds.length !== 1 ||
    grant.agreementNumber !== agreementNumber ||
    String(linkedGrantIds[0]) !== String(grant._id)
  ) {
    throw Boom.conflict('Agreement grant linkage is inconsistent')
  }

  return grant
}

const requireConsistentVersionHistory = (grant) => {
  const totalVersions = Number(grant.totalVersions)
  if (
    Number(grant.uniqueVersionCount) !== totalVersions ||
    !grant.historyIsComplete
  ) {
    throw Boom.conflict('Agreement version history is inconsistent')
  }
}

const findOrderedVersions = async (versionIds, grantId, expectedCode) => {
  const versions = await versionsModel.collection
    .find({ _id: { $in: versionIds }, grant: grantId }, sourceDocumentOptions)
    .toArray()
  const byId = new Map(
    versions.map((version) => [String(version._id), version])
  )
  const orderedVersions = versionIds.map((id) => byId.get(String(id)))

  if (orderedVersions.some((version) => !version)) {
    throw Boom.conflict('Agreement version history is incomplete')
  }

  if (orderedVersions.some((version) => version.code !== expectedCode)) {
    throw Boom.conflict('Agreement contains versions from another grant code')
  }

  return orderedVersions
}

const findInvoices = (agreementNumber) =>
  invoicesModel.collection
    .find({ agreementNumber }, sourceDocumentOptions)
    .sort({ createdAt: 1, _id: 1 })
    .toArray()

const loadAgreementExportRecord = async (agreementNumber, code) => {
  const agreement = await findAgreement(agreementNumber)
  const linkedGrantIds = agreement.grants ?? []
  const grants = await findRelatedGrants(agreementNumber, linkedGrantIds)
  const grant = requireLinkedGrant(grants, linkedGrantIds, agreementNumber)
  requireConsistentVersionHistory(grant)

  const [versions, invoices] = await Promise.all([
    findOrderedVersions(grant.versions, grant._id, code),
    findInvoices(agreementNumber)
  ])

  delete agreement.grants
  delete grant.totalVersions
  delete grant.uniqueVersionCount
  delete grant.historyIsComplete
  delete grant.versions

  return { agreement, grant, versions, invoices }
}

export const exportLegacyAgreementsByGrantCode = async (code) => {
  const [claimIdCounter, agreementNumbers] = await Promise.all([
    readClaimIdCounter(),
    findAgreementNumbersByGrantCode(code)
  ])

  const agreements = await Promise.all(
    agreementNumbers.map((agreementNumber) =>
      loadAgreementExportRecord(agreementNumber, code)
    )
  )

  return BSON.EJSON.serialize(
    { code, claimIdCounter, agreements },
    { relaxed: false }
  )
}
