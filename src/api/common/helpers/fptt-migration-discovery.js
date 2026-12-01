import mongoose from 'mongoose'
import { config } from '#~/config/index.js'

const FPTT_CODE = 'frps-private-beta'
const FPTT_SCHEME = 'SFI'
const MAX_CONCURRENCY = 4

export const ensureMongoConnection = async () => {
  if (mongoose.connection.readyState !== mongoose.ConnectionStates.connected) {
    await mongoose.connect(config.get('mongoUri'), {
      dbName: config.get('mongoDatabase')
    })
  }
}

export const runWithConcurrency = async (items, worker) => {
  const results = Array.from({ length: items.length })
  let nextIndex = 0

  const runNext = () => {
    if (nextIndex >= items.length) {
      return Promise.resolve()
    }
    const current = nextIndex
    nextIndex += 1
    return Promise.resolve(worker(items[current], current)).then((value) => {
      results[current] = value
      return runNext()
    })
  }

  const workerCount = Math.min(MAX_CONCURRENCY, items.length)
  await Promise.all(Array.from({ length: workerCount }, () => runNext()))
  return results
}

export const orderIndexedVersionsByGrantRefs = (
  grantDetails,
  storedVersions
) => {
  const byId = new Map(storedVersions.map((v) => [String(v._id), v]))
  const ordered = []
  const seen = new Set()
  let slotIndex = 0

  grantDetails.forEach((grant) => {
    const refs = Array.isArray(grant.versions) ? grant.versions : []
    refs.forEach((rawId) => {
      const id = String(rawId)
      if (!seen.has(id) && byId.has(id)) {
        seen.add(id)
        ordered.push({ version: byId.get(id), versionIndex: slotIndex })
      }
      slotIndex += 1
    })
  })

  const sortedStored = [...storedVersions].sort((a, b) =>
    String(a._id).localeCompare(String(b._id))
  )
  sortedStored.forEach((v) => {
    const id = String(v._id)
    if (!seen.has(id)) {
      seen.add(id)
      ordered.push({ version: v, versionIndex: slotIndex })
      slotIndex += 1
    }
  })

  return ordered
}

export const orderVersionsByGrantRefs = (grantDetails, storedVersions) =>
  orderIndexedVersionsByGrantRefs(grantDetails, storedVersions).map(
    ({ version }) => version
  )

async function loadExtraGrantsAndAgreements({
  fpttGrants,
  fpttVersions,
  fpttPrefixAgreements
}) {
  const knownGrantIds = new Set(fpttGrants.map((g) => String(g._id)))
  const candidateGrantIds = [
    ...fpttVersions.map((v) => v.grant),
    ...fpttPrefixAgreements.flatMap((a) => a.grants ?? [])
  ].filter((id) => id && !knownGrantIds.has(String(id)))

  const extraGrants =
    candidateGrantIds.length > 0
      ? await mongoose.connection
          .collection('grants')
          .find({ _id: { $in: candidateGrantIds } })
          .toArray()
      : []

  const allGrantsById = new Map(
    [...fpttGrants, ...extraGrants].map((g) => [String(g._id), g])
  )

  const knownAgreementNumbers = new Set(
    fpttPrefixAgreements.map((a) => a.agreementNumber)
  )
  const missingAgreementNumbers = Array.from(
    new Set(
      Array.from(allGrantsById.values())
        .map((g) => g.agreementNumber)
        .filter((num) => num && !knownAgreementNumbers.has(num))
    )
  )

  const extraAgreements =
    missingAgreementNumbers.length > 0
      ? await mongoose.connection
          .collection('agreements')
          .find({ agreementNumber: { $in: missingAgreementNumbers } })
          .toArray()
      : []

  const extraAgreementGrantIds = extraAgreements
    .flatMap((a) => a.grants ?? [])
    .filter((id) => id && !allGrantsById.has(String(id)))

  if (extraAgreementGrantIds.length > 0) {
    const linkedGrants = await mongoose.connection
      .collection('grants')
      .find({ _id: { $in: extraAgreementGrantIds } })
      .toArray()
    linkedGrants.forEach((g) => allGrantsById.set(String(g._id), g))
  }

  return { allGrantsById, extraAgreements }
}

export async function discoverFpttAgreementRecords() {
  const [fpttPrefixAgreements, fpttGrants, fpttVersions] = await Promise.all([
    mongoose.connection
      .collection('agreements')
      .find({ agreementNumber: { $regex: /^FPTT/ } })
      .sort({ agreementNumber: 1, _id: 1 })
      .toArray(),
    mongoose.connection
      .collection('grants')
      .find({
        $or: [{ code: FPTT_CODE }, { agreementNumber: { $regex: /^FPTT/ } }]
      })
      .toArray(),
    mongoose.connection
      .collection('versions')
      .find(
        { $or: [{ code: FPTT_CODE }, { scheme: FPTT_SCHEME }] },
        { projection: { grant: 1 } }
      )
      .toArray()
  ])

  const { allGrantsById, extraAgreements } = await loadExtraGrantsAndAgreements(
    { fpttGrants, fpttVersions, fpttPrefixAgreements }
  )

  const allAgreements = [...fpttPrefixAgreements, ...extraAgreements].sort(
    (a, b) =>
      String(a.agreementNumber ?? '').localeCompare(
        String(b.agreementNumber ?? '')
      )
  )
  const agreementsByNumber = new Map(
    allAgreements.map((a) => [a.agreementNumber, a])
  )

  return {
    allAgreements,
    allGrantsById,
    orphanGrants: Array.from(allGrantsById.values()).filter(
      (g) => !g.agreementNumber || !agreementsByNumber.has(g.agreementNumber)
    ),
    orphanVersions: fpttVersions.filter(
      (v) => !v.grant || !allGrantsById.has(String(v.grant))
    )
  }
}

function findLinkageIssue(linkedById, linkedByNumber) {
  if (linkedByNumber && !linkedById) {
    return {
      path: 'agreement.grants',
      reason: 'GRANT_NOT_LINKED_ON_AGREEMENT'
    }
  }
  if (linkedById && !linkedByNumber) {
    return {
      path: 'grant.agreementNumber',
      reason: 'GRANT_AGREEMENT_NUMBER_MISMATCH'
    }
  }
  return null
}

export function collectAgreementGrants(agreement, allGrantsById) {
  const linkedGrantIds = new Set((agreement.grants ?? []).map(String))
  const grantDetails = []
  const linkageIssues = Array.from(linkedGrantIds)
    .filter((linkedId) => !allGrantsById.has(linkedId))
    .map(() => ({
      path: 'agreement.grants',
      reason: 'DANGLING_GRANT_REF'
    }))

  for (const grant of allGrantsById.values()) {
    const linkedById = linkedGrantIds.has(String(grant._id))
    const linkedByNumber = grant.agreementNumber === agreement.agreementNumber
    if (linkedById || linkedByNumber) {
      grantDetails.push(grant)
      const issue = findLinkageIssue(linkedById, linkedByNumber)
      if (issue) {
        linkageIssues.push(issue)
      }
    }
  }

  grantDetails.sort((a, b) => String(a._id).localeCompare(String(b._id)))

  return { grantDetails, linkageIssues }
}
