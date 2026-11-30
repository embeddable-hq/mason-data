/**
 * The catalog sidecar (src/api/postgres/catalog.ts): a hand-built PgSchema becomes Postgres DDL, pinned here so a
 * change to what a BI tool sees is read in a diff, and a real PGlite answers the introspection a tool sends — raw
 * protocol bytes in, Postgres's own bytes out. The protocol builders and the backend-message parser below are the
 * test's own, minimal on purpose: they decode only what these assertions read.
 */
import { test, after } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { catalogDdl, catalogDefaults, databaseNameSql, PgCatalog } from "../../src/api/postgres/catalog.ts";
import * as catalogModule from "../../src/api/postgres/catalog.ts";
import type { PgSchema, PgTable } from "../../src/api/postgres/schema.ts";
import { SHOP_SCHEMA } from "./corpus/shop.ts";

// --- the schema under test --------------------------------------------------------------------------------------

const orders: PgTable = {
  name: "orders",
  description: "one row per order",
  primaryKey: ["id"],
  columns: [
    { name: "id", type: "int8" },
    { name: "tenant_id", type: "text", description: "the token's tenant" },
    { name: "customer_id", type: "int8", description: "the customer" },
    { name: "referrer_id", type: "int8" },
    { name: "region_code", type: "text" },
    { name: "amount", type: "float8" },
    { name: "created_at", type: "timestamptz" },
    { name: "paid", type: "bool" },
  ],
  joins: [
    { name: "customers", table: "customers", on: ["customer_id", "id"], relationship: "many_to_one" },
    { name: "referrer", table: "customers", on: ["referrer_id", "id"], relationship: "many_to_one" },
    { name: "regions", table: "regions", on: ["region_code", "code"], relationship: "many_to_one" },
  ],
};

const customers: PgTable = {
  name: "customers",
  primaryKey: ["id"],
  columns: [
    { name: "id", type: "int8" },
    { name: "name", type: "text" },
  ],
  joins: [{ name: "orders", table: "orders", on: ["id", "customer_id"], relationship: "one_to_many" }],
};

const regions: PgTable = {
  name: "regions",
  description: "where it's shipped",
  primaryKey: ["code"],
  columns: [
    { name: "code", type: "text" },
    { name: "name", type: "text", description: "the region's name" },
  ],
  joins: [],
};

const schema: PgSchema = { database: "shop", tables: [orders, customers, regions] };

// --- the protocol, minimally ------------------------------------------------------------------------------------

const enc = new TextEncoder();
const dec = new TextDecoder();
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const cstring = (s: string): Uint8Array => concat(enc.encode(s), new Uint8Array(1));
const int16 = (n: number): Uint8Array => {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setInt16(0, n);
  return b;
};
const int32 = (n: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, n);
  return b;
};
/** a frontend message: type byte, int32 length (self-inclusive, type excluded), body */
const message = (type: string, body: Uint8Array): Uint8Array => concat(enc.encode(type), int32(4 + body.length), body);
const simpleQuery = (sql: string): Uint8Array => message("Q", cstring(sql));

interface BackendMessage {
  type: string;
  /** a DataRow's values (null for a NULL); absent on every other message */
  row?: (string | null)[];
  /** an ErrorResponse's fields by their one-letter code */
  error?: Record<string, string>;
}
function decode(reply: Uint8Array): BackendMessage[] {
  const out: BackendMessage[] = [];
  const dv = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
  let o = 0;
  while (o < reply.length) {
    const type = String.fromCharCode(reply[o]!);
    const len = dv.getInt32(o + 1);
    const body = reply.subarray(o + 5, o + 1 + len);
    const msg: BackendMessage = { type };
    if (type === "D") {
      const n = new DataView(body.buffer, body.byteOffset, body.byteLength).getInt16(0);
      const row: (string | null)[] = [];
      let p = 2;
      for (let i = 0; i < n; i++) {
        const l = new DataView(body.buffer, body.byteOffset, body.byteLength).getInt32(p);
        p += 4;
        if (l < 0) row.push(null);
        else {
          row.push(dec.decode(body.subarray(p, p + l)));
          p += l;
        }
      }
      msg.row = row;
    } else if (type === "E") {
      const error: Record<string, string> = {};
      for (const field of dec.decode(body).split("\0")) if (field) error[field[0]!] = field.slice(1);
      msg.error = error;
    }
    out.push(msg);
    o += 1 + len;
  }
  return out;
}
const rowsOf = (reply: Uint8Array): (string | null)[][] => decode(reply).filter((m) => m.type === "D").map((m) => m.row!);
const types = (reply: Uint8Array): string => decode(reply).map((m) => m.type).join("");

// --- the DDL, pinned --------------------------------------------------------------------------------------------

test("catalogDdl: tables, primary keys, comments, then the foreign keys", () => {
  assert.deepEqual(catalogDdl(schema), [
    `CREATE TABLE public."orders" (
  "id" bigint,
  "tenant_id" text,
  "customer_id" bigint,
  "referrer_id" bigint,
  "region_code" text,
  "amount" double precision,
  "created_at" timestamp with time zone,
  "paid" boolean,
  PRIMARY KEY ("id")
);`,
    `COMMENT ON TABLE public."orders" IS 'one row per order';`,
    `COMMENT ON COLUMN public."orders"."tenant_id" IS 'the token''s tenant';`,
    `COMMENT ON COLUMN public."orders"."customer_id" IS 'the customer';`,
    `CREATE TABLE public."customers" (
  "id" bigint,
  "name" text,
  PRIMARY KEY ("id")
);`,
    `COMMENT ON COLUMN public."customers"."id" IS 'joins orders on customer_id (one_to_many)';`,
    `CREATE TABLE public."regions" (
  "code" text,
  "name" text,
  PRIMARY KEY ("code")
);`,
    `COMMENT ON TABLE public."regions" IS 'where it''s shipped';`,
    `COMMENT ON COLUMN public."regions"."name" IS 'the region''s name';`,
    `ALTER TABLE public."orders" ADD CONSTRAINT "orders_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES public."customers" ("id");`,
    `ALTER TABLE public."orders" ADD CONSTRAINT "orders_referrer_id_fkey" FOREIGN KEY ("referrer_id") REFERENCES public."customers" ("id");`,
    `ALTER TABLE public."orders" ADD CONSTRAINT "orders_region_code_fkey" FOREIGN KEY ("region_code") REFERENCES public."regions" ("code");`,
  ]);
});

test("catalogDdl: a join that cannot be a foreign key is a comment, never a refused constraint", () => {
  // a target column that is not the target's whole primary key; a target outside the schema; a column the table
  // does not list (one with no Postgres type), whose note has no column to live on and goes on the table
  const t: PgTable = {
    ...customers,
    description: "people",
    joins: [
      { name: "by_name", table: "regions", on: ["name", "name"], relationship: "many_to_one" },
      { name: "hidden", table: "secrets", on: ["id", "id"], relationship: "one_to_one" },
      { name: "untyped", table: "regions", on: ["region_arr", "code"], relationship: "many_to_one" },
    ],
  };
  const ddl = catalogDdl({ database: "x", tables: [t, regions] });
  assert.ok(!ddl.some((s) => s.startsWith("ALTER TABLE")), ddl.join("\n"));
  assert.ok(ddl.includes(`COMMENT ON TABLE public."customers" IS 'people; region_arr joins regions on code (many_to_one)';`), ddl.join("\n"));
  assert.ok(ddl.includes(`COMMENT ON COLUMN public."customers"."name" IS 'joins regions on name (many_to_one)';`), ddl.join("\n"));
  assert.ok(ddl.includes(`COMMENT ON COLUMN public."customers"."id" IS 'joins secrets on id (one_to_one)';`), ddl.join("\n"));
});

test("catalogDdl: identifiers are double-quoted with an inner quote doubled; no primary key for a view", () => {
  const t: PgTable = { name: `we"ird`, primaryKey: [], columns: [{ name: `a"b`, type: "uuid" }], joins: [] };
  assert.deepEqual(catalogDdl({ database: "x", tables: [t] }), [`CREATE TABLE public."we""ird" (\n  "a""b" uuid\n);`]);
});

// --- the instance -----------------------------------------------------------------------------------------------

const logged: string[] = [];
const catalog = new PgCatalog(schema, { log: (line) => logged.push(line) });
after(() => catalog.stop());

test("a raw simple Query over pg_class / pg_attribute / format_type names every column", async () => {
  assert.equal(catalog.started, false);
  const reply = await catalog.run(
    simpleQuery(
      `SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod)
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY c.relname, a.attnum`,
    ),
  );
  assert.equal(catalog.started, true);
  assert.equal(types(reply).replace(/D+/, "D"), "TDCZ"); // RowDescription, DataRows, CommandComplete, ReadyForQuery
  const expected = [...schema.tables]
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((t) => t.columns.map((c) => [t.name, c.name, spelling[c.type]]));
  assert.deepEqual(rowsOf(reply), expected);
  assert.match(logged[0] ?? "", /^catalog: PGlite started in \d+ ms with 3 table\(s\)$/);
});

const spelling = {
  int8: "bigint", text: "text", float8: "double precision", timestamptz: "timestamp with time zone", bool: "boolean", uuid: "uuid",
} as Record<string, string>;

test("pg_constraint lists exactly the declared foreign keys; obj_description / col_description return the comments", async () => {
  const { rows } = await catalog.query(
    `SELECT conname, conrelid::regclass::text AS tbl, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace ORDER BY conname`,
  );
  assert.deepEqual(rows, [
    { conname: "orders_customer_id_fkey", tbl: "orders", def: 'FOREIGN KEY (customer_id) REFERENCES customers(id)' },
    { conname: "orders_referrer_id_fkey", tbl: "orders", def: 'FOREIGN KEY (referrer_id) REFERENCES customers(id)' },
    { conname: "orders_region_code_fkey", tbl: "orders", def: 'FOREIGN KEY (region_code) REFERENCES regions(code)' },
  ]);
  const pks = await catalog.query(`SELECT conrelid::regclass::text AS tbl, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'p' AND connamespace = 'public'::regnamespace ORDER BY 1`);
  assert.deepEqual(pks.rows, [
    { tbl: "customers", def: "PRIMARY KEY (id)" },
    { tbl: "orders", def: "PRIMARY KEY (id)" },
    { tbl: "regions", def: "PRIMARY KEY (code)" },
  ]);
  const comments = await catalog.query(
    `SELECT obj_description('public.orders'::regclass, 'pg_class') AS t,
            col_description('public.orders'::regclass, 2) AS tenant,
            col_description('public.customers'::regclass, 1) AS cust_id,
            obj_description('public.regions'::regclass, 'pg_class') AS regions`,
  );
  assert.deepEqual(comments.rows, [
    {
      t: "one row per order",
      tenant: "the token's tenant",
      cust_id: "joins orders on customer_id (one_to_many)",
      regions: "where it's shipped",
    },
  ]);
});

test("the instance's TimeZone is UTC", async () => {
  const reply = await catalog.run(simpleQuery("SELECT current_setting('TimeZone')"));
  assert.deepEqual(rowsOf(reply), [["UTC"]]);
});

test("an extended-protocol buffer — Parse, Bind, Describe, Execute, Sync in one run — answers", async () => {
  const parse = message("P", concat(cstring(""), cstring("SELECT $1::int + 1 AS v"), int16(0)));
  const bind = message("B", concat(cstring(""), cstring(""), int16(0), int16(1), int32(1), enc.encode("1"), int16(0)));
  const describe = message("D", concat(enc.encode("P"), cstring("")));
  const execute = message("E", concat(cstring(""), int32(0)));
  const sync = message("S", new Uint8Array(0));
  const reply = await catalog.run(concat(parse, bind, describe, execute, sync));
  // ParseComplete, BindComplete, RowDescription, DataRow, CommandComplete, ReadyForQuery
  assert.equal(types(reply), "12TDCZ");
  assert.deepEqual(rowsOf(reply), [["2"]]);
});

test("an error reply is Postgres's own, and the instance goes on", async () => {
  const reply = await catalog.run(simpleQuery("SELECT nope"));
  const [err] = decode(reply);
  assert.equal(err?.type, "E");
  assert.equal(err?.error?.["C"], "42703");
  assert.equal(types(reply), "EZ");
  assert.deepEqual(rowsOf(await catalog.run(simpleQuery("SELECT 1"))), [["1"]]);
});

test("two runs fired without awaiting each come back with their own reply", async () => {
  const [a, b] = await Promise.all([catalog.run(simpleQuery("SELECT 'a'")), catalog.run(simpleQuery("SELECT 'b'"))]);
  assert.deepEqual(rowsOf(a), [["a"]]);
  assert.deepEqual(rowsOf(b), [["b"]]);
});

test("stop() then run() starts again", async () => {
  await catalog.stop();
  assert.equal(catalog.started, false);
  assert.equal(logged.at(-1), "catalog: PGlite stopped");
  await catalog.stop(); // idempotent
  assert.deepEqual(rowsOf(await catalog.run(simpleQuery("SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'"))), [["3"]]);
  assert.equal(catalog.started, true);
});

test("replace() with one more table shows it after the next run", async () => {
  const shipments: PgTable = { name: "shipments", primaryKey: ["id"], columns: [{ name: "id", type: "uuid" }], joins: [] };
  const replaced = catalog.replace({ ...schema, tables: [...schema.tables, shipments] });
  assert.equal(catalog.started, true); // stops on the queue, not synchronously
  await replaced;
  assert.equal(catalog.started, false);
  assert.equal(logged.at(-1), "catalog: PGlite replaced");
  const reply = await catalog.run(simpleQuery("SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1"));
  assert.deepEqual(rowsOf(reply), [["customers"], ["orders"], ["regions"], ["shipments"]]);
});

test("catalogDdl: a source enum is created once, its labels in their declared order, in its own schema, before the tables", async () => {
  const labels = ["sad", "ok", "it's"];
  const t: PgTable = { name: "moods", primaryKey: ["id"], joins: [], columns: [{ name: "id", type: "int4" },
    { name: "m", type: "text", spelled: "mood", enumLabels: labels }, { name: "ms", type: "text", spelled: "mood[]", enumLabels: labels },
    { name: "l", type: "text", spelled: "other.level", enumLabels: ["low", "high"] }, { name: "q", type: "text", spelled: `"Odd ""Mood"""`, enumLabels: ["a"] }] };
  const ddl = catalogDdl({ database: "x", tables: [t] });
  assert.deepEqual(ddl.slice(0, 4), ["CREATE TYPE mood AS ENUM ('sad', 'ok', 'it''s');", "CREATE SCHEMA IF NOT EXISTS other;",
    "CREATE TYPE other.level AS ENUM ('low', 'high');", `CREATE TYPE "Odd ""Mood""" AS ENUM ('a');`]);
  await catalog.replace({ database: "x", tables: [t] });
  try {
    assert.deepEqual(rowsOf(await catalog.run(simpleQuery("SELECT t.typname, string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid GROUP BY 1 ORDER BY 1"))),
      [["Odd \"Mood\"", "a"], ["level", "low,high"], ["mood", "sad,ok,it's"]]);
    assert.deepEqual(rowsOf(await catalog.run(simpleQuery("SELECT udt_schema, udt_name FROM information_schema.columns WHERE table_name = 'moods' ORDER BY ordinal_position"))),
      [["pg_catalog", "int4"], ["public", "mood"], ["public", "_mood"], ["other", "level"], ["public", "Odd \"Mood\""]]);
  } finally { await catalog.replace(schema); }
});

test("a source's NOT NULL, defaults, serials and identities are the catalog's; a default it cannot create is logged and left out", async () => {
  const t: PgTable = { name: "dd", primaryKey: ["id"], joins: [], columns: [
    { name: "id", type: "int4", notNull: true, default: "nextval('dd_id_seq'::regclass)", sequence: "public.dd_id_seq" },
    { name: "i", type: "int8", notNull: true, identity: "d", sequence: "public.dd_i_seq" },
    { name: "a", type: "int4", spelled: "integer", notNull: true, identity: "a", sequence: "public.dd_a_seq" },
    { name: "s", type: "text", notNull: true, default: "'draft'::text" },
    { name: "u", type: "uuid", default: "uuid_generate_v4()" },
    { name: "n", type: "int2", spelled: "smallint", default: "nextval('dd_n_seq'::regclass)", sequence: "public.dd_n_seq" }] };
  assert.equal(catalogDdl({ database: "x", tables: [t] })[0],
    `CREATE TABLE public."dd" (\n  "id" integer NOT NULL,\n  "i" bigint NOT NULL,\n  "a" integer NOT NULL,\n  "s" text NOT NULL,\n  "u" uuid,\n  "n" smallint,\n  PRIMARY KEY ("id")\n);`);
  assert.deepEqual(catalogDefaults({ database: "x", tables: [t] }), [
    `CREATE SEQUENCE public.dd_id_seq AS integer; ALTER TABLE public."dd" ALTER COLUMN "id" SET DEFAULT nextval('dd_id_seq'::regclass); ALTER SEQUENCE public.dd_id_seq OWNED BY public."dd"."id";`,
    `ALTER TABLE public."dd" ALTER COLUMN "i" ADD GENERATED BY DEFAULT AS IDENTITY (SEQUENCE NAME public.dd_i_seq);`,
    `ALTER TABLE public."dd" ALTER COLUMN "a" ADD GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME public.dd_a_seq);`,
    `ALTER TABLE public."dd" ALTER COLUMN "s" SET DEFAULT 'draft'::text;`,
    `ALTER TABLE public."dd" ALTER COLUMN "u" SET DEFAULT uuid_generate_v4();`,
    `CREATE SEQUENCE public.dd_n_seq AS smallint; ALTER TABLE public."dd" ALTER COLUMN "n" SET DEFAULT nextval('dd_n_seq'::regclass); ALTER SEQUENCE public.dd_n_seq OWNED BY public."dd"."n";`]);
  const from = logged.length;
  await catalog.replace({ database: "x", tables: [t] });
  try {
    assert.deepEqual(rowsOf(await catalog.run(simpleQuery("SELECT column_name, column_default, is_nullable, is_identity, identity_generation FROM information_schema.columns WHERE table_name = 'dd' ORDER BY ordinal_position"))), [
      ["id", "nextval('dd_id_seq'::regclass)", "NO", "NO", null], ["i", null, "NO", "YES", "BY DEFAULT"], ["a", null, "NO", "YES", "ALWAYS"],
      ["s", "'draft'::text", "NO", "NO", null], ["u", null, "YES", "NO", null], ["n", "nextval('dd_n_seq'::regclass)", "YES", "NO", null]]);
    assert.deepEqual(rowsOf(await catalog.run(simpleQuery("SELECT pg_get_serial_sequence('dd', 'id'), pg_get_serial_sequence('dd', 'i'), pg_get_serial_sequence('dd', 'n'), (SELECT data_type FROM information_schema.sequences WHERE sequence_name = 'dd_n_seq')"))),
      [["public.dd_id_seq", "public.dd_i_seq", "public.dd_n_seq", "smallint"]]);
    assert.deepEqual(logged.slice(from).filter((l) => l.includes("default left out")),
      [`catalog: a source default left out (function uuid_generate_v4() does not exist): ALTER TABLE public."dd" ALTER COLUMN "u" SET DEFAULT uuid_generate_v4();`]);
  } finally { await catalog.replace(schema); }
});

test("a table whose DDL the catalog refuses is left out and said, and every other table is served (issue 1197)", async () => {
  // Postgres 19's oid8 and regdatabase, which the catalog's Postgres (18) lacks; and a definition refused for another reason
  const ledger: PgTable = { name: "ledger", primaryKey: ["id"], joins: [], columns: [
    { name: "id", type: "int8" }, { name: "o", type: "text", spelled: "oid8" }, { name: "r", type: "text", spelled: "regdatabase[]" }, { name: "note", type: "text" }] };
  const counts: PgTable = { name: "counts", schema: "stats", primaryKey: [], joins: [], columns: [{ name: "o", type: "text", spelled: "oid8" }] };
  const clash: PgTable = { ...customers, columns: [...customers.columns, { name: "name", type: "text" }] };
  const lines: string[] = [];
  const own = new PgCatalog({ database: "shop", tables: [orders, clash, regions, ledger, counts] }, { log: (l) => lines.push(l) });
  try {
    // every other table is served: orders, whose foreign key to customers is a comment again, and regions
    assert.deepEqual(rowsOf(await own.run(simpleQuery("SELECT (SELECT count(*) FROM orders), (SELECT count(*) FROM regions)"))), [["0", "0"]]);
    // a table left out is not there, as on Postgres for a table that is not
    assert.equal(decode(await own.run(simpleQuery("SELECT * FROM ledger"))).find((m) => m.type === "E")?.error?.C, "42P01");
    const said = (catalogModule as { PgCatalog: { prototype: object } }).PgCatalog.prototype;
    assert.ok(Object.getOwnPropertyDescriptor(said, "leftOut") !== undefined, "PgCatalog says the tables it left out");
    assert.deepEqual([...(own as unknown as { leftOut: ReadonlyMap<string, string> }).leftOut], [
      ["public.customers", 'its definition was refused (column "name" specified more than once)'],
      ["public.ledger", "its columns o, r have types Mason cannot serve yet (oid8, regdatabase[]). Leave them out with exclude: [o, r] on its entry in the sources file"],
      ["stats.counts", "its column o has a type Mason cannot serve yet (oid8). Leave the column out with exclude: [o] on its entry in the sources file"]]);
    const leftOut = lines.filter((l) => l.includes("is left out"));
    assert.deepEqual(leftOut, [
      'catalog: public.customers is left out, so it is not served (every other table is): its definition was refused (column "name" specified more than once)',
      "catalog: public.ledger is left out, so it is not served (every other table is): its columns o, r have types Mason cannot serve yet (oid8, regdatabase[]). Leave them out with exclude: [o, r] on its entry in the sources file",
      "catalog: stats.counts is left out, so it is not served (every other table is): its column o has a type Mason cannot serve yet (oid8). Leave the column out with exclude: [o] on its entry in the sources file"]);
    // said once a schema, not at every start of the instance
    await own.stop();
    await own.run(simpleQuery("SELECT 1"));
    assert.equal(lines.filter((l) => l.includes("is left out")).length, 3);
  } finally { await own.stop(); }
});

test("the catalog's probe answers which tables of a schema it leaves out, and stops an instance that was not up (issue 1197)", async () => {
  const lines: string[] = [];
  const own = new PgCatalog(schema, { log: (l) => lines.push(l) });
  try {
    const probe = (own as unknown as { probe?: (s: PgSchema) => Promise<ReadonlyMap<string, string>> }).probe?.bind(own);
    assert.ok(probe !== undefined, "PgCatalog.probe exists");
    const odd: PgTable = { name: "odd", primaryKey: [], joins: [], columns: [{ name: "o", type: "text", spelled: "oid8" }] };
    assert.deepEqual([...await probe({ database: "shop", tables: [orders, customers, regions, odd] })],
      [["public.odd", "its column o has a type Mason cannot serve yet (oid8). Leave the column out with exclude: [o] on its entry in the sources file"]]);
    assert.equal(own.started, false, "a probe of a catalog nobody had started stops it again");
    // the listener replaces the schema while a probe waits (a statement under the schema it serves): the probe still
    // answers for the schema it was asked about
    const asked = probe({ database: "shop", tables: [orders, odd] });
    void own.replace(schema);
    assert.deepEqual([...await asked].map(([t]) => t), ["public.odd"]);
    // up before, it stays up for the queries
    await own.run(simpleQuery("SELECT 1"));
    assert.deepEqual([...await probe(schema)], []);
    assert.equal(own.started, true);
  } finally { await own.stop(); }
});

// --- issue 1206: what a check of the tables costs -----------------------------------------------------------------

/** a table of one column of oid8, Postgres 19's type, which the catalog's Postgres (18) lacks */
const oid8Table = (name: string, schemaName?: string): PgTable => ({ name, ...(schemaName !== undefined ? { schema: schemaName } : {}), primaryKey: [], joins: [], columns: [{ name: "o", type: "text", spelled: "oid8" }] });
const oid8Why = "its column o has a type Mason cannot serve yet (oid8). Leave the column out with exclude: [o] on its entry in the sources file";

/** the shapes the catalog's facts decide it holds (`catalogVerdict`): every type with each typmod it knows, arrays, an
 *  enum, a made type, citext, collations, primary and unique keys of each kind, foreign keys to both, a second schema */
const ordinary: PgSchema = {
  database: "shop",
  collations: [{ schema: "public", name: "mason_ci", provider: "i", collate: null, locale: "und-u-ks-level2", deterministic: false }],
  tables: [
    { name: "accounts", primaryKey: ["id"], uniqueKeys: [{ name: "accounts_email_key", columns: ["email"], constraint: true, nullsNotDistinct: false },
      { name: "accounts_code_idx", columns: ["code"], constraint: false, nullsNotDistinct: true }], joins: [], columns: [
      { name: "id", type: "text", spelled: "uuid", notNull: true }, { name: "email", type: "text", spelled: "character varying(320)" },
      { name: "code", type: "text", spelled: "character(4)" }, { name: "handle", type: "text", spelled: "citext" },
      { name: "nick", type: "text", collation: { schema: "public", name: "mason_ci" } }, { name: "sorted", type: "text", collation: { schema: "pg_catalog", name: "C" } },
      { name: "mood", type: "text", spelled: "mood", enumLabels: ["sad", "ok", "happy"] }, { name: "moods", type: "text", spelled: "mood[]", enumLabels: ["sad", "ok", "happy"] },
      { name: "spot", type: "text", spelled: "pair", made: "row" }, { name: "tags", type: "text", spelled: "character varying(20)[]" }] },
    { name: "payments", schema: "stats", primaryKey: ["account_id", "n"], joins: [
      { name: "accounts", table: "accounts", on: ["account_id", "id"], relationship: "many_to_one" },
      { name: "by_email", table: "accounts", on: ["email", "email"], relationship: "many_to_one" }], columns: [
      { name: "account_id", type: "text", spelled: "uuid" }, { name: "n", type: "int4" }, { name: "email", type: "text", spelled: "character varying(100)" },
      { name: "amount", type: "numeric", spelled: "numeric(12,2)" }, { name: "rate", type: "numeric", spelled: "numeric(5,-2)" },
      { name: "at", type: "timestamptz", spelled: "timestamp(3) with time zone" }, { name: "local", type: "text", spelled: "timestamp(0) without time zone" },
      { name: "t", type: "text", spelled: "time(6) with time zone" }, { name: "span", type: "text", spelled: "interval(2)" },
      { name: "flags", type: "text", spelled: "bit varying(64)" }, { name: "b", type: "text", spelled: "bit(1)[]" }, { name: "kind", type: "text", spelled: "\"char\"" },
      { name: "doc", type: "jsonb" }, { name: "raw", type: "text", spelled: "json" }, { name: "addr", type: "text", spelled: "inet" },
      { name: "range", type: "text", spelled: "int4range" }, { name: "p", type: "text", spelled: "point" }, { name: "cost", type: "text", spelled: "money" }] },
    { name: "handles", primaryKey: ["handle"], joins: [], columns: [{ name: "handle", type: "text", spelled: "citext" }, { name: "mood", type: "text", spelled: "mood", enumLabels: ["sad", "ok", "happy"] }],
      uniqueKeys: [{ name: "handles_mood_key", columns: ["mood"], constraint: true, nullsNotDistinct: false }] },
  ],
};

/** what `work` costs in boots of the catalog: each is a worker thread of its own (catalog.ts `CatalogWorker`), counted
 *  by the process's `worker` event, so the count reads the same at any commit */
async function boots<T>(work: () => Promise<T>): Promise<[T, number]> {
  let n = 0;
  const made = (): void => { n++; };
  process.on("worker", made);
  try { return [await work(), n]; } finally { process.off("worker", made); }
}

test("one start of the catalog finds every table it refuses, never a boot for each (issue 1206)", async () => {
  // four tables the catalog refuses, beside tables it holds: one pass finds them all, and one boot more starts the rest.
  // Under a role granted every table, those refused included, as `tables: all` resolves (the run's review: a grant on a
  // table left out failed the start)
  const lines: string[] = [];
  const tables = [orders, oid8Table("odd0"), customers, oid8Table("odd1"), regions, oid8Table("odd2", "stats"), oid8Table("odd3")];
  const everything = new Map([["everything", grants("everything", tables.map((t) => [`${t.schema ?? "public"}.${t.name}`, "all"]))]]);
  const own = new PgCatalog({ database: "shop", tables }, { log: (l: string) => lines.push(l), roles: everything } as never);
  // the OIDs a start gives the tables: those of a fresh start of the tables it serves (the review of PR 1221: a pass
  // rolled back took OIDs, and a driver caches a type's OID by its data source)
  const oids = "SELECT relname, oid::int FROM pg_class WHERE relname IN ('orders', 'customers', 'regions') ORDER BY 1";
  const served = new PgCatalog({ database: "shop", tables: [orders, customers, regions] }, { log: () => undefined, roles: everything } as never);
  let fresh: unknown;
  try { fresh = rowsOf(await served.run(simpleQuery(oids))); } finally { await served.stop(); }
  try {
    const [answered, booted] = await boots(() => own.run(simpleQuery("SELECT (SELECT count(*) FROM orders), (SELECT count(*) FROM regions)")));
    assert.deepEqual(rowsOf(answered), [["0", "0"]]);
    assert.equal(booted, 2, "a pass that finds every table refused, then a boot without them, whatever it left out");
    assert.deepEqual(rowsOf(await own.run(simpleQuery(oids))), fresh, "the OIDs of a fresh start of the tables served");
    assert.deepEqual([...own.leftOut], [["public.odd0", oid8Why], ["public.odd1", oid8Why], ["stats.odd2", oid8Why], ["public.odd3", oid8Why]]);
    // what it holds is what a start of those tables alone holds: the foreign keys between them too, and nothing of a table left out
    assert.deepEqual(rowsOf(await own.run(simpleQuery("SELECT conname FROM pg_constraint WHERE contype = 'f' ORDER BY 1"))), [["orders_customer_id_fkey"], ["orders_referrer_id_fkey"], ["orders_region_code_fkey"]]);
    assert.deepEqual(rowsOf(await own.run(simpleQuery("SELECT relname FROM pg_class WHERE relname LIKE 'odd%'"))), []);
    // the schema served without them is the one it holds: the listener, given it, starts no second instance
    assert.equal(own.holds({ database: "shop", tables: [orders, customers, regions] }), true);
    assert.equal(own.holds({ database: "shop", tables: [orders, regions] }), false);
    // started again (an idle stop): the same two boots, the same OIDs
    await own.stop();
    assert.equal((await boots(() => own.run(simpleQuery("SELECT 1"))))[1], 2);
    assert.deepEqual(rowsOf(await own.run(simpleQuery(oids))), fresh);
    assert.equal(lines.filter((l) => l.includes("is left out")).length, 4, "each said once");
  } finally { await own.stop(); }
});

test("the catalog's facts that ship with Mason are what the catalog answers (catalog-facts.ts, issue 1206)", async () => {
  // read from the module, not imported by name: the file loads at a commit without them (scripts/fails-without.ts)
  const m = catalogModule as unknown as { FACTS_SQL?: string; catalogFactLists?: (rows: unknown) => Record<string, readonly string[]> };
  assert.ok(m.FACTS_SQL !== undefined && m.catalogFactLists !== undefined, "catalog.ts reads the catalog's facts");
  const own = new PgCatalog({ database: "shop", tables: [] }, { log: () => undefined });
  try {
    const lists = m.catalogFactLists((await own.query(m.FACTS_SQL)).rows);
    const out = [
      "/**",
      " * THE CATALOG'S OWN FACTS (catalog.ts `CatalogFacts`, `FACTS_SQL`), as its Postgres build answers them. Written by",
      " * tests/postgres-api/catalog.test.ts under UPDATE_FIXTURE=1, which otherwise holds this file to the catalog's answer:",
      " * never edited by hand.",
      " */",
      // the import the file makes, beside catalog.ts (a literal here reads as this test's own import: tests/conventions.test.ts)
      `import type { CatalogFactLists } from "${["./catalog", "ts"].join(".")}";`,
      "",
      "export const CATALOG_FACTS: CatalogFactLists = {",
      ...Object.entries(lists).flatMap(([k, vs]) => [`  ${k}: [`, ...vs.map((v) => `    ${JSON.stringify(v)},`), "  ],"]),
      "};",
      "",
    ].join("\n");
    const file = fileURLToPath(new URL("../../src/api/postgres/catalog-facts.ts", import.meta.url));
    if (process.env.UPDATE_FIXTURE === "1") { fs.writeFileSync(file, out); console.log(`UPDATE_FIXTURE=1: wrote ${file}`); return; }
    assert.equal(fs.readFileSync(file, "utf8"), out, "the catalog answers other facts than catalog-facts.ts holds: UPDATE_FIXTURE=1 writes them, and the diff says what changed");
  } finally { await own.stop(); }
});

test("a check of the tables the catalog's facts decide starts no catalog, and what they decide is what a start answers (issue 1206)", async () => {
  const own = new PgCatalog({ database: "shop", tables: [] }, { log: () => undefined });
  const started = async (s: PgSchema): Promise<ReadonlyMap<string, string>> => {
    const fresh = new PgCatalog(s, { log: () => undefined });
    try { await fresh.run(simpleQuery("SELECT 1")); return fresh.leftOut; } finally { await fresh.stop(); }
  };
  try {
    // every shape the facts decide is held, with no start, the first check too; and a start of the catalog holds them all
    const all: PgSchema = { ...ordinary, tables: [...schema.tables, ...ordinary.tables] };
    const [held, heldBoots] = await boots(() => own.probe(all));
    assert.deepEqual([[...held], heldBoots], [[], 0], "decided by the facts: no start");
    assert.equal(own.started, false);
    assert.deepEqual([...await started(all)], [], "a start holds every table the facts said it holds");
    const m = catalogModule as unknown as { catalogVerdict: (s: PgSchema, f: unknown, m: ReadonlySet<string>) => ReadonlyMap<string, string> | null; catalogFacts: (l: unknown) => unknown };
    const verdict = m.catalogVerdict;
    const facts = m.catalogFacts((await import("../../src/api/postgres/catalog-facts.ts")).CATALOG_FACTS);
    assert.deepEqual(verdict(all, facts, new Set()), new Map());
    // a type the catalog does not know: a start, which learns that it lacks it; then decided without one
    assert.equal(verdict({ ...all, tables: [...all.tables, oid8Table("odd")] }, facts, new Set()), null);
    const [learnt, learntBoots] = await boots(() => own.probe({ ...all, tables: [...all.tables, oid8Table("odd")] }));
    assert.deepEqual([[...learnt], learntBoots], [[["public.odd", oid8Why]], 2]);
    const withOdd: PgSchema = { ...all, tables: [...all.tables, oid8Table("odd"), oid8Table("odder", "stats"),
      { name: "joined", primaryKey: ["id"], joins: [{ name: "odd", table: "odd", on: ["id", "o"], relationship: "many_to_one" }], columns: [{ name: "id", type: "int8" }] }] };
    const [decided, decidedBoots] = await boots(() => own.probe(withOdd));
    assert.equal(decidedBoots, 0, "decided by the facts and the type it said it lacks: no start");
    assert.deepEqual([...decided], [["public.odd", oid8Why], ["stats.odder", oid8Why]]);
    assert.deepEqual([...await started(withOdd)], [...decided], "a start leaves out what the facts said, in the same words");
    // FAIL CLOSED: what the facts cannot tell is asked of a start, each shape below on its own
    const undecided: Array<[string, PgTable, PgSchema["collations"]?]> = [
      ["a column named twice", { name: "twice", primaryKey: [], joins: [], columns: [{ name: "a", type: "int8" }, { name: "a", type: "text" }] }],
      ["a key no btree operator class takes", { name: "keyed", primaryKey: ["j"], joins: [], columns: [{ name: "j", type: "text", spelled: "json" }] }],
      ["a key of a made type", { name: "made_key", primaryKey: ["p"], joins: [], columns: [{ name: "p", type: "text", spelled: "pair", made: "row" }] }],
      ["an array key", { name: "array_key", primaryKey: ["a"], joins: [], columns: [{ name: "a", type: "text", spelled: "integer[]" }] }],
      ["a unique index named as the catalog names a primary key's", { name: "named", primaryKey: ["id"], joins: [], columns: [{ name: "id", type: "int8" }, { name: "x", type: "int8" }],
        uniqueKeys: [{ name: "orders_pkey", columns: ["x"], constraint: false, nullsNotDistinct: false }] }],
      ["a table named as the catalog names a primary key's", { name: "orders_pkey", primaryKey: [], joins: [], columns: [{ name: "id", type: "int8" }] }],
      ["a table named as an enum", { name: "mood", primaryKey: [], joins: [], columns: [{ name: "id", type: "int8" }] }],
      ["a made type under a collation", { name: "made_coll", primaryKey: [], joins: [], columns: [{ name: "p", type: "text", spelled: "pair", made: "row", collation: { schema: "pg_catalog", name: "C" } }] }],
      ["a collation the catalog lacks and the source does not declare", { name: "coll", primaryKey: [], joins: [], columns: [{ name: "c", type: "text", collation: { schema: "public", name: "nowhere" } }] }],
      ["a type the catalog does not know", { name: "regdb", primaryKey: [], joins: [], columns: [{ name: "r", type: "text", spelled: "regdatabase" }] }],
      ["a typmod past the catalog's limit", { name: "wide", primaryKey: [], joins: [], columns: [{ name: "n", type: "numeric", spelled: "numeric(1001,0)" }] }],
      ["a typmod it does not know", { name: "span", primaryKey: [], joins: [], columns: [{ name: "i", type: "text", spelled: "interval year to month" }] }],
      ["a foreign key between two types", { name: "fk", primaryKey: [], joins: [{ name: "regions", table: "regions", on: ["code", "code"], relationship: "many_to_one" }],
        columns: [{ name: "code", type: "text", spelled: "character varying(8)" }] }],
      ["a table named as citext's type", { name: "citext", primaryKey: [], joins: [], columns: [{ name: "id", type: "int8" }] }],
    ];
    for (const [what, table] of undecided) assert.equal(verdict({ ...all, tables: [...all.tables, table] }, facts, new Set(["oid8"])), null, what);
    // and one of them asked: a start, which answers in the catalog's words
    const [asked, askedBoots] = await boots(() => own.probe({ ...schema, tables: [...schema.tables, undecided[0]![1]] }));
    assert.deepEqual([[...asked], askedBoots], [[["public.twice", 'its definition was refused (column "a" specified more than once)']], 2]);
  } finally { await own.stop(); }
});

/** THE SHAPES A CHECK MAY MEET (the review of PR 1221, whose sweep found 24 the first rules called held where a start
 *  refused): every type a key or a foreign key may have, collations of each provider on keys and foreign keys, names
 *  Postgres reserves, cuts or gives its own objects, declared types that meet each other or the catalog's, citext and
 *  its array, keys of every size. Each is the schema a check is asked of */
function verdictShapes(): Array<[string, PgSchema]> {
  type Col = PgTable["columns"][number];
  const col = (name: string, spelled?: string, extra: Partial<Col> = {}): Col => ({ name, type: "text", ...(spelled !== undefined ? { spelled } : {}), ...extra });
  const T = (name: string, columns: Col[], extra: Partial<PgTable> = {}): PgTable => ({ name, primaryKey: [], joins: [], columns, ...extra });
  const base = T("base", [col("id", "bigint")], { primaryKey: ["id"] });
  const libc = { schema: "public", name: "de_x", provider: "c", collate: "de_DE.UTF-8", locale: null, deterministic: true };
  const nd = { schema: "public", name: "ci", provider: "i", collate: null, locale: "und-u-ks-level2", deterministic: false };
  const nd2 = { schema: "public", name: "ci2", provider: "i", collate: null, locale: "und-u-ks-level1", deterministic: false };
  const fk = (table: string, a: string, b: string): PgTable["joins"][number] => ({ name: table, table, on: [a, b], relationship: "many_to_one" });
  const uk = (name: string, columns: string[], constraint = false, nnd = false) => ({ name, columns, constraint, nullsNotDistinct: nnd });
  const C = (schema: string, name: string): Partial<Col> => ({ collation: { schema, name } });
  const cases: Array<[string, Omit<PgSchema, "database">]> = [
    ["citext[] alone", { tables: [base, T("ca", [col("a", "citext[]")])] }],
    ["citext[] with citext elsewhere", { tables: [base, T("cb", [col("a", "citext[]")]), T("cc", [col("b", "citext")])] }],
    ["libc collation key", { collations: [libc], tables: [base, T("lk", [col("a", "text", C("public", "de_x"))], { primaryKey: ["a"] })] }],
    ["libc collation no key", { collations: [libc], tables: [base, T("lnk", [col("a", "text", C("public", "de_x"))])] }],
    ["fk nondet -> default", { collations: [nd], tables: [T("p", [col("k", "text", C("public", "ci"))], { primaryKey: ["k"] }), T("c", [col("k", "text")], { joins: [fk("p", "k", "k")] })] }],
    ["fk default -> nondet", { collations: [nd], tables: [T("p2", [col("k", "text")], { primaryKey: ["k"] }), T("c2", [col("k", "text", C("public", "ci"))], { joins: [fk("p2", "k", "k")] })] }],
    ["fk nondet -> other nondet", { collations: [nd, nd2], tables: [T("p3", [col("k", "text", C("public", "ci"))], { primaryKey: ["k"] }), T("c3", [col("k", "text", C("public", "ci2"))], { joins: [fk("p3", "k", "k")] })] }],
    ["fk C -> default", { tables: [T("p4", [col("k", "text", C("pg_catalog", "C"))], { primaryKey: ["k"] }), T("c4", [col("k", "text")], { joins: [fk("p4", "k", "k")] })] }],
    ["column xmin", { tables: [base, T("sx", [col("xmin", "bigint")])] }],
    ["column ctid", { tables: [base, T("sc", [col("ctid", "bigint")])] }],
    ["col names same 63-byte prefix", { tables: [base, T("lp", [col("a".repeat(70) + "1", "bigint"), col("a".repeat(70) + "2", "bigint")])] }],
    ["two tables same 63-byte prefix", { tables: [base, T("b".repeat(70) + "1", [col("x", "bigint")]), T("b".repeat(70) + "2", [col("x", "bigint")])] }],
    ["unique constraint named <t>_<c>_not_null", { tables: [base, T("nn", [col("c", "bigint", { notNull: true })], { uniqueKeys: [uk("nn_c_not_null", ["c"], true)] })] }],
    ["empty column name", { tables: [base, T("ec", [col("", "bigint")])] }],
    ["empty table name", { tables: [base, T("", [col("x", "bigint")])] }],
    ["unknown type", { tables: [base, T("un", [col("u", "unknown")])] }],
    ["pg_node_tree col", { tables: [base, T("pnt", [col("u", "pg_node_tree")])] }],
    ["pg_class rowtype col", { tables: [base, T("pcr", [col("u", "pg_class")])] }],
    ["table named pg_class in public", { tables: [base, T("pg_class", [col("u", "bigint")])] }],
    ["table named int4", { tables: [base, T("int4", [col("u", "bigint")])] }],
    ["table named _int4", { tables: [base, T("_int4", [col("u", "bigint")])] }],
    ["table named text with text col", { tables: [base, T("text", [col("u", "text")])] }],
    ["table named citext no citext", { tables: [base, T("citext", [col("u", "bigint")])] }],
    ["table named version", { tables: [base, T("version", [col("u", "bigint")])] }],
    ["schema information_schema", { tables: [base, T("x1", [col("u", "bigint")], { schema: "information_schema" })] }],
    ["table information_schema.tables", { tables: [base, T("tables", [col("u", "bigint")], { schema: "information_schema" })] }],
    ["schema Public", { tables: [base, T("x2", [col("u", "bigint")], { schema: "Public" })] }],
    ["names with quotes", { tables: [base, T('we"ird', [col('c"ol', "bigint")], { primaryKey: ['c"ol'] })] }],
    ["names with newline", { tables: [base, T("we\nird", [col("c\nol", "bigint")], { primaryKey: ["c\nol"] })] }],
    ["column name with ,\\n  ", { tables: [base, T("cn1", [col("a\",\n  \"b", "bigint")])] }],
    ["table name pkey-ish via schema", { tables: [base, T("t_pkey", [col("u", "bigint")], { schema: "s9" })] }],
    ["enum other.mood + other.mood table", { tables: [base, T("e1", [col("m", "other.mood", { enumLabels: ["a"] })]), T("mood", [col("u", "bigint")], { schema: "other" })] }],
    ["enum labels a/A", { tables: [base, T("e2", [col("m", "m2", { enumLabels: ["a", "A"] })])] }],
    ["enum public.text", { tables: [base, T("e3", [col("m", "public.text", { enumLabels: ["a"] })])] }],
    ["enum named int4", { tables: [base, T("e4", [col("m", "int4", { enumLabels: ["a"] })])] }],
    ["enum named citext with citext", { tables: [base, T("e5", [col("m", "citext", { enumLabels: ["a"] })]), T("e6", [col("x", "citext")])] }],
    ["enum quoted name", { tables: [base, T("e7", [col("m", '"My Mood"', { enumLabels: ["a"] })])] }],
    ["enum named _mood + mood", { tables: [base, T("e8", [col("m", "mood", { enumLabels: ["a"] }), col("n", "_mood", { enumLabels: ["b"] })])] }],
    ["enum named like a table's array type", { tables: [base, T("e9", [col("m", "_base", { enumLabels: ["a"] })])] }],
    ["made named like a table's array type", { tables: [base, T("e10", [col("m", "_base", { made: true })])] }],
    ["made named int4", { tables: [base, T("m1", [col("m", "int4", { made: true })])] }],
    ["made public.text", { tables: [base, T("m2", [col("m", "public.text", { made: true })])] }],
    ["made in information_schema", { tables: [base, T("m3", [col("m", "information_schema.foo", { made: true })])] }],
    ["enum in information_schema", { tables: [base, T("m4", [col("m", "information_schema.foo", { enumLabels: ["x"] })])] }],
    ["made other.zz + table other.zz", { tables: [base, T("m5", [col("m", "other.zz", { made: true })]), T("zz", [col("u", "bigint")], { schema: "other" })] }],
    ["made + enum same name", { tables: [base, T("m6", [col("m", "qq", { made: true }), col("n", "qq", { enumLabels: ["x"] })])] }],
    ["made with typmod", { tables: [base, T("m7", [col("m", "vector(3)", { made: true })])] }],
    ["made array", { tables: [base, T("m8", [col("m", "vector(3)[]", { made: true })])] }],
    ["made named base (table)", { tables: [base, T("m9", [col("m", "base", { made: "row" })])] }],
    ["varchar(0)", { tables: [base, T("v0", [col("a", "character varying(0)")])] }],
    ["numeric(5,6)", { tables: [base, T("n56", [col("a", "numeric(5,6)")])] }],
    ["bit(3)[]", { tables: [base, T("ba", [col("a", "bit(3)[]")])] }],
    ["timetz(6)[]", { tables: [base, T("ta", [col("a", "time(6) with time zone[]")])] }],
    ["interval(6)[]", { tables: [base, T("ia", [col("a", "interval(6)[]")])] }],
    ["char(3) fk", { tables: [T("pk1", [col("k", "character(3)")], { primaryKey: ["k"] }), T("fk1", [col("k", "character(3)")], { joins: [fk("pk1", "k", "k")] })] }],
    ...["xid", "money", "point", "tid", '"char"', "name", "regclass", "aclitem", "jsonb", "int2vector", "oidvector", "bit varying(4)", "pg_lsn", "xid8", "txid_snapshot", "cid", "refcursor", "tsvector", "tsquery", "macaddr8", "inet", "cidr", "bytea", "bit(4)", "interval", "time with time zone", "uuid", "oid", "regtype", "regproc", "regrole", "regnamespace", "regcollation", "regconfig", "regdictionary", "regoper", "regoperator", "regprocedure", "jsonpath", "xml", "int4range", "pg_snapshot", "real", "double precision", "boolean", "date", "character varying(5)", "pg_node_tree", "pg_class", "text", "bigint", "integer", "numeric(12,2)", "citext"].map((ty): [string, Omit<PgSchema, "database">] =>
      [`key ${ty}`, { tables: [base, T(`k_${ty.replace(/\W/g, "")}`, [col("k", ty)], { primaryKey: ["k"] })] }]),
    ...["xid", "money", "tid", '"char"', "name", "regclass", "aclitem", "int2vector", "oidvector", "pg_lsn", "xid8", "cid", "refcursor", "tsvector", "tsquery", "macaddr8", "inet", "cidr", "bytea", "bit(4)", "bit varying(4)", "interval", "time with time zone", "uuid", "oid", "regtype", "regrole", "regnamespace", "regcollation", "regconfig", "regdictionary", "jsonb", "real", "boolean", "date", "character varying(5)", "numeric(5,2)", "timestamp(3) without time zone", "citext", "bigint"].map((ty): [string, Omit<PgSchema, "database">] =>
      [`fk ${ty}`, { tables: [T(`fp_${ty.replace(/\W/g, "")}`, [col("k", ty)], { primaryKey: ["k"] }), T(`fc_${ty.replace(/\W/g, "")}`, [col("k", ty)], { joins: [fk(`fp_${ty.replace(/\W/g, "")}`, "k", "k")] })] }]),
    ["key nondet text", { collations: [nd], tables: [base, T("knd", [col("k", "text", C("public", "ci"))], { primaryKey: ["k"] })] }],
    ["fk integer->integer via unique", { tables: [T("pkp", [col("k", "bigint"), col("p", "macaddr")], { primaryKey: ["k"], uniqueKeys: [uk("pkp_p", ["p"])] }), T("fkp", [col("p", "macaddr")], { joins: [fk("pkp", "p", "p")] })] }],
    ["fk two joins same col", { tables: [T("pa", [col("k", "bigint")], { primaryKey: ["k"] }), T("pb", [col("k", "bigint")], { primaryKey: ["k"] }), T("fc", [col("k", "bigint")], { joins: [fk("pa", "k", "k"), fk("pb", "k", "k")] })] }],
    ["fk self", { tables: [T("selfy", [col("k", "bigint"), col("parent", "bigint")], { primaryKey: ["k"], joins: [fk("selfy", "parent", "k")] })] }],
    ["fk one_to_one both ways", { tables: [T("o1", [col("k", "bigint")], { primaryKey: ["k"], joins: [{ name: "o2", table: "o2", on: ["k", "k"], relationship: "one_to_one" }] }), T("o2", [col("k", "bigint")], { primaryKey: ["k"], joins: [{ name: "o1", table: "o1", on: ["k", "k"], relationship: "one_to_one" }] })] }],
    ["fk to schema-qualified", { tables: [T("sp", [col("k", "bigint")], { schema: "s3", primaryKey: ["k"] }), T("sc2", [col("k", "bigint")], { joins: [fk("s3.sp", "k", "k")] })] }],
    ["fk to unique nnd", { tables: [T("unp", [col("k", "bigint")], { uniqueKeys: [uk("unp_k", ["k"], true, true)] }), T("unc", [col("k", "bigint")], { joins: [fk("unp", "k", "k")] })] }],
    ["fk to bare name in other schema", { tables: [T("sp4", [col("k", "bigint")], { schema: "s4", primaryKey: ["k"] }), T("sc4", [col("k", "bigint")], { joins: [fk("sp4", "k", "k")] })] }],
    ["unique idx same name 2 schemas", { tables: [T("u1", [col("k", "bigint")], { uniqueKeys: [uk("ux", ["k"])] }), T("u2", [col("k", "bigint")], { schema: "s2", uniqueKeys: [uk("ux", ["k"])] })] }],
    ["unique constraint same name 2 tables same schema", { tables: [T("u1b", [col("k", "bigint")], { uniqueKeys: [uk("uxb", ["k"], true)] }), T("u2b", [col("k", "bigint")], { uniqueKeys: [uk("uxb", ["k"], true)] })] }],
    ["unique same cols twice", { tables: [T("u5", [col("k", "bigint")], { uniqueKeys: [uk("a1", ["k"], true), uk("a2", ["k"], true)] })] }],
    ["unique repeats col", { tables: [T("u7", [col("k", "bigint")], { uniqueKeys: [uk("a4", ["k", "k"], true)] })] }],
    ["unique idx repeats col", { tables: [T("u7b", [col("k", "bigint")], { uniqueKeys: [uk("a4b", ["k", "k"])] })] }],
    ["pk repeats col", { tables: [T("u8", [col("k", "bigint")], { primaryKey: ["k", "k"] })] }],
    ["pk 32 cols", { tables: [T("u9a", Array.from({ length: 32 }, (_, i) => col(`c${i}`, "bigint")), { primaryKey: Array.from({ length: 32 }, (_, i) => `c${i}`) })] }],
    ["pk 33 cols", { tables: [T("u9", Array.from({ length: 33 }, (_, i) => col(`c${i}`, "bigint")), { primaryKey: Array.from({ length: 33 }, (_, i) => `c${i}`) })] }],
    ["unique 33 cols", { tables: [T("u10", Array.from({ length: 33 }, (_, i) => col(`c${i}`, "bigint")), { uniqueKeys: [uk("u10k", Array.from({ length: 33 }, (_, i) => `c${i}`))] })] }],
    ["unique empty cols", { tables: [T("u11", [col("k", "bigint")], { uniqueKeys: [uk("u11k", [])] })] }],
    ["wide row 1600 bigint", { tables: [T("wide", Array.from({ length: 1600 }, (_, i) => col(`c${i}`, "bigint")))] }],
    ["40 char(2000), a key of 32", { tables: [T("wide2", Array.from({ length: 40 }, (_, i) => col(`c${i}`, "character(2000)")), { primaryKey: Array.from({ length: 32 }, (_, i) => `c${i}`) })] }],
    ["comment backslash", { tables: [T("cm", [col("k", "bigint", { description: "a\\b'c" })], { description: "x\\" })] }],
    ["comment NUL", { tables: [T("cm0", [col("k", "bigint", { description: "a\u0000b" })])] }],
    ["collation nondet on citext", { collations: [nd], tables: [T("cn", [col("k", "citext", C("public", "ci"))])] }],
    ["collation default on name", { tables: [T("cnm", [col("k", "name", C("pg_catalog", "default"))])] }],
    ["collation default on text", { tables: [T("cdf", [col("k", "text", C("pg_catalog", "default"))], { primaryKey: ["k"] })] }],
    ["collation ucs_basic key", { tables: [T("cub", [col("k", "text", C("pg_catalog", "ucs_basic"))], { primaryKey: ["k"] })] }],
    ["collation pg_c_utf8 key", { tables: [T("cc8", [col("k", "text", C("pg_catalog", "pg_c_utf8"))], { primaryKey: ["k"] })] }],
    ["collation icu bogus locale key", { collations: [{ schema: "public", name: "bog", provider: "i", collate: null, locale: "zz-bogus-@@", deterministic: true }], tables: [T("cbg", [col("k", "text", C("public", "bog"))], { primaryKey: ["k"] })] }],
    ["collation builtin bogus key", { collations: [{ schema: "public", name: "bb", provider: "b", collate: null, locale: "XX", deterministic: true }], tables: [T("cbb", [col("k", "text", C("public", "bb"))], { primaryKey: ["k"] })] }],
    ["collation libc bogus unique", { collations: [{ schema: "public", name: "lb", provider: "c", collate: "xx_YY.bogus", locale: null, deterministic: true }], tables: [T("clb", [col("k", "text", C("public", "lb"))], { uniqueKeys: [uk("clb_k", ["k"], true)] })] }],
    ["collation in schema pg_toast", { collations: [{ ...nd, schema: "pg_toast" }], tables: [T("cpt", [col("k", "text", C("pg_toast", "ci"))])] }],
    ["collation varchar[] nondet", { collations: [nd], tables: [T("cva", [col("k", "character varying(3)[]", C("public", "ci"))])] }],
    ["fk citext->citext", { tables: [T("cp", [col("k", "citext")], { primaryKey: ["k"] }), T("cfk", [col("k", "citext")], { joins: [fk("cp", "k", "k")] })] }],
    ["fk enum->enum", { tables: [T("ep", [col("k", "mood", { enumLabels: ["a"] })], { primaryKey: ["k"] }), T("efk", [col("k", "mood", { enumLabels: ["a"] })], { joins: [fk("ep", "k", "k")] })] }],
    ["fk nondet citext->default citext", { collations: [nd], tables: [T("cp2", [col("k", "citext", C("public", "ci"))], { primaryKey: ["k"] }), T("cfk2", [col("k", "citext")], { joins: [fk("cp2", "k", "k")] })] }],
    ["fk varchar nondet->varchar", { collations: [nd], tables: [T("vp", [col("k", "character varying(5)", C("public", "ci"))], { primaryKey: ["k"] }), T("vfk", [col("k", "character varying(9)")], { joins: [fk("vp", "k", "k")] })] }],
    ["a table of oid8 the catalog said it lacks, beside a table of citext", { tables: [base, T("users", [col("id", "bigint"), col("email", "citext"), col("o", "oid8")], { primaryKey: ["id"] }), T("accounts", [col("handle", "citext")])] }],
  ];
  return cases.map(([what, s]) => [what, { database: "shop", ...s }]);
}

test("every check the catalog's facts decide is what the catalog does with the schema: held where it takes every statement, left out where it refuses one (the review of PR 1221)", async () => {
  const m = catalogModule as unknown as { catalogVerdict: (s: PgSchema, f: unknown, m: ReadonlySet<string>) => ReadonlyMap<string, string> | null; catalogFacts: (l: unknown) => unknown };
  const facts = m.catalogFacts((await import("../../src/api/postgres/catalog-facts.ts")).CATALOG_FACTS);
  // ONE catalog booted with no table; each schema's DDL is run in a transaction rolled back after, as a start runs it on
  // a fresh boot (its statements one by one: the first refused is the answer). An ErrorResponse is a refusal
  const own = new PgCatalog({ database: "shop", tables: [] }, { log: () => undefined });
  const refusal = async (statements: string[]): Promise<string | null> => {
    const reply = decode(await own.run(simpleQuery(["BEGIN;", ...statements, "ROLLBACK;"].join("\n"))));
    await own.run(simpleQuery("ROLLBACK"));
    return reply.find((x) => x.type === "E")?.error?.M ?? null;
  };
  const wrong: string[] = [];
  let decided = 0;
  try {
    await own.run(simpleQuery("SELECT 1"));
    for (const [what, s] of verdictShapes()) {
      const verdict = m.catalogVerdict(s, facts, new Set(["oid8"]));
      if (verdict === null) continue;
      decided++;
      // what it holds, the catalog takes whole; each table it leaves out, the catalog refuses a statement of
      const kept: PgSchema = { ...s, tables: s.tables.filter((t) => !verdict.has(`${t.schema ?? "public"}.${t.name}`)) };
      const held = await refusal(catalogDdl(kept));
      if (held !== null) wrong.push(`${what}: said held, refused (${held})`);
      for (const t of s.tables.filter((x) => verdict.has(`${x.schema ?? "public"}.${x.name}`))) {
        if (await refusal(catalogDdl({ ...kept, tables: [...kept.tables, t] })) === null) wrong.push(`${what}: said ${t.name} left out, taken`);
      }
    }
  } finally { await own.stop(); }
  assert.deepEqual(wrong, [], "the facts decided otherwise than the catalog does");
  // and they decide most: a check of ordinary tables never waits for a start
  assert.ok(decided >= 100, `only ${decided} shapes decided`);
});

test("a type is learnt as lacking only from the catalog's own build, never citext whose extension a try left out (the review of PR 1221)", async () => {
  const lines: string[] = [];
  const own = new PgCatalog({ database: "shop", tables: [] }, { log: (l) => lines.push(l) });
  const base: PgTable = { name: "base", primaryKey: ["id"], joins: [], columns: [{ name: "id", type: "int8" }] };
  const users: PgTable = { name: "users", primaryKey: ["id"], joins: [], columns: [{ name: "id", type: "int8" }, { name: "email", type: "text", spelled: "citext" }, { name: "o", type: "text", spelled: "oid8" }] };
  const accounts: PgTable = { name: "accounts", primaryKey: ["id"], joins: [], columns: [{ name: "id", type: "int8" }, { name: "handle", type: "text", spelled: "citext" }] };
  try {
    // the start leaves users out, and its try without it makes no citext extension: the reason names o alone
    const why = "its column o has a type Mason cannot serve yet (oid8). Leave the column out with exclude: [o] on its entry in the sources file";
    assert.deepEqual([...await own.probe({ database: "shop", tables: [base, users] })], [["public.users", why]]);
    // a table of citext added after is held, and so is users with o left out, with no start
    const [later, laterBoots] = await boots(() => own.probe({ database: "shop", tables: [base, users, accounts] }));
    assert.deepEqual([[...later], laterBoots], [[["public.users", why]], 0]);
    const [fixed, fixedBoots] = await boots(() => own.probe({ database: "shop", tables: [base, { ...users, columns: users.columns.filter((c) => c.name !== "o") }, accounts] }));
    assert.deepEqual([[...fixed], fixedBoots], [[], 0]);
    // and a table of citext[] alone is a start's to judge, never one decided by what another schema lacked
    const tagged: PgTable = { name: "tagged", primaryKey: ["id"], joins: [], columns: [{ name: "id", type: "int8" }, { name: "tags", type: "text", spelled: "citext[]" }] };
    const taggedWhy = "its column tags has a type Mason cannot serve yet (citext[]). Leave the column out with exclude: [tags] on its entry in the sources file";
    const [alone, aloneBoots] = await boots(() => own.probe({ database: "shop", tables: [base, tagged] }));
    assert.deepEqual([[...alone], aloneBoots], [[["public.tagged", taggedWhy]], 2]);
    // beside users, whose citext makes the extension the try without it does not (so tagged is refused in that try, a
    // boot more): each in its own words
    const [both, bothBoots] = await boots(() => own.probe({ database: "shop", tables: [base, tagged, users] }));
    assert.deepEqual([[...both], bothBoots], [[["public.tagged", taggedWhy], ["public.users", why]], 3]);
    const [beside, besideBoots] = await boots(() => own.probe({ database: "shop", tables: [base, tagged, accounts] }));
    assert.deepEqual([[...beside], besideBoots], [[], 0], "beside a citext column, its extension is made");
  } finally { await own.stop(); }
});

test("a refused statement of no table fails the start in the catalog's words, never naming its engine, and the object tries again", async () => {
  const own = new PgCatalog(schema, { log: () => undefined, setup: ["SELECT * FROM no_such_relation"] });
  try {
    await assert.rejects(own.run(simpleQuery("SELECT 1")), (e: Error) => {
      assert.match(e.message, /^the catalog could not start: the catalog DDL was refused \(relation "no_such_relation" does not exist\) at:\nSELECT \* FROM no_such_relation$/);
      assert.doesNotMatch(e.message, /PGlite/);
      return true;
    });
    assert.equal(own.started, false);
  } finally { await own.stop(); }
  await catalog.replace(schema);
  assert.deepEqual(rowsOf(await catalog.run(simpleQuery("SELECT 1"))), [["1"]]);
});

test("a source view left out is one line naming what it reads, said once per schema, its statement only under trace", async () => {
  // the test server's log: every left-out view's whole definition at each start of the instance, 7 multi-line entries a start
  const views: PgSchema = { ...schema, views: [
    { schema: "public", name: "v_gone", definition: "SELECT id FROM public.gone" },
    { schema: "public", name: "v ok", definition: 'SELECT id FROM public."customers"', description: "fine" }] };
  // read from the module's namespace: this file loads where it is missing, and the test fails by name (scripts/fails-without.ts)
  const { leftOutLine } = catalogModule as { leftOutLine?: (r: { statement: string; message: string }) => string };
  assert.ok(leftOutLine !== undefined, "leftOutLine is exported");
  assert.equal(leftOutLine({ statement: 'CREATE SCHEMA IF NOT EXISTS "public"; CREATE VIEW "public"."a ""b""" AS SELECT 1;', message: 'relation "public.gone" does not exist' }),
    'catalog: view public.a "b" left out: it reads public.gone, which is not synced');
  assert.equal(leftOutLine({ statement: 'CREATE SCHEMA IF NOT EXISTS "public"; CREATE VIEW "public"."v" AS SELECT f();', message: "function f() does not exist" }),
    "catalog: view public.v left out (function f() does not exist)");
  assert.equal(leftOutLine({ statement: 'ALTER TABLE public."dd" ALTER COLUMN "u" SET DEFAULT uuid_generate_v4();', message: "function uuid_generate_v4() does not exist" }),
    'catalog: a source default left out (function uuid_generate_v4() does not exist): ALTER TABLE public."dd" ALTER COLUMN "u" SET DEFAULT uuid_generate_v4();');
  const lines: string[] = [];
  const leftOut = (): string[] => lines.filter((l) => l.includes("left out"));
  const own = new PgCatalog(views, { idleMs: 200, log: (l) => lines.push(l) });
  try {
    assert.deepEqual(rowsOf(await own.run(simpleQuery('SELECT count(*) FROM "v ok"'))), [["0"]], "the view over a copied table is there");
    assert.deepEqual(leftOut(), ["catalog: view public.v_gone left out: it reads public.gone, which is not synced"]);
    assert.ok(!lines.some((l) => l.includes("CREATE VIEW")), `no definition in the log:\n${lines.join("\n")}`);
    // the instance stops idle and starts again: the view is not said again
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(own.started, false);
    assert.deepEqual(rowsOf(await own.run(simpleQuery("SELECT 2"))), [["2"]]);
    assert.equal(leftOut().length, 1, `said once:\n${lines.join("\n")}`);
    // a new schema is said afresh
    await own.replace(views);
    assert.deepEqual(rowsOf(await own.run(simpleQuery("SELECT 3"))), [["3"]]);
    assert.equal(leftOut().length, 2, `said again for the new schema:\n${lines.join("\n")}`);
  } finally { await own.stop(); }
  // under trace the statement follows its line
  const traced: string[] = [];
  const tracing = new PgCatalog(views, { trace: true, log: (l) => traced.push(l) });
  try {
    await tracing.run(simpleQuery("SELECT 1"));
    const at = traced.indexOf("catalog: view public.v_gone left out: it reads public.gone, which is not synced");
    assert.ok(at >= 0, traced.join("\n"));
    assert.equal(traced[at + 1], 'trace catalog: the statement left out: CREATE SCHEMA IF NOT EXISTS "public"; CREATE VIEW "public"."v_gone" AS SELECT id FROM public.gone;');
  } finally { await tracing.stop(); }
});

test("an idle timer stops the instance, and the next run starts it again", async () => {
  // no fixed margin is read against the clock (issue 775): the test waits for the stop, then holds WHEN it came
  // against what it sent. Each bound is one the timer owes under any load: a stop never earlier than the idle period
  // after the last call, by Date.now() as the timer itself measures it.
  const lines: { at: number; line: string }[] = [];
  const said = (part: string): number => lines.filter((l) => l.line.includes(part)).length;
  const idle = new PgCatalog(schema, { idleMs: 200, log: (line) => lines.push({ at: Date.now(), line }) });
  const stopped = async (): Promise<number> => {
    for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((r) => setTimeout(r, 5))) {
      const line = lines.find((l) => l.line.startsWith("catalog: PGlite stopped after"));
      if (line !== undefined) return line.at;
    }
    assert.fail(`no idle stop within 30 s:\n${lines.map((l) => l.line).join("\n")}`);
  };
  try {
    assert.deepEqual(rowsOf(await idle.run(simpleQuery("SELECT 1"))), [["1"]]);
    assert.equal(idle.started, true);
    // armed in the same turn as the idle timer and for half its period, this sleep's timer always fires first, so the
    // call below is queued ahead of the timer's stop, whatever the load
    await new Promise((r) => setTimeout(r, 100));
    const called = Date.now();
    await idle.query("SELECT 1"); // a call inside the period pushes the stop back
    assert.equal(said("stopped"), 0, `the call came inside the period:\n${lines.map((l) => l.line).join("\n")}`);
    assert.equal(idle.started, true);
    const at = await stopped();
    assert.ok(at - called >= 200, `stopped ${at - called} ms after the call, before 200 ms of idleness`);
    assert.equal(idle.started, false);
    assert.deepEqual(lines.map((l) => l.line).filter((l) => l.includes("stopped")), ["catalog: PGlite stopped after 0 s idle"]);
    assert.equal(said("PGlite started"), 1, "one start before the stop");
    assert.deepEqual(rowsOf(await idle.run(simpleQuery("SELECT 2"))), [["2"]]);
    assert.equal(idle.started, true);
    assert.equal(said("PGlite started"), 2, "the next run started it again");
  } finally {
    await idle.stop();
  }
});

test("a statement past the deadline is refused naming it, the instance is replaced, and the event loop ran meanwhile", async () => {
  // PGlite runs synchronously on the thread that hosts it: on the main thread one catalog statement stalled every
  // session and every HTTP request (review of #480). On its worker, a timer here keeps firing while it spins.
  const lines: string[] = [];
  const slow = new PgCatalog(schema, { statementMs: 300, log: (l) => lines.push(l) });
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 20);
  try {
    // started first, and timed from the statement alone: the start has its own, longer deadline (MIN_START_MS), and on a
    // loaded machine it took the whole call past the bound (#232)
    assert.deepEqual(rowsOf(await slow.run(simpleQuery("SELECT 1"))), [["1"]]);
    ticks = 0;
    const started = Date.now();
    await assert.rejects(slow.run(simpleQuery("SELECT count(*) FROM generate_series(1, 4000000000)")), (e: Error) => {
      assert.match(e.message, /^the catalog did not answer .* within 0\.3 s, so Mason started it again \(the next statement is answered as usual; MASON_PG_CATALOG_TIMEOUT_MS raises the deadline\)/);
      assert.doesNotMatch(e.message, /pglite/i, "what a client reads names no engine");
      return true;
    });
    const took = Date.now() - started;
    assert.ok(took < 5_000, `the deadline fired: refused after ${took} ms`);
    assert.ok(ticks >= 5, `the event loop was blocked: ${ticks} tick(s) in 300 ms`);
    assert.equal(slow.started, false);
    assert.deepEqual(rowsOf(await slow.run(simpleQuery("SELECT 1"))), [["1"]]);
  } finally {
    clearInterval(timer);
    await slow.stop();
  }
});

// --- names, and the shop's schema ----------------------------------------------------------------------------

test("catalogDdl: two foreign keys from one column are named as Postgres names them (a number appended)", () => {
  const latest: PgTable = { name: "latest", primaryKey: ["customer_id"], columns: [{ name: "customer_id", type: "int8" }], joins: [] };
  const first: PgTable = { ...latest, name: "first" };
  const holder: PgTable = {
    ...customers,
    joins: [
      { name: "latest", table: "latest", on: ["id", "customer_id"], relationship: "one_to_one" },
      { name: "first", table: "first", on: ["id", "customer_id"], relationship: "one_to_one" },
    ],
  };
  const fks = catalogDdl({ database: "x", tables: [holder, latest, first] }).filter((s) => s.includes("FOREIGN KEY"));
  assert.deepEqual(fks.map((s) => /CONSTRAINT "([^"]+)"/.exec(s)?.[1]), ["customers_id_fkey", "customers_id_fkey1"]);
});

// the catalog's database is the name a tool connects with, whatever it is — one of PGlite's own (`template1`, `template0`) too:
// pg_database's names are unique, so the one already there is moved aside first, never a failed index (#484's review)
for (const name of ["mason", "shop", "template1", "template0", "postgres", "o'brien", "Production", "my db", "a-b.c"]) {
  test(`the catalog's database is named ${JSON.stringify(name)}`, async () => {
    const own = new PgCatalog({ database: name, tables: [] }, { log: () => undefined, setup: databaseNameSql(name) });
    try {
      const { rows } = await own.query("SELECT current_database() AS db, (SELECT count(*)::int FROM pg_database WHERE datname = current_database()) AS n");
      assert.deepEqual(rows[0], { db: name, n: 1 });
    } finally {
      await own.stop();
    }
  });
}

// the shop's schema starts the catalog (its `customers` joins `latest_orders` and `latest_status` from one column: two
// constraints of one name, and no tool could list a table before the tools' recording)
test("the shop's schema starts the catalog, every foreign key in it", async () => {
  const own = new PgCatalog(SHOP_SCHEMA, { log: () => undefined });
  try {
    const { rows } = await own.query(`SELECT count(*)::int AS n FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace`);
    assert.equal(rows[0]?.n, catalogDdl(SHOP_SCHEMA).filter((s) => s.includes("FOREIGN KEY")).length);
    assert.ok((rows[0]?.n ?? 0) > 1, "the shop has foreign keys");
  } finally {
    await own.stop();
  }
});

// --- roles: the catalog's roles mirror the roles file (src/api/postgres/catalog.ts catalogRoles, asRole, unwrapRole) ---
// `catalogModule` is read by name, so a tree without these fails each test by name (scripts/fails-without.ts)

/** a role's grants as src/cli/roles.ts resolves them (src/duck/grants.ts RoleGrants) */
const grants = (name: string, tables: Array<[string, string[] | "all"]>) => ({ name, file: "mason/roles.yml", all: false,
  tables: new Map(tables.map(([table, cols]) => [table, { table, all: cols === "all", columns: cols === "all" ? [] : cols }])) });
const twoRoles = () => new Map([
  ["agent", grants("agent", [["public.orders", ["id", "amount", "paid"]], ["public.regions", "all"]])],
  ["ops", grants("ops", [["public.customers", "all"]])],
]);

test("catalogRoles: one NOLOGIN role per Mason role, USAGE on every table schema, SELECT whole or by column; a table the schema lacks is skipped", () => {
  const m = catalogModule as unknown as { catalogRoles: (s: PgSchema, r: Map<string, unknown>) => string[] };
  assert.deepEqual(m.catalogRoles(schema, twoRoles()), [
    // set_config revoked while roles exist: under SET ROLE it was a RESET ROLE inside one statement (the review of #35)
    "REVOKE EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) FROM PUBLIC;",
    `CREATE ROLE "agent" NOLOGIN;`,
    `GRANT USAGE ON SCHEMA "public" TO "agent";`,
    `GRANT SELECT ("id", "amount", "paid") ON public."orders" TO "agent";`,
    `GRANT SELECT ON public."regions" TO "agent";`,
    `CREATE ROLE "ops" NOLOGIN;`,
    `GRANT USAGE ON SCHEMA "public" TO "ops";`,
    `GRANT SELECT ON public."customers" TO "ops";`,
  ]);
  assert.deepEqual(m.catalogRoles(schema, new Map()), []);
  // a role naming a table not in the schema yet (added, not copied) grants nothing on it; a column the copy lacks is left out
  const partial = new Map([["r", grants("r", [["public.shipments", "all"], ["public.orders", ["id", "nope"]]])]]);
  assert.deepEqual(m.catalogRoles(schema, partial).slice(1), [`CREATE ROLE "r" NOLOGIN;`, `GRANT USAGE ON SCHEMA "public" TO "r";`, `GRANT SELECT ("id") ON public."orders" TO "r";`]);
  // every role may see every view (the grant rides in the view's own statement: the view must exist first)
  const m2 = catalogModule as unknown as { catalogViews: (s: PgSchema, r: Map<string, unknown>) => string[] };
  const [v] = m2.catalogViews({ ...schema, views: [{ schema: "public", name: "paid_orders", definition: " SELECT id FROM public.orders WHERE paid;" }] }, twoRoles());
  assert.equal(v, `CREATE SCHEMA IF NOT EXISTS "public"; CREATE VIEW "public"."paid_orders" AS  SELECT id FROM public.orders WHERE paid; GRANT USAGE ON SCHEMA "public" TO "agent"; GRANT SELECT ON "public"."paid_orders" TO "agent"; GRANT USAGE ON SCHEMA "public" TO "ops"; GRANT SELECT ON "public"."paid_orders" TO "ops";`);
});

test("catalogRoles: a role of tables: all (stage 1b) is granted every synced table whole, a table copied later at the rebuild — per table, never ON ALL TABLES", async () => {
  // the role as src/cli/roles.ts reads and resolves it, imported here so a tree without tables: all fails this test by name
  const r = await import("../../src/cli/roles.ts");
  const m = catalogModule as unknown as { catalogRoles: (s: PgSchema, r: ReadonlyMap<string, unknown>) => string[] };
  const file = r.parseRolesText("default: everything\nroles:\n  everything:\n    tables: all\n", "/p/mason/roles.yml");
  assert.ok(!("problems" in file), JSON.stringify(file));
  const copiedOf = (s: PgSchema) => s.tables.map((t) => ({ source: `${t.schema ?? "public"}.${t.name}`, columns: t.columns.map((c) => ({ name: c.name })) }));
  const resolved = r.resolveRoles(file, copiedOf(schema), "/p");
  assert.ok(!("message" in resolved));
  assert.deepEqual(m.catalogRoles(schema, resolved).slice(1), [
    `CREATE ROLE "everything" NOLOGIN;`,
    `GRANT USAGE ON SCHEMA "public" TO "everything";`,
    `GRANT SELECT ON public."orders" TO "everything";`,
    `GRANT SELECT ON public."customers" TO "everything";`,
    `GRANT SELECT ON public."regions" TO "everything";`,
  ]);
  // the sources file adds a table in another schema: resolved again, the rebuild grants it too
  const later: PgSchema = { ...schema, tables: [...schema.tables, { name: "invoices", schema: "billing", primaryKey: ["id"], columns: [{ name: "id", type: "int8" }], joins: [] }] };
  const again = r.resolveRoles(file, copiedOf(later), "/p");
  assert.ok(!("message" in again));
  const ddl = m.catalogRoles(later, again);
  assert.ok(ddl.includes(`GRANT USAGE ON SCHEMA "billing" TO "everything";`), ddl.join("\n"));
  assert.ok(ddl.includes(`GRANT SELECT ON "billing"."invoices" TO "everything";`), ddl.join("\n"));
  assert.ok(!ddl.some((l) => /ON ALL TABLES/.test(l)));
});

test("catalogRolesOf: a grant-less role for a user the file holds to nothing, only where a roles file exists; catalogRoles makes it with no table and catalogViews grants it no view", async () => {
  // the module's own names, read when the test runs, so a tree without them fails this test by name
  const g = await import("../../src/duck/grants.ts") as unknown as Record<string, unknown>;
  const NO = g.NO_ROLE_CATALOG as string;
  const of = g.catalogRolesOf as ((live: unknown) => ReadonlyMap<string, { name: string; tables: ReadonlyMap<string, unknown>; all: boolean }>) | undefined;
  assert.equal(NO, "__mason_no_role", "a name the roles file can never hold (ROLE_NAME_RE: no leading underscore)");
  assert.ok(of !== undefined);
  assert.equal(of(g.NO_ROLES).size, 0, "no roles file: no catalog role at all");
  const file = { file: "mason/roles.yml", problem: null, default: null, grants: twoRoles() };
  const roles = of(file);
  assert.deepEqual([...roles.keys()], ["agent", "ops", NO]);
  assert.deepEqual([roles.get(NO)!.tables.size, roles.get(NO)!.all], [0, false]);
  assert.deepEqual([...of({ ...file, grants: new Map() }).keys()], [NO], "a file naming no role still has it");
  const m = catalogModule as unknown as { catalogRoles: (s: PgSchema, r: ReadonlyMap<string, unknown>) => string[]; catalogViews: (s: PgSchema, r: ReadonlyMap<string, unknown>) => string[] };
  const ddl = m.catalogRoles(schema, roles);
  assert.equal(ddl[0], "REVOKE EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) FROM PUBLIC;", "set_config revoked: the no-role session is refused it too");
  assert.deepEqual(ddl.filter((l) => l.includes(`"${NO}"`)), [`CREATE ROLE "${NO}" NOLOGIN;`, `GRANT USAGE ON SCHEMA "public" TO "${NO}";`], "no table grant");
  const [v] = m.catalogViews({ ...schema, views: [{ schema: "public", name: "paid_orders", definition: " SELECT id FROM public.orders WHERE paid;" }] }, roles);
  assert.ok(v !== undefined && !v.includes(NO), v);
});

test("asRole wraps a request in SET ROLE … RESET ROLE, with a Sync where the request has none; unwrapRole strips the SET's and RESET's replies, and names a refused SET", () => {
  const m = catalogModule as unknown as { asRole: (b: Uint8Array, role: string) => Uint8Array; unwrapRole: (f: Array<{ type: string; frame: Buffer }>) => { frames: Array<{ type: string }>; setRoleRefused: Buffer | null } };
  const framesOf = (b: Uint8Array): string[] => decode(b).map((f) => f.type);
  // a simple Query: no Sync of its own, so one is added before the RESET
  const q = m.asRole(simpleQuery("SELECT 1"), "agent");
  assert.deepEqual(framesOf(q), ["Q", "Q", "S", "Q"]);
  assert.match(dec.decode(q), /SET ROLE "agent"\0.*SELECT 1\0.*RESET ROLE\0/s);
  // an extended batch ending in a Sync: none added
  const batch = concat(message("P", concat(cstring(""), cstring("SELECT 1"), int16(0))), message("S", new Uint8Array(0)));
  assert.deepEqual(framesOf(m.asRole(batch, "a\"b")), ["Q", "P", "S", "Q"]);
  assert.match(dec.decode(m.asRole(batch, "a\"b")), /SET ROLE "a""b"/, "the role is an identifier, quoted");
  const f = (type: string): { type: string; frame: Buffer } => ({ type, frame: Buffer.from(type) });
  // the SET's C Z first, the RESET's C Z last; the request's own frames between, its Sync's Z included
  assert.deepEqual(m.unwrapRole([f("C"), f("Z"), f("T"), f("D"), f("C"), f("Z"), f("C"), f("Z")]).frames.map((x) => x.type), ["T", "D", "C", "Z"]);
  const refused = m.unwrapRole([f("E"), f("Z"), f("C"), f("Z")]);
  assert.deepEqual([refused.frames, refused.setRoleRefused?.toString()], [[], "E"]);
  assert.deepEqual(m.unwrapRole([]).frames, []);
});

type SessionApi = {
  asSession: (b: Uint8Array, state: { timeZone: string; searchPath: string; dateStyle: string }, s: ReadonlyMap<string, string>) => Uint8Array;
  unwrapSession: (f: Array<{ type: string; frame: Buffer }>) => Array<{ type: string; frame: Buffer }>;
  SESSION_SETTINGS: string; searchPathSql: (path: string) => string; currentSettingSql: () => string[];
};
const BASE_STATE = { timeZone: "UTC", searchPath: '"$user", public', dateStyle: "ISO, MDY" };

test("session state: asSession begins a transaction and applies the session's search_path, TimeZone, DateStyle and settings before a request, rolls back and sets the catalog's base after, a Sync where it has none; unwrapSession strips exactly its own replies, and says one out of step", () => {
  const m = catalogModule as unknown as SessionApi;
  // the carriers are no name a tool writes: named anew by the process
  assert.match(m.SESSION_SETTINGS, /^mason_[0-9a-f]{16}\.session$/);
  const carrier = m.SESSION_SETTINGS.replace(".", "\\.");
  const framesOf = (b: Uint8Array): string[] => decode(b).map((f) => f.type);
  const settings = new Map([["timezone", "Europe/Berlin"], ["myapp.x", "it's"]]);
  const state = { timeZone: "Europe/Berlin", searchPath: 'other, "$user", PUBLIC', dateStyle: "ISO, DMY" };
  // a simple Query ends in itself: no Sync added; a value's quote doubled inside the literal
  const q = m.asSession(simpleQuery("SELECT 1"), state, settings);
  assert.deepEqual(framesOf(q), ["Q", "Q", "Q"]);
  assert.match(dec.decode(q), new RegExp(`^Q.{4}BEGIN; SET search_path = "other", "\\$user", "public"; SET TimeZone = 'Europe/Berlin'; SET DateStyle = 'ISO, DMY'; SET ${carrier} = '\\{"timezone":"Europe/Berlin","myapp\\.x":"it''s"\\}'\0.*SELECT 1\0.*ROLLBACK; RESET ${carrier}; SET search_path = "public", "pg_catalog"; SET TimeZone = 'UTC'; SET DateStyle = 'ISO, MDY'\0`, "s"));
  // an extended batch with no Sync gets one, before the restore (ignore_till_sync); one with a Sync none
  const parse = message("P", concat(cstring(""), cstring("SELECT 1"), int16(0)));
  assert.deepEqual(framesOf(m.asSession(parse, state, settings)), ["Q", "P", "S", "Q"]);
  assert.deepEqual(framesOf(m.asSession(concat(parse, message("S", new Uint8Array(0))), state, settings)), ["Q", "P", "S", "Q"]);
  const f = (type: string): { type: string; frame: Buffer } => ({ type, frame: Buffer.from(type) });
  const five = ["C", "C", "C", "C", "C", "Z"].map(f);
  assert.deepEqual(m.unwrapSession([...five, f("T"), f("D"), f("C"), f("Z"), ...five]).map((x) => x.type), ["T", "D", "C", "Z"]);
  // a request that failed: its error and ReadyForQuery are the request's, the restore still stripped
  assert.deepEqual(m.unwrapSession([...five, f("E"), f("Z"), ...five]).map((x) => x.type), ["E", "Z"]);
  assert.throws(() => m.unwrapSession([f("E"), f("Z"), f("C"), f("Z")]), /did not take the session's settings/);
  assert.throws(() => m.unwrapSession([f("C"), f("C"), f("Z"), f("T"), f("C"), f("Z"), f("C"), f("Z")]), /did not take the session's settings/);
  // a search_path as Postgres reads the parameter's text: quoted names kept, unquoted folded, the empty list ''
  assert.equal(m.searchPathSql(' "My Schema" , Other,"a""b"'), '"My Schema", "other", "a""b"');
  assert.equal(m.searchPathSql(""), "''");
  assert.equal(m.searchPathSql("x'; DROP TABLE y; --"), `"x'; drop table y; --"`);
});

test("session state: the catalog answers under the session's search_path, TimeZone, DateStyle, settings and instant, and is left in its base after, a failed request too", { timeout: 120_000 }, async () => {
  const m = catalogModule as unknown as SessionApi;
  const c = new PgCatalog(schema, { log: () => undefined, setup: [...m.currentSettingSql(), "SET search_path = public, pg_catalog"] } as never);
  const ask = async (sql: string, state = BASE_STATE, own: ReadonlyMap<string, string> = new Map(), now?: number) => {
    const bytes = await c.run(m.asSession(simpleQuery(sql), state, own), now);
    const frames = decode(bytes);
    const err = frames.find((x) => x.type === "E");
    return err !== undefined ? `${err.error?.C} ${err.error?.M}` : rowsOf(bytes).map((r) => r.join("|"));
  };
  try {
    // the default path: pg_catalog first, as Postgres's
    assert.deepEqual(await ask("SELECT current_schemas(false)::text, current_schemas(true)::text, current_schema()"), ["{public}|{pg_catalog,public}|public"]);
    assert.deepEqual(await ask("SELECT current_schemas(false)::text", { ...BASE_STATE, searchPath: "pg_catalog, public" }), ["{pg_catalog,public}"]);
    assert.deepEqual(await ask("SELECT 'orders'::regclass::text", { ...BASE_STATE, searchPath: "nowhere" }), '42P01 relation "orders" does not exist');
    assert.deepEqual(await ask("SELECT 'orders'::regclass::text"), ["orders"]);
    // the zone and the order: a literal read under them
    assert.deepEqual(await ask("SELECT '2026-01-02 03:04:05+00'::timestamptz::text, '01/02/2026'::date::text, current_setting('DateStyle')", { timeZone: "Asia/Tokyo", searchPath: "public", dateStyle: "ISO, DMY" }),
      ["2026-01-02 12:04:05+09|2026-02-01|ISO, DMY"]);
    // the request's transaction begins at the instant it is run at (PgCatalog.run's `at`, catalog-worker.ts
    // pinnedClock): every reader of the transaction's start reads it — now(), the keywords, a relative word however it
    // reaches a date or time — and the real clock goes on (statement_timestamp, clock_timestamp)
    // (`at` is microseconds since the epoch, as Postgres's transaction start: src/lib/instant.ts)
    const at = Date.UTC(2026, 0, 2, 20, 0, 0) * 1000;
    assert.deepEqual(await ask("SELECT now()::text, current_date::text, localtimestamp(0)::text, 'now'::timestamptz = now(), lower('NOW')::timestamptz = now(), 'today'::char(5)::date = current_date, statement_timestamp() > now() + interval '1 month', clock_timestamp() > now() + interval '1 month'",
      { ...BASE_STATE, timeZone: "Asia/Tokyo" }, new Map(), at), ["2026-01-03 05:00:00+09|2026-01-03|2026-01-03 05:00:00|t|t|t|t|t"]);
    // a prepared statement's Execute in a request of its own reads that request's instant
    const parsed = await c.run(m.asSession(message("P", concat(cstring("p_now"), cstring("SELECT now()::text, $1::timestamptz = now()"), int16(0))), BASE_STATE, new Map()), at);
    assert.ok(!decode(parsed).some((x) => x.type === "E"));
    const bound = concat(message("B", concat(cstring(""), cstring("p_now"), int16(0), int16(1), int32(3), enc.encode("now"), int16(0))), message("E", concat(cstring(""), int32(0))));
    assert.deepEqual(rowsOf(await c.run(m.asSession(bound, BASE_STATE, new Map()), at + 1_000_000)).map((r) => r.join("|")), ["2026-01-02 20:00:01+00|t"]);
    // the overrides, reached by name (the splice writes `public.`), answer the session's with public off the path
    const own = new Map([["timezone", "Europe/Berlin"], ["myapp.x", "v"]]);
    assert.deepEqual(await ask("SELECT public.current_setting('TimeZone') || ' ' || public.current_setting('MYAPP.X', true) || ' ' || public.current_setting('block_size') || ' ' || (public.current_setting('no_such', true) IS NULL)::text", { ...BASE_STATE, searchPath: "nowhere" }, own),
      ["Europe/Berlin v 8192 true"]);
    // a failed request: the catalog is left in its base all the same
    assert.match(String(await ask("SELECT 1/0", { timeZone: "Asia/Tokyo", searchPath: "nowhere", dateStyle: "ISO, YMD" })), /^22012/);
    assert.deepEqual(rowsOf(await c.run(simpleQuery("SELECT current_setting('TimeZone'), current_setting('DateStyle'), current_setting('search_path')"))).map((r) => r.join("|")),
      ["UTC|ISO, MDY|public, pg_catalog"]);
    // the next request, of a session holding nothing: the catalog's own, and its error for a name nobody knows
    assert.deepEqual(await ask("SELECT public.current_setting('myapp.x', true) IS NULL"), ["t"]);
    const err = decode(await c.run(simpleQuery("SELECT current_setting('myapp.x')"))).find((x) => x.type === "E");
    assert.deepEqual([err?.error?.C, err?.error?.M], ["42704", 'unrecognized configuration parameter "myapp.x"']);
    // the carrier is no tool's name: `mason.session` is Postgres's 42704
    assert.deepEqual(await ask("SELECT public.current_setting('mason.session')", BASE_STATE, own), '42704 unrecognized configuration parameter "mason.session"');
  } finally { await c.stop(); }
});

test("session state: the catalog's transaction starts at exactly the microsecond it is run at, and its real clock after it never reads earlier (issues 372, 363)", { timeout: 120_000 }, async () => {
  const m = catalogModule as unknown as SessionApi;
  const c = new PgCatalog(schema, { log: () => undefined, setup: [...m.currentSettingSql(), "SET search_path = public, pg_catalog"] } as never);
  const ask = async (sql: string, at: number): Promise<string[]> => rowsOf(await c.run(m.asSession(simpleQuery(sql), BASE_STATE, new Map()), at)).map((r) => r.join("|"));
  try {
    // the microsecond PGlite reads back is the one handed to it, at every edge of emscripten's rounding and musl's truncation
    const at = Date.UTC(2026, 0, 2, 20, 0, 0) * 1000;
    for (const [tail, text] of [[0, "20:00:00"], [1, "20:00:00.000001"], [123_456, "20:00:00.123456"], [499_999, "20:00:00.499999"], [500_000, "20:00:00.5"], [999_999, "20:00:00.999999"]] as const) {
      assert.deepEqual(await ask("SELECT now()::text, transaction_timestamp() = now()", at + tail), [`2026-01-02 ${text}+00|t`], `.${String(tail).padStart(6, "0")}`);
    }
    // a precision rounds Postgres's way: half up, from the microseconds
    assert.deepEqual(await ask("SELECT current_timestamp(3)::text, localtime(3)::text, 'now'::timestamptz(3) = now(), 'now'::timestamptz(6) = now(), current_time::text, localtimestamp(6)::text", at + 123_500),
      ["2026-01-02 20:00:00.124+00|20:00:00.124|f|t|20:00:00.1235+00|2026-01-02 20:00:00.1235"]);
    // the real clock after the request's first message (statement_timestamp, clock_timestamp) is floored at the
    // instant: an instant from the session's thread a little ahead of this thread's clock is never later than them
    for (const ahead of [0, 400, 900]) {
      assert.deepEqual(await ask("SELECT statement_timestamp() >= now(), clock_timestamp() >= now(), clock_timestamp() >= statement_timestamp()", Math.floor((performance.timeOrigin + performance.now()) * 1000) + ahead), ["t|t|t"], `ahead ${ahead} µs`);
    }
  } finally { await c.stop(); }
});

test("under SET ROLE the catalog answers FOR THE ROLE: information_schema and the privilege functions; two roles' requests interleaved never see each other's view; a RESET follows an error", async () => {
  const m = catalogModule as unknown as { asRole: (b: Uint8Array, role: string) => Uint8Array };
  const withRoles = new PgCatalog(schema, { log: () => undefined, roles: twoRoles() } as never);
  try {
    const columns = "SELECT table_name || '.' || column_name FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position";
    const asAgent = async (sql: string) => rowsOf(await withRoles.run(m.asRole(simpleQuery(sql), "agent"))).map((r) => r[0]);
    const asOps = async (sql: string) => rowsOf(await withRoles.run(m.asRole(simpleQuery(sql), "ops"))).map((r) => r[0]);
    const asNobody = async (sql: string) => rowsOf(await withRoles.run(simpleQuery(sql))).map((r) => r[0]);
    assert.deepEqual(await asAgent(columns), ["orders.id", "orders.amount", "orders.paid", "regions.code", "regions.name"]);
    assert.deepEqual(await asOps(columns), ["customers.id", "customers.name"]);
    assert.equal((await asNobody(columns)).length, 12, "no role: everything");
    const priv = "SELECT has_table_privilege('public.orders', 'SELECT')::text || ' ' || has_any_column_privilege('public.orders', 'SELECT')::text || ' ' || " +
      "has_column_privilege('public.orders', 'tenant_id', 'SELECT')::text || ' ' || has_column_privilege('public.orders', 'paid', 'SELECT')::text || ' ' || current_user";
    assert.deepEqual(await asAgent(priv), ["false true false true agent"]);
    assert.deepEqual(await asOps(priv), ["false false false false ops"]);
    // set_config is the superuser's alone: under SET ROLE it is refused, so no statement can reset the role midway
    const esc = decode(await withRoles.run(m.asRole(simpleQuery("SELECT set_config('role', 'none', false), (SELECT count(*) FROM information_schema.columns WHERE table_name = 'orders')"), "agent")));
    assert.equal(esc.find((f) => f.type === "E")?.error?.M, "permission denied for function set_config");
    assert.deepEqual(await asNobody("SELECT set_config('application_name', 'x', false)"), ["x"]);
    // interleaved: each request is SET … RESET in one message, run whole by the chain
    for (let i = 0; i < 5; i++) {
      const [a, o, n] = await Promise.all([asAgent(columns), asOps(columns), asNobody(columns)]);
      assert.equal(a.length, 5, `round ${i}`); assert.equal(o.length, 2, `round ${i}`); assert.equal(n.length, 12, `round ${i}`);
    }
    // an error under the role: the Sync asRole added lets the RESET run, so the next request without a role is nobody's
    const err = decode(await withRoles.run(m.asRole(simpleQuery("SELECT * FROM information_schema.nope"), "agent"))).find((f) => f.type === "E");
    assert.equal(err?.error?.C, "42P01");
    assert.deepEqual(await asNobody("SELECT current_user"), ["postgres"]);
    assert.equal((await asNobody(columns)).length, 12);
    // a role the catalog does not have: the SET is refused first, nothing else runs
    const missing = decode(await withRoles.run(m.asRole(simpleQuery("SELECT 1"), "ghost")));
    assert.equal(missing[0]?.type, "E");
    assert.equal(missing[0]?.error?.C, "22023");
    // replace() with the roles changed: the new role is there, the old one gone, at the next run
    await withRoles.replace(schema, new Map([["ghost", grants("ghost", [["public.regions", "all"]])]]));
    assert.deepEqual(await rowsOf(await withRoles.run(m.asRole(simpleQuery("SELECT current_user"), "ghost"))).map((r) => r[0]), ["ghost"]);
    assert.equal(decode(await withRoles.run(m.asRole(simpleQuery("SELECT 1"), "agent")))[0]?.type, "E");
  } finally { await withRoles.stop(); }
});

// THE SOURCE'S COLLATIONS (issue 253, decision B): the catalog declares each one the source has (a locale PGlite lacks
// made under its provider's root, so its name and provider are the source's), and a column carries its own, so
// Postgres's analysis names the collation a statement orders by, and information_schema says it as the source does
test("collation: the catalog declares the source's collations, and each column's own", async () => {
  const collated: PgSchema = {
    database: "app",
    tables: [{ name: "colls", primaryKey: ["id"], joins: [], columns: [{ name: "id", type: "int4" }, { name: "d", type: "text" },
      { name: "i", type: "text", collation: { schema: "pg_catalog", name: "und-x-icu" } }, { name: "n", type: "text", collation: { schema: "public", name: "mason_num" } },
      { name: "r", type: "text", collation: { schema: "extra", name: "mason_rev" } }] }],
    collations: [
      { schema: "pg_catalog", name: "und-x-icu", provider: "i", collate: null, locale: "und", deterministic: true },
      { schema: "public", name: "mason_num", provider: "i", collate: null, locale: "und-u-kn", deterministic: true },
      { schema: "public", name: "mason_ci", provider: "i", collate: null, locale: "und-u-ks-level2", deterministic: false },
      { schema: "extra", name: "mason_rev", provider: "c", collate: "rv_RV.utf8", locale: null, deterministic: true },
      // a schema no table or column names: left out
      { schema: "elsewhere", name: "unused", provider: "c", collate: "C", locale: null, deterministic: true },
    ],
  };
  const ddl = catalogDdl(collated).join("\n");
  assert.match(ddl, /"i" text COLLATE "pg_catalog"\."und-x-icu"/);
  assert.match(ddl, /"r" text COLLATE "extra"\."mason_rev"/);
  assert.doesNotMatch(ddl, /unused/);
  // a source's 1,600 collations are one statement, never one each: a CREATE COLLATION each took the catalog's start past
  // its deadline (about 18 ms each)
  const many = Array.from({ length: 1600 }, (_, i) => ({ schema: "pg_catalog", name: `l${i}-x-icu`, provider: "i", collate: null, locale: `l${i}`, deterministic: true }));
  assert.equal(catalogModule.collationDdl({ ...collated, collations: [...collated.collations!, ...many] }).length, 2, "a schema's CREATE, then one INSERT");
  const own = new PgCatalog(collated, { log: () => undefined });
  try {
    assert.deepEqual(rowsOf(await own.run(simpleQuery(
      "SELECT n.nspname, c.collname, c.collprovider, c.collisdeterministic FROM pg_collation c JOIN pg_namespace n ON n.oid = c.collnamespace WHERE n.nspname IN ('public', 'extra') ORDER BY 1, 2"))),
    [["extra", "mason_rev", "c", "t"], ["public", "mason_ci", "i", "f"], ["public", "mason_num", "i", "t"]]);
    assert.deepEqual(rowsOf(await own.run(simpleQuery("SELECT column_name, collation_schema, collation_name FROM information_schema.columns WHERE table_name = 'colls' ORDER BY ordinal_position"))),
      [["id", null, null], ["d", null, null], ["i", "pg_catalog", "und-x-icu"], ["n", "public", "mason_num"], ["r", "extra", "mason_rev"]]);
  } finally { await own.stop(); }
});
