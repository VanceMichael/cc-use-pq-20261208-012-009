import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
  CREATE TABLE shipments (
    id TEXT PRIMARY KEY, destination TEXT NOT NULL, grades TEXT NOT NULL,
    min_cartons INTEGER NOT NULL, max_grams INTEGER NOT NULL,
    opens_at INTEGER NOT NULL, closes_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE devices (
    shipment TEXT NOT NULL REFERENCES shipments(id), id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('sort','pack','load')),
    PRIMARY KEY (shipment, id)
  ) STRICT;
  CREATE TABLE packets (
    shipment TEXT NOT NULL REFERENCES shipments(id), id TEXT NOT NULL, device TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('sort','pack','load')), digest TEXT NOT NULL,
    issued_at INTEGER NOT NULL, rows INTEGER NOT NULL,
    PRIMARY KEY (shipment, id),
    FOREIGN KEY (shipment, device) REFERENCES devices(shipment, id)
  ) STRICT;
  CREATE TABLE bins (
    shipment TEXT NOT NULL, id TEXT NOT NULL, packet TEXT NOT NULL,
    orchard TEXT NOT NULL, grade TEXT NOT NULL CHECK (grade IN ('A','B','C')),
    count INTEGER NOT NULL, grams INTEGER NOT NULL, defects INTEGER NOT NULL,
    remaining_count INTEGER NOT NULL CHECK (remaining_count >= 0 AND remaining_count <= count),
    remaining_grams INTEGER NOT NULL CHECK (remaining_grams >= 0 AND remaining_grams <= grams),
    CHECK ((remaining_count = 0) = (remaining_grams = 0)),
    PRIMARY KEY (shipment, id),
    FOREIGN KEY (shipment, packet) REFERENCES packets(shipment, id)
  ) STRICT;
  CREATE TABLE cartons (
    shipment TEXT NOT NULL, id TEXT NOT NULL, packet TEXT NOT NULL,
    grade TEXT NOT NULL CHECK (grade IN ('A','B','C')), grams INTEGER NOT NULL,
    PRIMARY KEY (shipment, id),
    FOREIGN KEY (shipment, packet) REFERENCES packets(shipment, id)
  ) STRICT;
  CREATE TABLE portions (
    shipment TEXT NOT NULL, carton TEXT NOT NULL, bin TEXT NOT NULL,
    count INTEGER NOT NULL, grams INTEGER NOT NULL,
    PRIMARY KEY (shipment, carton, bin),
    FOREIGN KEY (shipment, carton) REFERENCES cartons(shipment, id),
    FOREIGN KEY (shipment, bin) REFERENCES bins(shipment, id)
  ) STRICT;
  CREATE TABLE loads (
    shipment TEXT NOT NULL, packet TEXT NOT NULL, container TEXT NOT NULL, seal TEXT NOT NULL,
    grams INTEGER NOT NULL, canceled_at INTEGER,
    PRIMARY KEY (shipment, packet),
    FOREIGN KEY (shipment, packet) REFERENCES packets(shipment, id)
  ) STRICT;
  CREATE UNIQUE INDEX current_container ON loads(container) WHERE canceled_at IS NULL;
  CREATE UNIQUE INDEX unique_seal ON loads(seal);
  CREATE TABLE slots (
    shipment TEXT NOT NULL, load TEXT NOT NULL, position INTEGER NOT NULL,
    carton TEXT NOT NULL, grams INTEGER NOT NULL,
    PRIMARY KEY (shipment, load, position),
    UNIQUE (shipment, load, carton),
    FOREIGN KEY (shipment, load) REFERENCES loads(shipment, packet),
    FOREIGN KEY (shipment, carton) REFERENCES cartons(shipment, id)
  ) STRICT;
  CREATE TABLE carton_claims (
    shipment TEXT NOT NULL, carton TEXT NOT NULL, load TEXT NOT NULL,
    PRIMARY KEY (shipment, carton),
    FOREIGN KEY (shipment, load, carton) REFERENCES slots(shipment, load, carton)
  ) STRICT;
  CREATE TABLE releases (
    shipment TEXT NOT NULL, load TEXT NOT NULL,
    operator TEXT NOT NULL, confirmed_at INTEGER NOT NULL, digest TEXT NOT NULL, body BLOB NOT NULL,
    PRIMARY KEY (shipment, load),
    FOREIGN KEY (shipment, load) REFERENCES loads(shipment, packet)
  ) STRICT;
  PRAGMA user_version = 1;
`;

export class WarehouseError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly context: Record<string, string | number> = {},
    public readonly status = 409,
  ) {
    super(message);
    this.name = 'WarehouseError';
  }
}

export class WarehouseDatabase {
  readonly sql: DatabaseSync;

  constructor(filename: string) {
    this.sql = new DatabaseSync(filename, {
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
    });
    try {
      this.sql.exec('PRAGMA busy_timeout = 3000');
      this.sql.exec('PRAGMA journal_mode = WAL');
      this.sql.exec('PRAGMA synchronous = FULL');
      this.transaction(() => {
        const version = this.one<{ user_version: number }>('PRAGMA user_version')?.user_version;
        if (version === 0) {
          this.sql.exec(SCHEMA);
        } else if (version !== 1) {
          throw new WarehouseError('SCHEMA_VERSION', '仓储数据文件版本不受支持', {}, 500);
        }
      });
    } catch (error) {
      this.sql.close();
      throw error;
    }
  }

  transaction<T>(work: () => T, readOnly = false): T {
    this.sql.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = work();
      this.sql.exec('COMMIT');
      return result;
    } catch (error) {
      this.sql.exec('ROLLBACK');
      throw error;
    }
  }

  one<T>(statement: string, ...values: (string | number)[]): T | undefined {
    return this.sql.prepare(statement).get(...values) as T | undefined;
  }

  all<T>(statement: string, ...values: (string | number)[]): T[] {
    return this.sql.prepare(statement).all(...values) as T[];
  }

  close(): void {
    this.sql.close();
  }
}
