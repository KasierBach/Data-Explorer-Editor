import type {
  IDatabaseStrategy,
  TreeNodeResult,
  ColumnInfo,
  QueryResult,
  Relationship,
  DatabaseMetrics,
  UpdateRowParams,
  InsertRowParams,
  DeleteRowsParams,
  ConnectionConfig,
  FullTableMetadata,
  IndexInfo,
  QueryExecutionOptions,
} from './database-strategy.interface';
import { SchemaOperation } from '../query/dto/schema-operations.types';
import { Injectable, Logger } from '@nestjs/common';
import { Pool, Client } from 'pg';
import QueryStream from 'pg-query-stream';
import { SqlUtil } from '../utils/sql.util';
import { assertAffectedRows, buildRowPredicate } from './row-identity.util';
import {
  allowInsecureDatabaseTls,
  isLocalDatabaseHost,
} from '../common/utils/database-network.util';
import { SUPABASE_ROOT_2021_CA } from '../common/constants/supabase-ca.constant';
import {
  createQueryExecution,
  cancelQueryExecution,
} from './query-execution.util';

const SUPABASE_POOLER_HOST_SUFFIX = '.pooler.supabase.com';
const DEFAULT_POSTGRES_PORT = 5432;

@Injectable()
export class PostgresStrategy implements IDatabaseStrategy {
  private readonly logger = new Logger(PostgresStrategy.name);

  createPool(
    connectionConfig: ConnectionConfig,
    databaseOverride?: string,
  ): Pool {
    const host = connectionConfig.host?.trim();
    if (!host) {
      throw new Error('Host is required for Postgres connections.');
    }

    const useTls = connectionConfig.tls === true || !isLocalDatabaseHost(host);

    const stmtTimeout = connectionConfig.statementTimeout ?? 30000;
    const qryTimeout = connectionConfig.queryTimeout ?? 30000;

    const pool = new Pool({
      host,
      port: connectionConfig.port ?? DEFAULT_POSTGRES_PORT,
      user: connectionConfig.username ?? undefined,
      password: connectionConfig.password || undefined,
      database: databaseOverride || connectionConfig.database || undefined,
      ssl: useTls
        ? {
            rejectUnauthorized: !allowInsecureDatabaseTls(),
            ...(host.toLowerCase().endsWith(SUPABASE_POOLER_HOST_SUFFIX)
              ? { ca: SUPABASE_ROOT_2021_CA }
              : {}),
          }
        : false,
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      statement_timeout: stmtTimeout,
      query_timeout: qryTimeout,
    });

    pool.on('error', (err: Error) => {
      this.logger.error(
        'Unexpected error on idle Postgres client: ' + err.message,
      );
    });

    return pool;
  }

  async closePool(pool: Pool): Promise<void> {
    await pool.end();
  }

  quoteIdentifier(name: string): string {
    return `"${name.replace(/"/g, '""')}"`;
  }

  quoteTable(schema: string | undefined, table: string): string {
    return schema
      ? `${this.quoteIdentifier(schema)}.${this.quoteIdentifier(table)}`
      : this.quoteIdentifier(table);
  }

  // ─── Query Operations ───

  private async openQueryExecution(
    pool: Pool,
    options?: QueryExecutionOptions,
  ) {
    const client = await pool.connect();
    let released = false;
    let clientError: Error | undefined;
    const handleError = (error: Error) => {
      clientError = error;
    };
    client.on('error', handleError);
    const release = (error = clientError) => {
      if (released) return;
      released = true;
      client.removeListener('error', handleError);
      client.release(error);
    };
    const execution = createQueryExecution(async (isActive) => {
      // node-postgres exposes the backend PID at runtime, but not on its public PoolClient type.
      const processId = (client as typeof client & { processID?: number })
        .processID;
      if (!Number.isSafeInteger(processId) || (processId ?? 0) <= 0)
        return false;
      const control = new Client(pool.options);
      try {
        await control.connect();
        if (!isActive()) return false;
        const result = await control.query<{ cancelled: boolean }>(
          'SELECT pg_cancel_backend($1) AS cancelled',
          [processId],
        );
        return result.rows[0]?.cancelled === true;
      } catch {
        // A failed control connection does not prove the source statement stopped.
        return false;
      } finally {
        await control.end();
      }
    });
    const cancelTimedOutQuery = async () => {
      // pg's read timeout rejects before ReadyForQuery; retain the lease until the wire drains.
      const drained = new Promise<void>((resolve) => {
        const done = () => {
          client.removeListener('drain', done);
          client.removeListener('error', done);
          client.removeListener('end', done);
          resolve();
        };
        client.once('drain', done);
        client.once('error', done);
        client.once('end', done);
        if (clientError) done();
      });
      await execution.cancel();
      await drained;
    };
    try {
      options?.onExecution?.(execution);
      return { client, execution, release, cancelTimedOutQuery };
    } catch (error) {
      await execution.finish();
      release();
      throw error;
    }
  }

  async executeQuery(
    pool: Pool,
    sql: string,
    options?: QueryExecutionOptions,
  ): Promise<QueryResult> {
    if (options?.readOnly) {
      return this.runStatementsInTransaction(pool, [sql], {
        ...options,
        limit: options.limit ?? 50000,
      });
    }
    let safeSql = sql;
    if (options?.limit !== undefined) {
      if (options?.offset !== undefined) {
        safeSql = SqlUtil.injectPagination(
          sql,
          options.limit,
          options.offset,
          'postgres',
        );
      } else {
        safeSql = SqlUtil.injectLimit(sql, options.limit, 'postgres');
      }
    } else {
      safeSql = SqlUtil.injectLimit(sql, 50000, 'postgres');
    }
    if (options?.offset !== undefined && options.limit === undefined) {
      safeSql = SqlUtil.injectPagination(
        sql,
        50000,
        options.offset,
        'postgres',
      );
    }

    const { client, execution, release, cancelTimedOutQuery } =
      await this.openQueryExecution(pool, options);
    try {
      execution.assertRunning();
      const result = await client.query(safeSql);
      const queryResult = Array.isArray(result)
        ? result[result.length - 1]
        : result;
      return {
        rows: queryResult.rows ? queryResult.rows.slice(0, 50000) : [],
        columns: queryResult.fields
          ? queryResult.fields.map((f: { name: string }) => f.name)
          : [],
        rowCount: queryResult.rowCount,
      };
    } catch (error) {
      if (error instanceof Error && error.message === 'Query read timeout') {
        await cancelTimedOutQuery();
        release(error);
      }
      throw error;
    } finally {
      await execution.finish();
      release();
    }
  }

  async cancelActiveQuery(execution: unknown): Promise<boolean> {
    return cancelQueryExecution(execution);
  }

  async runStatementsInTransaction(
    pool: Pool,
    statements: string[],
    options?: QueryExecutionOptions,
  ): Promise<QueryResult> {
    const { client, execution, release, cancelTimedOutQuery } =
      await this.openQueryExecution(pool, options);
    try {
      execution.assertRunning();
      await client.query(options?.readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      let result: QueryResult = {
        rows: [],
        columns: [],
        countStatus: 'skipped',
      };
      for (const statement of statements) {
        execution.assertRunning();
        const isLast = statement === statements[statements.length - 1];
        const safeSql =
          isLast && options?.offset !== undefined
            ? SqlUtil.injectPagination(
                statement,
                options.limit ?? 50000,
                options.offset,
                'postgres',
              )
            : SqlUtil.injectLimit(
                statement,
                isLast ? (options?.limit ?? 50000) : 50000,
                'postgres',
              );
        const raw = await client.query(safeSql);
        if (isLast) {
          const queryResult = Array.isArray(raw) ? raw[raw.length - 1] : raw;
          result = {
            rows: queryResult.rows ? queryResult.rows.slice(0, 50000) : [],
            columns: queryResult.fields
              ? queryResult.fields.map((f: { name: string }) => f.name)
              : [],
            rowCount: queryResult.rowCount,
          };
        }
      }
      execution.assertRunning();
      await client.query('COMMIT');
      return result;
    } catch (error) {
      if (error instanceof Error && error.message === 'Query read timeout') {
        await cancelTimedOutQuery();
        await execution.finish();
        release(error);
      } else {
        await execution.finish();
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          release(
            rollbackError instanceof Error
              ? rollbackError
              : new Error(String(rollbackError)),
          );
        }
      }
      throw error;
    } finally {
      await execution.finish();
      release();
    }
  }

  async updateRow(
    pool: Pool,
    params: UpdateRowParams,
  ): Promise<{ success: boolean; rowCount: number }> {
    const { schema, table, pkColumn, pkValue, updates } = params;
    const updateCols = Object.keys(updates);
    const quotedTable = this.quoteTable(schema, table);
    const setClause = updateCols
      .map((col, i) => `${this.quoteIdentifier(col)} = $${i + 1}`)
      .join(', ');
    const predicate = buildRowPredicate(
      [params.identity ?? [{ column: pkColumn, value: pkValue }]],
      (column) => this.quoteIdentifier(column),
      (position) => `$${position}`,
      updateCols.length,
    );
    const sql = `UPDATE ${quotedTable} SET ${setClause} WHERE ${predicate.sql}`;
    return this.runRowMutation(
      pool,
      sql,
      [...updateCols.map((c) => updates[c]), ...predicate.values],
      1,
    );
  }

  async insertRow(
    pool: Pool,
    params: InsertRowParams,
  ): Promise<{ success: boolean; rowCount: number }> {
    const { schema, table, data } = params;
    const columns = Object.keys(data);
    if (columns.length === 0) return { success: false, rowCount: 0 };

    const quotedTable = this.quoteTable(schema, table);
    const colNames = columns.map((c) => this.quoteIdentifier(c)).join(', ');
    const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
    const sql = `INSERT INTO ${quotedTable} (${colNames}) VALUES (${placeholders})`;
    const values = columns.map((c) => data[c]);

    const res = await pool.query(sql, values);
    if (res.rowCount === null) {
      throw new Error('Postgres insert did not report its affected-row count.');
    }
    return { success: true, rowCount: res.rowCount };
  }

  async deleteRows(
    pool: Pool,
    params: DeleteRowsParams,
  ): Promise<{ success: boolean; rowCount: number }> {
    const { schema, table, pkColumn, pkValues } = params;
    if (pkValues.length === 0) return { success: true, rowCount: 0 };

    const quotedTable = this.quoteTable(schema, table);
    const identities =
      params.identities ??
      pkValues.map((value) => [{ column: pkColumn, value }]);
    const predicate = buildRowPredicate(
      identities,
      (column) => this.quoteIdentifier(column),
      (position) => `$${position}`,
    );
    return this.runRowMutation(
      pool,
      `DELETE FROM ${quotedTable} WHERE ${predicate.sql}`,
      predicate.values,
      identities.length,
    );
  }

  private async runRowMutation(
    pool: Pool,
    sql: string,
    values: unknown[],
    expectedRows: number,
  ): Promise<{ success: boolean; rowCount: number }> {
    const client = await pool.connect();
    let rollbackFailed = false;
    try {
      await client.query('BEGIN');
      const result = await client.query(sql, values);
      assertAffectedRows(result.rowCount, expectedRows);
      await client.query('COMMIT');
      return { success: true, rowCount: expectedRows };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        rollbackFailed = true;
      }
      throw error;
    } finally {
      client.release(
        rollbackFailed ? new Error('Row mutation rollback failed') : undefined,
      );
    }
  }

  async importData(
    pool: Pool,
    params: { schema: string; table: string; data: Record<string, unknown>[] },
  ): Promise<{ success: boolean; rowCount: number }> {
    const { schema, table, data } = params;
    if (!data || data.length === 0) return { success: true, rowCount: 0 };

    const columns = Object.keys(data[0]);
    const quotedTable = this.quoteTable(schema, table);
    const colNames = columns.map((c) => this.quoteIdentifier(c)).join(', ');

    // Chunk to stay under the 65535 parameter limit, in one transaction.
    const MAX_PARAMETERS = 60000;
    const maxRowsPerChunk = Math.max(
      1,
      Math.floor(MAX_PARAMETERS / columns.length),
    );
    const chunks: Record<string, unknown>[][] = [];
    for (let i = 0; i < data.length; i += maxRowsPerChunk) {
      chunks.push(data.slice(i, i + maxRowsPerChunk));
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let totalRows = 0;
      for (const chunk of chunks) {
        const valuePlaceholders: string[] = [];
        const flatValues: unknown[] = [];
        chunk.forEach((row, rowIndex) => {
          const rowPlaceholders = columns.map((col, colIndex) => {
            flatValues.push(row[col]);
            return `$${rowIndex * columns.length + colIndex + 1}`;
          });
          valuePlaceholders.push(`(${rowPlaceholders.join(', ')})`);
        });
        const sql = `INSERT INTO ${quotedTable} (${colNames}) VALUES ${valuePlaceholders.join(', ')}`;
        const res = await client.query(sql, flatValues);
        totalRows += res.rowCount ?? 0;
      }
      await client.query('COMMIT');
      return { success: true, rowCount: totalRows };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Connection will be discarded by the pool on release if broken.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async exportStream(
    pool: Pool,
    schema: string,
    table: string,
  ): Promise<unknown> {
    const quotedTable = this.quoteTable(schema, table);
    const query = new QueryStream(`SELECT * FROM ${quotedTable}`, undefined, {
      batchSize: 2000,
    });

    const client = await pool.connect();
    let released = false;
    let finishDestroy: ((error?: Error | null) => void) | undefined;
    const destroyCursor = query._destroy.bind(query);
    // A failed connection cannot acknowledge cursor.close; discard it without waiting for ReadyForQuery.
    query._destroy = (error, callback: (error?: Error | null) => void) => {
      let finished = false;
      const finish = (cause?: Error | null) => {
        if (finished) return;
        finished = true;
        finishDestroy = undefined;
        callback(cause);
      };
      finishDestroy = finish;
      if (error) finish(error);
      else destroyCursor(error, finish);
    };
    const handleClientError = (error: Error) => {
      query.destroy(error);
      finishDestroy?.(error);
    };
    const safeRelease = (error?: Error) => {
      if (released) return;
      released = true;
      client.removeListener('error', handleClientError);
      client.release(error);
    };
    client.on('error', handleClientError);
    // pg's query_timeout wrapper requires a callback even for Submittable streams.
    query.callback = (error?: Error) => {
      if (!error) return;
      query.destroy(error);
    };
    query.once('error', safeRelease);
    query.once('close', () => safeRelease());
    try {
      // Keep both configured server and client deadlines; never disable statement_timeout.
      return client.query(query);
    } catch (error) {
      safeRelease(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  buildAlterTableSql(quotedTable: string, op: SchemaOperation): string {
    switch (op.type) {
      case 'add_column':
        return `ALTER TABLE ${quotedTable} ADD COLUMN ${this.quoteIdentifier(op.name)} ${op.dataType} ${op.isNullable === false ? 'NOT NULL' : ''}`;
      case 'drop_column':
        return `ALTER TABLE ${quotedTable} DROP COLUMN ${this.quoteIdentifier(op.name)}`;
      case 'alter_column_type':
        return `ALTER TABLE ${quotedTable} ALTER COLUMN ${this.quoteIdentifier(op.name)} TYPE ${op.newType}`;
      case 'rename_column':
        return `ALTER TABLE ${quotedTable} RENAME COLUMN ${this.quoteIdentifier(op.name)} TO ${this.quoteIdentifier(op.newName)}`;
      case 'add_pk': {
        const cols = op.columns.map((c) => this.quoteIdentifier(c)).join(', ');
        return `ALTER TABLE ${quotedTable} ADD PRIMARY KEY (${cols})`;
      }
      case 'drop_pk':
        return op.constraintName
          ? `ALTER TABLE ${quotedTable} DROP CONSTRAINT ${this.quoteIdentifier(op.constraintName)}`
          : `ALTER TABLE ${quotedTable} DROP PRIMARY KEY`;
      case 'add_fk': {
        const fkCols = op.columns
          .map((c) => this.quoteIdentifier(c))
          .join(', ');
        const refCols = op.refColumns
          .map((c) => this.quoteIdentifier(c))
          .join(', ');
        const actions = [
          op.onDelete ? `ON DELETE ${op.onDelete}` : '',
          op.onUpdate ? `ON UPDATE ${op.onUpdate}` : '',
        ]
          .filter(Boolean)
          .join(' ');
        return `ALTER TABLE ${quotedTable} ADD CONSTRAINT ${this.quoteIdentifier(op.name)} FOREIGN KEY (${fkCols}) REFERENCES ${this.quoteIdentifier(op.refTable)} (${refCols})${actions ? ` ${actions}` : ''}`;
      }
      case 'drop_fk':
        return `ALTER TABLE ${quotedTable} DROP CONSTRAINT ${this.quoteIdentifier(op.name)}`;
      default:
        return '';
    }
  }

  async createDatabase(pool: Pool, name: string): Promise<void> {
    await pool.query(`CREATE DATABASE "${name}"`);
  }

  async dropDatabase(pool: Pool, name: string): Promise<void> {
    await pool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [name],
    );
    await pool.query(`DROP DATABASE "${name}"`);
  }

  async getDatabases(pool: Pool): Promise<TreeNodeResult[]> {
    const sql = `SELECT datname FROM pg_database WHERE datistemplate = false`;
    const result = await pool.query(sql);
    return result.rows.map((row: { datname: string }) => ({
      id: `db:${row.datname}`,
      name: row.datname,
      type: 'database',
      parentId: 'root',
      hasChildren: true,
    }));
  }

  async getSchemas(pool: Pool, dbName?: string): Promise<TreeNodeResult[]> {
    const sql = `SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT IN ('information_schema', 'pg_catalog') AND schema_name NOT LIKE 'pg_temp_%' AND schema_name NOT LIKE 'pg_toast%'`;
    const result = await pool.query(sql);
    return result.rows.map((row: { schema_name: string }) => ({
      id: dbName
        ? `db:${dbName}.schema:${row.schema_name}`
        : `schema:${row.schema_name}`,
      name: row.schema_name,
      type: 'schema',
      parentId: dbName ? `db:${dbName}` : 'root',
      hasChildren: true,
    }));
  }

  async getTables(
    pool: Pool,
    schema: string,
    dbName?: string,
  ): Promise<TreeNodeResult[]> {
    const sql = `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'`;
    const result = await pool.query(sql, [schema]);
    return result.rows.map((row: { table_name: string }) => ({
      id: dbName
        ? `db:${dbName}.schema:${schema}.table:${row.table_name}`
        : `schema:${schema}.table:${row.table_name}`,
      name: row.table_name,
      type: 'table',
      parentId: dbName
        ? `db:${dbName}.schema:${schema}.folder:tables`
        : `schema:${schema}.folder:tables`,
      hasChildren: true,
    }));
  }

  async getViews(
    pool: Pool,
    schema: string,
    dbName?: string,
  ): Promise<TreeNodeResult[]> {
    const sql = `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'VIEW'`;
    const result = await pool.query(sql, [schema]);
    return result.rows.map((row: { table_name: string }) => ({
      id: dbName
        ? `db:${dbName}.schema:${schema}.view:${row.table_name}`
        : `schema:${schema}.view:${row.table_name}`,
      name: row.table_name,
      type: 'view',
      parentId: dbName
        ? `db:${dbName}.schema:${schema}.folder:views`
        : `schema:${schema}.folder:views`,
      hasChildren: true,
    }));
  }

  async getFunctions(
    pool: Pool,
    schema: string,
    dbName?: string,
  ): Promise<TreeNodeResult[]> {
    const sql = `SELECT routine_name FROM information_schema.routines WHERE routine_schema = $1`;
    const result = await pool.query(sql, [schema]);
    return result.rows.map((row: { routine_name: string }) => ({
      id: dbName
        ? `db:${dbName}.schema:${schema}.func:${row.routine_name}`
        : `schema:${schema}.func:${row.routine_name}`,
      name: row.routine_name,
      type: 'function',
      parentId: dbName
        ? `db:${dbName}.schema:${schema}.folder:functions`
        : `schema:${schema}.folder:functions`,
      hasChildren: true,
    }));
  }

  async getFunctionParameters(
    pool: Pool,
    schema: string,
    func: string,
  ): Promise<ColumnInfo[]> {
    const sql = `
            SELECT p.parameter_name, p.data_type, p.parameter_mode 
            FROM information_schema.parameters p
            JOIN information_schema.routines r ON p.specific_name = r.specific_name
            WHERE r.routine_schema = $1 AND r.routine_name = $2
            ORDER BY p.ordinal_position
        `;
    const result = await pool.query(sql, [schema, func]);
    return result.rows.map(
      (row: {
        parameter_name: string | null;
        data_type: string | null;
        parameter_mode: string | null;
      }) => ({
        name: row.parameter_name || '(unnamed)',
        type: `${row.parameter_mode || 'IN'} ${row.data_type}`,
        isNullable: true,
        defaultValue: null,
        isPrimaryKey: false,
        pkConstraintName: null,
      }),
    );
  }

  async getColumns(
    pool: Pool,
    schema: string,
    table: string,
  ): Promise<ColumnInfo[]> {
    const sql = `
            SELECT 
                c.column_name, c.data_type, c.is_nullable, c.column_default,
                con.conname as pk_constraint_name,
                pd.description as comment
            FROM information_schema.columns c
            JOIN pg_class t ON t.relname = c.table_name
            JOIN pg_namespace s ON s.oid = t.relnamespace AND s.nspname = c.table_schema
            LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attname = c.column_name
            LEFT JOIN pg_description pd ON pd.objoid = t.oid AND pd.objsubid = a.attnum
            LEFT JOIN pg_constraint con ON con.conrelid = t.oid AND con.contype = 'p' AND a.attnum = ANY(con.conkey)
            WHERE c.table_name = $1 AND c.table_schema = $2
            ORDER BY c.ordinal_position
        `;
    const result = await pool.query(sql, [table, schema]);
    return result.rows.map(
      (row: {
        column_name: string;
        data_type: string;
        is_nullable: string;
        column_default: unknown;
        pk_constraint_name: string | null;
        comment: string | null;
      }) => ({
        name: row.column_name,
        type: row.data_type,
        isNullable: row.is_nullable === 'YES',
        defaultValue: row.column_default,
        isPrimaryKey: !!row.pk_constraint_name,
        pkConstraintName: row.pk_constraint_name,
        comment: row.comment,
      }),
    );
  }

  async getIndexes(
    pool: Pool,
    schema: string,
    table: string,
    dbName?: string,
  ): Promise<TreeNodeResult[]> {
    const sql = `
            SELECT i.relname AS index_name, ix.indisunique AS is_unique, ix.indisprimary AS is_primary,
                   array_agg(a.attname ORDER BY x.n) AS columns
            FROM pg_class t
            JOIN pg_index ix ON t.oid = ix.indrelid
            JOIN pg_class i ON i.oid = ix.indexrelid
            JOIN pg_namespace n ON n.oid = t.relnamespace
            CROSS JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS x(attnum, n)
            JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = x.attnum
            WHERE t.relname = $1 AND n.nspname = $2
            GROUP BY i.relname, ix.indisunique, ix.indisprimary
            ORDER BY i.relname
        `;
    const parentId = dbName
      ? `db:${dbName}.schema:${schema}.table:${table}.folder:indexes`
      : `schema:${schema}.table:${table}.folder:indexes`;
    const result = await pool.query(sql, [table, schema]);
    return result.rows.map((row: any) => ({
      id: `${parentId}.index:${row.index_name}`,
      name: `${row.index_name}${row.is_unique ? ' (UNIQUE)' : ''}${row.is_primary ? ' (PK)' : ''}`,
      type: 'index',
      parentId,
      hasChildren: false,
    }));
  }

  async getTriggers(
    pool: Pool,
    schema: string,
    table: string,
    dbName?: string,
  ): Promise<TreeNodeResult[]> {
    const sql = `
            SELECT trigger_name, event_manipulation, action_timing
            FROM information_schema.triggers
            WHERE event_object_schema = $1 AND event_object_table = $2
            ORDER BY trigger_name
        `;
    const parentId = dbName
      ? `db:${dbName}.schema:${schema}.table:${table}.folder:triggers`
      : `schema:${schema}.table:${table}.folder:triggers`;
    const result = await pool.query(sql, [schema, table]);
    return result.rows.map((row: any) => ({
      id: `${parentId}.trigger:${row.trigger_name}`,
      name: `${row.trigger_name} (${row.action_timing} ${row.event_manipulation})`,
      type: 'trigger',
      parentId,
      hasChildren: false,
    }));
  }

  async getConstraints(
    pool: Pool,
    schema: string,
    table: string,
    dbName?: string,
  ): Promise<TreeNodeResult[]> {
    const sql = `
            SELECT con.conname AS constraint_name,
                   con.contype AS constraint_type,
                   array_agg(a.attname ORDER BY k.n) AS columns
            FROM pg_constraint con
            JOIN pg_class t ON t.oid = con.conrelid
            JOIN pg_namespace ns ON ns.oid = t.relnamespace
            CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, n)
            JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
            WHERE t.relname = $1 AND ns.nspname = $2
            GROUP BY con.conname, con.contype
            ORDER BY con.contype, con.conname
        `;
    const parentId = dbName
      ? `db:${dbName}.schema:${schema}.table:${table}.folder:constraints`
      : `schema:${schema}.table:${table}.folder:constraints`;
    const typeMap: Record<string, string> = {
      p: 'PK',
      u: 'UNIQUE',
      f: 'FK',
      c: 'CHECK',
      x: 'EXCLUDE',
    };
    const result = await pool.query(sql, [table, schema]);
    return result.rows.map((row: any) => ({
      id: `${parentId}.constraint:${row.constraint_name}`,
      name: `${row.constraint_name} (${typeMap[row.constraint_type] || row.constraint_type})`,
      type: 'constraint',
      parentId,
      hasChildren: false,
    }));
  }

  async getFullMetadata(
    pool: Pool,
    schema: string,
    table: string,
  ): Promise<FullTableMetadata> {
    const columns = await this.getColumns(pool, schema, table);

    // Fetch indices
    const indicesSql = `
            SELECT
                i.relname as index_name,
                a.attname as column_name,
                ix.indisunique as is_unique,
                ix.indisprimary as is_primary
            FROM pg_class t
            JOIN pg_index ix ON t.oid = ix.indrelid
            JOIN pg_class i ON i.oid = ix.indexrelid
            JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(ix.indkey)
            JOIN pg_namespace n ON n.oid = t.relnamespace
            WHERE t.relname = $1 AND n.nspname = $2
        `;

    const indicesRes = await pool.query(indicesSql, [table, schema]);
    const indexMap = new Map<string, IndexInfo>();
    indicesRes.rows.forEach(
      (row: {
        index_name: string;
        column_name: string;
        is_unique: boolean;
        is_primary: boolean;
      }) => {
        if (!indexMap.has(row.index_name)) {
          indexMap.set(row.index_name, {
            name: row.index_name,
            columns: [],
            isUnique: row.is_unique,
            isPrimary: row.is_primary,
          });
        }
        indexMap.get(row.index_name)!.columns.push(row.column_name);
      },
    );

    // Fetch table comment
    const commentSql = `
            SELECT obj_description(t.oid) as comment
            FROM pg_class t
            JOIN pg_namespace n ON n.nspname = $2 AND t.relnamespace = n.oid
            WHERE t.relname = $1
        `;
    const commentRes = await pool.query(commentSql, [table, schema]);

    // Fetch row count estimate
    const countSql = `SELECT reltuples as count FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2`;
    const countRes = await pool.query(countSql, [table, schema]);

    return {
      columns,
      indices: Array.from(indexMap.values()),
      comment: commentRes.rows[0]?.comment,
      rowCount: Math.floor(countRes.rows[0]?.count || 0),
    };
  }

  async getRelationships(pool: Pool): Promise<Relationship[]> {
    const sql = `
            SELECT
                tc.constraint_name,
                tc.table_name as source_table, 
                kcu.column_name as source_column, 
                ccu.table_name AS target_table,
                ccu.column_name AS target_column
            FROM 
                information_schema.table_constraints AS tc 
                JOIN information_schema.key_column_usage AS kcu
                  ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
                JOIN information_schema.constraint_column_usage AS ccu
                  ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
            WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'
        `;
    const res = await pool.query(sql);
    return res.rows as Relationship[];
  }

  async getDatabaseMetrics(pool: Pool): Promise<DatabaseMetrics> {
    const statsSql = `
            SELECT 
                (SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('information_schema', 'pg_catalog')) as table_count,
                pg_database_size(current_database()) as size_bytes,
                (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()) as active_connections
        `;
    const tablesSql = `
            SELECT relname as name, pg_total_relation_size(relid) as size_bytes
            FROM pg_catalog.pg_statio_user_tables 
            ORDER BY pg_total_relation_size(relid) DESC LIMIT 5
        `;
    const typesSql = `
            SELECT table_type as type, count(*) as count 
            FROM information_schema.tables 
            WHERE table_schema NOT IN ('information_schema', 'pg_catalog') 
            GROUP BY table_type
        `;

    const [statsRes, tablesRes, typesRes] = await Promise.all([
      pool.query(statsSql),
      pool.query(tablesSql),
      pool.query(typesSql),
    ]);

    const stats = statsRes.rows[0] as {
      table_count: string;
      size_bytes: string;
      active_connections: string;
    };
    return {
      tableCount: parseInt(stats.table_count),
      sizeBytes: parseInt(stats.size_bytes),
      activeConnections: parseInt(stats.active_connections),
      topTables: tablesRes.rows.map(
        (r: { name: string; size_bytes: string }) => ({
          name: r.name,
          sizeBytes: parseInt(r.size_bytes),
        }),
      ),
      tableTypes: typesRes.rows.map((r: { type: string; count: string }) => ({
        type: r.type,
        count: parseInt(r.count),
      })),
    };
  }

  // ─── Polymorphic Tree & Seed ───

  async getHierarchyNodes(
    pool: Pool,
    parentId: string | null,
    parsedParams: unknown,
    connectionInfo: unknown,
  ): Promise<TreeNodeResult[]> {
    if (!parentId) {
      if ((connectionInfo as { showAllDatabases?: boolean }).showAllDatabases)
        return this.getDatabases(pool);
      return this.getSchemas(pool);
    }
    return [];
  }

  async seedData(pool: Pool): Promise<QueryResult> {
    const sql = `
            CREATE TABLE IF NOT EXISTS users (
                id SERIAL PRIMARY KEY,
                name VARCHAR(100),
                email VARCHAR(100) UNIQUE,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS products (
                id SERIAL PRIMARY KEY,
                name VARCHAR(100),
                price DECIMAL(10, 2),
                stock INT
            );
            CREATE TABLE IF NOT EXISTS orders (
                id SERIAL PRIMARY KEY,
                user_id INT REFERENCES users(id),
                total DECIMAL(10, 2),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            INSERT INTO users (name, email) VALUES 
            ('Alice Johnson', 'alice@example.com'),
            ('Bob Smith', 'bob@example.com'),
            ('Charlie Brown', 'charlie@example.com')
            ON CONFLICT DO NOTHING;
            INSERT INTO products (name, price, stock) VALUES 
            ('Laptop', 999.99, 10),
            ('Mouse', 25.50, 100),
            ('Keyboard', 50.00, 50)
            ON CONFLICT DO NOTHING;
            INSERT INTO orders (user_id, total) VALUES 
            (1, 1025.49),
            (2, 25.50)
            ON CONFLICT DO NOTHING;
        `;
    return this.executeQuery(pool, sql);
  }

  async getSampleRows(
    pool: Pool,
    schema: string,
    table: string,
    limit: number,
  ): Promise<Record<string, unknown>[]> {
    const sanitizedLimit = SqlUtil.sanitizeLimit(limit);
    const quotedTable = this.quoteTable(schema, table);
    const result = await this.executeQuery(
      pool,
      `SELECT * FROM ${quotedTable} LIMIT ${sanitizedLimit}`,
    );
    return result.rows;
  }
}
