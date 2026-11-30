import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';

// supertest builds every URL as http://127.0.0.1:<port>. When the server is not
// already listening, supertest calls listen(0) with no host, which binds the
// dual-stack wildcard [::]. On macOS another process can hold 127.0.0.1 on that
// same port, so a request can reach an unrelated local service (observed: 404s
// and a foreign 401). Listening on the exact host supertest targets, once per
// app, keeps the bound address and the client destination identical.
export const INTEGRATION_HOST = '127.0.0.1';

export function assertIntegrationServerAddress(server: Server) {
  const address = server.address();
  if (
    address === null ||
    typeof address === 'string' ||
    address.address !== INTEGRATION_HOST ||
    address.family !== 'IPv4' ||
    !Number.isInteger(address.port) ||
    address.port <= 0
  )
    throw new Error(
      `Integration server must listen on ${INTEGRATION_HOST} with an ephemeral port.`,
    );
  return address.port;
}

// Initializes the app and listens on an OS-assigned port on the loopback host.
// app.close() stops the listener; supertest reuses it instead of opening its own.
export async function listenOnIntegrationHost(app: INestApplication) {
  await app.listen(0, INTEGRATION_HOST);
  const server = app.getHttpServer() as Server;
  assertIntegrationServerAddress(server);
  return server;
}
