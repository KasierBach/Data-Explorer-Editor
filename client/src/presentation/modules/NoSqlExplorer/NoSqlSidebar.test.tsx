import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useDatabaseHierarchy } from '@/presentation/hooks/useDatabase';
import { connectionService } from '@/core/services/ConnectionService';
import { NoSqlSidebar } from './NoSqlSidebar';

const setNosqlDatabase = vi.fn();
const setNosqlCollection = vi.fn();
const fixture = vi.hoisted(() => ({ connectionType: 'mongodb' }));

vi.mock('@/core/services/store', () => ({
  useAppStore: (selector: (state: Record<string, unknown>) => unknown) => selector({
    lang: 'en',
    pageStates: {},
    setPageState: vi.fn(),
    nosqlActiveConnectionId: 'mongo-1',
    nosqlActiveDatabase: null,
    setNosqlDatabase,
    setNosqlCollection,
    connections: [{ id: 'mongo-1', name: 'Saved connection', type: fixture.connectionType }],
  }),
}));

vi.mock('@/presentation/hooks/useDatabase', () => ({
  useDatabaseHierarchy: vi.fn(() => ({ data: [], isLoading: false })),
}));

vi.mock('@/core/services/SearchService', () => ({
  SearchService: {
    search: vi.fn().mockResolvedValue([
      {
        id: 'products',
        name: 'products',
        type: 'collection',
        connectionId: 'mongo-1',
        connectionName: 'Mongo',
        database: 'warehouse',
      },
    ]),
  },
}));

vi.mock('../Explorer/ConnectionSelector', () => ({ ConnectionSelector: () => null }));
vi.mock('../Explorer/SidebarContextMenu', () => ({
  SidebarContextMenu: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/presentation/components/Dialogs/CreateDatabaseDialog', () => ({ CreateDatabaseDialog: () => null }));
vi.mock('@/presentation/components/Dialogs/DeleteDatabaseDialog', () => ({ DeleteDatabaseDialog: () => null }));
vi.mock('@/core/services/ConnectionService', () => ({
  connectionService: { setActiveConnection: vi.fn().mockResolvedValue(undefined) },
}));

describe('NoSqlSidebar search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixture.connectionType = 'mongodb';
  });

  it('opens the database and collection returned by indexed search', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <NoSqlSidebar />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'prod' },
    });

    fireEvent.click(await screen.findByRole('button', { name: /products/i }));

    await waitFor(() => {
      expect(setNosqlDatabase).toHaveBeenCalledWith('warehouse');
      expect(setNosqlCollection).toHaveBeenCalledWith('products');
    });
  });

  it('does not connect or load a hierarchy for a restored Redis selection', () => {
    fixture.connectionType = 'redis';
    render(
      <QueryClientProvider client={new QueryClient()}>
        <NoSqlSidebar />
      </QueryClientProvider>,
    );

    expect(useDatabaseHierarchy).toHaveBeenCalledWith(null, 'mongo-1', false);
    expect(connectionService.setActiveConnection).not.toHaveBeenCalled();
    expect(screen.getByText('No active connection')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh Explorer' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Create database' })).toBeDisabled();
    expect(screen.getByRole('textbox')).toBeDisabled();
  });
});
