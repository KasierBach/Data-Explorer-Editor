import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { useAppStore, type SavedQuery, type Tab } from '@/core/services/store';
import type { ConnectionType } from '@/core/domain/entities';
import { apiService } from '@/core/services/api.service';
import { QueryEditor } from './QueryEditor';
import type { QueryResults as QueryResultsComponent } from './QueryResults';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  connect: vi.fn(),
  executeQuery: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));

// Keep the real QueryEditor, save dialog, save service, API session guard and
// persisted store. Only replace Monaco and unrelated workspace surfaces.
vi.mock('@/presentation/components/code-editor/SqlEditor', () => ({
  SqlEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <textarea aria-label="SQL editor" value={value} onChange={(event) => onChange(event.target.value)} />
  ),
}));
vi.mock('@/core/services/ConnectionService', () => ({
  connectionService: { getAdapter: () => ({ connect: mocks.connect, executeQuery: mocks.executeQuery }) },
}));
vi.mock('@/core/services/aiPreferences', () => ({
  useAiPreferences: () => ({ customProviders: [], disabledProviders: [] }),
  resolveAiSelection: () => ({ model: 'fixture-model' }),
}));
vi.mock('@/presentation/hooks/useSchemaInfo', () => ({ useSchemaInfo: () => ({}) }));
vi.mock('@/presentation/hooks/useResourcePresence', () => ({
  useResourcePresence: () => ({ entries: [], isLoading: false }),
}));
vi.mock('@/presentation/hooks/useResponsiveLayoutMode', () => ({
  useResponsiveLayoutMode: () => ({ isCompactMobileLayout: false, isSmallMobile: false }),
}));
vi.mock('@/presentation/hooks/useVerticalResizablePanel', () => ({
  useVerticalResizablePanel: () => ({ height: 300, isDragging: false, startResizing: vi.fn() }),
}));
vi.mock('./hooks', () => ({ useQueryDashboard: () => ({ isDashboardDialogOpen: false }) }));
vi.mock('./components/QueryToolbar', () => ({
  QueryToolbar: ({ onSave, onFormat, onRun }: { onSave: () => void; onFormat: () => void; onRun: () => void }) => (
    <>
      <button onClick={onSave}>Save draft</button>
      <button onClick={onFormat}>Format draft</button>
      <button onClick={() => onRun()}>Execute</button>
    </>
  ),
}));
vi.mock('./QueryResults', () => ({
  QueryResults: ({
    results, error, activeTab, pageIndex, pageSize, totalCount, onClearResults, onPaginationChange,
  }: ComponentProps<typeof QueryResultsComponent>) => (
    <>
      <output data-testid="result-state">{JSON.stringify({
        rows: results?.rows ?? null,
        error: error?.message ?? null,
        activeTab, pageIndex, pageSize, totalCount,
      })}</output>
      <button onClick={onClearResults}>Clear results</button>
      <button onClick={() => onPaginationChange(pageIndex + 1, pageSize)}>Next result page</button>
    </>
  ),
}));
vi.mock('./SavedQueriesDialog', () => ({ SavedQueriesDialog: () => null }));
vi.mock('./QueryHistoryDialog', () => ({ QueryHistoryDialog: () => null }));
vi.mock('./ActiveQueriesPanel', () => ({ ActiveQueriesPanel: () => null }));
vi.mock('./SqlSequenceDialog', () => ({ SqlSequenceDialog: () => null }));
vi.mock('./AiQueryExplanationDialog', () => ({ AiQueryExplanationDialog: () => null }));
vi.mock('@/presentation/modules/Dashboard/SaveToDashboardDialog', () => ({ SaveToDashboardDialog: () => null }));
vi.mock('sonner', () => ({ toast: { success: mocks.success, error: mocks.error } }));

const STORAGE_KEY = 'data-explorer-storage';
const TAB_ID = 'query-save-boundary';
const SQL = 'SELECT 42 AS saved_sql';
const NEWER_SQL = 'SELECT 43 AS newer_draft';
const RESULT_METADATA = {
  resultTab: 'messages',
  executedQuery: 'SELECT 1 AS previous_run',
  pageIndex: 2,
  pageSize: 50,
  totalCount: 123,
};
const initialState = useAppStore.getInitialState();
const clients: QueryClient[] = [];
type SavePath = 'create dialog' | 'owner toolbar' | 'owner dialog';

function savedQuery(overrides: Partial<SavedQuery> = {}): SavedQuery {
  return {
    id: 'saved-before', name: 'Saved report', sql: 'SELECT 0 AS old_sql',
    visibility: 'private', tags: [], isOwner: true,
    createdAt: '2026-11-03T00:00:00Z', updatedAt: '2026-11-03T00:00:00Z',
    ...overrides,
  };
}

function metadata() {
  return useAppStore.getState().tabs.find((tab) => tab.id === TAB_ID)?.metadata;
}

function persistedTabs(): Tab[] {
  return JSON.parse(localStorage.getItem(STORAGE_KEY)!).state.tabs;
}

function persistedSql() {
  return persistedTabs().find((tab) => tab.id === TAB_ID)?.metadata?.sql;
}

function Workspace() {
  const { tabs, activeTabId } = useAppStore();
  return tabs.map((tab) => (
    <section key={tab.id} data-testid={tab.id} hidden={tab.id !== activeTabId}>
      <QueryEditor tabId={tab.id} isActive={tab.id === activeTabId} />
    </section>
  ));
}

function renderWorkspace() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  clients.push(client);
  return { ...render(<QueryClientProvider client={client}><Workspace /></QueryClientProvider>), client };
}

function editor(tabId = TAB_ID) {
  return within(screen.getByTestId(tabId)).getByLabelText('SQL editor');
}

function prepare(path: SavePath) {
  const existing = savedQuery({ isOwner: path !== 'owner dialog' });
  useAppStore.setState({
    tabs: [{
      id: TAB_ID, title: 'Query 1', type: 'query',
      metadata: { ...RESULT_METADATA, sql: '', ...(path === 'create dialog' ? {} : { savedQueryId: existing.id }) },
    }],
    activeTabId: TAB_ID,
    savedQueries: path === 'create dialog' ? [] : [existing],
  });
  const view = renderWorkspace();
  fireEvent.change(editor(), { target: { value: SQL } });
  return view;
}

function submit(path: SavePath) {
  fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
  if (path === 'owner toolbar') return;
  if (path === 'owner dialog') {
    // Ownership can arrive while the create/copy form is already open.
    act(() => useAppStore.getState().setSavedQueries([savedQuery()]));
  }
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', {
    name: path === 'owner dialog' ? 'Update' : 'Save query',
  }));
}

function pendingSave() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((resolvePromise) => { resolve = resolvePromise; });
  const requests: Array<{ method?: string; sql: string; tabSql?: string; storedSql?: string }> = [];
  mocks.fetch.mockImplementation((url: string, options: RequestInit) => {
    if (options.method === 'GET' && url.endsWith('/organizations')) {
      return Promise.resolve(new Response('[]', { headers: { 'content-type': 'application/json' } }));
    }
    const payload = JSON.parse(options.body as string) as { sql: string };
    requests.push({ method: options.method, sql: payload.sql, tabSql: metadata()?.sql, storedSql: persistedSql() });
    return promise;
  });
  return {
    requests,
    async finish(status = 200) {
      await act(async () => {
        resolve(new Response(JSON.stringify(status === 200 ? savedQuery({ id: 'saved-after', sql: SQL }) : { message: 'Save failed' }), {
          status, headers: { 'content-type': 'application/json' },
        }));
        await promise;
      });
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-03T12:00:00Z'));
  vi.clearAllMocks();
  localStorage.clear();
  useAppStore.setState({
    ...initialState, lang: 'en', accessToken: 'session-a', user: { id: 'user-a', email: 'a@example.test' },
    connections: [{ id: 'connection-a', type: 'postgres', name: 'Fixture database', database: 'db-a' }],
    activeConnectionId: 'connection-a', activeDatabase: 'db-a',
  }, true);
  apiService.endLogout();
  vi.stubGlobal('fetch', mocks.fetch);
});

afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  apiService.endLogout();
  useAppStore.setState(initialState, true);
  localStorage.clear();
});

describe('QueryEditor save persistence boundary', () => {
  it.each<SavePath>(['create dialog', 'owner toolbar', 'owner dialog'])(
    'persists SQL before the %s request and survives completion/reload without 500ms elapsing',
    async (path) => {
      const pending = pendingSave();
      const view = prepare(path);
      const startedAt = Date.now();
      submit(path);

      expect(pending.requests).toEqual([{
        method: path === 'create dialog' ? 'POST' : 'PATCH', sql: SQL, tabSql: SQL, storedSql: SQL,
      }]);
      expect(metadata()).toMatchObject(RESULT_METADATA);
      await pending.finish();
      expect(Date.now()).toBe(startedAt);
      expect(metadata()?.sql).toBe(SQL);
      expect(persistedSql()).toBe(SQL);
      expect(useAppStore.getState().savedQueries[0]?.sql).toBe(SQL);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      if (path === 'create dialog') expect(metadata()?.savedQueryId).toBe('saved-after');

      // Rehydrate the real persistence layer, then mount a fresh editor: no
      // pending debounce or saved-query list is available to repair the draft.
      const stored = localStorage.getItem(STORAGE_KEY)!;
      view.unmount();
      useAppStore.setState(initialState, true);
      localStorage.setItem(STORAGE_KEY, stored);
      await act(async () => { await useAppStore.persist.rehydrate(); });
      renderWorkspace();
      expect(editor()).toHaveValue(SQL);
      expect(metadata()).toMatchObject(RESULT_METADATA);
      expect(mocks.connect).not.toHaveBeenCalled();
      expect(mocks.executeQuery).not.toHaveBeenCalled();
    },
  );

  it.each<SavePath>(['create dialog', 'owner toolbar'])(
    'keeps newer edits and the original tab/scope while %s is in flight',
    async (path) => {
      const pending = pendingSave();
      prepare(path);
      submit(path);
      fireEvent.change(editor(), { target: { value: NEWER_SQL } });
      act(() => {
        useAppStore.getState().openTab({ id: 'query-other', title: 'Query 2', type: 'query', metadata: { sql: 'SELECT 99 AS other_tab' } });
        useAppStore.setState({ activeConnectionId: 'connection-other', activeDatabase: 'db-other' });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(499); });
      await pending.finish();

      expect(editor()).toHaveValue(NEWER_SQL);
      expect(editor('query-other')).toHaveValue('SELECT 99 AS other_tab');
      expect(useAppStore.getState().activeTabId).toBe('query-other');
      expect(metadata()?.sql).toBe(SQL);
      expect(metadata()).toMatchObject(RESULT_METADATA);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(metadata()?.sql).toBe(NEWER_SQL);
      expect(persistedSql()).toBe(NEWER_SQL);
      expect(persistedTabs().find((tab) => tab.id === 'query-other')?.metadata).toEqual({ sql: 'SELECT 99 AS other_tab' });
      expect(mocks.connect).not.toHaveBeenCalled();
      expect(mocks.executeQuery).not.toHaveBeenCalled();
    },
  );

  it.each<SavePath>(['create dialog', 'owner toolbar'])(
    'does not apply an old %s response to a replacement session',
    async (path) => {
      const pending = pendingSave();
      prepare(path);
      submit(path);
      act(() => {
        apiService.beginLogout();
        useAppStore.getState().logout();
        apiService.endLogout();
        useAppStore.getState().login('session-b', { id: 'user-b', email: 'b@example.test' }, 2_000_000_000);
        useAppStore.getState().openTab({ id: TAB_ID, title: 'Replacement query', type: 'query', metadata: { sql: NEWER_SQL } });
      });
      await pending.finish();
      expect(useAppStore.getState().user?.id).toBe('user-b');
      expect(useAppStore.getState().savedQueries).toEqual([]);
      expect(metadata()).toEqual({ sql: NEWER_SQL });
      expect(persistedSql()).toBe(NEWER_SQL);
      expect(editor()).toHaveValue(NEWER_SQL);
      expect(mocks.success).not.toHaveBeenCalled();
      expect(mocks.connect).not.toHaveBeenCalled();
      expect(mocks.executeQuery).not.toHaveBeenCalled();
    },
  );

  it('retains the 500ms debounce for ordinary editing and result metadata', async () => {
    prepare('create dialog');
    await act(async () => { await vi.advanceTimersByTimeAsync(499); });
    expect(metadata()?.sql).toBe('');
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(metadata()).toMatchObject({ ...RESULT_METADATA, sql: SQL });
    expect(persistedSql()).toBe(SQL);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.executeQuery).not.toHaveBeenCalled();
  });
});

describe('QueryEditor format draft persistence', () => {
  async function formatDraft() {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Format draft' }));
      await vi.dynamicImportSettled();
    });
  }

  it.each<{ engine: ConnectionType; sql: string; formatted: string }>([
    {
      engine: 'mssql',
      sql: 'select @@ROWCOUNT as [affected], @name as [user];',
      formatted: 'SELECT\n  @@ROWCOUNT AS [affected],\n  @name AS [user];',
    },
    {
      engine: 'mariadb',
      sql: 'select ifnull(`display name`, "guest") from `account` # report',
      formatted: 'SELECT\n  ifnull(`display name`, "guest")\nFROM\n  `account` # report',
    },
    {
      engine: 'clickhouse',
      sql: 'select count() from events final where id = {id:UInt64} settings max_threads=2',
      formatted: 'select\n  count()\nfrom\n  events final\nwhere\n  id = {id:UInt64}\nsettings\n  max_threads = 2',
    },
    {
      engine: 'sqlite',
      sql: 'select [value] from [notes] where id == 1',
      formatted: 'SELECT\n  [value]\nFROM\n  [notes]\nWHERE\n  id == 1',
    },
    {
      engine: 'postgres',
      sql: 'select $1::int as id, $$value$$ as label',
      formatted: 'SELECT\n  $1::int AS id,\n  $$value$$ AS label',
    },
    {
      engine: 'mysql',
      sql: 'select `display name` from `account` where id <=> ?',
      formatted: 'SELECT\n  `display name`\nFROM\n  `account`\nWHERE\n  id <=> ?',
    },
    {
      engine: 'cockroach',
      sql: 'select id::int from accounts limit 5',
      formatted: 'SELECT\n  id::int\nFROM\n  accounts\nLIMIT\n  5',
    },
  ])('formats $engine with its connection dialect and persists that result', async ({ engine, sql, formatted }) => {
    useAppStore.setState({ connections: [{ id: 'connection-a', type: engine, name: 'Fixture database' }] });
    prepare('create dialog');
    fireEvent.change(editor(), { target: { value: sql } });
    await formatDraft();

    expect(editor()).toHaveValue(formatted);
    expect(mocks.error).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(persistedSql()).toBe(formatted);
    expect(mocks.executeQuery).not.toHaveBeenCalled();
  });

  it('shows a parse failure and leaves the draft and its persisted text unchanged', async () => {
    const malformed = "select   'unterminated \n  ";
    prepare('create dialog');
    fireEvent.change(editor(), { target: { value: malformed } });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(persistedSql()).toBe(malformed);

    await formatDraft();
    expect(mocks.error).toHaveBeenCalledWith('Could not format SQL. Your draft is unchanged.');
    expect(editor()).toHaveValue(malformed);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(persistedSql()).toBe(malformed);
    expect(mocks.executeQuery).not.toHaveBeenCalled();
  });

  it('keeps the draft when the active engine has no SQL formatter dialect', async () => {
    useAppStore.setState({ connections: [{ id: 'connection-a', type: 'redis', name: 'Fixture database' }] });
    prepare('create dialog');
    await formatDraft();

    expect(mocks.error).toHaveBeenCalledWith('SQL formatting is unavailable for this connection.');
    expect(editor()).toHaveValue(SQL);
  });

  it('asks for a SQL connection before formatting a disconnected draft', async () => {
    useAppStore.setState({ activeConnectionId: null, lang: 'vi' });
    prepare('create dialog');
    await formatDraft();

    expect(mocks.error).toHaveBeenCalledWith('Chọn kết nối SQL trước khi định dạng.');
    expect(editor()).toHaveValue(SQL);
  });

  it('keeps newer typing when the formatter loads asynchronously', async () => {
    prepare('create dialog');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Format draft' }));
      fireEvent.change(editor(), { target: { value: NEWER_SQL } });
      await vi.dynamicImportSettled();
    });

    expect(editor()).toHaveValue(NEWER_SQL);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(persistedSql()).toBe(NEWER_SQL);
  });

  it('does not apply a previous dialect after a connection changes', async () => {
    prepare('create dialog');
    fireEvent.change(editor(), { target: { value: 'select 42 as value' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Format draft' }));
      useAppStore.setState({
        connections: [{ id: 'new-connection', type: 'mssql', name: 'Other database' }],
        activeConnectionId: 'new-connection',
      });
      await vi.dynamicImportSettled();
    });

    expect(editor()).toHaveValue('select 42 as value');
    expect(mocks.error).not.toHaveBeenCalled();
  });
});

describe('QueryEditor Clear Results', () => {
  function panel(tabId: string) {
    return within(screen.getByTestId(tabId));
  }

  function resultState(tabId: string) {
    return JSON.parse(panel(tabId).getByTestId('result-state').textContent ?? 'null');
  }

  beforeEach(() => {
    mocks.fetch.mockImplementation(async () => new Response('[]', { headers: { 'content-type': 'application/json' } }));
    mocks.connect.mockResolvedValue(undefined);
    mocks.executeQuery.mockReset();
  });

  it('evicts all pages of the selected result scope while a second running tab retains its result and cache', async () => {
    const tabA = 'query-clear-a';
    const tabB = 'query-clear-b';
    const sqlA = 'SELECT 1 AS marker';
    const sqlB = 'SELECT 2 AS marker';
    useAppStore.setState({
      tabs: [
        { id: tabA, title: 'Query A', type: 'query', metadata: { sql: sqlA, pageSize: 50 } },
        { id: tabB, title: 'Query B', type: 'query', metadata: { sql: sqlB } },
      ],
      activeTabId: tabA,
    });
    const aRows = [{ marker: 'a-first-page' }];
    const aNextRows = [{ marker: 'a-next-page' }];
    const bRows = [{ marker: 'b-result' }];
    mocks.executeQuery.mockImplementation(async (sql: string, options: { offset?: number }) => ({
      rows: sql === sqlB ? bRows : (options.offset ? aNextRows : aRows),
      columns: ['marker'], countStatus: 'available', totalCount: 125,
    }));
    const { client } = renderWorkspace();
    fireEvent.click(panel(tabA).getByRole('button', { name: 'Execute' }));
    act(() => useAppStore.getState().setActiveTab(tabB));
    fireEvent.click(panel(tabB).getByRole('button', { name: 'Execute' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(resultState(tabA)).toMatchObject({ rows: aRows, pageIndex: 0, pageSize: 50, totalCount: 125 });
    expect(resultState(tabB)).toMatchObject({ rows: bRows, pageIndex: 0, pageSize: 100, totalCount: 125 });

    const aScope = ['query-execution', tabA, 'connection-a', 'db-a'];
    const aFirst = [...aScope, sqlA, 0, 50, 1];
    const aNext = [...aScope, sqlA, 1, 50, 1];
    const bKey = ['query-execution', tabB, 'connection-a', 'db-a', sqlB, 0, 100, 1];
    const bBefore = client.getQueryState(bKey);
    expect(bBefore?.data).toMatchObject({ rows: bRows });
    const aOtherDb = ['query-execution', tabA, 'connection-a', 'db-other', sqlA, 0, 50, 2];
    const aOtherConnection = ['query-execution', tabA, 'connection-other', 'db-a', sqlA, 0, 50, 3];
    const firstResult = client.getQueryData(aFirst);
    expect(firstResult).toMatchObject({ rows: aRows });
    client.setQueryData(aOtherDb, firstResult);
    client.setQueryData(aOtherConnection, firstResult);

    act(() => useAppStore.getState().setActiveTab(tabA));
    fireEvent.click(panel(tabA).getByRole('button', { name: 'Next result page' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(resultState(tabA)).toMatchObject({ rows: aNextRows, pageIndex: 1 });
    expect(client.getQueryData(aNext)).toMatchObject({ rows: aNextRows });
    fireEvent.click(panel(tabA).getByRole('button', { name: 'Clear results' }));

    expect(client.getQueryState(aFirst)).toBeUndefined();
    expect(client.getQueryState(aNext)).toBeUndefined();
    expect(client.getQueryData(aOtherDb)).toBe(firstResult);
    expect(client.getQueryData(aOtherConnection)).toBe(firstResult);
    expect(client.getQueryState(bKey)).toBe(bBefore);
    expect(resultState(tabA)).toEqual({ rows: null, error: null, activeTab: 'data', pageIndex: 0, pageSize: 50 });
    expect(editor(tabA)).toHaveValue(sqlA);
    expect(persistedTabs().find((tab) => tab.id === tabA)?.metadata).toMatchObject({
      executedQuery: null, resultTab: 'data', pageIndex: 0, pageSize: 50,
    });
    expect(persistedTabs().find((tab) => tab.id === tabA)?.metadata?.totalCount).toBeUndefined();

    act(() => useAppStore.getState().setActiveTab(tabB));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(resultState(tabB)).toMatchObject({ rows: bRows, pageIndex: 0, pageSize: 100, totalCount: 125 });
    expect(client.getQueryState(bKey)).toBe(bBefore);
    expect(mocks.executeQuery).toHaveBeenCalledTimes(3);
  });

  it('drops a failed execution and persists the empty results state before remount', async () => {
    useAppStore.setState({
      tabs: [{ id: TAB_ID, title: 'Query A', type: 'query', metadata: { ...RESULT_METADATA, sql: SQL } }],
      activeTabId: TAB_ID,
    });
    mocks.executeQuery.mockRejectedValueOnce(new Error('Fixture SQL error'));
    const { client, unmount } = renderWorkspace();
    const key = ['query-execution', TAB_ID, 'connection-a', 'db-a', SQL, 0, 50, 1];
    fireEvent.click(panel(TAB_ID).getByRole('button', { name: 'Execute' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(resultState(TAB_ID)).toMatchObject({ error: 'Fixture SQL error', activeTab: 'messages' });
    expect(client.getQueryState(key)?.status).toBe('error');
    expect(persistedTabs().find((tab) => tab.id === TAB_ID)?.metadata?.executedQuery).toBe(SQL);

    fireEvent.click(panel(TAB_ID).getByRole('button', { name: 'Clear results' }));
    expect(client.getQueryState(key)).toBeUndefined();
    unmount();
    renderWorkspace();
    expect(resultState(TAB_ID)).toEqual({ rows: null, error: null, activeTab: 'data', pageIndex: 0, pageSize: 50 });
    expect(persistedTabs().find((tab) => tab.id === TAB_ID)?.metadata?.executedQuery).toBeNull();
    expect(editor()).toHaveValue(SQL);
    expect(mocks.executeQuery).toHaveBeenCalledTimes(1);
  });
});
