# Local Pipelines worker

The API stores pipeline definitions, versions and runs in the application database. Start the worker separately for the local Parquet path. Each run reads registered synthetic data, applies the saved filter and writes an unpublished candidate to its own run directory.

From the `server` directory, use a dedicated workspace for files and set the database and Redis URLs to the same isolated services used by the API.

```powershell
npm ci --prefix workers/pipelines
npm run build
$env:PIPELINE_WORKER_ROOT = [IO.Path]::GetFullPath('output/pipeline-worker-local')
node workers/pipelines/prepare-samples.cjs $env:PIPELINE_WORKER_ROOT
node dist/src/pipelines/pipeline-worker.main.js
```

Run the Prisma migrations against the designated application database before starting the API or worker. The sample preparation command requires a fresh `samples` directory and writes synthetic `orders.parquet` and `products.parquet`. The worker writes `runs/<run-id>/candidate.parquet` under the configured root. Keep the root for one worker environment and restrict write access to its owner.

Register the sample sources and a Parquet output via `POST /api/pipelines/datasets`. Save a pipeline draft, then create its immutable version. `POST /api/pipelines/:id/runs` accepts the version revision and an idempotency key. Read the run snapshot with `GET /api/pipelines/:id/runs/:runId` or request cancellation via `POST /api/pipelines/:id/runs/:runId/cancel`.

The worker processes one job at a time. It limits DuckDB to one thread and sets working limits of 64 MB for DuckDB memory and 16 MB for disk spill. Treat these as engine settings. Use a process or container memory limit when hosting the worker. Stop the worker before removing its dedicated fixture directory.

## Transform execution

The saved format 1 graph supports selecting and renaming columns, predicates, casts, deduplication, joins, counts and sums, and quality rules. It still accepts the original cancelled-order filter. Decimal casts use `DECIMAL(18, 2)` and timestamps are evaluated in UTC. A deduplication step keeps the latest row by its selected order column and fails on a tie for the same key. Joins accept inner or left mode and enforce their declared key cardinality before creating the step output. Each materialized step is capped at 100,000 rows.

Set `PIPELINE_WORKER_ROOT` to the same isolated root for the local API and worker to read step previews. `GET /api/pipelines/:id/runs/:runId/steps/:stepId/preview` checks access to the run and its saved datasets. Each preview is marked as a sample and is bounded to 12 rows, 16 columns and 4 KiB. Display values use strings to preserve exact decimal text and represent nulls as JSON null. Failed quality checks record an error code and step ID. They do not create a candidate.

Run the native fixture tests from `server` with `node --test workers/pipelines/duckdb-steps.test.cjs`.

## Published output

Call `POST /api/pipelines/:id/runs/:runId/publish` with the current `expectedRevision` of the output dataset. Use 0 for its first publication. The API verifies the local Parquet length and SHA-256 before it changes the version. A repeated publication request for the same run returns its existing version. A newer publication advances the revision and keeps the older versions addressable.

`GET /api/pipelines/datasets/:datasetId/publications` reads the current version. Append `/:revision` to read a specific version and `/preview` or `/download` to read its data. These routes require access to the output dataset. The API and worker share the local pipeline root. The worker checks unpublished candidates for expiry after 24 hours and reclaims those candidates from its own run directories.

## Queue and retry

`POST /api/pipelines/:id/runs/:runId/retry` takes an `idempotencyKey` for a failed or cancelled run. A retry uses the saved graph revision and records a new run with its attempt number and parent ID. When the first attempt read its input, the worker compares the file checksums before each retry. A changed input is rejected. The run list and individual run endpoints expose durable snapshots.

The fixture permits up to 32 queued or active runs overall, 8 per workspace and 4 per user. The database permits up to two executing runs overall and one per workspace, including jobs waiting for cancellation to take effect. The worker process uses one local slot. The worker reconciles expired runs and records cancellation after the child is stopped and its owned files are removed.

## Local browser demo

Use `client/full-stack/pipelines.spec.ts` with the full-stack configuration and the repository's isolated PostgreSQL and Redis fixture. It creates a test user, seeds the synthetic orders and products, and starts the regular worker against an isolated file root. The test removes its worker and files at the end.

Open **Pipelines → Saved pipelines** in the authenticated local app. Create **Order analysis**, then choose **Run**. Inspect the join preview in the run, publish the Parquet output, and choose version 1. Two completed orders survive the filter and join. The preview and download stay tied to that version.

Select the quality step and set its minimum to 2 rows. Save as a new revision and run again. The quality step fails because the two orders aggregate to one product group. Open version 1 from the earlier run to read the existing publication. The run details keep the attempt, graph revision and failed step. The browser report records fixture run IDs, the published revision and the deliberate failure.

## Local benchmark

From `server`, run `node workers/pipelines/benchmark.cjs` after installing the native worker dependencies. The script creates its own synthetic files, runs the production DuckDB subprocess with the current per-file and per-step limits, verifies the exact decimal totals, and removes its scratch files. Capture standard output when you need the JSON report.

The matrix includes 100,000 and 1,000,000 rows in narrow and wide Parquet files, plus a copy and a join with aggregation. A small reference table maps 100 products to 10 groups. Each admissible file combination gets three attempts from fresh subprocesses. The host filesystem cache is uncontrolled. The report includes the preview file's write time, the peak process working set and disk spill sampled every 5 ms. A sampled peak is a lower bound. Treat the measured resource envelope and rejection codes as properties of this local workload and configuration.

Run `test/pipelines-worker.e2e-spec.ts` with the API gate fixture to measure the interactive PostgreSQL query comparison in T38. It uses a separate synthetic input, a warmed query pool, the normal API and the native subprocess. Times capture host-local behavior and include the application path.

## PostgreSQL sources and analytics outputs

From a PostgreSQL table in SQL Explorer, choose **Create pipeline from table** to prefill the connection, database, schema and table. Review the selection and save the draft. The orders example joins `fixture_input.orders` to the synthetic products Parquet file. Choose **Analytics PostgreSQL** and a managed schema in a separate analytics database to stage the result there. **Publish output** advances the published version after verifying the Parquet artifact and the target receipt. **Open dashboard** reads that specific published version from the analytics database.

The source uses a read-only snapshot in primary-key order, with a 32-column limit, a 64 KiB per-row limit and the existing pipeline row, byte and deadline budgets. The source type allowlist covers booleans, integers, bounded numeric values, text, UUIDs, dates and timestamps. Unsupported types identify the affected column. The native tests cover exact decimal and bigint values, UTC timestamps, null and empty strings, and a source connection that drops mid-read.

For a local connector gate, add `test/compose.pipelines-postgres.e2e.yml` to the existing `test/compose.e2e.yml` fixture. The overlay provisions separate synthetic source and target instances on loopback. Run `test/pipelines-postgres.pl08-spec.ts` with the E2E Jest configuration and include `pl08-spec` in the test regex. Run `client/full-stack/pipelines.spec.ts` with `PIPELINE_POSTGRES_BROWSER=1` against the same fixture. Bring down the named fixture project, including its volumes, after the gates finish.

See [Pipelines pilot and recovery](PILOT.md) for schedule behavior, limits, staged release notes, and the pause, drain, and restore procedure.
