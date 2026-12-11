import { config } from '#~/config/index.js'

import { createServer } from '#~/api/index.js'
import { createLogger } from '#~/api/common/helpers/logging/logger.js'
import { startLegacyPdfVerification } from '#~/api/common/helpers/verify-legacy-pdfs.js'

async function startServer(options = {}) {
  let server

  try {
    server = await createServer(options)
    await server.start()

    server.logger.info(
      `Feature flags: ${JSON.stringify(config.get('featureFlags'), null, 2)}`
    )
    server.logger.info('Server started successfully')
    // Runs in the background on purpose: it catches and logs its own errors
    // eslint-disable-next-line @typescript-eslint/no-floating-promises
    startLegacyPdfVerification(server.logger)
    server.logger.info(
      `Access your backend on http://localhost:${config.get('port')}`
    )
  } catch (error) {
    const logger = createLogger()
    logger.info('Server failed to start :(')
    logger.error(error)
  }

  return server
}

export { startServer }
