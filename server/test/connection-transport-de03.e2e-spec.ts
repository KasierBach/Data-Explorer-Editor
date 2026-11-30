import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { connect, type AddressInfo } from 'node:net';
import { Server, utils, type Connection as SshClient } from 'ssh2';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { closeE2eApp, createE2eApp } from './e2e-app';

describe('DE-03 connection transport (native SSH and PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let ssh: Server;
  let sshPort: number;
  let privateKey: string;
  const clients = new Set<SshClient>();
  const authenticated: string[] = [];
  const tokens: Record<string, string> = {};
  const suffix = randomUUID();
  const roles = ['owner', 'outsider'];
  const emails = roles.map((role) => `transport-${role}-${suffix}@example.com`);
  const sshPassword = 'fixture-only-ssh-password';
  const databasePassword = 'e2e-local-only';
  const host = '127.0.0.1';

  const makeKey = () =>
    generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    }).privateKey;

  const draft = (name: string) => ({
    name,
    type: 'postgres',
    host,
    port: 15432,
    username: 'e2e',
    database: 'data_explorer_e2e',
    tls: false,
    sshHost: host,
    sshPort,
    sshUsername: 'fixture',
  });

  const post = (path: string, data: object, role = 'owner') =>
    request(app.getHttpServer())
      .post(path)
      .set('Authorization', `Bearer ${tokens[role]}`)
      .set('X-Requested-With', 'XMLHttpRequest')
      .send(data);

  beforeAll(async () => {
    app = await createE2eApp();
    prisma = app.get(PrismaService);
    for (const [index, role] of roles.entries()) {
      const user = await prisma.user.create({
        data: {
          email: emails[index],
          role: 'user',
          isEmailVerified: true,
          isOnboarded: true,
          securityAlerts: false,
        },
      });
      tokens[role] = app.get(JwtService).sign({
        sub: user.id,
        email: user.email,
        role: 'user',
        type: 'access',
      });
    }

    privateKey = makeKey();
    const approvedKey = utils.parseKey(privateKey);
    if (approvedKey instanceof Error) throw approvedKey;
    ssh = new Server({ hostKeys: [makeKey()] }, (client) => {
      clients.add(client);
      client.once('close', () => clients.delete(client));
      client.on('authentication', (auth) => {
        if (
          auth.username === 'fixture' &&
          auth.method === 'password' &&
          auth.password === sshPassword
        ) {
          authenticated.push('password');
          return auth.accept();
        }
        if (
          auth.username === 'fixture' &&
          auth.method === 'publickey' &&
          auth.key.data.equals(approvedKey.getPublicSSH())
        ) {
          if (!auth.signature) return auth.accept();
          if (
            auth.blob &&
            approvedKey.verify(auth.blob, auth.signature, auth.hashAlgo) ===
              true
          ) {
            authenticated.push('key');
            return auth.accept();
          }
        }
        auth.reject(['password', 'publickey']);
      });
      client.on('tcpip', (accept, reject, info) => {
        if (info.destIP !== host || info.destPort !== 15432) return reject();
        const channel = accept();
        const database = connect(15432, host);
        channel.on('error', () => database.destroy());
        database.on('error', () => channel.destroy());
        channel.on('close', () => database.destroy());
        database.on('close', () => channel.end());
        channel.pipe(database).pipe(channel);
      });
    });
    await new Promise<void>((resolve, reject) => {
      ssh.once('error', reject);
      ssh.listen(0, host, resolve);
    });
    sshPort = (ssh.address() as AddressInfo).port;
  });

  afterAll(async () => {
    try {
      if (prisma)
        await prisma.user.deleteMany({ where: { email: { in: emails } } });
    } finally {
      try {
        if (app) await closeE2eApp(app);
      } finally {
        for (const client of clients) client.end();
        if (ssh)
          await new Promise<void>((resolve, reject) =>
            ssh.close((error) => (error ? reject(error) : resolve())),
          );
      }
    }
  });

  it.each(['key', 'password'])(
    'preserves saved %s credentials for Edit, Test, and query',
    async (mode) => {
      const settings = draft(`fixture ${mode}`);
      const create = await post('/api/connections', {
        ...settings,
        password: databasePassword,
        ...(mode === 'key'
          ? { sshPrivateKey: privateKey }
          : { sshPassphrase: sshPassword }),
      }).expect(201);
      const saved = create.body.data ?? create.body;
      expect(saved.hasSshPrivateKey).toBe(mode === 'key');
      expect(saved.hasSshPassphrase).toBe(mode === 'password');
      expect(saved).not.toHaveProperty('password');
      expect(saved).not.toHaveProperty('sshPrivateKey');
      expect(saved).not.toHaveProperty('sshPassphrase');
      expect(saved.id).toEqual(expect.any(String));
      const before = await prisma.connection.findUniqueOrThrow({
        where: { id: saved.id },
      });
      const updated = await request(app.getHttpServer())
        .patch(`/api/connections/${saved.id}`)
        .set('Authorization', `Bearer ${tokens.owner}`)
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({ name: `fixture ${mode} renamed` })
        .expect(200);
      expect((updated.body.data ?? updated.body).name).toContain('renamed');
      const after = await prisma.connection.findUniqueOrThrow({
        where: { id: saved.id },
      });
      expect(after.sshPrivateKey).toBe(before.sshPrivateKey);
      expect(after.sshPassphrase).toBe(before.sshPassphrase);
      expect(after.password).toBe(before.password);
      const count = authenticated.length;
      await post(
        `/api/connections/${saved.id}/test`,
        settings,
        'outsider',
      ).expect(404);
      expect(authenticated).toHaveLength(count);
      await post(`/api/connections/${saved.id}/test`, {
        ...settings,
        port: 15433,
      }).expect(400);
      expect(authenticated).toHaveLength(count);
      const tested = await post(
        `/api/connections/${saved.id}/test`,
        settings,
      ).expect(201);
      expect(tested.body.data ?? tested.body).toMatchObject({
        status: 'healthy',
      });
      const query = await post('/api/query', {
        connectionId: saved.id,
        sql: 'SELECT 1 AS answer',
      }).expect(201);
      expect((query.body.data ?? query.body).rows).toEqual([{ answer: 1 }]);
      expect(authenticated.slice(count)).toEqual([mode, mode]);

      const payload = {
        sourceConnectionId: saved.id,
        sourceTable: 'fixture_source',
        sourceSchema: 'public',
        targetConnectionId: saved.id,
        targetTable: 'fixture_target',
        targetSchema: 'public',
      };
      await post('/api/migration/preview', payload).expect(400);
      await post('/api/migration/start', payload).expect(400);
      expect(authenticated.slice(count)).toEqual([mode, mode]);

      await request(app.getHttpServer())
        .patch(`/api/connections/${saved.id}`)
        .set('Authorization', `Bearer ${tokens.owner}`)
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({ sshHost: null, password: databasePassword })
        .expect(200);
      expect(
        await prisma.connection.findUniqueOrThrow({ where: { id: saved.id } }),
      ).toMatchObject({
        sshHost: null,
        sshUsername: null,
        sshPrivateKey: null,
        sshPassphrase: null,
      });
    },
  );
});
