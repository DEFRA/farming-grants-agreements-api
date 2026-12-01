import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { config } from '#~/config/index.js'
import { migrationTokenScheme } from './migration-token-scheme.js'

const token = 'test-migration-token'
const tokenHash = createHash('sha256').update(token).digest('hex')

describe('migrationTokenScheme', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('authenticates a valid Bearer token matching the configured SHA-256 hash', () => {
    vi.spyOn(config, 'get').mockReturnValue(tokenHash)
    const h = { authenticated: vi.fn((result) => result) }

    const result = migrationTokenScheme().authenticate(
      { headers: { authorization: `Bearer ${token}` } },
      h
    )

    expect(result).toEqual({ credentials: { service: 'gas' } })
  })

  it('rejects missing, malformed, or wrong tokens with 401', () => {
    vi.spyOn(config, 'get').mockReturnValue(tokenHash)
    const h = { authenticated: vi.fn() }
    const scheme = migrationTokenScheme()

    for (const headers of [
      {},
      { authorization: 'Basic abc' },
      { authorization: 'Bearer   ' },
      { authorization: 'Bearer wrong-token' }
    ]) {
      expect(() => scheme.authenticate({ headers }, h)).toThrow(
        'Invalid migration token'
      )
    }
  })
})
