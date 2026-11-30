import { BSON, MongoClient, ObjectId } from 'mongodb';
import { Injectable, Logger } from '@nestjs/common';
import { isLocalDatabaseHost } from '../common/utils/database-network.util';
import {
  IDatabaseStrategy,
  QueryResult,
  TreeNodeResult,
  ColumnInfo,
  FullTableMetadata,
  Relationship,
  DatabaseMetrics,
  UpdateRowParams,
  InsertRowParams,
  QueryExecutionOptions,
} from './database-strategy.interface';
import {
  sanitizeNoSql,
  validateNoSqlPayload,
} from '../common/utils/nosql-sanitizer.util';

const BSON_VERSION = 7;
const BSON_VERSION_SYMBOL = Symbol.for('@@mdb.bson.version');

type BrandedBsonValue = Record<string | symbol, unknown> & {
  [BSON_VERSION_SYMBOL]: number;
  [BSON.bsonType]: BSON.BSONTypeTag;
};

const isBsonValue = (value: unknown): value is BrandedBsonValue =>
  typeof value === 'object' &&
  value !== null &&
  (value as Record<symbol, unknown>)[BSON_VERSION_SYMBOL] === BSON_VERSION &&
  typeof (value as Record<symbol, unknown>)[BSON.bsonType] === 'string';

const inferType = (value: unknown): string => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'date';
  if (value instanceof RegExp) return 'regexp';
  if (isBsonValue(value)) {
    const bsonType = value[BSON.bsonType];
    if (bsonType === 'ObjectId') return 'objectId';
    return bsonType.toLowerCase();
  }
  if (typeof value === 'object') return 'object';
  return typeof value;
};

const serializeMongoValue = (value: unknown): unknown => {
  if (value === null || value === undefined) return value;
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(serializeMongoValue);
  if (value instanceof Date) return value;
  if (value instanceof RegExp) {
    return { pattern: value.source, options: value.flags };
  }
  if (typeof value === 'object') {
    if (isBsonValue(value)) {
      const bsonType = value[BSON.bsonType];
      const bson = value as BrandedBsonValue & {
        toBigInt?: () => bigint;
        toJSON?: () => unknown;
        toString: () => string;
      };
      if (
        (bsonType === 'ObjectId' || bsonType === 'Decimal128') &&
        typeof bson.toString === 'function'
      ) {
        return bson.toString();
      }
      if (bsonType === 'Long' && typeof bson.toBigInt === 'function') {
        const integer = bson.toBigInt();
        return integer >= BigInt(Number.MIN_SAFE_INTEGER) &&
          integer <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(integer)
          : integer.toString();
      }
      if (typeof bson.toJSON === 'function') {
        return serializeMongoValue(bson.toJSON());
      }
      if (bsonType === 'MinKey') return { $minKey: 1 };
      if (bsonType === 'MaxKey') return { $maxKey: 1 };
      return Object.fromEntries(
        Object.entries(bson).map(([key, nested]) => [
          key,
          serializeMongoValue(nested),
        ]),
      );
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [
        key,
        serializeMongoValue(nested),
      ]),
    );
  }
  return value;
};

@Injectable()
export class MongoDbStrategy implements IDatabaseStrategy {
  private readonly logger = new Logger(MongoDbStrategy.name);
  private readonly DEFAULT_RESULT_LIMIT = 50_000;

  private resolveResultLimit(
    payload: Record<string, unknown>,
    options?: { limit?: number; offset?: number },
  ) {
    const payloadLimit =
      typeof payload.limit === 'number'
        ? payload.limit
        : typeof (payload.options as { limit?: unknown } | undefined)?.limit ===
            'number'
          ? ((payload.options as { limit: number }).limit ?? undefined)
          : undefined;
    const requestedLimit = options?.limit ?? payloadLimit;
    const appliedLimit = Math.min(
      requestedLimit ?? this.DEFAULT_RESULT_LIMIT,
      this.DEFAULT_RESULT_LIMIT,
    );

    return {
      appliedLimit,
      limitSource:
        requestedLimit !== undefined ? 'requested' : 'protective_default',
    } as const;
  }

  async createPool(
    connectionConfig: any,
    databaseOverride?: string,
  ): Promise<MongoClient> {
    let uri = connectionConfig.url || '';
    if (
      !uri &&
      connectionConfig.host &&
      connectionConfig.host.includes('://')
    ) {
      uri = connectionConfig.host;
    }

    if (!uri) {
      let host = connectionConfig.host?.trim();
      if (!host) {
        throw new Error('Host is required for MongoDB connections.');
      }

      // DB schema stores 'username', not 'user'
      const user = connectionConfig.username || connectionConfig.user;
      const auth = user
        ? `${encodeURIComponent(user)}:${encodeURIComponent(connectionConfig.password || '')}@`
        : '';

      // Strip protocol if present in host field (common error with Atlas URIs)
      if (host.includes('://')) {
        host = host.split('://')[1];
      }

      const port = connectionConfig.port || 27017;
      const db = databaseOverride || connectionConfig.database || '';
      const protocol =
        connectionConfig.type === 'mongodb+srv' ? 'mongodb+srv' : 'mongodb';

      // Build query params
      const params: string[] = [];
      const useTls =
        connectionConfig.tls ??
        connectionConfig.ssl ??
        !isLocalDatabaseHost(host);
      if (useTls) params.push('tls=true');
      if (protocol === 'mongodb+srv') {
        params.push('retryWrites=true', 'w=majority');
      }
      const queryString = params.length > 0 ? `?${params.join('&')}` : '';

      const dbName = db ? `/${encodeURIComponent(db)}` : '/';
      const urlHost =
        host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
      uri =
        protocol === 'mongodb+srv'
          ? `${protocol}://${auth}${urlHost}${dbName}${queryString}`
          : `${protocol}://${auth}${urlHost}:${port}${dbName}${queryString}`;
    } else if (databaseOverride) {
      const parsedUri = new URL(uri);
      parsedUri.pathname = `/${encodeURIComponent(databaseOverride)}`;
      uri = parsedUri.toString();
    }

    this.logger.log(
      `[MongoDbStrategy] Connecting to: ${uri.replace(/\/\/[^@]+@/, '//***:***@')}`,
    );

    // Support timeout overrides for migration pools (0 = unlimited)
    const socketTimeout = connectionConfig.socketTimeout ?? 30000;

    const client = new MongoClient(uri, {
      serverSelectionTimeoutMS: 15000,
      connectTimeoutMS: 15000,
      socketTimeoutMS: socketTimeout || 0,
    });

    await client.connect();
    this.logger.log(`[MongoDbStrategy] Connected successfully.`);
    return client;
  }

  async closePool(client: MongoClient): Promise<void> {
    if (client) {
      await client.close();
    }
  }

  async cancelActiveQuery(_execution: unknown): Promise<boolean> {
    // MongoDB operations support maxTimeMS but no mid-flight cancellation
    // handle is exposed by the driver for this use case.
    return false;
  }

  async runStatementsInTransaction(
    client: MongoClient,
    statements: string[],
    options?: { limit?: number; offset?: number },
  ): Promise<QueryResult> {
    // The query service always passes a single statement for MongoDB, so
    // simply delegate to executeQuery.
    const last = statements[statements.length - 1];
    return this.executeQuery(client, last, options);
  }

  async executeQuery(
    client: MongoClient,
    queryPayloadStr: string,
    options?: { limit?: number; offset?: number },
  ): Promise<QueryResult> {
    let payload: any;
    try {
      payload = JSON.parse(queryPayloadStr);
    } catch (e) {
      throw new Error(
        `Invalid MongoDB query payload (must be valid JSON). Received: ${queryPayloadStr}`,
      );
    }

    // Validate top-level structure and sanitize nested operators
    validateNoSqlPayload(payload);
    const filter = sanitizeNoSql(payload.filter || {});
    const update = sanitizeNoSql(payload.update || {});
    const document = sanitizeNoSql(payload.document || {});
    const documents = Array.isArray(payload.documents)
      ? payload.documents.map((d) => sanitizeNoSql(d))
      : [];
    const pipeline = Array.isArray(payload.pipeline)
      ? payload.pipeline.map((p) => sanitizeNoSql(p))
      : [];
    const mongoOptions = sanitizeNoSql(payload.options || {});
    const timedOptions = { ...mongoOptions, maxTimeMS: 30000 };

    const db = client.db();
    const col = db.collection(payload.collection);

    let result: any;
    let rows: any[] = [];
    let columns: string[] = [];
    let truncated = false;
    let appliedLimit: number | undefined;
    let appliedOffset: number | undefined;
    let limitSource: QueryResult['limitSource'];

    switch (payload.action) {
      case 'find': {
        const limitMeta = this.resolveResultLimit(payload, options);
        appliedLimit = limitMeta.appliedLimit;
        limitSource = limitMeta.limitSource;
        const skip = Math.max(0, options?.offset ?? 0);
        appliedOffset = skip;
        result = await col
          .find(filter, mongoOptions)
          .skip(skip)
          .limit(appliedLimit + 1)
          .maxTimeMS(30000)
          .toArray();
        truncated = result.length > appliedLimit;
        rows = result.slice(0, appliedLimit);
        break;
      }
      case 'aggregate': {
        const limitMeta = this.resolveResultLimit(payload, options);
        appliedLimit = limitMeta.appliedLimit;
        limitSource = limitMeta.limitSource;
        const aggregateOptions = { ...mongoOptions };
        if ('limit' in aggregateOptions) {
          delete aggregateOptions.limit;
        }

        const skip = Math.max(0, options?.offset ?? 0);
        appliedOffset = skip;
        const aggregateCursor = col
          .aggregate(pipeline, aggregateOptions)
          .maxTimeMS(30000)
          .skip(skip)
          .limit(appliedLimit + 1);
        result = await aggregateCursor.toArray();
        truncated = result.length > appliedLimit;
        rows = result.slice(0, appliedLimit);
        break;
      }
      case 'count':
        result = await col.countDocuments(filter, {
          ...timedOptions,
        });
        rows = [{ count: result }];
        break;
      case 'insertOne':
        result = await col.insertOne(document, timedOptions);
        rows = [{ insertedId: result.insertedId.toString() }];
        break;
      case 'insertMany':
        result = await col.insertMany(documents, timedOptions);
        rows = [{ insertedCount: result.insertedCount }];
        break;
      case 'updateOne':
        result = await col.updateOne(filter, update, timedOptions);
        rows = [
          {
            matchedCount: result.matchedCount,
            modifiedCount: result.modifiedCount,
          },
        ];
        break;
      case 'updateMany':
        result = await col.updateMany(filter, update, timedOptions);
        rows = [
          {
            matchedCount: result.matchedCount,
            modifiedCount: result.modifiedCount,
          },
        ];
        break;
      case 'deleteOne':
        result = await col.deleteOne(filter, timedOptions);
        rows = [{ deletedCount: result.deletedCount }];
        break;
      case 'deleteMany':
        result = await col.deleteMany(filter, timedOptions);
        rows = [{ deletedCount: result.deletedCount }];
        break;
      case 'distinct': {
        const distinctField = payload.field;
        if (!distinctField || typeof distinctField !== 'string') {
          throw new Error('Distinct action requires a "field" parameter.');
        }
        result = await col.distinct(distinctField, filter, {
          ...timedOptions,
        });
        rows = result.map((value: unknown) => ({ value }));
        break;
      }
      default:
        throw new Error(`Unsupported MongoDB action: ${payload.action}`);
    }

    const colSet = new Set<string>();
    for (const row of rows.slice(0, 50)) {
      Object.keys(row).forEach((k) => colSet.add(k));
    }
    columns = Array.from(colSet);

    rows = rows.map(serializeMongoValue);

    return {
      rows,
      columns,
      rowCount: rows.length,
      truncated: truncated || undefined,
      hasNextPage: truncated || undefined,
      appliedLimit,
      appliedOffset,
      limitSource,
    };
  }

  async updateRow(
    client: MongoClient,
    params: UpdateRowParams,
  ): Promise<{ success: boolean; rowCount: number }> {
    const db = client.db();
    const col = db.collection(params.table);

    const updatesCpy = { ...params.updates };
    delete updatesCpy._id;

    const pkValue = params.pkValue;
    const filter =
      params.pkColumn === '_id' &&
      typeof pkValue === 'string' &&
      ObjectId.isValid(pkValue)
        ? { _id: new ObjectId(pkValue) }
        : { [params.pkColumn]: pkValue };
    const result = await col.updateOne(filter, { $set: updatesCpy });
    return {
      success: result.acknowledged,
      rowCount: result.modifiedCount,
    };
  }

  async insertRow(
    client: MongoClient,
    params: InsertRowParams,
  ): Promise<{ success: boolean; rowCount: number }> {
    const db = client.db();
    const col = db.collection(params.table);
    const res = await col.insertOne(params.data);
    return { success: res.acknowledged, rowCount: res.acknowledged ? 1 : 0 };
  }

  async deleteRows(
    client: MongoClient,
    params: any,
  ): Promise<{ success: boolean; rowCount: number }> {
    const db = client.db();
    const col = db.collection(params.table);
    const values = params.pkValues.map((v) => {
      if (
        params.pkColumn === '_id' &&
        typeof v === 'string' &&
        ObjectId.isValid(v)
      ) {
        return new ObjectId(v);
      }
      return v;
    });
    const filter = { [params.pkColumn]: { $in: values } };
    const res = await col.deleteMany(filter);
    return { success: res.acknowledged, rowCount: res.deletedCount };
  }

  async importData(
    client: MongoClient,
    params: { schema: string; table: string; data: any[] },
  ): Promise<{ success: boolean; rowCount: number }> {
    const db = client.db();
    const col = db.collection(params.table);

    if (!params.data || params.data.length === 0)
      return { success: true, rowCount: 0 };

    const res = await col.insertMany(params.data);
    return { success: res.acknowledged, rowCount: res.insertedCount };
  }

  async exportStream(
    client: MongoClient,
    schema: string,
    table: string,
  ): Promise<any> {
    const db = client.db();
    const col = db.collection(table);
    return col.find().stream();
  }

  buildAlterTableSql(quotedTable: string, op: any): string {
    throw new Error('Not applicable for MongoDB');
  }

  quoteIdentifier(name: string): string {
    return name;
  }

  quoteTable(schema: string | undefined, table: string): string {
    return table;
  }

  async createDatabase(client: MongoClient, name: string): Promise<void> {
    const db = client.db(name);
    await db.createCollection('_init');
    await db.collection('_init').drop();
  }

  async dropDatabase(client: MongoClient, name: string): Promise<void> {
    await client.db(name).dropDatabase();
  }

  async getDatabases(client: MongoClient): Promise<TreeNodeResult[]> {
    try {
      const adminDb = client.db().admin();
      const result = await adminDb.listDatabases();
      return result.databases.map((db: any) => ({
        id: `db:${db.name}`,
        name: db.name,
        type: 'database',
        parentId: 'root',
        hasChildren: true,
      }));
    } catch (error) {
      this.logger.warn(
        '[MongoDbStrategy] listDatabases failed, falling back to current db:',
        error instanceof Error ? error.message : 'Unknown error',
      );
      const currentDb = client.db().databaseName;
      return [
        {
          id: `db:${currentDb}`,
          name: currentDb,
          type: 'database',
          parentId: 'root',
          hasChildren: true,
        },
      ];
    }
  }

  async getSchemas(
    client: MongoClient,
    dbName?: string,
  ): Promise<TreeNodeResult[]> {
    // Pseudo schema 'public' to satisfy the client's current tree structure expectation
    const dbId = `db:${dbName || 'default'}`;
    return [
      {
        id: `${dbId}.schema:public`,
        name: 'public',
        type: 'schema',
        parentId: dbId,
        hasChildren: true,
      },
    ];
  }

  async getTables(
    client: MongoClient,
    schema: string,
    dbName?: string,
  ): Promise<TreeNodeResult[]> {
    const db = dbName ? client.db(dbName) : client.db();
    const collections = await db.listCollections().toArray();
    const parentId = `db:${dbName || 'default'}.schema:${schema}`;
    return collections.map((col) => ({
      id: `${parentId}.collection:${col.name}`,
      name: col.name,
      type: 'collection',
      parentId: parentId,
      hasChildren: true, // For MongoDB, tables (collections) have columns/fields as children in this app's architecture
    }));
  }

  async getViews(
    client: MongoClient,
    schema: string,
    dbName?: string,
  ): Promise<TreeNodeResult[]> {
    return [];
  }

  async getFunctions(
    client: MongoClient,
    schema: string,
    dbName?: string,
  ): Promise<TreeNodeResult[]> {
    return [];
  }

  async getFunctionParameters(
    client: MongoClient,
    schema: string,
    func: string,
  ): Promise<ColumnInfo[]> {
    return [];
  }

  async getColumns(
    client: MongoClient,
    schema: string,
    table: string,
    dbName?: string,
  ): Promise<ColumnInfo[]> {
    const db = dbName ? client.db(dbName) : client.db();
    const MAX_DEPTH = 2;
    const MAX_COLUMNS = 40;
    const SAMPLE_SIZE = 20;

    const docs = await db
      .collection(table)
      .find({})
      .limit(SAMPLE_SIZE)
      .toArray();
    const colsMap = new Map<string, ColumnInfo>();

    const processValue = (prefix: string, value: any, depth: number) => {
      if (value === null || value === undefined) return;
      if (colsMap.size >= MAX_COLUMNS) return;
      const type = inferType(value);

      if (!colsMap.has(prefix)) {
        colsMap.set(prefix, {
          name: prefix,
          type: type,
          isNullable: true,
          defaultValue: null,
          isPrimaryKey: prefix === '_id',
          pkConstraintName: prefix === '_id' ? 'PK' : null,
        });
      }

      if (depth >= MAX_DEPTH) return;

      if (
        type === 'object' &&
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        !(value instanceof Date) &&
        !(value instanceof RegExp)
      ) {
        for (const key of Object.keys(value)) {
          if (colsMap.size >= MAX_COLUMNS) break;
          processValue(`${prefix}.${key}`, value[key], depth + 1);
        }
      } else if (type === 'array' && Array.isArray(value) && value.length > 0) {
        const firstObj = value.find(
          (item: unknown) => item !== null && inferType(item) === 'object',
        );
        if (firstObj) {
          for (const key of Object.keys(firstObj)) {
            if (colsMap.size >= MAX_COLUMNS) break;
            processValue(`${prefix}[].${key}`, firstObj[key], depth + 1);
          }
        }
      }
    };

    for (const doc of docs) {
      for (const key of Object.keys(doc)) {
        if (colsMap.size >= MAX_COLUMNS) break;
        processValue(key, doc[key], 0);
      }
    }

    if (!colsMap.has('_id')) {
      colsMap.set('_id', {
        name: '_id',
        type: 'objectId',
        isNullable: false,
        defaultValue: null,
        isPrimaryKey: true,
        pkConstraintName: 'PK',
      });
    }

    return Array.from(colsMap.values());
  }

  async getIndexes(
    client: MongoClient,
    _schema: string,
    table: string,
    dbName?: string,
  ): Promise<TreeNodeResult[]> {
    const db = dbName ? client.db(dbName) : client.db();
    const indexes = await db.collection(table).indexes();
    const parentId = dbName
      ? `db:${dbName}.schema:public.collection:${table}.folder:indexes`
      : `schema:public.collection:${table}.folder:indexes`;

    return indexes.map((idx) => ({
      id: `${parentId}.index:${idx.name}`,
      name: idx.name || 'unnamed',
      type: 'index',
      parentId,
      hasChildren: false,
      metadata: {
        unique: !!idx.unique,
        key: idx.key,
      },
    }));
  }

  async getTriggers(
    _client: MongoClient,
    _schema: string,
    _table: string,
    _dbName?: string,
  ): Promise<TreeNodeResult[]> {
    return [];
  }

  async getConstraints(
    _client: MongoClient,
    _schema: string,
    _table: string,
    _dbName?: string,
  ): Promise<TreeNodeResult[]> {
    return [];
  }

  async getFullMetadata(
    client: MongoClient,
    schema: string,
    table: string,
    dbName?: string,
  ): Promise<FullTableMetadata> {
    const db = dbName ? client.db(dbName) : client.db();
    const cols = await this.getColumns(client, schema, table, dbName);

    let count = 0;
    let indexes: any[] = [];
    try {
      count = await db.collection(table).estimatedDocumentCount();
      indexes = await db.collection(table).indexes();
    } catch (e) {
      // Collection may not exist or be inaccessible; proceed with defaults
    }

    return {
      columns: cols,
      indices: indexes.map((idx) => ({
        name: idx.name,
        columns: Object.keys(idx.key),
        isUnique: !!idx.unique,
        isPrimary: idx.name === '_id_',
      })),
      rowCount: count,
    };
  }

  async getRelationships(
    client: MongoClient,
    dbName?: string,
  ): Promise<Relationship[]> {
    const db = dbName ? client.db(dbName) : client.db();
    const relationships: Relationship[] = [];

    try {
      const collections = await db.listCollections().toArray();
      const collectionNames = collections.map((c) => c.name);

      // Process collections in parallel batches of 3, with only 10 docs each
      // (we only need field name patterns, not full data)
      const batchSize = 3;
      for (let i = 0; i < collectionNames.length; i += batchSize) {
        const batch = collectionNames.slice(i, i + batchSize);
        await Promise.all(
          batch.map(async (colName) => {
            const docs = await db
              .collection(colName)
              .find({})
              .limit(10)
              .toArray();
            const possibleRelations = new Map<string, string>(); // column -> target table

            for (const doc of docs) {
              for (const key of Object.keys(doc)) {
                // Heuristic: Key ends with 'Id' or '_id', and type is objectId or string
                if (
                  key.length >= 3 &&
                  (key.endsWith('Id') || key.endsWith('_id')) &&
                  key !== '_id'
                ) {
                  const prefix = key
                    .replace(/Id$/, '')
                    .replace(/_id$/, '')
                    .toLowerCase();
                  // Look for matching collection (exact prefix, or prefix + 's', or prefix + 'es')
                  const targetMatch = collectionNames.find(
                    (c) =>
                      c.toLowerCase() === prefix ||
                      c.toLowerCase() === prefix + 's' ||
                      c.toLowerCase() === prefix + 'es',
                  );

                  if (targetMatch && !possibleRelations.has(key)) {
                    possibleRelations.set(key, targetMatch);
                  }
                }
              }
            }

            // Push inferred relations
            for (const [colKey, targetTable] of possibleRelations.entries()) {
              relationships.push({
                constraint_name: `vfk_${colName}_${colKey}`,
                source_table: colName,
                source_column: colKey,
                target_table: targetTable,
                target_column: '_id',
              });
            }
          }),
        );
      }
    } catch (e) {
      this.logger.warn(
        '[MongoDbStrategy] Failed to infer MongoDB relationships',
        e instanceof Error ? e.message : 'Unknown error',
      );
    }

    return relationships;
  }

  async getDatabaseMetrics(client: MongoClient): Promise<DatabaseMetrics> {
    const db = client.db();
    let tableCount = 0;
    let sizeBytes = 0;
    try {
      const stats = await db.command({ dbStats: 1 });
      tableCount = stats.collections || 0;
      sizeBytes = stats.dataSize || 0;
    } catch (e) {
      // dbStats may fail on restricted databases; keep defaults
    }

    return {
      tableCount,
      sizeBytes,
      activeConnections: 1,
      topTables: [],
      tableTypes: [{ type: 'Collection', count: tableCount }],
    };
  }

  // ─── Polymorphic Tree & Seed ───

  async getHierarchyNodes(
    client: MongoClient,
    parentId: string | null,
    parsedParams: any,
    connectionInfo: any,
  ): Promise<TreeNodeResult[]> {
    if (!parentId) {
      return this.getDatabases(client);
    }
    return [];
  }

  async seedData(
    client: MongoClient,
    options?: QueryExecutionOptions,
  ): Promise<QueryResult> {
    const db = client.db();
    const usersCol = db.collection('users');
    const productsCol = db.collection('products');

    const existingUsers = await usersCol.countDocuments();
    if (existingUsers === 0) {
      await usersCol.insertMany([
        {
          name: 'Alice Johnson',
          email: 'alice@example.com',
          created_at: new Date(),
        },
        { name: 'Bob Smith', email: 'bob@example.com', created_at: new Date() },
        {
          name: 'Charlie Brown',
          email: 'charlie@example.com',
          created_at: new Date(),
        },
      ]);
      await options?.onMutation?.();
    }

    const existingProducts = await productsCol.countDocuments();
    if (existingProducts === 0) {
      await productsCol.insertMany([
        { name: 'Laptop', price: 999.99, stock: 10 },
        { name: 'Mouse', price: 25.5, stock: 100 },
        { name: 'Keyboard', price: 50.0, stock: 50 },
      ]);
      await options?.onMutation?.();
    }

    return {
      rows: [{ message: 'Seed data inserted successfully' }],
      columns: ['message'],
      rowCount: 1,
    };
  }
  async getSampleRows(
    client: MongoClient,
    schema: string,
    table: string,
    limit: number,
  ): Promise<Record<string, unknown>[]> {
    const db = client.db();
    const rows = await db.collection(table).find({}).limit(limit).toArray();
    return rows.map((row) => {
      const cleanRow = { ...row };
      for (const key of Object.keys(cleanRow)) {
        const value = cleanRow[key];
        if (isBsonValue(value) && value[BSON.bsonType] === 'ObjectId') {
          cleanRow[key] = serializeMongoValue(value);
        }
      }
      return cleanRow;
    });
  }
}
