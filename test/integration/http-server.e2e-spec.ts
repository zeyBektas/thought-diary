import { Module, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import request from 'supertest';
import {
  assertIntegrationServerAddress,
  INTEGRATION_HOST,
  listenOnIntegrationHost,
} from './http-server';

@Module({})
class EmptyModule {}

describe('integration HTTP host', () => {
  let app: INestApplication;
  let server: Server;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [EmptyModule],
    }).compile();
    app = module.createNestApplication({ logger: false });
    server = await listenOnIntegrationHost(app);
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  it('binds the exact loopback host supertest targets on an ephemeral port', async () => {
    const port = assertIntegrationServerAddress(server);
    const probe = request(server).get('/integration-host-probe');
    // supertest always addresses 127.0.0.1; it must match the bound host.
    expect(probe.url).toBe(
      `http://${INTEGRATION_HOST}:${port}/integration-host-probe`,
    );
    // The response comes from this Nest app (its router), not another process.
    const response = await probe.expect(404);
    expect(response.body).toMatchObject({
      statusCode: 404,
      message: 'Cannot GET /integration-host-probe',
    });
    // supertest reused the listener instead of rebinding or closing it.
    expect(assertIntegrationServerAddress(server)).toBe(port);
  });

  it('rejects servers that are not listening on the integration host', async () => {
    const idle = createServer();
    expect(() => assertIntegrationServerAddress(idle)).toThrow();
    // A wildcard bind is exactly the divergence this guard exists to catch.
    await new Promise<void>((done) => idle.listen(0, '0.0.0.0', done));
    try {
      expect(() => assertIntegrationServerAddress(idle)).toThrow();
    } finally {
      await new Promise((done) => idle.close(done));
    }
  });

  it('is used by every integration spec that sends HTTP requests', () => {
    const directory = __dirname;
    const offenders = readdirSync(directory)
      .filter((file) => file.endsWith('.e2e-spec.ts'))
      .filter((file) => file !== 'http-server.e2e-spec.ts')
      .filter((file) => {
        const source = readFileSync(join(directory, file), 'utf8');
        return (
          source.includes("from 'supertest'") &&
          (!source.includes('listenOnIntegrationHost(app)') ||
            source.includes('app.init()'))
        );
      });
    expect(offenders).toEqual([]);
  });
});
