import { BadRequestException } from '@nestjs/common';
import type { SshTunnelConfig } from './ssh-tunnel.service';

interface SshFields {
  sshHost?: string | null;
  sshPort?: number | null;
  sshUsername?: string | null;
  sshPrivateKey?: string | null;
  sshPassphrase?: string | null;
}

const tunneledDatabasePorts: Readonly<Record<string, number | undefined>> = {
  postgres: 5432,
  cockroach: 26257,
  mysql: 3306,
  mariadb: 3306,
  mssql: 1433,
  clickhouse: 8123,
  mongodb: 27017,
  redis: 6379,
};

export function resolveSshFields(input: SshFields, saved?: SshFields) {
  const sshHost =
    input.sshHost === undefined
      ? (saved?.sshHost ?? null)
      : input.sshHost?.trim() || null;
  const sshUsername =
    input.sshUsername === undefined
      ? (saved?.sshUsername ?? null)
      : input.sshUsername?.trim() || null;

  if (!sshHost) {
    if (
      input.sshHost !== null &&
      (input.sshUsername || input.sshPrivateKey || input.sshPassphrase)
    ) {
      throw new BadRequestException(
        'SSH host is required for SSH credentials.',
      );
    }
    return {
      sshHost: null,
      sshPort: 22,
      sshUsername: null,
      sshPrivateKey: null,
      sshPassphrase: null,
    };
  }

  const providedKey = input.sshPrivateKey?.trim();
  const sshPrivateKey =
    input.sshPrivateKey === null
      ? null
      : providedKey || saved?.sshPrivateKey || null;
  const sshPort = input.sshPort ?? saved?.sshPort ?? 22;
  const endpointChanged =
    saved?.sshHost &&
    (sshHost !== saved.sshHost ||
      sshPort !== (saved.sshPort ?? 22) ||
      sshUsername !== saved.sshUsername);
  if (
    endpointChanged &&
    (sshPrivateKey ? !providedKey : !input.sshPassphrase)
  ) {
    throw new BadRequestException(
      'Enter SSH credentials again after changing the SSH endpoint.',
    );
  }
  const modeChanged = Boolean(sshPrivateKey) !== Boolean(saved?.sshPrivateKey);
  const savedPassphrase =
    providedKey || modeChanged ? null : (saved?.sshPassphrase ?? null);
  const sshPassphrase =
    input.sshPassphrase === undefined
      ? savedPassphrase
      : input.sshPassphrase || null;

  if (!sshUsername || (!sshPrivateKey && !sshPassphrase)) {
    throw new BadRequestException(
      'SSH username and a private key or password are required.',
    );
  }

  return {
    sshHost,
    sshPort,
    sshUsername,
    sshPrivateKey,
    sshPassphrase,
  };
}

export function buildSshTunnelConfig(
  connection: SshFields & {
    type: string;
    host?: string | null;
    port?: number | null;
    tls?: boolean;
  },
): SshTunnelConfig {
  const dbHost = connection.host?.trim();
  const defaultPort = tunneledDatabasePorts[connection.type];
  if (!dbHost || !connection.sshHost || !connection.sshUsername) {
    throw new BadRequestException(
      'Database host, SSH host, and SSH username are required for tunneling.',
    );
  }
  if (typeof defaultPort !== 'number' || connection.tls === true) {
    throw new BadRequestException(
      'This database transport is not supported over SSH. Database TLS and SRV require a direct connection.',
    );
  }
  return {
    sshHost: connection.sshHost,
    sshPort: connection.sshPort ?? 22,
    sshUsername: connection.sshUsername,
    sshPrivateKey: connection.sshPrivateKey || undefined,
    sshPassphrase: connection.sshPassphrase || undefined,
    dbHost,
    dbPort: connection.port ?? defaultPort,
  };
}
