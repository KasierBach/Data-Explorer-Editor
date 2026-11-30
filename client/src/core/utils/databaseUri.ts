import type { ConnectionType } from '@/core/domain/entities';

type UriEngine = Exclude<ConnectionType, 'mock' | 'sqlite'>;

const protocolEngines: Readonly<Record<string, UriEngine | undefined>> = {
    'postgres:': 'postgres', 'postgresql:': 'postgres', 'cockroach:': 'cockroach', 'cockroachdb:': 'cockroach',
    'mysql:': 'mysql', 'mariadb:': 'mariadb', 'mssql:': 'mssql', 'sqlserver:': 'mssql',
    'clickhouse:': 'clickhouse', 'clickhouses:': 'clickhouse',
    'mongodb:': 'mongodb', 'mongodb+srv:': 'mongodb+srv', 'redis:': 'redis', 'rediss:': 'redis',
};

const defaultPorts: Record<UriEngine, string> = {
    postgres: '5432', cockroach: '26257', mysql: '3306', mariadb: '3306',
    mssql: '1433', clickhouse: '8123', mongodb: '27017', 'mongodb+srv': '', redis: '6379',
};

export function isLoopbackDatabaseHost(host: string): boolean {
    return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host.trim().toLowerCase());
}

function applyUriOption(type: UriEngine, local: boolean, key: string, value: string, tls: boolean): boolean {
    if (key === 'sslmode' && (type === 'postgres' || type === 'cockroach')) {
        if (value === 'verify-full' || value === 'require') return true;
        if (value === 'disable' && local) return false;
    }

    if (key === 'tls' && (type === 'mysql' || type === 'mariadb' || type === 'mongodb')) {
        if (value === 'true' || value === 'false') return value === 'true';
    }

    if (type === 'mssql') {
        if (key === 'encrypt' && (value === 'true' || (value === 'false' && local))) return value === 'true';
        if (key === 'trustservercertificate' && value === 'false') return tls;
    }

    if (type === 'mongodb+srv' && ((key === 'retrywrites' && value === 'true') ||
        (key === 'w' && value === 'majority') || (key === 'tls' && value === 'true'))) return tls;

    throw new Error('Unsupported connection URI option');
}

export function parseDatabaseUri(raw: string) {
    const url = new URL(raw.trim());
    const type = protocolEngines[url.protocol];
    if (!type || !url.hostname || url.hostname.includes(',') || url.hash) throw new Error('Unsupported connection URI');

    const host = url.hostname.replace(/^\[(.+)\]$/, '$1');
    const local = isLoopbackDatabaseHost(host);
    if (type === 'mongodb+srv' && url.port) throw new Error('SRV URIs cannot include a port');
    if (url.port && Number(url.port) === 0) throw new Error('Invalid database port');

    let tls = !local || type === 'mongodb+srv' || url.protocol === 'clickhouses:';
    if (type === 'redis') tls = url.protocol === 'rediss:';

    const seen = new Set<string>();
    for (const [name, value] of url.searchParams) {
        const key = name.toLowerCase();
        if (seen.has(key)) throw new Error('Repeated connection URI option');
        seen.add(key);
        tls = applyUriOption(type, local, key, value.toLowerCase(), tls);
    }

    const path = url.pathname.slice(1);
    if (path.includes('/')) throw new Error('Expected a single database path component');
    const database = decodeURIComponent(path);
    if (type === 'redis' && database && !/^\d+$/.test(database)) throw new Error('Invalid Redis database index');

    return {
        type, host,
        port: url.port || (type === 'clickhouse' && tls ? '8443' : defaultPorts[type]),
        username: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        database, tls,
    };
}
