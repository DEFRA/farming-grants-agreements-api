import Joi from 'joi'

import { findMigrationSource } from './source.js'

/**
 * Temporary read-only source for importing legacy Agreements into GAS.
 * Registered only while MIGRATION_SOURCE_TOKEN_HASH is set; remove after
 * cutover.
 */
export const migrationSource = {
  plugin: {
    name: 'migration-source',
    register(server) {
      server.route({
        method: 'GET',
        path: '/internal/migrations/agreements',
        options: {
          auth: 'migration-token',
          validate: {
            query: Joi.object({ code: Joi.string().required() })
          }
        },
        handler: (request) => findMigrationSource(request.query.code)
      })
    }
  }
}
