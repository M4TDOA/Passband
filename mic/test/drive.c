/* Drives PassbandBridge the way Equalizer APO does. drive <bridge.dll> <plugin> [id] [state file] [channels] [seconds]: prints what comes out. */
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <math.h>
typedef struct AEffect AEffect; typedef intptr_t (*Host)(AEffect *, int32_t, int32_t, intptr_t, void *, float);
struct AEffect { int32_t magic; intptr_t (*d)(AEffect *, int32_t, int32_t, intptr_t, void *, float); void *p; void *s; void *g; int32_t np, n, ni, no, flags; intptr_t r1, r2; int32_t delay, q1, q2; float ratio; void *object, *user; int32_t id, v; void (*run)(AEffect *, float **, float **, int32_t); };
static int used = 2; static intptr_t host(AEffect *e, int32_t op, int32_t i, intptr_t v, void *p, float o) { (void)e; (void)v; (void)p; (void)o; return op == 1 ? 2400 : op == 2 ? 0x4541504F : op == 4 ? (i < used ? 0 : 1) : op == 23 ? 2 : 0; }
static uint32_t put(uint8_t *d, const void *s, uint32_t n) { memcpy(d, &n, 4); memcpy(d + 4, s, n); return n + 4; }
typedef struct { AEffect *e; double rms[2], peak; int bad, secs; double slow; } Run;
static DWORD WINAPI audio(void *x) { /* sound runs on its own thread there too */
  Run *r = x; static float a[2][1024], b[2][1024]; double s[2] = {0}; long cnt = 0; LARGE_INTEGER f, t0, t1; QueryPerformanceFrequency(&f);
  for (long k = 0, pos = 0; pos < 48000L * r->secs; k++) { int n = k % 7 == 3 ? 441 : 480; for (int i = 0; i < n; i++) { a[0][i] = 0.1f * sinf((pos + i) * 0.0576f); a[1][i] = used > 1 ? 0.05f * sinf((pos + i) * 0.1f) : 0; } float *in[2] = {a[0], a[1]}, *out[2] = {b[0], b[1]};
    QueryPerformanceCounter(&t0); r->e->run(r->e, in, out, n); QueryPerformanceCounter(&t1); double ms = 1e3 * (t1.QuadPart - t0.QuadPart) / f.QuadPart; if (ms > r->slow) r->slow = ms;
    if (k > 30) for (int i = 0; i < n; i++, cnt++) for (int c = 0; c < 2; c++) { double v = b[c][i]; if (!(fabs(v) < 1e9)) r->bad++; else { s[c] += v * v; if (fabs(v) > r->peak) r->peak = fabs(v); } } pos += n; }
  for (int c = 0; c < 2; c++) r->rms[c] = sqrt(s[c] / cnt); return 0;
}
int wmain(int argc, wchar_t **argv) {
  setvbuf(stdout, 0, _IONBF, 0); HMODULE m = LoadLibraryW(argv[1]); AEffect *(*mainf)(Host) = (void *)GetProcAddress(m, "VSTPluginMain"); int (*err)(AEffect *) = (void *)GetProcAddress(m, "PassbandError"); if (!mainf) { puts("no bridge"); return 1; }
  char path[1200], id[300] = ""; WideCharToMultiByte(CP_UTF8, 0, argv[2], -1, path, 1200, 0, 0); if (argc > 3) WideCharToMultiByte(CP_UTF8, 0, argv[3], -1, id, 300, 0, 0); if (argc > 5) used = _wtoi(argv[5]);
  static uint8_t st[4 << 20], c[5 << 20]; uint32_t ns = 0; if (argc > 4 && argv[4][0] != L'-') { FILE *f = _wfopen(argv[4], L"rb"); if (f) { ns = (uint32_t)fread(st, 1, sizeof st, f); fclose(f); } }
  memcpy(c, "PBX1", 4); const wchar_t *x = wcsrchr(argv[2], L'.'); c[4] = _wcsicmp(x, L".vst3") ? 2 : 1; uint32_t n = 5; n += put(c + n, path, (uint32_t)strlen(path)); n += put(c + n, id, (uint32_t)strlen(id)); n += put(c + n, st, ns); n += put(c + n, 0, 0);
  for (int round = 0; round < 2; round++) { /* settings changes rebuild the chain, so everything happens more than once */
    AEffect *e = mainf(host); e->d(e, 0, 0, 0, 0, 0); e->d(e, 10, 0, 0, 0, 48000); e->d(e, 11, 0, 480, 0, 0); ULONGLONG t = GetTickCount64(); e->d(e, 24, 1, n, c, 0); e->d(e, 12, 0, 1, 0, 0); e->d(e, 71, 0, 0, 0, 0); t = GetTickCount64() - t;
    Run r = {.e = e, .secs = argc > 6 ? _wtoi(argv[6]) : 2}; HANDLE h = CreateThread(0, 0, audio, &r, 0, 0); WaitForSingleObject(h, INFINITE);
    printf("round %d: L %.4f R %.4f peak %.3f bad %d error %d delay %d start %llu ms, slowest block %.2f ms\n", round, r.rms[0], r.rms[1], r.peak, r.bad, err(e), (int)e->delay, t, r.slow);
    e->d(e, 72, 0, 0, 0, 0); e->d(e, 12, 0, 0, 0, 0); e->d(e, 1, 0, 0, 0, 0);
  }
  FreeLibrary(m); puts("closed"); return 0;
}
