import { MysqlStrategy } from '../../database-strategies/mysql.strategy';
import * as mysql from 'mysql2/promise';
import { EventEmitter } from 'node:events';

// Set the deployment override explicitly for the strict configuration tests.
process.env.ALLOW_INSECURE_DATABASE_TLS = 'false';

jest.mock('mysql2/promise', () => ({
  createPool: jest.fn(),
}));

describe('MysqlStrategy', () => {
  let strategy: MysqlStrategy;
  let mockPool: any;

  beforeEach(() => {
    strategy = new MysqlStrategy();
    mockPool = Object.assign(new EventEmitter(), {
      query: jest.fn().mockResolvedValue([[{ ENGINE: 'InnoDB' }]]),
      execute: jest.fn(),
      end: jest.fn(),
      getConnection: jest.fn(),
      beginTransaction: jest.fn(),
      commit: jest.fn(),
      rollback: jest.fn(),
      release: jest.fn(),
      destroy: jest.fn(),
    });
    mockPool.getConnection.mockResolvedValue(mockPool);
    (mysql.createPool as jest.Mock).mockReturnValue(mockPool);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('createPool', () => {
    it('should pass connectTimeout 10000 to the MySQL configuration', async () => {
      const config = {
        host: 'localhost',
        port: 3306,
        username: 'root',
        password: 'password',
        database: 'test_db',
      };

      strategy.createPool(config);

      expect(mysql.createPool).toHaveBeenCalledWith(
        expect.objectContaining({
          host: 'localhost',
          user: 'root',
          connectTimeout: 10000,
          multipleStatements: false,
        }),
      );
    });

    it('verifies TLS certificates for remote MySQL hosts', () => {
      strategy.createPool({
        host: 'db.example.com',
        port: 3306,
        username: 'root',
        password: 'password',
        database: 'test_db',
      });

      expect(mysql.createPool).toHaveBeenCalledWith(
        expect.objectContaining({
          ssl: { rejectUnauthorized: true, verifyIdentity: true },
        }),
      );
    });

    it('skips TLS when tls=false for remote MariaDB/MySQL servers without TLS', () => {
      strategy.createPool({
        host: 'db.example.com',
        port: 3306,
        username: 'root',
        password: 'password',
        database: 'test_db',
        tls: false,
      });

      expect(mysql.createPool).toHaveBeenCalledWith(
        expect.objectContaining({
          ssl: undefined,
        }),
      );
    });
  });

  describe('updateRow', () => {
    it('rejects empty updates instead of generating invalid SQL', async () => {
      const result = await strategy.updateRow(mockPool, {
        schema: 'app',
        table: 'users',
        pkColumn: 'id',
        pkValue: 1,
        updates: {},
      });

      expect(result).toEqual({ success: false, rowCount: 0 });
      expect(mockPool.execute).not.toHaveBeenCalled();
    });
  });

  describe('tree nodes', () => {
    it('lists views from information_schema', async () => {
      mockPool.query.mockResolvedValueOnce([[{ TABLE_NAME: 'active_users' }]]);

      const views = await strategy.getViews(mockPool, 'app');

      expect(mockPool.query).toHaveBeenCalledWith(
        expect.stringContaining("TABLE_TYPE = 'VIEW'"),
        ['app'],
      );
      expect(views).toEqual([
        expect.objectContaining({
          name: 'active_users',
          type: 'view',
          hasChildren: true,
        }),
      ]);
    });

    it('lists functions from information_schema', async () => {
      mockPool.query.mockResolvedValueOnce([[{ routine_name: 'calc_total' }]]);

      const functions = await strategy.getFunctions(mockPool, 'app');

      expect(functions).toEqual([
        expect.objectContaining({
          name: 'calc_total',
          type: 'function',
          hasChildren: true,
        }),
      ]);
    });

    it('lists function parameters from information_schema', async () => {
      mockPool.query.mockResolvedValueOnce([
        [
          {
            PARAMETER_NAME: 'price',
            DTD_IDENTIFIER: 'decimal',
            PARAMETER_MODE: 'IN',
          },
        ],
      ]);

      const params = await strategy.getFunctionParameters(
        mockPool,
        'app',
        'calc_total',
      );

      expect(params).toEqual([
        expect.objectContaining({
          name: 'price',
          type: 'IN decimal',
          isPrimaryKey: false,
        }),
      ]);
    });
  });

  describe('identifier quoting', () => {
    it('escapes delimiter characters in table and column identifiers', async () => {
      const quote = String.fromCharCode(96);
      mockPool.execute.mockResolvedValue([{ affectedRows: 1 }]);

      await strategy.updateRow(mockPool, {
        schema: 'app',
        table: 'users' + quote + '; DROP TABLE audit; --',
        pkColumn: 'id' + quote + ' OR 1=1 --',
        pkValue: 1,
        updates: { ['display' + quote + 'name']: 'Ada' },
      });

      expect(mockPool.execute).toHaveBeenCalledWith(
        'UPDATE ' +
          quote +
          'app' +
          quote +
          '.' +
          quote +
          'users' +
          quote +
          quote +
          '; DROP TABLE audit; --' +
          quote +
          ' SET ' +
          quote +
          'display' +
          quote +
          quote +
          'name' +
          quote +
          ' = ? WHERE (' +
          quote +
          'id' +
          quote +
          quote +
          ' OR 1=1 --' +
          quote +
          ' = ?)',
        ['Ada', 1],
      );
    });

    it('escapes imported column names', async () => {
      const quote = String.fromCharCode(96);
      mockPool.execute.mockResolvedValue([{ affectedRows: 1 }]);

      await strategy.importData(mockPool, {
        schema: 'app',
        table: 'users',
        data: [{ ['display' + quote + 'name']: 'Ada' }],
      });

      expect(mockPool.execute.mock.calls[0][0]).toContain(
        '(' + quote + 'display' + quote + quote + 'name' + quote + ')',
      );
    });
  });

  describe('executeQuery (OOM & Timeout Protections)', () => {
    it('should automatically append LIMIT 50000 to a bare SELECT query to prevent OOM', async () => {
      mockPool.query.mockResolvedValue([[], []]);

      await strategy.executeQuery(mockPool, 'SELECT * FROM big_table');

      expect(mockPool.query).toHaveBeenCalledWith(
        expect.objectContaining({
          sql: 'SELECT * FROM big_table LIMIT 50000;',
          timeout: 30000,
        }),
      );
    });

    it.each([
      [
        'SELECT * FROM big_table LIMIT 0, 10',
        { limit: 5 },
        'SELECT * FROM big_table LIMIT 0, 5',
      ],
      [
        'SELECT * FROM big_table # LIMIT 1',
        { limit: 5 },
        'SELECT * FROM big_table LIMIT 5; # LIMIT 1',
      ],
      [
        'SELECT * FROM big_table# LIMIT 1',
        { limit: 5 },
        'SELECT * FROM big_table LIMIT 5; # LIMIT 1',
      ],
      [
        'SELECT * FROM big_table LIMIT 10 /* , */ OFFSET 0',
        { limit: 5 },
        'SELECT * FROM big_table LIMIT 5 /* , */ OFFSET 0',
      ],
    ])(
      'propagates MySQL grammar to the actual driver rewrite (%s)',
      async (sql, options, expected) => {
        mockPool.query.mockResolvedValue([[], []]);
        await strategy.executeQuery(
          mockPool,
          sql,
          options as { limit: number },
        );
        expect(mockPool.query).toHaveBeenCalledWith(
          expect.objectContaining({ sql: expected }),
        );
      },
    );

    it('caps each batch SELECT and only applies the requested window to the final read', async () => {
      mockPool.query.mockResolvedValue([[], []]);
      await strategy.runStatementsInTransaction(
        mockPool,
        ['SELECT * FROM big_table', 'SELECT * FROM big_table LIMIT 0, 10'],
        { limit: 5 },
      );
      expect(
        mockPool.query.mock.calls
          .filter(([call]) => typeof call === 'object')
          .map(([call]) => call.sql),
      ).toEqual([
        'SELECT * FROM big_table LIMIT 50000;',
        'SELECT * FROM big_table LIMIT 0, 5',
      ]);
    });

    it('should not append LIMIT if query already has a LIMIT clause', async () => {
      mockPool.query.mockResolvedValue([[], []]);

      await strategy.executeQuery(mockPool, 'SELECT * FROM big_table LIMIT 10');

      expect(mockPool.query).toHaveBeenCalledWith(
        expect.objectContaining({
          sql: 'SELECT * FROM big_table LIMIT 10',
          timeout: 30000,
        }),
      );
    });

    it('should not append LIMIT to non-SELECT queries (e.g. UPDATE)', async () => {
      mockPool.query.mockResolvedValue([{ affectedRows: 1 }, []]);

      const result = await strategy.executeQuery(
        mockPool,
        "UPDATE users SET name = 'Test'",
      );

      expect(mockPool.query).toHaveBeenCalledWith(
        expect.objectContaining({
          sql: "UPDATE users SET name = 'Test'",
          timeout: 30000,
        }),
      );
      expect(result.rowCount).toBe(1);
    });

    it('should slice the result array to 50000 max exactly as a secondary guard', async () => {
      // Mock returning 50001 rows
      const massiveArray = new Array(50001).fill({ id: 1 });
      mockPool.query.mockResolvedValue([massiveArray, []]);

      const result = await strategy.executeQuery(
        mockPool,
        'SELECT * FROM big_table',
      );

      expect(result.rows.length).toBe(50000);
    });
  });
});
