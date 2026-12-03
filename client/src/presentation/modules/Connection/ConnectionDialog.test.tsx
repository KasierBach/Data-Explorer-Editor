import { describe, it, expect, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConnectionService } from '@/core/services/ConnectionService';
import { ConnectionDialog } from './ConnectionDialog';
import { useAppStore } from '@/core/services/store';

// The dialog reads open state and connection list from the app store.
vi.mock('@/core/services/store', async () => {
    const actual = await vi.importActual<typeof import('@/core/services/store')>(
        '@/core/services/store',
    );
    return { ...actual, useAppStore: vi.fn() };
});

const mockedUseAppStore = vi.mocked(useAppStore);

function setupStore(overrides: Record<string, unknown> = {}) {
    const state = {
        isConnectionDialogOpen: true,
        closeConnectionDialog: vi.fn(),
        addConnection: vi.fn(),
        connections: [],
        user: { id: 'u1', name: 'Test', email: 't@t.dev', role: 'USER' },
        lang: 'en',
        ...overrides,
    };
    // The component may call useAppStore with a selector or without one.
    mockedUseAppStore.mockImplementation(((selector?: (s: unknown) => unknown) =>
        selector ? selector(state) : state) as never);
    return state;
}

describe('ConnectionDialog render', () => {
    it('renders the engine picker with all nine engines without crashing', () => {
        setupStore();
        render(<ConnectionDialog />);

        const labels = [
            'PostgreSQL',
            'CockroachDB',
            'MySQL',
            'MariaDB',
            'SQL Server',
            'ClickHouse',
            'SQLite',
            'MongoDB',
            'Atlas (SRV)',
        ];
        for (const label of labels) {
            expect(screen.getByTitle(label)).toBeDefined();
        }
    });

    it.each([
        ['en', 'Workspace unavailable', 'Server SQLite File Path', /Test closes that handle/, 'Save Connection'],
        ['vi', 'Chưa có workspace', 'Đường dẫn SQLite trên server', /Test đóng database/, 'Lưu kết nối'],
    ])('explains the SQLite file and workspace limits before saving in %s', async (lang, badge, pathLabel, lifetime, save) => {
        setupStore({ lang });
        render(<ConnectionDialog />);

        const sqlite = screen.getByTitle('SQLite');
        expect(sqlite).toHaveTextContent(badge);
        await userEvent.click(sqlite);

        expect(screen.getByLabelText(pathLabel)).toHaveAccessibleDescription(lifetime);
        expect(screen.getByRole('button', { name: save })).toBeEnabled();
    });
});

it('shows the Redis workspace limit before choosing the engine or saving its connection', async () => {
    setupStore();
    render(<ConnectionDialog />);

    const redis = screen.getByTitle('Redis');
    expect(redis).toHaveTextContent('Workspace unavailable');
    await userEvent.click(redis);
    expect(screen.getByRole('status')).toHaveTextContent(/Redis 7\+.*ACL access.*EVAL_RO/i);
    expect(screen.getByRole('button', { name: 'Test Connection' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Save Connection' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Save & Connect' })).not.toBeInTheDocument();
});

describe('connection URI transport', () => {
    it.each([
        ['clickhouses://user@db.example.com/analytics', { type: 'clickhouse', port: 8443, tls: true }],
        ['postgresql://user@localhost/dev?sslmode=verify-full', { type: 'postgres', port: 5432, tls: true }],
        ['mariadb://user@db.example.com/analytics?tls=true', { type: 'mariadb', port: 3306, tls: true }],
        ['rediss://user@db.example.com/2', { type: 'redis', port: 6379, tls: true, database: '2' }],
    ])('keeps the transport of %s in Test Connection', async (uri, settings) => {
        setupStore();
        const testConnection = vi.spyOn(ConnectionService, 'testConnection')
            .mockResolvedValue({ status: 'healthy', latencyMs: 1, error: null });
        try {
            render(<ConnectionDialog />);
            await userEvent.click(screen.getByRole('tab', { name: 'Connection String (URI)' }));
            fireEvent.change(screen.getByLabelText('Paste URI / Connection String'), { target: { value: uri } });
            await userEvent.click(screen.getByRole('button', { name: 'Parse & Fill Form' }));
            await userEvent.click(screen.getByRole('button', { name: 'Test Connection' }));

            await waitFor(() => expect(testConnection).toHaveBeenCalledWith(expect.objectContaining(settings)));
        } finally {
            cleanup();
            testConnection.mockRestore();
        }
    });
});

it('refuses an unsupported connection URI without sending previous form values to Test', async () => {
    setupStore();
    const testConnection = vi.spyOn(ConnectionService, 'testConnection')
        .mockResolvedValue({ status: 'healthy', latencyMs: 1, error: null });
    try {
        render(<ConnectionDialog />);
        await userEvent.click(screen.getByRole('tab', { name: 'Connection String (URI)' }));
        fireEvent.change(screen.getByLabelText('Paste URI / Connection String'), {
            target: { value: 'postgresql://fixture@db.example.com/analytics?sslmode=disable' },
        });
        await userEvent.click(screen.getByRole('button', { name: 'Parse & Fill Form' }));
        await userEvent.click(screen.getByRole('button', { name: 'Test Connection' }));

        expect(screen.getByText(/single-host URI with supported TLS options/)).toBeVisible();
        expect(testConnection).not.toHaveBeenCalled();
    } finally {
        cleanup();
        testConnection.mockRestore();
    }
});

it('tests and saves an edited connection using its stored SSH key metadata', async () => {
    const saved = {
        id: 'stored-ssh', name: 'Fixture', type: 'postgres', host: 'localhost', port: 5432,
        database: 'fixture', sshHost: 'relay.example.com', sshUsername: 'fixture', hasSshPrivateKey: true,
    } as const;
    const storeUpdate = vi.fn();
    setupStore({ editingConnectionId: saved.id, connections: [saved], updateConnection: storeUpdate });
    const testConnection = vi.spyOn(ConnectionService, 'testConnection')
        .mockResolvedValue({ status: 'healthy', latencyMs: 1, error: null });
    const updateConnection = vi.spyOn(ConnectionService, 'updateConnection').mockResolvedValue(saved);
    try {
        render(<ConnectionDialog />);
        expect(screen.getByLabelText(/Private Key Content/)).toHaveValue('');
        await userEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
        await waitFor(() => expect(testConnection).toHaveBeenCalledWith(expect.objectContaining({
            sshHost: saved.sshHost, sshUsername: saved.sshUsername, sshPrivateKey: undefined,
        }), saved.id));
        await userEvent.click(screen.getByRole('button', { name: /save changes/i }));
        await waitFor(() => expect(updateConnection).toHaveBeenCalledWith(saved.id, expect.objectContaining({
            sshPrivateKey: undefined, sshHost: saved.sshHost,
        })));
        expect(storeUpdate).toHaveBeenCalledWith(saved.id, expect.objectContaining({
            hasSshPrivateKey: true, sshPrivateKey: undefined,
        }));
    } finally {
        cleanup();
        testConnection.mockRestore();
        updateConnection.mockRestore();
    }
});
