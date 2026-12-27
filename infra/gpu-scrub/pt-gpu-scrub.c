// pt-gpu-scrub: the init of the GPU scrub image. It overwrites the memory of the
// one GPU attached to its VM, reads all of it back, does both again with zeros,
// prints a receipt, powers off.
//
//   PT-GPU-SCRUB {"ok":true,"version":"0123456789abcdef","device":"10de:2330",
//                 "uuid":"GPU-...","total":N,"free":N,"scrubbed":N,"verified":N,
//                 "zeroed":N,"ms":N}
//   PT-GPU-SCRUB {"ok":false,"error":"..."}
//
// Sizes are bytes. "free" is what CUDA said could be allocated, "scrubbed" what
// was allocated and written, "verified" what read back as the pattern written to
// it, "zeroed" what read back as zero after that. "version" is build-image.sh's.
// This program only reports; whoever reads the receipt decides if it is enough.
//
// Every chunk gets a pattern of its own and is read back only after the last one
// was written, so two chunks that share memory cannot both pass.
//
// Run as anything but PID 1 it leaves the machine alone and just scrubs, which
// is how infra/test/gpu-scrub.test.sh drives it with a fake libcuda
// (PT_SCRUB_SYS moves /sys).
#define _GNU_SOURCE
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/klog.h>
#include <sys/mount.h>
#include <sys/reboot.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/sysmacros.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#ifndef PT_SCRUB_VERSION
#define PT_SCRUB_VERSION "dev"
#endif

#define MIB (1024ul * 1024)
#define CHUNK_MAX (1024 * MIB)
#define CHUNK_MIN (2 * MIB) // CUDA hands out device memory in 2 MiB blocks
#define SLICE (64 * MIB)    // what one reader copies back at a time
#define READERS 2
#define MAX_CHUNKS 8192

static int as_init; // we are the VM's init, not a test run

// One line of its own: the kernel may have left the cursor mid-line.
static void receipt(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  if (as_init) klogctl(8, NULL, 1); // no kernel message in the middle of it
  printf("\nPT-GPU-SCRUB ");
  vprintf(fmt, ap);
  printf("\n");
  fflush(stdout);
  tcdrain(STDOUT_FILENO);
  va_end(ap);
}

// die ends the scrub with a failed receipt. The messages are ours: no quotes in them.
#define die(...)                                  \
  do {                                            \
    char why[300];                                \
    snprintf(why, sizeof why, __VA_ARGS__);       \
    receipt("{\"ok\":false,\"error\":\"%s\"}", why); \
    _exit(1);                                     \
  } while (0)

// --- the machine (PID 1 only) ---

static void load_module(const char *name, const char *params) {
  char path[64];
  snprintf(path, sizeof path, "/modules/%s.ko", name);
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) die("%s: %s", path, strerror(errno));
  if (syscall(SYS_finit_module, fd, params, 0) != 0 && errno != EEXIST) die("%s did not load: %s", path, strerror(errno));
  close(fd);
}

static void make_node(const char *path, int maj, int min) {
  if (mknod(path, S_IFCHR | 0600, makedev(maj, min)) != 0 && errno != EEXIST) die("%s: %s", path, strerror(errno));
}

static int char_major(const char *name) {
  FILE *f = fopen("/proc/devices", "r");
  char line[128], dev[64];
  int maj, found = -1;
  while (f && fgets(line, sizeof line, f)) {
    if (strncmp(line, "Block", 5) == 0) break;
    if (sscanf(line, "%d %63s", &maj, dev) == 2 && strcmp(dev, name) == 0) found = maj;
  }
  if (f) fclose(f);
  return found;
}

static void mount_or_die(const char *fs, const char *dir) {
  if (mount(fs, dir, fs, 0, NULL) != 0 && errno != EBUSY) die("mount %s: %s", dir, strerror(errno));
}

static void start_driver(void) {
  load_module("ecc", ""); // nvidia.ko needs its symbols
  // One GPU, alone: without this, a GPU of an NVSwitch board waits for a fabric
  // manager that is not in this VM.
  load_module("nvidia", "NVreg_NvLinkDisable=1");
  // HMM would add a page struct for every page of GPU memory to this small VM.
  load_module("nvidia-uvm", "uvm_disable_hmm=1");
  int uvm = char_major("nvidia-uvm");
  if (uvm < 0) die("nvidia-uvm registered no device");
  make_node("/dev/nvidia0", 195, 0);
  make_node("/dev/nvidiactl", 195, 255);
  make_node("/dev/nvidia-uvm", uvm, 0);
  make_node("/dev/nvidia-uvm-tools", uvm, 1);
}

// --- the GPU ---

static unsigned read_hex(const char *dev, const char *file) {
  char path[512];
  unsigned v = 0;
  snprintf(path, sizeof path, "%s/%s", dev, file);
  FILE *f = fopen(path, "r");
  if (!f || fscanf(f, "%x", &v) != 1) die("cannot read %s", path);
  fclose(f);
  return v;
}

// find_gpu names the one NVIDIA display device here, as vendor:device.
static void find_gpu(char *out, size_t n) {
  const char *sys = getenv("PT_SCRUB_SYS");
  char dir[300], dev[600];
  int found = 0;
  snprintf(dir, sizeof dir, "%s/bus/pci/devices", sys ? sys : "/sys");
  DIR *d = opendir(dir);
  if (!d) die("%s: %s", dir, strerror(errno));
  for (struct dirent *e; (e = readdir(d));) {
    if (e->d_name[0] == '.') continue;
    snprintf(dev, sizeof dev, "%s/%s", dir, e->d_name);
    if (read_hex(dev, "vendor") != 0x10de || read_hex(dev, "class") >> 16 != 0x03) continue;
    snprintf(out, n, "10de:%04x", read_hex(dev, "device"));
    found++;
  }
  closedir(d);
  if (found != 1) die("%d NVIDIA GPUs here, want 1", found);
}

// The few CUDA calls this needs, by hand: no toolkit in the build.
typedef unsigned long long devptr;
typedef struct { unsigned char bytes[16]; } cuuuid;
static struct {
  int (*Init)(unsigned);
  int (*DeviceGetCount)(int *);
  int (*DeviceGet)(int *, int);
  int (*DeviceGetUuid)(cuuuid *, int);
  int (*DeviceTotalMem)(size_t *, int);
  int (*CtxCreate)(void **, unsigned, int);
  int (*CtxSetCurrent)(void *);
  int (*CtxSynchronize)(void);
  int (*MemGetInfo)(size_t *, size_t *);
  int (*MemAlloc)(devptr *, size_t);
  int (*MemsetD32)(devptr, unsigned, size_t);
  int (*MemcpyDtoH)(void *, devptr, size_t);
  int (*MemHostAlloc)(void **, size_t, unsigned);
  int (*GetErrorName)(int, const char **);
} cu;

#define CUDA_ERROR_OUT_OF_MEMORY 2

static const char *cu_name(int rc) {
  const char *s = NULL;
  return cu.GetErrorName(rc, &s) == 0 && s ? s : "unknown error";
}

#define CU(call)                                                          \
  do {                                                                    \
    int rc_ = cu.call;                                                    \
    if (rc_ != 0) die("cu%.*s: %s (%d)", (int)strcspn(#call, "("), #call, cu_name(rc_), rc_); \
  } while (0)

static void load_cuda(void) {
  void *lib = dlopen("libcuda.so.1", RTLD_NOW | RTLD_GLOBAL);
  if (!lib) die("libcuda.so.1 did not load");
  const struct { const char *name; void *fn; } syms[] = {
      {"cuInit", &cu.Init}, {"cuDeviceGetCount", &cu.DeviceGetCount}, {"cuDeviceGet", &cu.DeviceGet},
      {"cuDeviceGetUuid_v2", &cu.DeviceGetUuid}, {"cuDeviceTotalMem_v2", &cu.DeviceTotalMem},
      {"cuCtxCreate_v2", &cu.CtxCreate}, {"cuCtxSetCurrent", &cu.CtxSetCurrent},
      {"cuCtxSynchronize", &cu.CtxSynchronize}, {"cuMemGetInfo_v2", &cu.MemGetInfo},
      {"cuMemAlloc_v2", &cu.MemAlloc}, {"cuMemsetD32_v2", &cu.MemsetD32}, {"cuMemcpyDtoH_v2", &cu.MemcpyDtoH},
      {"cuMemHostAlloc", &cu.MemHostAlloc}, {"cuGetErrorName", &cu.GetErrorName}};
  for (size_t i = 0; i < sizeof syms / sizeof *syms; i++)
    if (!(*(void **)syms[i].fn = dlsym(lib, syms[i].name))) die("libcuda.so.1 has no %s", syms[i].name);
}

static struct { devptr at; size_t size; } chunks[MAX_CHUNKS];
static int nchunks;
static size_t scrubbed;
static void *ctx;
static struct { void *buf; size_t verified; } readers[READERS];
static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;

// Never zero, and never the same for two chunks.
static uint32_t pattern(int chunk) { return 0xA5000000u ^ (0x9E3779B1u * (uint32_t)(chunk + 1)); }
static uint32_t zero(int chunk) { return (void)chunk, 0; }

// What the readers are to find, and the next unread byte of all chunks laid end to end.
static uint32_t (*expected)(int);
static int cur;
static size_t next_byte;

static int take(int *chunk, size_t *off, size_t *len) {
  int got = 0;
  pthread_mutex_lock(&mu);
  if (cur < nchunks && next_byte == chunks[cur].size) cur++, next_byte = 0;
  if (cur < nchunks) {
    *chunk = cur, *off = next_byte;
    *len = chunks[cur].size - next_byte < SLICE ? chunks[cur].size - next_byte : SLICE;
    next_byte += *len;
    got = 1;
  }
  pthread_mutex_unlock(&mu);
  return got;
}

static void *reader(void *arg) {
  void *buf = readers[(intptr_t)arg].buf;
  CU(CtxSetCurrent(ctx));
  int c;
  size_t off, len;
  while (take(&c, &off, &len)) {
    CU(MemcpyDtoH(buf, chunks[c].at + off, len));
    const uint64_t want = expected(c) * 0x100000001ull, *p = buf;
    uint64_t bad = 0;
    for (size_t i = 0; i < len / 8; i++) bad |= p[i] ^ want;
    if (bad) die("GPU memory did not read back as written (chunk %d, slice at %zu MiB)", c, off / MIB);
    readers[(intptr_t)arg].verified += len;
  }
  return NULL;
}

static void fill(uint32_t (*with)(int)) {
  for (int i = 0; i < nchunks; i++) CU(MemsetD32(chunks[i].at, with(i), chunks[i].size / 4));
  CU(CtxSynchronize());
}

// write_and_read_back returns how many bytes read back as `with` wrote them. A
// wrong one ends the scrub.
static size_t write_and_read_back(uint32_t (*with)(int)) {
  pthread_t th[READERS];
  size_t good = 0;
  fill(with);
  expected = with, cur = 0, next_byte = 0;
  for (intptr_t i = 0; i < READERS; i++) {
    readers[i].verified = 0;
    if (pthread_create(&th[i], NULL, reader, (void *)i) != 0) die("no reader thread");
  }
  for (int i = 0; i < READERS; i++) pthread_join(th[i], NULL), good += readers[i].verified;
  return good;
}

static void scrub(void) {
  struct timespec t0, t1;
  char device[16], uuid[40], *u = uuid;
  int count = 0, dev, rc = 0;
  size_t total, free_, ignored, verified, zeroed, first = CHUNK_MAX;
  cuuuid id;

  clock_gettime(CLOCK_MONOTONIC, &t0);
  load_cuda(); // first: the image build runs this far, to prove its libraries load
  find_gpu(device, sizeof device);
  CU(Init(0));
  CU(DeviceGetCount(&count));
  if (count != 1) die("CUDA sees %d devices, want 1", count);
  CU(DeviceGet(&dev, 0));
  CU(DeviceGetUuid(&id, dev));
  for (int i = 0; i < 16; i++) u += sprintf(u, "%s%02x", i == 4 || i == 6 || i == 8 || i == 10 ? "-" : "", id.bytes[i]);
  CU(DeviceTotalMem(&total, dev));
  CU(CtxCreate(&ctx, 0, dev));

  // CUDA takes device memory for itself at the first mapping, fill and copy. Do
  // each once, at full size, before "free" is measured and all of it is taken.
  while ((rc = cu.MemAlloc(&chunks[0].at, first)) == CUDA_ERROR_OUT_OF_MEMORY && first > CHUNK_MIN) first /= 2;
  if (rc != 0) die("cuMemAlloc: %s (%d)", cu_name(rc), rc);
  chunks[0].size = first, nchunks = 1;
  fill(pattern);
  for (intptr_t i = 0; i < READERS; i++) {
    CU(MemHostAlloc(&readers[i].buf, SLICE, 0));
    CU(MemcpyDtoH(readers[i].buf, chunks[0].at, first < SLICE ? first : SLICE));
  }
  CU(MemGetInfo(&free_, &ignored));
  free_ += first; // that chunk is scrubbed too

  for (size_t size = CHUNK_MAX; size >= CHUNK_MIN; size /= 2)
    while (nchunks < MAX_CHUNKS && (rc = cu.MemAlloc(&chunks[nchunks].at, size)) == 0) chunks[nchunks++].size = size;
  if (nchunks == MAX_CHUNKS) die("more than %d chunks", MAX_CHUNKS);
  if (rc != CUDA_ERROR_OUT_OF_MEMORY) die("cuMemAlloc: %s (%d)", cu_name(rc), rc);
  for (int i = 0; i < nchunks; i++) scrubbed += chunks[i].size;

  verified = write_and_read_back(pattern);
  zeroed = write_and_read_back(zero); // what the next owner finds

  clock_gettime(CLOCK_MONOTONIC, &t1);
  receipt("{\"ok\":true,\"version\":\"" PT_SCRUB_VERSION "\",\"device\":\"%s\",\"uuid\":\"GPU-%s\",\"total\":%zu,\"free\":%zu,"
          "\"scrubbed\":%zu,\"verified\":%zu,\"zeroed\":%zu,\"ms\":%ld}",
          device, uuid, total, free_, scrubbed, verified, zeroed, (t1.tv_sec - t0.tv_sec) * 1000 + (t1.tv_nsec - t0.tv_nsec) / 1000000);
}

int main(void) {
  as_init = getpid() == 1;
  if (!as_init) {
    scrub();
    _exit(0); // no destructors: libcuda's can hang
  }
  // The scrub runs in a child: a crash in libcuda must end in a receipt and a
  // power-off too, not in a kernel panic that sits there until the host gives up.
  pid_t pid = fork();
  if (pid == 0) {
    mount_or_die("devtmpfs", "/dev");
    mount_or_die("proc", "/proc");
    mount_or_die("sysfs", "/sys");
    mount_or_die("tmpfs", "/tmp");
    if (mkdir("/dev/shm", 0700) != 0 && errno != EEXIST) die("/dev/shm: %s", strerror(errno));
    mount_or_die("tmpfs", "/dev/shm");
    start_driver();
    scrub();
    _exit(0);
  }
  int st = 0;
  if (pid < 0) receipt("{\"ok\":false,\"error\":\"no child process\"}");
  else if (waitpid(pid, &st, 0) == pid && WIFSIGNALED(st)) receipt("{\"ok\":false,\"error\":\"the scrub died of signal %d\"}", WTERMSIG(st));
  sync();
  reboot(RB_POWER_OFF);
  for (;;) pause();
}
