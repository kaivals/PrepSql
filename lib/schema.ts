import type { DatabaseConnection, SchemaTable } from "./types";
import { getOrCreatePool } from "./database";
import type { SqliteAdapter } from "./sqlite-adapter";
import { logQueryStep } from "./query-logger";

// --- Query Wrappers for Schema Discovery Logging ---

async function runSQLiteAll(db: SqliteAdapter, sql: string): Promise<any[]> {
  const startTime = performance.now();
  return new Promise((resolve, reject) => {
    db.all(sql, (err: Error | null, rows: any[]) => {
      const duration = Math.round(performance.now() - startTime);
      logQueryStep({
        type: "schema_discovery",
        sql,
        success: !err,
        executionTime: duration,
        error: err
          ? err instanceof Error
            ? err.message
            : String(err)
          : undefined,
      });
      if (err) reject(err);
      else resolve(rows || []);
    });
  });
}

async function runSQLiteGet(
  db: SqliteAdapter,
  sql: string,
  params: any[] = [],
): Promise<any> {
  const startTime = performance.now();
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err: Error | null, row: any) => {
      const duration = Math.round(performance.now() - startTime);
      logQueryStep({
        type: "schema_discovery",
        sql:
          sql +
          (params.length > 0 ? ` [params: ${JSON.stringify(params)}]` : ""),
        success: !err,
        executionTime: duration,
        error: err
          ? err instanceof Error
            ? err.message
            : String(err)
          : undefined,
      });
      if (err) reject(err);
      else resolve(row);
    });
  });
}

async function runPostgresQuery(
  pool: any,
  sql: string,
  params: any[] = [],
): Promise<any> {
  const startTime = performance.now();
  try {
    const res = await pool.query(sql, params);
    const duration = Math.round(performance.now() - startTime);
    logQueryStep({
      type: "schema_discovery",
      sql:
        sql + (params.length > 0 ? ` [params: ${JSON.stringify(params)}]` : ""),
      success: true,
      executionTime: duration,
    });
    return res;
  } catch (err) {
    const duration = Math.round(performance.now() - startTime);
    logQueryStep({
      type: "schema_discovery",
      sql:
        sql + (params.length > 0 ? ` [params: ${JSON.stringify(params)}]` : ""),
      success: false,
      executionTime: duration,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

async function runMySQLQuery(
  connection: any,
  sql: string,
  params: any[] = [],
): Promise<any> {
  const startTime = performance.now();
  try {
    const [rows, fields] = await connection.query(sql, params);
    const duration = Math.round(performance.now() - startTime);
    logQueryStep({
      type: "schema_discovery",
      sql:
        sql + (params.length > 0 ? ` [params: ${JSON.stringify(params)}]` : ""),
      success: true,
      executionTime: duration,
    });
    return [rows, fields];
  } catch (err) {
    const duration = Math.round(performance.now() - startTime);
    logQueryStep({
      type: "schema_discovery",
      sql:
        sql + (params.length > 0 ? ` [params: ${JSON.stringify(params)}]` : ""),
      success: false,
      executionTime: duration,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

// --- Public Introspection API ---

export async function introspectSchema(
  connection: DatabaseConnection,
): Promise<SchemaTable[]> {
  const pool = await getOrCreatePool(connection);

  if (connection.type === "sqlite") {
    return introspectSQLite(pool as any);
  }
  if (connection.type === "postgresql") {
    return introspectPostgres(pool as any);
  }
  return introspectMySQL(pool as any);
}

async function introspectSQLite(db: SqliteAdapter): Promise<SchemaTable[]> {
  const tables = await runSQLiteAll(
    db,
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );

  const result: SchemaTable[] = [];

  for (const table of tables) {
    const columns = await runSQLiteAll(
      db,
      `PRAGMA table_info("${table.name}")`,
    );
    const fks = await runSQLiteAll(
      db,
      `PRAGMA foreign_key_list("${table.name}")`,
    );

    const fkMap = new Map<string, { table: string; column: string }>();
    fks.forEach((fk) => {
      fkMap.set(fk.from, { table: fk.table, column: fk.to });
    });

    const indexesList = await runSQLiteAll(
      db,
      `PRAGMA index_list("${table.name}")`,
    );

    const uniqueCols = new Set<string>();
    for (const idx of indexesList) {
      if (idx.unique === 1) {
        const idxCols = await runSQLiteAll(
          db,
          `PRAGMA index_info("${idx.name}")`,
        );
        idxCols.forEach((col) => {
          uniqueCols.add(col.name);
        });
      }
    }

    const sqlRow = await runSQLiteGet(
      db,
      `SELECT sql FROM sqlite_master WHERE type='table' AND name=$1`,
      [table.name],
    );
    const tableSql = (sqlRow?.sql || "").toLowerCase();

    const countRow = await runSQLiteGet(
      db,
      `SELECT COUNT(*) as count FROM "${table.name}"`,
    );

    result.push({
      name: table.name,
      columns: columns.map((c: any) => {
        const isPk = c.pk > 0;
        const isAuto = isPk && tableSql.includes("autoincrement");
        return {
          name: c.name,
          type: c.type,
          nullable: c.notnull === 0,
          defaultValue: c.dflt_value,
          primaryKey: isPk,
          unique: uniqueCols.has(c.name),
          autoIncrement: isAuto,
          foreignKey: fkMap.get(c.name) || null,
        };
      }),
      rowCount: countRow?.count ?? 0,
      indexes: indexesList.map((i: any) => i.name),
    });
  }

  return result;
}

// One round trip per query kind for the whole schema (not per table): remote
// DBs with 100+ tables otherwise take minutes.
async function introspectPostgres(pool: any): Promise<SchemaTable[]> {
  // Sequential on purpose: some read-only roles cap connections (e.g. 5), and
  // 4 round trips is still ~1s on a remote DB.
  const results = [];
  for (const sql of [
    // ponytail: row count is the planner estimate (reltuples), exact COUNT(*)
    // per table is far too slow on large DBs. -1 = never analyzed → 0.
    `SELECT c.relname AS table_name,
                GREATEST(c.reltuples, 0)::bigint AS row_estimate
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r'
         ORDER BY c.relname`,
    `SELECT
            cl.relname                                       AS table_name,
            a.attname                                        AS column_name,
            pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
            NOT a.attnotnull                                 AS is_nullable,
            pg_catalog.pg_get_expr(d.adbin, d.adrelid)      AS column_default,
            EXISTS (
              SELECT 1 FROM pg_catalog.pg_index ix
              WHERE ix.indrelid = a.attrelid
                AND a.attnum = ANY(ix.indkey)
                AND ix.indisprimary
            ) AS is_primary,
            EXISTS (
              SELECT 1 FROM pg_catalog.pg_index ix
              WHERE ix.indrelid = a.attrelid
                AND a.attnum = ANY(ix.indkey)
                AND ix.indisunique
                AND NOT ix.indisprimary
            ) AS is_unique,
            (
              pg_catalog.pg_get_expr(d.adbin, d.adrelid) ILIKE 'nextval(%'
              OR a.attidentity != ''
            ) AS is_identity
         FROM pg_catalog.pg_attribute a
         JOIN pg_catalog.pg_class     cl ON cl.oid = a.attrelid
         JOIN pg_catalog.pg_namespace n  ON n.oid  = cl.relnamespace
         LEFT JOIN pg_catalog.pg_attrdef d
           ON d.adrelid = a.attrelid AND d.adnum = a.attnum
         WHERE n.nspname = 'public'
           AND cl.relkind = 'r'
           AND a.attnum > 0
           AND NOT a.attisdropped
         ORDER BY cl.relname, a.attnum`,
    `SELECT
            src.relname  AS table_name,
            sa.attname   AS column_name,
            dst.relname  AS foreign_table,
            da.attname   AS foreign_column
         FROM pg_catalog.pg_constraint con
         JOIN pg_catalog.pg_class     src ON src.oid = con.conrelid
         JOIN pg_catalog.pg_namespace n   ON n.oid   = src.relnamespace
         JOIN pg_catalog.pg_class     dst ON dst.oid = con.confrelid
         CROSS JOIN LATERAL unnest(con.conkey, con.confkey) AS k(src_att, dst_att)
         JOIN pg_catalog.pg_attribute sa
           ON sa.attrelid = con.conrelid AND sa.attnum = k.src_att
         JOIN pg_catalog.pg_attribute da
           ON da.attrelid = con.confrelid AND da.attnum = k.dst_att
         WHERE con.contype = 'f' AND n.nspname = 'public'`,
    `SELECT tablename, indexname FROM pg_indexes WHERE schemaname = 'public'`,
  ]) {
    results.push(await runPostgresQuery(pool, sql));
  }
  const [tablesResult, columnsResult, fksResult, indexesResult] = results;

  const byTable = new Map<string, SchemaTable>();
  for (const t of tablesResult.rows) {
    byTable.set(t.table_name, {
      name: t.table_name,
      columns: [],
      rowCount: Number(t.row_estimate) || 0,
      indexes: [],
    });
  }

  const fkMap = new Map<string, { table: string; column: string }>();
  for (const fk of fksResult.rows) {
    fkMap.set(`${fk.table_name}.${fk.column_name}`, {
      table: fk.foreign_table,
      column: fk.foreign_column,
    });
  }

  for (const c of columnsResult.rows) {
    byTable.get(c.table_name)?.columns.push({
      name: c.column_name,
      type: c.data_type,
      nullable: c.is_nullable,
      defaultValue: c.column_default,
      primaryKey: c.is_primary,
      unique: c.is_unique,
      autoIncrement: c.is_identity,
      foreignKey: fkMap.get(`${c.table_name}.${c.column_name}`) || null,
    });
  }

  for (const i of indexesResult.rows) {
    byTable.get(i.tablename)?.indexes?.push(i.indexname);
  }

  return [...byTable.values()];
}

async function introspectMySQL(pool: any): Promise<SchemaTable[]> {
  const connection = await pool.getConnection();
  try {
    // Same idea as Postgres: 4 whole-schema queries instead of 4 per table.
    // ponytail: rowCount is information_schema's estimate (InnoDB), not COUNT(*).
    const [tables] = await runMySQLQuery(
      connection,
      `SELECT TABLE_NAME AS table_name, TABLE_ROWS AS row_estimate
       FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE()
       ORDER BY TABLE_NAME`,
    );
    const [columns] = await runMySQLQuery(
      connection,
      `SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, IS_NULLABLE,
              COLUMN_DEFAULT, COLUMN_KEY, EXTRA
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
       ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    );
    const [fks] = await runMySQLQuery(
      connection,
      `SELECT TABLE_NAME, COLUMN_NAME,
              REFERENCED_TABLE_NAME AS foreign_table,
              REFERENCED_COLUMN_NAME AS foreign_column
       FROM information_schema.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL`,
    );
    const [indexes] = await runMySQLQuery(
      connection,
      `SELECT DISTINCT TABLE_NAME, INDEX_NAME
       FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE()`,
    );

    const byTable = new Map<string, SchemaTable>();
    for (const t of tables as any[]) {
      byTable.set(t.table_name, {
        name: t.table_name,
        columns: [],
        rowCount: Number(t.row_estimate) || 0,
        indexes: [],
      });
    }

    const fkMap = new Map<string, { table: string; column: string }>();
    for (const fk of fks as any[]) {
      fkMap.set(`${fk.TABLE_NAME}.${fk.COLUMN_NAME}`, {
        table: fk.foreign_table,
        column: fk.foreign_column,
      });
    }

    for (const c of columns as any[]) {
      byTable.get(c.TABLE_NAME)?.columns.push({
        name: c.COLUMN_NAME,
        type: c.DATA_TYPE,
        nullable: c.IS_NULLABLE === "YES",
        defaultValue: c.COLUMN_DEFAULT,
        primaryKey: c.COLUMN_KEY === "PRI",
        unique: c.COLUMN_KEY === "UNI",
        autoIncrement: String(c.EXTRA || "").includes("auto_increment"),
        foreignKey: fkMap.get(`${c.TABLE_NAME}.${c.COLUMN_NAME}`) || null,
      });
    }

    for (const i of indexes as any[]) {
      byTable.get(i.TABLE_NAME)?.indexes?.push(i.INDEX_NAME);
    }

    return [...byTable.values()];
  } finally {
    connection.release();
  }
}
