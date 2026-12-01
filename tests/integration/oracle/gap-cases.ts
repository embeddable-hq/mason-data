/**
 * One statement for each entry of src/duck/gaps.ts that nothing else the oracle asks meets: so every refusal and
 * decided difference the registry lists is one the oracle has watched happen (a refusal naming its gap, or the
 * KNOWN difference), and an entry Mason no longer has fails the oracle as dead. Over `typed`
 * (oracle/type-matrix.ts) and `one`.
 */
import type { GapId } from "../../../src/duck/gaps.ts";

export const GAP_CASES: Array<{ gap: GapId; sql: string }> = [
  // SET LOCAL outside a block: Postgres warns and keeps its style, so the oracle's session is unchanged after it
  { gap: "interval-style", sql: "SET LOCAL IntervalStyle = 'iso_8601'" },
  { gap: "libc-mark-run-form", sql: "SELECT 'a6ß' > E'a\\u03086ß' FROM public.one" },
  { gap: "libc-rare-letter", sql: "SELECT E'\\uA79A' < E'\\u00C4' FROM public.one" },
  { gap: "fromless-numeric-text-order", sql: "SELECT 1.5 AS n, 'a' < 'B' AS lt" },
  { gap: "fromless-numeric-text-order", sql: "SELECT upper('ß') AS u, 1.5 AS n" },
  { gap: "explain-option", sql: "EXPLAIN (FORMAT XML) SELECT id FROM typed" },
  { gap: "latest-order", sql: "SELECT latest(b) FROM latest_t" },
  { gap: "latest-quotient", sql: "SELECT g, latest(n / 3 ORDER BY a, id) FROM latest_t GROUP BY g ORDER BY g" },
  { gap: "latest-order", sql: "SELECT id, latest(b) OVER (PARTITION BY g ORDER BY id) FROM latest_t ORDER BY id" },
  // is_local: Postgres's change ends with the statement's own transaction, so the session's state is the same after
  { gap: "set-config-forms", sql: "SELECT set_config('application_name', 'gap-case', true) FROM public.one" },
  { gap: "star-join-twin", sql: "SELECT j.* FROM (star_o a FULL JOIN star_b b USING (name)) AS j ORDER BY 1 NULLS FIRST, 2, 8" },
  { gap: "setop-ordinal-star", sql: "SELECT *, t FROM (SELECT id, t FROM typed) s UNION SELECT id, t, t FROM typed ORDER BY 2, 1" },
  { gap: "collation-unknown", sql: "SELECT id FROM colls ORDER BY d COLLATE mason_num, id" },
  { gap: "like-any-array", sql: "SELECT id FROM typed WHERE t LIKE ANY (at) ORDER BY id" },
  { gap: "similar-to-forms", sql: "SELECT id FROM typed WHERE t SIMILAR TO vc ORDER BY id" },
  { gap: "array-remove-type", sql: "SELECT id, array_remove(ARRAY[iv], iv) FROM typed ORDER BY id" },
  { gap: "json-agg-distinct", sql: "SELECT json_agg(DISTINCT i4) FROM typed WHERE id < 100" },
  { gap: "null-extended-row", sql: "SELECT a.id, row_to_json(d) FROM top_a a LEFT JOIN (SELECT name FROM top_a) d ON d.name = a.note ORDER BY 1" },
  { gap: "json-rows-in-select", sql: "SELECT jsonb_array_elements('[1, 2]'::jsonb) FROM public.one" },
  { gap: "regexp-flags", sql: "SELECT id, regexp_replace(t, 'a', 'x', 1, 1) FROM typed ORDER BY id" },
  { gap: "regexp-functions", sql: "SELECT id, regexp_count(t, 'a') FROM typed ORDER BY id" },
  { gap: "regexp-matches-forms", sql: "SELECT id, m FROM typed, regexp_matches(t, '(a)(b)') AS m ORDER BY id" },
  { gap: "json-of-type", sql: "SELECT id, to_json(ARRAY[iv]) FROM typed ORDER BY id" },
  { gap: "with-ordinality", sql: "SELECT id, e, k FROM typed, jsonb_array_elements(jb) WITH ORDINALITY AS x(e, k) WHERE jsonb_typeof(jb) = 'array' ORDER BY id, k" },
  // (issue 982: SYSTEM (100) reads every page, so Postgres's count is every row; the engine read it as 100 rows)
  { gap: "tablesample", sql: "SELECT count(*) FROM typed TABLESAMPLE SYSTEM (100)" },
  { gap: "format-specifiers", sql: "SELECT id, format('%I', t) FROM typed ORDER BY id" },
  { gap: "to-timestamp-format", sql: "SELECT id, to_date('2026-01-01', t) FROM typed WHERE false" },
  { gap: "hypothetical-set", sql: "SELECT rank('b') WITHIN GROUP (ORDER BY t) FROM typed" },
  { gap: "div-numeric", sql: "SELECT id, div(n, 3) FROM typed WHERE id < 100 ORDER BY id" },
  { gap: "width-bucket-forms", sql: "SELECT id, width_bucket(i4, ARRAY[0, 10, 100]) FROM typed ORDER BY id" },
  { gap: "relative-time-literal", sql: "SELECT id FROM typed WHERE ts < 'today 12:00' ORDER BY id" },
  { gap: "bytea-forms", sql: "SELECT id, convert_to(t, 'LATIN1') FROM typed WHERE id < 3 ORDER BY id" },
  { gap: "infinite-interval", sql: "SELECT id, s::interval FROM castable WHERE id = 32" },
  // (`n2 ^ 2` is Postgres's power since issue 242, so ln of it is answered: an unconstrained numeric's stddev has no program)
  { gap: "numeric-math", sql: "SELECT ln(stddev(n)) FROM typed" },
  // (a double the engine computes, read with the rows: percentile_disc and mode() of a quotient are answered since PR 506's
  // class round, so the gap's case is the stddev of an unconstrained numeric)
  { gap: "numeric-double-integer", sql: "SELECT stddev(n)::int FROM typed" },
  // (an array of fractions over a quotient: one fraction at a time is answered, by the picked row's exact value)
  { gap: "numeric-ordered-set", sql: "SELECT percentile_disc(ARRAY[0.25, 0.75]) WITHIN GROUP (ORDER BY n2 / 3) FROM typed" },
  { gap: "view-forms", sql: "SELECT happy FROM happy" },
  // (issue 1095: the synced data's own imitation of pg_namespace has no pg_catalog, so the join counted 0)
  { gap: "catalog-beside-synced", sql: "SELECT count(*) FROM typed JOIN pg_namespace n ON n.nspname = 'pg_catalog'" },
  { gap: "enum-forms", sql: "SELECT id, t::text::mood[] FROM moods WHERE false" },
  // (issue 929: a whole number beside a numeric(38,30) keeps 19 of its decimals, so 1e-30 matches 0)
  { gap: "whole-beside-many-decimals", sql: "SELECT o.id, 0.000000000000000000000000000001::numeric(38,30) IN (SELECT o.id::numeric - 1) AS m FROM public.one o" },
  { gap: "numeric-exact-sum", sql: "SELECT sum(s::numeric) FROM castable WHERE id IN (71, 79)" },
  { gap: "jsonb-compare", sql: "SELECT id, greatest(jb, '1') FROM typed ORDER BY id" },
  { gap: "held-type-compare", sql: "SELECT id FROM mapped ORDER BY mc, id" },
  { gap: "time-timetz-coerced", sql: "SELECT * FROM (SELECT tm FROM typed) s UNION ALL SELECT tz FROM mapped ORDER BY 1" },
  { gap: "time-timetz-coerced", sql: "SELECT id FROM typed WHERE tm BETWEEN '00:00'::time AND '12:30:00.5-05'::timetz ORDER BY id" },
  { gap: "time-timetz-coerced", sql: "SELECT id, CASE tm WHEN '00:00'::time THEN 'a' WHEN '12:30:00.5-05'::timetz THEN 'b' END FROM typed ORDER BY id" },
  // the decided differences (KNOWN in duck-oracle.itest.ts)
  { gap: "domain-column", sql: "SELECT pg_typeof(di)::text FROM mapped LIMIT 1" },
  { gap: "limit-errors", sql: "SELECT l.id, (l.j ->> 'n')::int, c.name FROM late l LEFT JOIN late_c c ON c.id = l.c ORDER BY l.k DESC LIMIT 3" },
  { gap: "limit-errors", sql: "SELECT c.id, d.id AS d, d.n FROM late_c c JOIN (SELECT l.id, l.k, l.c, (l.j ->> 'n')::int AS n FROM late l) d ON d.c = c.id ORDER BY d.k DESC LIMIT 3" },
  { gap: "limit-errors", sql: "SELECT * FROM (SELECT l.id, (l.j ->> 'n')::int AS n, l.k, c.name FROM late l JOIN late_c c ON c.id = l.c) t ORDER BY t.k DESC LIMIT 3" },
  { gap: "limit-errors", sql: "SELECT a.id, (SELECT 1 / (a.id - 7)) AS x FROM top_a a LEFT JOIN top_b b ON b.a_id = a.id ORDER BY a.name, a.id, b.id LIMIT 2" },
  // a DISTINCT ON's list: row 2000's 'x' is in c = 0's group but not its first row (issue 134, task E)
  { gap: "limit-errors", sql: "SELECT DISTINCT ON (l.c) l.c, l.id, (l.j ->> 'n')::int AS n FROM late l ORDER BY l.c, l.id LIMIT 3" },
  { gap: "volatile-window", sql: "SELECT id, row_number() OVER (PARTITION BY b ORDER BY random()) FROM typed" },
  { gap: "min-max-scale-tie", sql: "SELECT min(a / b), max(a / b) FROM public.one, (VALUES (0::numeric, 7::numeric), (0, 1000000)) AS v(a, b)" },
  { gap: "numeric-quotient-equality", sql: "SELECT sum(DISTINCT a / b) FROM public.one, (VALUES (1::numeric, 3::numeric)) AS v(a, b)" },
  // (beside a table: a statement that reads none is the catalog Postgres's own answer, which differs from nothing)
  { gap: "numeric-quotient-compare", sql: "SELECT count(*) FROM public.one, (VALUES (1.00000000000000000001::numeric(30,20)), (1.00000000000000000002)) AS v(x) WHERE v.x / 1 = ANY (ARRAY[1.00000000000000000001])" },
  { gap: "nested-exact-numeric", sql: "SELECT var_samp(x) FROM (SELECT 7 / 3.0 AS x FROM public.one UNION ALL SELECT 1 / 3.0 FROM public.one) AS s" },
  { gap: "numeric-quotient-equality", sql: "SELECT count(*) FROM (SELECT 7 / 3.0 AS x, 1 AS id FROM public.one) AS s NATURAL JOIN (SELECT 1 AS id FROM public.one) AS t WHERE s.x = 2.3333333333333333" },
  // a JOIN USING a computed quotient two doubles tie (issue 218): its merged column is refused, never keyed by the double
  { gap: "numeric-quotient-equality", sql: "SELECT count(*) FROM (SELECT v.x / 1 AS q FROM public.one, (VALUES (1.00000000000000000001::numeric(30,20))) AS v(x)) AS s JOIN (SELECT v.x / 1 AS q FROM public.one, (VALUES (1.00000000000000000002::numeric(30,20))) AS v(x)) AS t USING (q)" },
  { gap: "row-value", sql: "SELECT count(*) FROM public.one WHERE (7 / 3.0, 1) = (2.3333333333333333, 1)" },
  { gap: "unicode-16-case", sql: "SELECT upper('\u{10D70}'), lower('\u{10D50}') FROM public.one" },
  // the session's own statement (Postico's connect): its fields and the rows the sessions set are held alike (KNOWN's `holds`)
  { gap: "show-all", sql: "SHOW ALL" },
];
