# ptxp trend

Per op p50/p90 of each `ptxp bench` run, newest last, written by
`verify/experience/loop.sh`. `API` is the deployed commit from the API's public
manifest. A flag marks a p50 more than 20 % over the op's 7-day median on the
same lane and suite (`slower`), or an op that failed in that run (`failed`).

| At | Lane | API | Suite | Op | n | Failed | p50 ms | p90 ms | Flag |
|---|---|---|---|---|---:|---:|---:|---:|---|
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | scan | 1 | 0 | 183 | 183 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | spawn | 2 | 0 | 5295 | 6044 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | spawn_all | 1 | 0 | 6044 | 6044 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | attach | 1 | 0 | 950 | 950 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | echo | 200 | 0 | 40 | 42 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | rtt_edge | 15 | 0 | 9 | 10 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | rtt_box | 15 | 0 | 53 | 61 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | rtt_origin | 15 | 0 | 48 | 61 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | port | 1 | 0 | 698 | 698 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | window_api | 3 | 0 | 367 | 375 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | echo_window_api | 200 | 0 | 43 | 44 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | window | 3 | 0 | 389 | 481 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | echo_window | 200 | 0 | 56 | 68 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | window_uncached | 3 | 0 | 607 | 612 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | echo_window_lead | 200 | 0 | 38 | 40 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | fork | 1 | 0 | 6803 | 6803 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | home_visible | 1 | 0 | 2624 | 2624 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | stop | 1 | 0 | 3199 | 3199 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | start | 1 | 0 | 2698 | 2698 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | upload | 1 | 0 | 7695 | 7695 |  |
| 2026-10-24T10:24:54Z | prod | c05ecfb57f9c | quick | upload_warm | 1 | 0 | 1007 | 1007 |  |
