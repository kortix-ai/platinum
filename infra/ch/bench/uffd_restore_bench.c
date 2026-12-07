// uffd_restore_bench: a model of Cloud Hypervisor's on-demand snapshot restore as the Platinum
// patch series builds it (infra/ch/patches 0007, 0008, 0010, 0012), to compare a template restore
// with no wake-up list against one that replays a recorded list.
//
//   guest RAM   memfd (shared, like CH's guest memory), registered MISSING with a userfaultfd
//   snapshot    a regular file of the same size (CH's memory-ranges), page-cache warm or cold
//   handler     one thread: read uffd msg, pread the 4 KiB page, UFFDIO_COPY, EEXIST -> WAKE,
//               busy-poll 1 ms after a fault (0007 SPIN_AFTER_FAULT); records first-touch order (0012)
//   prefault    one thread: replays the list (0008, coalescing page-by-page runs up to 512 KiB),
//               then sweeps every page in address order in 512 KiB runs, skipping installed pages (0007)
//   head        before the guest runs: the first 16,384 list pages on 4 threads, <= 100 ms (0010)
//   guest       G threads touch a trace of pages (one byte each), with think time between touches
//
// Faults here are user-mode (UFFD_USER_MODE_ONLY, no privilege needed); CH's come from KVM on
// the vCPU threads. Handler, prefault and copy costs are the same kernel paths.
//
// usage: uffd_restore_bench <mem-file> <ram MiB> <wake pages> <think ns> <overlap %> <runs> <warm|cold> <guest threads> [seed]
//
// No root and no KVM needed. Build and run as #3999 measured it (2 GiB image, 2 guest threads, 10 A/B pairs):
//   gcc -O2 -pthread -o /tmp/ub infra/ch/bench/uffd_restore_bench.c
//   head -c 2147483648 /dev/urandom > /tmp/memory-ranges
//   /tmp/ub /tmp/memory-ranges 2048 20000 0 90 10 warm 2
// The first restore records the list (0012); then each pair restores without it (A, today's template
// restore) and with it (B), on the same trace. "done" is from the restore's start to the last touch,
// so B's head install is in it.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/userfaultfd.h>
#include <poll.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#define PAGE 4096UL
#define RUN_BYTES (512UL << 10)
#define HOT_HEAD_PAGES 16384
#define HOT_HEAD_THREADS 4
#define HOT_HEAD_BUDGET_NS 100000000L
#define HOT_MAX_PAGES 65536
#define SPIN_NS 1000000L

static inline long now_ns(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1000000000L + ts.tv_nsec;
}

typedef struct {
  int uffd, snap_fd;
  char *base;
  size_t npages;
  _Atomic uint8_t *served; // per page: installed (by fault, replay, head or sweep)
  _Atomic int abort_;
  _Atomic int prefault_done;
  // recording (0012): first-touch order of demand faults
  uint64_t *rec;
  size_t nrec;
  _Atomic long faults;
  long prefault_done_ns;
  long t0;
} restore_t;

// UFFDIO_COPY of [page, page+n); returns pages installed from the start, marks them; stops at an installed page.
static size_t copy_run(restore_t *r, size_t page, size_t n, char *buf) {
  if (pread(r->snap_fd, buf, n * PAGE, page * PAGE) != (ssize_t)(n * PAGE)) return 0;
  size_t done = 0;
  while (done < n) {
    struct uffdio_copy c = {.dst = (uint64_t)(r->base + (page + done) * PAGE), .src = (uint64_t)(buf + done * PAGE), .len = (n - done) * PAGE, .mode = 0};
    if (ioctl(r->uffd, UFFDIO_COPY, &c) == 0) {
      for (size_t i = done; i < n; i++) atomic_store_explicit(&r->served[page + i], 1, memory_order_relaxed);
      return n;
    }
    if (c.copy > 0) {
      size_t k = c.copy / PAGE;
      for (size_t i = done; i < done + k; i++) atomic_store_explicit(&r->served[page + i], 1, memory_order_relaxed);
      done += k;
      continue;
    }
    if (errno == EEXIST || c.copy == -EEXIST) { // someone installed it; skip that page
      atomic_store_explicit(&r->served[page + done], 1, memory_order_relaxed);
      done += 1;
      continue;
    }
    if (errno == EAGAIN) continue;
    return done;
  }
  return done;
}

// 0008 uffd_replay_hot: install list pages not installed yet, coalescing page-by-page runs.
static size_t replay(restore_t *r, const uint64_t *hot, size_t n, char *buf, _Atomic int *stop) {
  size_t replayed = 0, i = 0, max_run = RUN_BYTES / PAGE;
  while (i < n) {
    if (atomic_load(stop) || atomic_load(&r->abort_)) break;
    size_t p = hot[i];
    if (p >= r->npages) { i++; continue; }
    size_t end = p + 1, j = i + 1;
    while (j < n && end < r->npages && end - p < max_run && hot[j] == end && !atomic_load_explicit(&r->served[end], memory_order_relaxed)) { end++; j++; }
    i = j;
    if (atomic_load_explicit(&r->served[p], memory_order_relaxed)) continue;
    replayed += copy_run(r, p, end - p, buf);
  }
  return replayed;
}

typedef struct { restore_t *r; const uint64_t *hot; size_t n; _Atomic int *stop; size_t out; } head_arg;
static void *head_worker(void *a_) {
  head_arg *a = a_;
  char *buf = aligned_alloc(PAGE, RUN_BYTES);
  a->out = replay(a->r, a->hot, a->n, buf, a->stop);
  free(buf);
  return NULL;
}

// 0010 uffd_install_hot_head
static size_t install_head(restore_t *r, const uint64_t *head, size_t n) {
  _Atomic int stop = 0;
  size_t part = (n + HOT_HEAD_THREADS - 1) / HOT_HEAD_THREADS;
  pthread_t th[HOT_HEAD_THREADS];
  head_arg args[HOT_HEAD_THREADS];
  int nt = 0;
  for (size_t off = 0; off < n; off += part) {
    args[nt] = (head_arg){r, head + off, (off + part > n ? n - off : part), &stop, 0};
    pthread_create(&th[nt], NULL, head_worker, &args[nt]);
    nt++;
  }
  long deadline = now_ns() + HOT_HEAD_BUDGET_NS;
  // poll for completion; pthread_tryjoin_np per thread
  int alive = nt;
  int joined[HOT_HEAD_THREADS] = {0};
  while (alive > 0) {
    for (int i = 0; i < nt; i++)
      if (!joined[i] && pthread_tryjoin_np(th[i], NULL) == 0) { joined[i] = 1; alive--; }
    if (alive == 0) break;
    if (now_ns() >= deadline) { atomic_store(&stop, 1); break; }
    usleep(1000);
  }
  size_t total = 0;
  for (int i = 0; i < nt; i++) { if (!joined[i]) pthread_join(th[i], NULL); total += args[i].out; }
  return total;
}

typedef struct { restore_t *r; const uint64_t *rest; size_t nrest; size_t replayed, swept; long replay_ns; } prefault_arg;
static void *prefault_thread(void *a_) {
  prefault_arg *a = a_;
  restore_t *r = a->r;
  char *buf = aligned_alloc(PAGE, RUN_BYTES);
  _Atomic int nostop = 0;
  long t = now_ns();
  if (a->nrest) a->replayed = replay(r, a->rest, a->nrest, buf, &nostop);
  a->replay_ns = now_ns() - t;
  size_t max_run = RUN_BYTES / PAGE;
  for (size_t p = 0; p < r->npages && !atomic_load(&r->abort_);) {
    if (atomic_load_explicit(&r->served[p], memory_order_relaxed)) { p++; continue; }
    size_t end = p + 1;
    while (end < r->npages && end - p < max_run && !atomic_load_explicit(&r->served[end], memory_order_relaxed)) end++;
    a->swept += copy_run(r, p, end - p, buf);
    p = end;
  }
  r->prefault_done_ns = now_ns() - r->t0;
  atomic_store(&r->prefault_done, 1);
  free(buf);
  return NULL;
}

static void *handler_thread(void *a_) {
  restore_t *r = a_;
  char *buf = aligned_alloc(PAGE, PAGE);
  long last_fault = 0;
  for (;;) {
    int timeout = (last_fault && now_ns() - last_fault < SPIN_NS) ? 0 : 5;
    struct pollfd pfd = {.fd = r->uffd, .events = POLLIN};
    int n = poll(&pfd, 1, timeout);
    if (n <= 0) {
      if (atomic_load(&r->abort_)) break;
      continue;
    }
    struct uffd_msg msg;
    if (read(r->uffd, &msg, sizeof msg) != sizeof msg) { if (atomic_load(&r->abort_)) break; continue; }
    if (msg.event != UFFD_EVENT_PAGEFAULT) continue;
    last_fault = now_ns();
    size_t page = (msg.arg.pagefault.address - (uint64_t)r->base) / PAGE;
    if (pread(r->snap_fd, buf, PAGE, page * PAGE) != (ssize_t)PAGE) continue;
    struct uffdio_copy c = {.dst = (uint64_t)(r->base + page * PAGE), .src = (uint64_t)buf, .len = PAGE, .mode = 0};
    for (;;) {
      if (ioctl(r->uffd, UFFDIO_COPY, &c) == 0) break;
      if (errno == EEXIST) {
        struct uffdio_range w = {.start = c.dst, .len = PAGE};
        ioctl(r->uffd, UFFDIO_WAKE, &w);
        break;
      }
      if (errno == EAGAIN) { c.copy = 0; continue; }
      break;
    }
    atomic_store_explicit(&r->served[page], 1, memory_order_relaxed);
    atomic_fetch_add(&r->faults, 1);
    if (r->nrec < HOT_MAX_PAGES) r->rec[r->nrec++] = page;
  }
  free(buf);
  return NULL;
}

typedef struct { restore_t *r; const uint64_t *trace; size_t n, stride, off; long think_ns; long done_ns; } guest_arg;
static void *guest_thread(void *a_) {
  guest_arg *a = a_;
  volatile char sink = 0;
  for (size_t i = a->off; i < a->n; i += a->stride) {
    sink += a->r->base[a->trace[i] * PAGE];
    if (a->think_ns) { long t = now_ns() + a->think_ns; while (now_ns() < t) ; }
  }
  (void)sink;
  a->done_ns = now_ns();
  return NULL;
}

static uint64_t rng_state;
static uint64_t rnd(void) { rng_state ^= rng_state << 13; rng_state ^= rng_state >> 7; rng_state ^= rng_state << 17; return rng_state; }

// A wake set shaped like prod's (2026-10-29, one resume): 14.1k pages in 7.1k 64 KiB blocks in
// 954 2 MiB regions, i.e. ~2 pages per touched block, ~15 per touched region, first touches
// scattered across the whole RAM.
static size_t make_trace(uint64_t *out, size_t want, size_t npages, uint8_t *seen) {
  size_t nreg_total = npages / 512, nreg = want / 15 + 1, n = 0;
  uint64_t *regs = malloc(nreg * sizeof *regs);
  for (size_t i = 0; i < nreg; i++) regs[i] = rnd() % nreg_total;
  memset(seen, 0, npages);
  while (n < want) {
    uint64_t reg = regs[rnd() % nreg], blk = rnd() % 32;
    uint64_t start = reg * 512 + blk * 16 + rnd() % 16;
    int len = 1;
    while (len < 4 && (rnd() & 1)) len++;
    for (int k = 0; k < len && n < want; k++) {
      uint64_t p = start + k;
      if (p >= npages || seen[p]) continue;
      seen[p] = 1;
      out[n++] = p;
    }
  }
  free(regs);
  return n;
}

// Another restore of the same image: (100-overlap)% of the touches go to other pages of the same
// regions' neighbourhood, and nearby touches swap order a little.
static void perturb(uint64_t *dst, const uint64_t *src, size_t n, size_t npages, int overlap) {
  for (size_t i = 0; i < n; i++) {
    dst[i] = src[i];
    if ((int)(rnd() % 100) >= overlap) dst[i] = rnd() % npages;
  }
  for (size_t i = 0; i + 1 < n; i++)
    if (rnd() % 8 == 0) { uint64_t t = dst[i]; dst[i] = dst[i + 1]; dst[i + 1] = t; }
}

typedef struct { long guest_ms_x1000, head_us, total_us, faults, replayed, swept, prefault_ms; size_t nrec; } result;

static result run_once(const char *memfile, size_t npages, const uint64_t *trace, size_t ntrace, long think_ns, int gthreads,
                       const uint64_t *hot, size_t nhot, uint64_t *rec_out, size_t *nrec_out, int cold) {
  result res = {0};
  restore_t r = {0};
  size_t bytes = npages * PAGE;
  r.npages = npages;
  r.snap_fd = open(memfile, O_RDONLY);
  if (cold) posix_fadvise(r.snap_fd, 0, 0, POSIX_FADV_DONTNEED);
  int mfd = memfd_create("guest-ram", 0);
  if (ftruncate(mfd, bytes)) { perror("ftruncate"); exit(1); }
  r.base = mmap(NULL, bytes, PROT_READ | PROT_WRITE, MAP_SHARED, mfd, 0);
  r.uffd = syscall(SYS_userfaultfd, O_CLOEXEC | O_NONBLOCK | UFFD_USER_MODE_ONLY);
  if (r.uffd < 0) { perror("userfaultfd"); exit(1); }
  struct uffdio_api api = {.api = UFFD_API, .features = UFFD_FEATURE_MISSING_SHMEM};
  if (ioctl(r.uffd, UFFDIO_API, &api)) { perror("UFFDIO_API"); exit(1); }
  struct uffdio_register reg = {.range = {.start = (uint64_t)r.base, .len = bytes}, .mode = UFFDIO_REGISTER_MODE_MISSING};
  if (ioctl(r.uffd, UFFDIO_REGISTER, &reg)) { perror("UFFDIO_REGISTER"); exit(1); }
  r.served = calloc(npages, 1);
  r.rec = malloc(HOT_MAX_PAGES * sizeof(uint64_t));

  r.t0 = now_ns();
  size_t nhead = nhot < HOT_HEAD_PAGES ? nhot : HOT_HEAD_PAGES;
  long th = now_ns();
  if (nhead) install_head(&r, hot, nhead);
  res.head_us = (now_ns() - th) / 1000;

  pthread_t hthr, pthr;
  pthread_create(&hthr, NULL, handler_thread, &r);
  prefault_arg pa = {&r, hot + nhead, nhot - nhead, 0, 0, 0};
  pthread_create(&pthr, NULL, prefault_thread, &pa);

  long tg = now_ns();
  pthread_t gt[16];
  guest_arg ga[16];
  for (int i = 0; i < gthreads; i++) {
    ga[i] = (guest_arg){&r, trace, ntrace, (size_t)gthreads, (size_t)i, think_ns, 0};
    pthread_create(&gt[i], NULL, guest_thread, &ga[i]);
  }
  long done = 0;
  for (int i = 0; i < gthreads; i++) { pthread_join(gt[i], NULL); if (ga[i].done_ns > done) done = ga[i].done_ns; }
  res.guest_ms_x1000 = (done - tg) / 1000; // us
  res.total_us = (done - r.t0) / 1000;
  res.faults = atomic_load(&r.faults);
  pthread_join(pthr, NULL);
  atomic_store(&r.abort_, 1);
  pthread_join(hthr, NULL);
  res.replayed = pa.replayed;
  res.swept = pa.swept;
  res.prefault_ms = r.prefault_done_ns / 1000000;
  if (rec_out) { memcpy(rec_out, r.rec, r.nrec * sizeof(uint64_t)); *nrec_out = r.nrec; }
  res.nrec = r.nrec;
  munmap(r.base, bytes);
  close(mfd);
  close(r.uffd);
  close(r.snap_fd);
  free((void *)r.served);
  free(r.rec);
  return res;
}

static int cmpl(const void *a, const void *b) { long x = *(const long *)a, y = *(const long *)b; return (x > y) - (x < y); }
static long p50(long *v, int n) { qsort(v, n, sizeof *v, cmpl); return v[n / 2]; }

int main(int argc, char **argv) {
  if (argc < 9) { fprintf(stderr, "usage: %s <mem-file> <ram MiB> <wake pages> <think ns> <overlap %%> <runs> <warm|cold> <guest threads> [seed]\n", argv[0]); return 2; }
  const char *memfile = argv[1];
  size_t npages = (size_t)atol(argv[2]) * 256;
  size_t wake = atol(argv[3]);
  long think = atol(argv[4]);
  int overlap = atoi(argv[5]), runs = atoi(argv[6]), cold = strcmp(argv[7], "cold") == 0, gth = atoi(argv[8]);
  rng_state = argc > 9 ? strtoull(argv[9], 0, 10) : 0x9e3779b97f4a7c15ULL;
  uint8_t *seen = malloc(npages);
  uint64_t *t0 = malloc(wake * sizeof *t0), *tk = malloc(wake * sizeof *tk);
  make_trace(t0, wake, npages, seen);

  // The recording restore (0012): the first restore of the image, no list.
  uint64_t *list = malloc(HOT_MAX_PAGES * sizeof *list);
  size_t nlist = 0;
  result rr = run_once(memfile, npages, t0, wake, think, gth, NULL, 0, list, &nlist, cold);
  printf("record: wake=%zu faults=%ld list=%zu guest=%.1fms prefault=%ldms\n", wake, rr.faults, nlist, rr.guest_ms_x1000 / 1000.0, rr.prefault_ms);

  long ga[64], gb[64], fa[64], fb[64], hb[64], tb[64], pa[64], pb[64];
  for (int i = 0; i < runs; i++) {
    perturb(tk, t0, wake, npages, overlap);
    // interleaved A (no list, today) and B (replay the recorded list), same trace
    result a = run_once(memfile, npages, tk, wake, think, gth, NULL, 0, NULL, NULL, cold);
    result b = run_once(memfile, npages, tk, wake, think, gth, list, nlist, NULL, NULL, cold);
    ga[i] = a.total_us; gb[i] = b.total_us; fa[i] = a.faults; fb[i] = b.faults; hb[i] = b.head_us; tb[i] = b.guest_ms_x1000;
    pa[i] = a.prefault_ms; pb[i] = b.prefault_ms;
  }
  printf("ram=%zuMiB wake=%zu think=%ldns overlap=%d%% %s guests=%d runs=%d list=%zu\n", npages / 256, wake, think, overlap, cold ? "cold" : "warm", gth, runs, nlist);
  printf("  A no list : done p50 %.1f ms  faults p50 %ld  prefault p50 %ld ms\n", p50(ga, runs) / 1000.0, p50(fa, runs), p50(pa, runs));
  printf("  B replay  : done p50 %.1f ms (head %.1f + guest %.1f)  faults p50 %ld  prefault p50 %ld ms\n", p50(gb, runs) / 1000.0, p50(hb, runs) / 1000.0, p50(tb, runs) / 1000.0, p50(fb, runs), p50(pb, runs));
  return 0;
}
