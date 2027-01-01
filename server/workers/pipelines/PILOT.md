# Pipelines pilot and recovery

The guest route at `/pipelines-demo` runs twelve synthetic orders in the browser. Preview and run history stay in browser memory. Saved jobs, the worker and database connections require an authenticated workspace. This runbook covers an isolated local deployment.

## Capabilities checked locally

| Capability | First supported path |
| --- | --- |
| Sources | Registered read-only PostgreSQL tables with a primary key and bundled sample Parquet |
| Transform | Filter, project, cast, deduplicate, join, aggregate, and validate with the bounded DuckDB worker |
| Destinations | Versioned Parquet and a dedicated PostgreSQL analytics schema. The app metadata database stays dedicated to application state |
| Incremental | Upsert by integer or UUID primary key, one non-null PostgreSQL TIMESTAMPTZ watermark, zero to seven days of lookback, and a checkpoint per sealed graph version |
| Lateness and deletion | Lookback includes the full timestamp bucket, even at zero seconds. The source snapshot retains keys deleted from PostgreSQL during incremental sync. Rebuild in a new version for a full snapshot, or use a full batch when deletes must be reflected |
| Schedule | One daily local time in an IANA time zone. Overlapping runs are skipped. The worker skips a slot over ten minutes late. At daylight-saving changes it skips a nonexistent local time and dispatches a repeated time once, at its earlier occurrence |
| Backfill | Four historical intervals per submission for a PostgreSQL incremental source. Work uses the same queue budgets and reads the selected half-open source interval for inspection. The cumulative dashboard retains its active publication |
| Inspection | UTC watermark including PostgreSQL microseconds, key tie-breaker, schema differences, bounded rejected rows for cast steps configured to drop them, and pinned output versions |
| Restoration | Activate a retained publication after storage verification. The active pointer and audit entry change together. The append counter and incremental checkpoint retain their current values |

## Package and verify the separate worker

The default server image runs the API. Build the worker from the same server tree with the explicit `pipeline-worker` target. The worker image carries DuckDB and the packaged synthetic Parquet samples in `/app/pipeline-samples`. Its artifact root is `/var/lib/data-explorer/pipelines`.

```bash
docker build --tag data-explorer-api:pilot server
docker build --target pipeline-worker --tag data-explorer-worker:pilot server
export PIPELINE_API_IMAGE=data-explorer-api:pilot
export PIPELINE_WORKER_IMAGE=data-explorer-worker:pilot
project="data-explorer-pipeline-smoke-$(date +%s)"
compose=(docker compose -p "$project" -f server/test/compose.e2e.yml -f server/test/compose.pipelines-postgres.e2e.yml -f server/test/compose.pipelines-runtime.e2e.yml)
trap '"${compose[@]}" down --volumes --remove-orphans' EXIT
"${compose[@]}" up --detach --wait --wait-timeout 120 pipeline-api pipeline-worker
"${compose[@]}" run --rm --no-deps pipeline-smoke
```

Use this command with the synthetic fixture. The fixture migrates its own metadata database and shares an artifact volume between the non-root worker with write access and the API with read-only access. It creates a temporary CA for verified TLS to both PostgreSQL data services. The smoke verifies a real PostgreSQL and Parquet join, worker preview, PostgreSQL publication and Parquet download. The CI image gate builds and scans the worker with the same HIGH/CRITICAL policy as the API and frontend. The authorized publishing workflow controls image distribution.

For a pilot, choose storage the API and worker can mount simultaneously at the same artifact path. Provision access for the image user and keep artifacts across restarts. Set the metadata database, Redis, and encryption configuration consistently for both services. The deployed API plan and operator approval determine when to accept saved pipeline runs. Prove readiness with an authenticated synthetic run that returns a preview and a readable publication.

## Rehearse ten-user load

Run from the repository root in Bash after building and exporting the two local image tags above. Reserve fixture ports 15432, 15433, 15434 and 16379 and use a fresh Compose project per repeat.

```bash
set -euo pipefail
project="data-explorer-pipeline-load-$(date +%s)"
compose=(docker compose -p "$project" -f server/test/compose.e2e.yml -f server/test/compose.pipelines-postgres.e2e.yml -f server/test/compose.pipelines-runtime.e2e.yml -f server/test/compose.pipelines-load.e2e.yml)
trap '"${compose[@]}" down --volumes --remove-orphans' EXIT
"${compose[@]}" up --detach --wait --wait-timeout 120 --pull never pipeline-api pipeline-source pipeline-target
"${compose[@]}" run --rm --no-deps --pull never pipeline-load admit
"${compose[@]}" up --detach --no-deps --wait --wait-timeout 120 --pull never pipeline-worker
"${compose[@]}" run --rm --no-deps --pull never pipeline-load measure
for service in pipeline-api pipeline-worker; do
  docker inspect --format '{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{.State.OOMKilled}} {{.RestartCount}}' "$("${compose[@]}" ps --quiet "$service")"
  "${compose[@]}" exec -T "$service" cat /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory.events
done
```

The workload copies a 100,000-row PostgreSQL table with an integer key and exact decimals into Parquet. Ten synthetic members share one workspace. Start the worker after admission so the workspace cap of eight queued or executing jobs and both HTTP 429 responses are repeatable. Start only that service with `--no-deps` to reuse the TLS certificates already loaded by both PostgreSQL services. Interactive samples use the Query API and a separate read query on the same PostgreSQL source while the worker drains the queue. The API has 0.5 vCPU and 512 MiB. The worker has 1 vCPU and 512 MiB. On cgroup v2, the memory peak includes startup and memory charged to the container, including the worker's DuckDB subprocess. Record the run count, input size, queue delay, interactive sample times, memory events, failures and output bytes for each repeat.

## Rehearse source timeout and full scratch storage

Use the synthetic Compose images and reserve the same four fixture ports as the load rehearsal. The T11 overlay replaces the project's artifact volume with a disposable 8 MiB tmpfs. Both services start together so PostgreSQL and the worker use the same fixture CA.

```bash
set -euo pipefail
project="data-explorer-pipeline-t11-$(date +%s)"
compose=(docker compose -p "$project" -f server/test/compose.e2e.yml -f server/test/compose.pipelines-postgres.e2e.yml -f server/test/compose.pipelines-runtime.e2e.yml -f server/test/compose.pipelines-t11.e2e.yml)
trap '"${compose[@]}" down --volumes --remove-orphans' EXIT
"${compose[@]}" up --detach --wait --wait-timeout 120 --pull never pipeline-api pipeline-worker
"${compose[@]}" run --rm --no-deps --pull never pipeline-t11 slow-source
"${compose[@]}" run --rm --no-deps --pull never pipeline-t11 disk-full
```

- **Slow source.** The fixture keeps an exclusive lock on its source table until the blocked statement times out. PostgreSQL gets the first deadline so it can end the statement before the client read timer. Expect `SOURCE_TIMEOUT`, no waiting reader from this job while the lock is still held, and an absent run directory.
- **Full scratch.** The fixture verifies the mount type and size before filling it. It leaves 16 KiB available, proves `ENOSPC` with a small write, then releases a short synchronization lock so the worker reaches its staging write. Expect `ARTIFACT_STORAGE_FULL`, recovery of the space used by the partial snapshot, and an absent run directory.
- **Both cases.** Readiness and an independent Query API request must succeed during the fault. The prior published file must retain its SHA-256, and a new run must return all 12,000 source rows after the fault is removed.

## Pilot resources and limits

| Resource | Local configuration and evidence required before a hosted pilot |
| --- | --- |
| Application API | Run interactive requests and admission separately from compute. Record latency and queue rejection under expected concurrency |
| Batch | One worker process can execute one job concurrently. Current shared limits are two executing globally, one per workspace, 32 admitted globally, eight per workspace, and four per actor |
| Inputs and outputs | Limit each staged file to 16 MiB and transformations to 100,000 rows. Keep numeric and timestamp types explicit. Use a workload with measured row width, query shape and concurrency for load testing |
| Worker files | Use a dedicated persistent worker root. The API needs access to retained artifacts for publication verification and preview. Unpublished successes are eligible for cleanup after 24 hours. Record a retention capacity and backup policy for published output and checkpoint snapshots before enabling the pilot |
| Source and target | Set separate read and write privileges and confirm statement deadlines. For incremental PostgreSQL, review an index over the watermark and the ordered primary key with the source owner |
| Alerts | Use the pilot thresholds below for oldest queued job, API and worker RAM, and artifact storage. Track failures, restarts, source timeouts, checkpoint age and publication errors alongside those signals |

Use the rehearsed latency and peak memory as a local baseline. During a pilot, track interactive p95 alongside queued-job age and rejection count. An OOM, worker restart, or unreadable active publication needs immediate inspection.

The 24-hour cleanup window covers unpublished successful candidates. Budget published artifacts, versioned analytics tables, incremental snapshots and backups separately. Calculate the storage requirement from measured bytes per version, versions per day, retention days, checkpoint size and backup copies. The backup window applies only to recovery bundles.

## Pilot retention and alerts

The local pilot policy is defined in `pilot-policy.json`. Take a consistent backup every **12 hours** and retain each bundle for **14 days** from the recovery point. Allow up to **24 hours of data loss (RPO)** and **60 minutes to restore and verify service (RTO)**. The 12-hour interval leaves room to retry one missed capture before the RPO is exceeded. Verify a restore before opening the pilot and repeat the rehearsal weekly. The hosted operator approves the schedule, budget, alert routing and pause window.

Run the retention planner against an inventory of sealed backup points. It returns decisions for operator review. The latest complete point and the newest point with a matching successful restore receipt are protected past expiry. Incomplete bundles are held. If no restore has been verified, expiry is held. If the only proven restore is outside the RPO, newer points are held until another restore is verified. Published output and checkpoints retain their own lifecycle.

```bash
node server/workers/pipelines/pilot-ops.cjs retention output/pilot-backup-inventory.json
```

The inventory is a JSON object with a `points` array. Each point has a unique `id`, UTC `capturedAt` from the freeze window, and `archives` containing the names and SHA-256 values for `metadata.dump`, `analytics.dump`, `parquet-volume.tar.gz`, and `recovery-point.json`. For a confirmed restore, add `restore.status` set to `restored`, its actual UTC `restore.verifiedAt`, and the same archive names and digests in `restore.archives`. The planner reports the ages of the newest complete and newest verified points separately. Verify the inventory against stored files and the restore receipt before acting on an eligible point.

| Signal | Warning | Critical | Operator response |
| --- | --- | --- | --- |
| Oldest queued job | 60 s | 180 s | Check worker availability and recent failures. Pause intake if the backlog continues to grow and drain existing work |
| API and worker RAM, each | 80% | 90% | Check the affected container, current batch load and OOM events. Pause batch intake if memory stays high |
| Worker artifact filesystem | 80% | 90% | Check candidate and volume usage. Stop accepting new writes if space is still falling. Preserve published data and checkpoints |

For a running synthetic Compose project, the collector reads the database queue and the two cgroup v2 memory budgets. It measures the filesystem mounted at the worker's artifact root. Run it against the project with a finite memory limit for each container and a dedicated artifact volume. It emits JSON and uses exit status 0 for OK, 2 for warning, 3 for critical and 1 when a measurement is unavailable. These are per-sample signals. Configure polling and alert delivery separately when the pilot host and operator are approved.

```bash
node server/workers/pipelines/pilot-ops.cjs monitor-compose PROJECT
node --test server/test/pipeline-pilot-ops.test.cjs
node server/test/run-pipeline-pilot-ops.cjs data-explorer-api:pilot data-explorer-worker:pilot output/pipelines-pilot-ops-test output/pipelines-restore-drill/summary.json
```

The last command starts its own Docker fixture. It ages a queued fixture run while the worker is waiting, then releases it. It applies bounded memory and artifact-volume pressure and checks warning, critical and recovery states. The retention rehearsal uses the archive checksums from the supplied successful recovery report and exercises expiry without removing an application publication or checkpoint.

## Pause, drain and restore

1. Set `PIPELINE_INTAKE_PAUSED=1` on both the API and worker during scheduled maintenance. Restart only the authorized processes. A new run or publication returns 503. Existing requests with an idempotency receipt, Dashboard reads and authorized restores remain available.
2. Confirm that no new jobs are scheduled. Let existing queued and executing jobs drain, or cancel them from run history after checking external write receipts. A cancelled or failed run cannot publish. Stop the worker gracefully after active jobs terminate.
3. In the saved pipeline's run panel, select an older publication, click **View published output** and inspect its sample. Click **Make this the active publication** to change the default pointer. A link with an explicit publication version retains its original target.
4. Confirm the default output version and exact values. Check the `pipeline.publication.activate` audit event for the actor, dataset, previous revision and restored run. If an artifact or PostgreSQL receipt is missing, restore the storage first and retry activation.
5. Back up and restore application metadata using PostgreSQL native backup and restore in an isolated database. Restore versioned analytics tables and the worker's published artifacts at the corresponding recovery point. Check migration history, counts, actor permissions, artifact SHA-256, the active publication pointer and the PostgreSQL receipt before accepting traffic.
6. Remove the intake pause from the API and worker once the checked storage and revision are in place. Confirm API readiness and a complete synthetic run before enabling scheduled traffic. A pending slot more than ten minutes late is reported as missed.
7. For local cleanup, remove the owned Compose project and its temporary output only after verification. Keep the database, artifacts, or unrelated Docker resources that previous publications still reference.

## Rehearse recovery on a fresh fixture

Build the API and worker from the same tree as above and reserve the four Docker fixture ports. From the repository root, pass the two local tags and a fresh output directory.

```bash
node server/test/run-pipeline-restore.cjs data-explorer-api:pilot data-explorer-worker:pilot output/pipelines-restore-drill
```

1. The donor fixture publishes two distinct PostgreSQL analytics versions and activates revision 1. Revision 2 stays available through its explicit URL.
2. The drill stops the donor API and worker and verifies zero queued or executing runs. It takes two PostgreSQL custom-format archives and an archive of the artifact volume while both writers are stopped. The receipt records the freeze window and archive SHA-256 values.
3. The drill removes the donor before creating a separate Compose project with fresh databases and a fresh volume. The analysis fixture provisions its writer role. The restore applies each archive in a single transaction and verifies the matching Parquet archive before starting the API and worker.
4. The API must return active revision 1 and pinned revision 2 with exact decimals, previews, checksums and PostgreSQL receipts. An unrelated account must receive 404 for metadata, rows, preview and download. The restored worker must also publish and serve a new job from its bundled Parquet sample while keeping the recovered publication intact.
5. Read `summary.json` for the recovery point, durations and cleanup results. The drill removes both projects and its temporary archives. The caller owns the two image tags passed to the command.

The drill backs up application metadata, versioned analytics data and the shared artifact volume at one quiesced point. The original source database, encryption key and service configuration have their own recovery procedures. The fixture provisions its roles and synthetic configuration again before restoring. Record the matching configuration, backup location, and approved recovery and data-loss targets before running the procedure on a pilot host.

## Rehearse the container CI gate

Build both local images and finish the packaged smoke from the instructions above. After that fixture has stopped, keep ports 15432, 15433, 15434 and 16379 free. Pass the same image tags and a new output directory from the repository root.

```bash
node server/test/run-pipeline-g3.cjs data-explorer-api:pilot data-explorer-worker:pilot output/pipelines-g3-ci-local
```

The runner checks the policy, runs the source timeout and full scratch drills, restores all three backup layers into a fresh fixture, and passes that restore receipt to the retention and alert drill. Each runtime drill uses the same API and worker image IDs. The CI job runs this after the three image scans and the packaged smoke. It uploads the three available JSON receipts for seven days even if a drill fails, and a failed drill stops the image publishing step. Temporary command logs and backup archives stay on the runner. Compose fixtures are torn down between drills. The caller owns the two image tags.

The Docker rehearsal uses synthetic data. Record the successful CI run for the approved commit and validate backup scheduling, alert delivery and recovery on the approved pilot infrastructure before marking hosted G3 complete.

## Staged change notes

### Tiếng Việt

- Thử Pipeline bằng dữ liệu đơn hàng mô phỏng từ trang chủ. Xem số dòng từng bước, điều kiện chất lượng và lịch sử chạy.
- Trong workspace, đọc PostgreSQL cùng Parquet, biến đổi dữ liệu và công bố bản kết quả sang Parquet hoặc PostgreSQL phân tích. Theo dõi schema, dòng bị loại, checkpoint và bản đang hiển thị.
- Đặt lịch hằng ngày, xem trước các khoảng backfill và khôi phục bản công bố đã xác minh.

### English

- Open the synthetic orders demo from the home page to inspect step counts, quality checks and run history.
- In the authenticated workspace, read PostgreSQL with Parquet, transform the data and publish to Parquet or a separate PostgreSQL analytics database. Inspect schema changes, rejected rows, the checkpoint and the active publication.
- Set a daily schedule, preview backfill intervals and restore a verified publication.

These notes are staged for a future release. Assign a version and publish them once the release is authorized. Before G3, record the approved hosting budget, storage ownership, limits, retention and scan results on the exact commit. Production approval requires a separate decision and readiness on the authorized backend and worker revision before frontend approval.
