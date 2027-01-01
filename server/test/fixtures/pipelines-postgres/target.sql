BEGIN;

CREATE ROLE pipeline_writer LOGIN PASSWORD 'pipeline-writer-fixture';
REVOKE ALL ON DATABASE data_explorer_pipeline_target FROM PUBLIC;
GRANT CONNECT ON DATABASE data_explorer_pipeline_target TO pipeline_writer;

CREATE SCHEMA fixture_output;
GRANT USAGE, CREATE ON SCHEMA fixture_output TO pipeline_writer;

COMMIT;
