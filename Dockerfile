ARG PARENT_VERSION=3.2.12-node26.14.0
ARG PORT=3000
ARG PORT_DEBUG=9229

FROM defradigital/node-development:${PARENT_VERSION} AS development
ARG PARENT_VERSION
LABEL uk.gov.defra.ffc.parent-image=defradigital/node-development:${PARENT_VERSION}

ARG PORT
ARG PORT_DEBUG
ENV PORT=${PORT}
EXPOSE ${PORT} ${PORT_DEBUG}

COPY --chown=node:node package*.json ./
COPY --chown=node:node .npmrc ./
RUN npm ci
COPY --chown=node:node ./src ./src
COPY --chown=node:node ./scripts ./scripts
COPY --chown=node:node ./migrations ./migrations
COPY --chown=node:node ./migrate-mongo-config.js ./migrate-mongo-config.js

CMD [ "npm", "run", "docker:dev" ]

FROM defradigital/node:${PARENT_VERSION} AS production
ARG PARENT_VERSION
LABEL uk.gov.defra.ffc.parent-image=defradigital/node:${PARENT_VERSION}

# Add curl to template.
# CDP PLATFORM HEALTHCHECK REQUIREMENT
USER root
RUN apk update && \
    apk add curl
USER node

ARG JWT_ENABLED=true
ENV JWT_ENABLED=${JWT_ENABLED}

COPY --from=development /home/node/package*.json ./
COPY --from=development /home/node/.npmrc ./
COPY --from=development /home/node/src ./src/
COPY --from=development /home/node/migrations ./migrations/
COPY --from=development /home/node/migrate-mongo-config.js ./
COPY --from=development /home/node/scripts/run.sh ./scripts/run.sh

RUN npm ci --omit=dev && \
    chmod +x ./scripts/run.sh

ARG PORT
ENV PORT=${PORT}
EXPOSE ${PORT}

CMD [ "./scripts/run.sh" ]
