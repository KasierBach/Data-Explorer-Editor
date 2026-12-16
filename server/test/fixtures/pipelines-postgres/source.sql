BEGIN;

CREATE ROLE pipeline_reader LOGIN PASSWORD 'pipeline-reader-fixture';
REVOKE ALL ON DATABASE data_explorer_pipeline_source FROM PUBLIC;
GRANT CONNECT ON DATABASE data_explorer_pipeline_source TO pipeline_reader;

CREATE SCHEMA fixture_input;
CREATE TABLE fixture_input.orders (
  order_id bigint PRIMARY KEY,
  product_id integer NOT NULL,
  order_date date NOT NULL,
  ordered_at timestamptz NOT NULL,
  amount numeric(18, 2) NOT NULL,
  cancelled boolean NOT NULL,
  note text
);
INSERT INTO fixture_input.orders
  (order_id, product_id, order_date, ordered_at, amount, cancelled, note)
VALUES
  (1, 101, '2026-12-01', '2026-12-01 06:00:00+07', 590000.00, false, ''),
  (2, 102, '2026-12-02', '2026-12-02 12:20:00+07', 360000.00, true, 'cancelled'),
  (3, 101, '2026-12-02', '2026-12-02 13:15:00+07', 1250000.00, false, NULL),
  (9007199254740993, 999, '2026-12-03', '2026-12-03 00:00:00+07', 90071992547409.93, false, 'unmatched');

GRANT USAGE ON SCHEMA fixture_input TO pipeline_reader;
GRANT SELECT ON TABLE fixture_input.orders TO pipeline_reader;

CREATE TABLE fixture_input.ordered_batch (
  id integer PRIMARY KEY,
  note text NOT NULL
);
INSERT INTO fixture_input.ordered_batch (id, note)
SELECT n, 'original' FROM generate_series(129, 1, -1) AS input(n);
GRANT SELECT ON TABLE fixture_input.ordered_batch TO pipeline_reader;

CREATE TABLE fixture_input.incremental_orders (
  order_id bigint NOT NULL,
  shard integer NOT NULL,
  product_id integer NOT NULL,
  changed_at timestamptz NOT NULL,
  amount numeric(18, 2) NOT NULL,
  PRIMARY KEY (order_id, shard)
);
INSERT INTO fixture_input.incremental_orders VALUES
  (1, 0, 101, '2026-12-03 00:00:00.000001+00', 10),
  (2, 0, 101, '2026-12-03 07:00:00.000002+07', 20),
  (2, 1, 101, '2026-12-02 19:00:00.000002-05', 30),
  (9007199254740993, 0, 999, '2026-11-01 00:00:00+00', 90071992547409.93);
GRANT SELECT ON TABLE fixture_input.incremental_orders TO pipeline_reader;

COMMIT;
