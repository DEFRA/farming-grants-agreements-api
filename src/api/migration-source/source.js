import Boom from '@hapi/boom'

import agreementsModel from '#~/api/common/models/agreements.js'
import grantModel from '#~/api/common/models/grant.js'
import invoicesModel from '#~/api/common/models/invoices.js'
import versionsModel from '#~/api/common/models/versions.js'

const inGrantOrder = (grant, versions) => {
  const byId = new Map(
    versions.map((version) => [String(version._id), version])
  )
  const ordered = (grant.versions ?? []).map((id) => byId.get(String(id)))

  if (ordered.length === 0 || ordered.some((version) => !version)) {
    throw Boom.conflict(`${grant.agreementNumber}: version history incomplete`)
  }

  return ordered
}

const findAgreementSource = async (grant) => {
  const [agreement, versions, invoices] = await Promise.all([
    agreementsModel.collection.findOne({
      agreementNumber: grant.agreementNumber
    }),
    versionsModel.collection
      .find({ _id: { $in: grant.versions ?? [] }, grant: grant._id })
      .toArray(),
    invoicesModel.collection
      .find({ agreementNumber: grant.agreementNumber })
      .sort({ createdAt: 1, _id: 1 })
      .toArray()
  ])

  if (!agreement) {
    throw Boom.conflict(`${grant.agreementNumber}: agreement not found`)
  }

  return {
    agreement,
    grant,
    versions: inGrantOrder(grant, versions),
    invoices
  }
}

/**
 * Every legacy record GAS needs to import the Agreements for one grant code.
 * Versions are in the order the grant recorded them, oldest first.
 */
export const findMigrationSource = async (code) => {
  const grants = await grantModel.collection
    .find({ code })
    .sort({ agreementNumber: 1 })
    .toArray()

  return {
    code,
    agreements: await Promise.all(grants.map(findAgreementSource))
  }
}
