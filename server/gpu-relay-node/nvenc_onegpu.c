// nvenc_onegpu.c: LD_PRELOAD shim for the NVIDIA multi-GPU container bug
// (driver >= 565, still in 610): libnvidia-encode / libnvcuvid ask the kernel
// for ALL attached GPUs (RM control NV0000_CTRL_CMD_GPU_GET_ATTACHED_IDS),
// then try to init the host's other GPUs, whose /dev/nvidiaN nodes are not in
// the container, and fail with NV_ENC_ERR_UNSUPPORTED_DEVICE.
// We let the real ioctl run, then drop every GPU id whose device node is not
// present in this container. Constants and struct layouts are from NVIDIA's
// MIT-licensed open-gpu-kernel-modules headers (nvos.h, nv_escape.h,
// ctrl0000gpu.h, nv-ioctl-numbers.h).
//
// Build: gcc -shared -fPIC -O2 -o libnvenc_onegpu.so nvenc_onegpu.c -ldl
// Use:   LD_PRELOAD=/opt/relay/libnvenc_onegpu.so ffmpeg ... (transcode.sh does)
// Debug: NVENC_ONEGPU_DEBUG=1 (stderr)
#define _GNU_SOURCE
#include <dirent.h>
#include <dlfcn.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

#define NV_IOCTL_MAGIC 'F'
#define NV_ESC_RM_CONTROL 0x2A
#define NV0000_CTRL_CMD_GPU_GET_ATTACHED_IDS 0x201u
#define NV0000_CTRL_GPU_MAX_ATTACHED_GPUS 32
#define NV0000_CTRL_GPU_INVALID_ID 0xffffffffu
#define NVOS54_FLAGS_FINN_SERIALIZED 0x4u

typedef struct {
  uint32_t hClient;
  uint32_t hObject;
  uint32_t cmd;
  uint32_t flags;
  uint64_t params __attribute__((aligned(8)));
  uint32_t paramsSize;
  uint32_t status;
} NVOS54_PARAMETERS;

typedef struct {
  uint32_t gpuIds[NV0000_CTRL_GPU_MAX_ATTACHED_GPUS];
} GET_ATTACHED_IDS_PARAMS;

#define MAX_LOCAL 32
static int g_ready;
static int g_nlocal;
static uint32_t g_local_dombus[MAX_LOCAL]; // (domain << 8) | bus of GPUs whose node exists
static int g_debug;

static void dbg(const char *fmt, ...) {
  if (!g_debug) return;
  va_list ap;
  va_start(ap, fmt);
  fprintf(stderr, "[nvenc_onegpu] ");
  vfprintf(stderr, fmt, ap);
  fputc('\n', stderr);
  va_end(ap);
}

// /proc/driver/nvidia/gpus/<dddd:bb:dd.f>/information lists every HOST GPU
// with its "Device Minor"; keep the ones whose /dev/nvidia<minor> exists here.
static void scan_local_gpus(void) {
  g_debug = getenv("NVENC_ONEGPU_DEBUG") != NULL;
  DIR *d = opendir("/proc/driver/nvidia/gpus");
  if (!d) { dbg("no /proc/driver/nvidia/gpus"); g_ready = 1; return; }
  struct dirent *e;
  while ((e = readdir(d)) && g_nlocal < MAX_LOCAL) {
    unsigned dom, bus, dev, fn;
    if (sscanf(e->d_name, "%x:%x:%x.%x", &dom, &bus, &dev, &fn) != 4) continue;
    char path[512], line[256];
    snprintf(path, sizeof path, "/proc/driver/nvidia/gpus/%s/information", e->d_name);
    FILE *f = fopen(path, "r");
    if (!f) continue;
    int minor = -1;
    while (fgets(line, sizeof line, f))
      if (sscanf(line, "Device Minor: %d", &minor) == 1) break;
    fclose(f);
    if (minor < 0) continue;
    char node[64];
    snprintf(node, sizeof node, "/dev/nvidia%d", minor);
    int here = access(node, F_OK) == 0;
    dbg("host GPU %s minor %d -> %s %s", e->d_name, minor, node, here ? "PRESENT" : "absent");
    if (here) g_local_dombus[g_nlocal++] = (dom << 8) | bus;
  }
  closedir(d);
  g_ready = 1;
}

// gpuId layout (open-gpu-kernel-modules): domain in bits 16+, bus in bits 8..15.
static int is_local(uint32_t id) {
  uint32_t dombus = ((id >> 16) << 8) | ((id >> 8) & 0xff);
  for (int i = 0; i < g_nlocal; i++)
    if (g_local_dombus[i] == dombus) return 1;
  return 0;
}

static int (*real_ioctl)(int, unsigned long, ...);

int ioctl(int fd, unsigned long req, ...) {
  va_list ap;
  va_start(ap, req);
  void *arg = va_arg(ap, void *);
  va_end(ap);
  if (!real_ioctl) real_ioctl = (int (*)(int, unsigned long, ...))dlsym(RTLD_NEXT, "ioctl");
  int rc = real_ioctl(fd, req, arg);
  if (rc != 0 || !arg) return rc;
  if (_IOC_TYPE(req) != NV_IOCTL_MAGIC || _IOC_NR(req) != NV_ESC_RM_CONTROL ||
      _IOC_SIZE(req) != sizeof(NVOS54_PARAMETERS))
    return rc;
  NVOS54_PARAMETERS *p = (NVOS54_PARAMETERS *)arg;
  if (p->cmd != NV0000_CTRL_CMD_GPU_GET_ATTACHED_IDS || p->status != 0) return rc;
  if ((p->flags & NVOS54_FLAGS_FINN_SERIALIZED) || !p->params ||
      p->paramsSize < sizeof(GET_ATTACHED_IDS_PARAMS)) {
    dbg("GET_ATTACHED_IDS in an unexpected format (flags 0x%x size %u), left alone", p->flags, p->paramsSize);
    return rc;
  }
  if (!g_ready) scan_local_gpus();
  if (g_nlocal == 0) { dbg("no local GPU found in /proc, left alone"); return rc; }
  GET_ATTACHED_IDS_PARAMS *ids = (GET_ATTACHED_IDS_PARAMS *)(uintptr_t)p->params;
  uint32_t keep[NV0000_CTRL_GPU_MAX_ATTACHED_GPUS];
  int n = 0, total = 0;
  for (int i = 0; i < NV0000_CTRL_GPU_MAX_ATTACHED_GPUS; i++) {
    uint32_t id = ids->gpuIds[i];
    if (id == NV0000_CTRL_GPU_INVALID_ID) break;
    total++;
    if (is_local(id)) keep[n++] = id;
    dbg("attached id 0x%x -> %s", id, is_local(id) ? "keep" : "drop");
  }
  if (n == 0) { dbg("no attached id matched a local GPU, left alone (%d ids)", total); return rc; }
  for (int i = 0; i < NV0000_CTRL_GPU_MAX_ATTACHED_GPUS; i++)
    ids->gpuIds[i] = i < n ? keep[i] : NV0000_CTRL_GPU_INVALID_ID;
  dbg("GET_ATTACHED_IDS: %d host GPUs -> %d", total, n);
  return rc;
}
