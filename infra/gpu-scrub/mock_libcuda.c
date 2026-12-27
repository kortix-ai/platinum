// A libcuda for infra/test/gpu-scrub.test.sh: one GPU made of host memory.
//   MOCK_VRAM_MIB  its size (default 70)
//   MOCK_FAULT     init    cuInit fails            nodev   no device visible
//                  short   half of "free" cannot be allocated
//                  greedy  the first fill and copy take 1 MiB, and fail without it
//                  stuck   writes after the first do nothing
//                  nozero  writes of zero do nothing
//                  flip    one bit of the last chunk reads back wrong
//                  alias   two chunks share the same memory
//                  crash   segfault while writing
#include <signal.h>
#include <stdlib.h>
#include <string.h>

#define MIB (1024ul * 1024)
typedef unsigned long long devptr;

static size_t total, used;
static char *vram;
static int memsets, own;
static int fault(const char *f) { const char *e = getenv("MOCK_FAULT"); return e && !strcmp(e, f); }

int cuInit(unsigned f) {
  (void)f;
  const char *e = getenv("MOCK_VRAM_MIB");
  total = (e ? strtoul(e, NULL, 10) : 70) * MIB;
  vram = malloc(total);
  if (vram) memset(vram, 0x5e, total); // what the last tenant left
  return fault("init") || !vram ? 999 : 0;
}
int cuDeviceGetCount(int *n) { *n = !fault("nodev"); return 0; }
int cuDeviceGet(int *d, int i) { *d = i; return 0; }
int cuDeviceGetUuid_v2(void *u, int d) { memset(u, 0xab + d, 16); return 0; }
int cuDeviceTotalMem_v2(size_t *n, int d) { (void)d; *n = total; return 0; }
int cuCtxCreate_v2(void **c, unsigned f, int d) { (void)f; (void)d; *c = &total; return 0; }
int cuCtxSetCurrent(void *c) { return c == &total ? 0 : 201; }
int cuCtxSynchronize(void) { return 0; }
int cuMemGetInfo_v2(size_t *f, size_t *t) { *f = total - used; *t = total; return 0; }
int cuMemAlloc_v2(devptr *p, size_t n) {
  if (n > total - used || (fault("short") && used + n > total / 2)) return 2;
  *p = (devptr)(vram + used);
  if (fault("alias") && used) *p = (devptr)vram;
  used += n;
  return 0;
}
static int take_own(void) {
  if (!fault("greedy") || own) return 0;
  if (used + MIB > total) return 2;
  used += MIB, own = 1;
  return 0;
}
int cuMemsetD32_v2(devptr p, unsigned v, size_t n) {
  if (take_own()) return 2;
  if (fault("crash") && memsets) raise(SIGSEGV);
  if (memsets++ && fault("stuck")) return 0;
  if (v == 0 && fault("nozero")) return 0;
  for (size_t i = 0; i < n; i++) ((unsigned *)p)[i] = v;
  return 0;
}
int cuMemcpyDtoH_v2(void *to, devptr p, size_t n) {
  memcpy(to, (void *)p, n);
  if (fault("flip") && p + n == (devptr)(vram + used)) ((char *)to)[n - 1] ^= 1;
  return 0;
}
int cuMemHostAlloc(void **p, size_t n, unsigned f) { (void)f; return (*p = malloc(n)) ? 0 : 2; }
int cuGetErrorName(int rc, const char **s) { *s = rc == 2 ? "CUDA_ERROR_OUT_OF_MEMORY" : "CUDA_ERROR_UNKNOWN"; return 0; }
