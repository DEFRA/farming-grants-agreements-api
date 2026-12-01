import Joi from 'joi'

import { exportLegacyAgreementsByGrantCode } from './source.js'

const auth = 'migration-token'

export const migrationSource = {
  plugin: {
    name: 'migration-source',
    register(server) {
      server.route([
        {
          method: 'GET',
          path: '/internal/migrations/agreements',
          options: {
            auth,
            validate: {
              query: Joi.object({
                code: Joi.string().trim().min(1).required()
              })
            }
          },
          handler: (request) =>
            exportLegacyAgreementsByGrantCode(request.query.code)
        }
      ])
    }
  }
}
