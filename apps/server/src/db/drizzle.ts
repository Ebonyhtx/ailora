/**
 * Synchronous Drizzle ORM driver bound directly to Node.js built-in `node:sqlite` (`DatabaseSync`)
 * with zero `better-sqlite3` dependency (ADR-0001 / ADR-0115).
 */
import type {
  DatabaseSync,
  SQLInputValue,
  StatementResultingChanges,
  StatementSync,
} from 'node:sqlite';
import { Column } from 'drizzle-orm/column';
import { entityKind, is } from 'drizzle-orm/entity';
import { NoopLogger, type Logger } from 'drizzle-orm/logger';
import {
  createTableRelationsHelpers,
  extractTablesRelationalConfig,
  type ExtractTablesWithRelations,
  type RelationalSchemaConfig,
  type TablesRelationalConfig,
} from 'drizzle-orm/relations';
import { fillPlaceholders, SQL, sql, type Query } from 'drizzle-orm/sql';
import { Subquery } from 'drizzle-orm/subquery';
import { getTableName } from 'drizzle-orm/table';
import { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core/db';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core/dialect';
import type { SelectedFieldsOrdered } from 'drizzle-orm/sqlite-core/query-builders/select.types';
import {
  SQLitePreparedQuery,
  SQLiteSession,
  SQLiteTransaction,
  type PreparedQueryConfig,
  type SQLiteExecuteMethod,
} from 'drizzle-orm/sqlite-core/session';
import { ailoraDrizzleSchema, type AiloraDrizzleSchema } from './schema.js';
import { isInImmediateTx, withImmediateTx } from './tx.js';

function normalizeParam(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    return value;
  }
  if (value instanceof Uint8Array) return value;
  return String(value);
}

function mapOrderedRow(
  columns: SelectedFieldsOrdered,
  row: readonly unknown[],
  joinsNotNullableMap?: Record<string, boolean>,
): Record<string, unknown> {
  const nullifyMap: Record<string, string | false> = {};
  const result: Record<string, unknown> = {};

  for (let columnIndex = 0; columnIndex < columns.length; columnIndex += 1) {
    const { path, field } = columns[columnIndex]!;
    let decoder: { mapFromDriverValue(value: unknown): unknown };
    if (is(field, Column)) {
      decoder = field;
    } else if (is(field, SQL)) {
      decoder = (field as unknown as { decoder: typeof decoder }).decoder;
    } else if (is(field, Subquery)) {
      decoder = (field as unknown as { _: { sql: { decoder: typeof decoder } } })._.sql.decoder;
    } else {
      decoder = (field as unknown as { sql: { decoder: typeof decoder } }).sql.decoder;
    }

    let node: Record<string, unknown> = result;
    for (let i = 0; i < path.length; i += 1) {
      const key = path[i]!;
      if (i < path.length - 1) {
        if (!(key in node) || typeof node[key] !== 'object' || node[key] === null) {
          node[key] = {};
        }
        node = node[key] as Record<string, unknown>;
      } else {
        const rawValue = row[columnIndex];
        const value = rawValue === null ? null : decoder.mapFromDriverValue(rawValue);
        node[key] = value;
        if (joinsNotNullableMap && is(field, Column) && path.length === 2) {
          const objectName = path[0]!;
          if (!(objectName in nullifyMap)) {
            nullifyMap[objectName] = value === null ? getTableName(field.table) : false;
          } else if (
            typeof nullifyMap[objectName] === 'string' &&
            nullifyMap[objectName] !== getTableName(field.table)
          ) {
            nullifyMap[objectName] = false;
          }
        }
      }
    }
  }

  if (joinsNotNullableMap) {
    for (const [objectName, tableName] of Object.entries(nullifyMap)) {
      if (typeof tableName === 'string' && !joinsNotNullableMap[tableName]) {
        result[objectName] = null;
      }
    }
  }

  return result;
}

class NodeSqlitePreparedQuery<
  T extends PreparedQueryConfig = PreparedQueryConfig,
> extends SQLitePreparedQuery<{
  type: 'sync';
  run: StatementResultingChanges;
  all: T['all'];
  get: T['get'];
  values: T['values'];
  execute: T['execute'];
}> {
  static override readonly [entityKind] = 'NodeSqlitePreparedQuery';
  declare joinsNotNullableMap?: Record<string, boolean>;

  constructor(
    private readonly stmt: StatementSync,
    query: Query,
    private readonly logger: Logger,
    private readonly fields: SelectedFieldsOrdered | undefined,
    executeMethod: SQLiteExecuteMethod,
    private readonly _isResponseInArrayMode: boolean,
    private readonly customResultMapper?: ((rows: unknown[][]) => unknown) | undefined,
  ) {
    super('sync', executeMethod, query);
  }

  private bindParams(placeholderValues?: Record<string, unknown>): SQLInputValue[] {
    const raw = fillPlaceholders(this.query.params, placeholderValues ?? {});
    this.logger.logQuery(this.query.sql, raw);
    return raw.map(normalizeParam);
  }

  run(placeholderValues?: Record<string, unknown>): StatementResultingChanges {
    const params = this.bindParams(placeholderValues);
    return this.stmt.run(...params);
  }

  all(placeholderValues?: Record<string, unknown>): T['all'] {
    const { fields, joinsNotNullableMap, customResultMapper } = this;
    if (!fields && !customResultMapper) {
      const params = this.bindParams(placeholderValues);
      this.stmt.setReturnArrays(false);
      return this.stmt.all(...params) as T['all'];
    }
    const rows = this.values(placeholderValues) as unknown[][];
    if (customResultMapper) {
      return customResultMapper(rows) as T['all'];
    }
    return rows.map((row) => mapOrderedRow(fields!, row, joinsNotNullableMap)) as T['all'];
  }

  get(placeholderValues?: Record<string, unknown>): T['get'] {
    const params = this.bindParams(placeholderValues);
    const { fields, joinsNotNullableMap, customResultMapper } = this;
    if (!fields && !customResultMapper) {
      this.stmt.setReturnArrays(false);
      return this.stmt.get(...params) as T['get'];
    }
    this.stmt.setReturnArrays(true);
    const row = this.stmt.get(...params) as unknown[] | undefined;
    if (!row) return undefined as T['get'];
    if (customResultMapper) {
      return customResultMapper([row]) as T['get'];
    }
    return mapOrderedRow(fields!, row, joinsNotNullableMap) as T['get'];
  }

  values(placeholderValues?: Record<string, unknown>): T['values'] {
    const params = this.bindParams(placeholderValues);
    this.stmt.setReturnArrays(true);
    return this.stmt.all(...params) as T['values'];
  }

  isResponseInArrayMode(): boolean {
    return this._isResponseInArrayMode;
  }
}

class NodeSqliteTransaction<
  TFullSchema extends Record<string, unknown>,
  TSchema extends TablesRelationalConfig,
> extends SQLiteTransaction<'sync', StatementResultingChanges, TFullSchema, TSchema> {
  static override readonly [entityKind] = 'NodeSqliteTransaction';

  constructor(
    private readonly txDialect: SQLiteSyncDialect,
    private readonly txSession: SQLiteSession<
      'sync',
      StatementResultingChanges,
      TFullSchema,
      TSchema
    >,
    schema: RelationalSchemaConfig<TSchema> | undefined,
    nestedIndex = 0,
  ) {
    super('sync', txDialect, txSession, schema, nestedIndex);
  }

  override transaction<T>(transaction: (tx: NodeSqliteTransaction<TFullSchema, TSchema>) => T): T {
    const savepointName = `sp${this.nestedIndex}`;
    const tx = new NodeSqliteTransaction<TFullSchema, TSchema>(
      this.txDialect,
      this.txSession,
      this.schema,
      this.nestedIndex + 1,
    );
    this.txSession.run(sql.raw(`savepoint ${savepointName}`));
    try {
      const result = transaction(tx);
      this.txSession.run(sql.raw(`release savepoint ${savepointName}`));
      return result;
    } catch (err) {
      try {
        this.txSession.run(sql.raw(`rollback to savepoint ${savepointName}`));
        this.txSession.run(sql.raw(`release savepoint ${savepointName}`));
      } catch {
        // preserve original error
      }
      throw err;
    }
  }
}

class NodeSqliteSession<
  TFullSchema extends Record<string, unknown>,
  TSchema extends TablesRelationalConfig,
> extends SQLiteSession<'sync', StatementResultingChanges, TFullSchema, TSchema> {
  static override readonly [entityKind] = 'NodeSqliteSession';

  private readonly logger: Logger;
  private savepointSeq = 0;

  constructor(
    private readonly client: DatabaseSync,
    private readonly syncDialect: SQLiteSyncDialect,
    private readonly schema: RelationalSchemaConfig<TSchema> | undefined,
    options: { readonly logger?: Logger | undefined } = {},
  ) {
    super(syncDialect);
    this.logger = options.logger ?? new NoopLogger();
  }

  prepareQuery<T extends PreparedQueryConfig = PreparedQueryConfig>(
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
    executeMethod: SQLiteExecuteMethod,
    isResponseInArrayMode: boolean,
    customResultMapper?: (rows: unknown[][]) => unknown,
  ): NodeSqlitePreparedQuery<T> {
    const stmt = this.client.prepare(query.sql);
    return new NodeSqlitePreparedQuery<T>(
      stmt,
      query,
      this.logger,
      fields,
      executeMethod,
      isResponseInArrayMode,
      customResultMapper,
    );
  }

  override transaction<T>(transaction: (tx: NodeSqliteTransaction<TFullSchema, TSchema>) => T): T {
    const tx = new NodeSqliteTransaction<TFullSchema, TSchema>(this.syncDialect, this, this.schema);
    if (isInImmediateTx(this.client)) {
      this.savepointSeq += 1;
      const sp = `sp_drizzle_${this.savepointSeq}`;
      this.client.exec(`SAVEPOINT ${sp}`);
      try {
        const result = transaction(tx);
        this.client.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        try {
          this.client.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.client.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch {
          // preserve original error
        }
        throw err;
      }
    }
    return withImmediateTx(this.client, () => transaction(tx));
  }
}

export class NodeSqliteDatabase<
  TSchema extends Record<string, unknown> = AiloraDrizzleSchema,
> extends BaseSQLiteDatabase<'sync', StatementResultingChanges, TSchema> {
  static override readonly [entityKind] = 'NodeSqliteDatabase';
}

export type AiloraDrizzleDb = NodeSqliteDatabase<AiloraDrizzleSchema>;

/**
 * Wraps an existing `node:sqlite` `DatabaseSync` handle with a typed synchronous Drizzle ORM
 * query client sharing the exact same SQLite connection, WAL mode, and transaction boundary.
 */
export function createDrizzleDb(
  client: DatabaseSync,
  options: { readonly logger?: Logger | undefined } = {},
): AiloraDrizzleDb {
  const dialect = new SQLiteSyncDialect();
  type AiloraTablesConfig = ExtractTablesWithRelations<AiloraDrizzleSchema>;
  const tablesConfig = extractTablesRelationalConfig(
    ailoraDrizzleSchema,
    createTableRelationsHelpers,
  );
  const schemaConfig: RelationalSchemaConfig<AiloraTablesConfig> = {
    fullSchema: ailoraDrizzleSchema,
    schema: tablesConfig.tables as AiloraTablesConfig,
    tableNamesMap: tablesConfig.tableNamesMap,
  };
  const session = new NodeSqliteSession<AiloraDrizzleSchema, AiloraTablesConfig>(
    client,
    dialect,
    schemaConfig,
    options,
  );
  return new NodeSqliteDatabase<AiloraDrizzleSchema>('sync', dialect, session, schemaConfig);
}
