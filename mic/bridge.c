/* PassbandBridge: a VST2 plugin that runs one VST3 or CLAP effect inside it. Equalizer APO only knows VST2, so it loads this.
   What to run arrives with the settings: "PBX1", kind (1 VST3, 2 CLAP), then four pieces with their length in front:
   path, which plugin in the file, its state, and for VST3 the state of its controls.

   Inside Windows audio, everything except the sound itself runs on one thread of our own that handles window messages,
   because many plugins expect that. A plugin that crashes, hangs or fails is left out, and sound passes through unchanged. */
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>
#include <math.h>
#include <xmmintrin.h>
#include "sdk/vst3_c_api.h"
#include "clap/entry.h"
#include "clap/factory/plugin-factory.h"
#include "clap/ext/audio-ports.h"
#include "clap/ext/gui.h"
#include "clap/ext/latency.h"
#include "clap/ext/log.h"
#include "clap/ext/params.h"
#include "clap/ext/state.h"
#include "clap/ext/thread-check.h"
#include "clap/ext/timer-support.h"
#define EXPORT __declspec(dllexport)
#define CB SMTG_STDMETHODCALLTYPE
typedef Steinberg_tresult R; typedef Steinberg_int32 i32; typedef Steinberg_uint32 u32;
#define OK Steinberg_kResultOk
#define MAXBUS 16
#define MAXCH 64
enum { E_NONE, E_LOAD = 4, E_KIND = 5, E_LAYOUT = 8, E_CRASH = 9, E_GONE = 10, E_SLOW = 11, E_START = 12 };

typedef struct AEffect AEffect;
typedef intptr_t (*Host)(AEffect *, int32_t, int32_t, intptr_t, void *, float);
struct AEffect {
  int32_t magic; intptr_t (*dispatcher)(AEffect *, int32_t, int32_t, intptr_t, void *, float);
  void (*process)(AEffect *, float **, float **, int32_t); void (*setParameter)(AEffect *, int32_t, float); float (*getParameter)(AEffect *, int32_t);
  int32_t numPrograms, numParams, numInputs, numOutputs, flags; intptr_t r1, r2; int32_t initialDelay, q1, q2; float ratio;
  void *object, *user; int32_t uniqueID, version;
  void (*processReplacing)(AEffect *, float **, float **, int32_t); void *processDouble; char future[56];
};
typedef struct { int16_t top, left, bottom, right; } Rect16;
typedef struct { uint8_t *p; uint32_t n; } Blob;

/* ---- Crash guard: runs f(a), returns 1 if it crashed ---- */
int guarded(void (*f)(void *), void *a); extern char guarded_out[];
__asm__(".text\n.globl guarded\n.def guarded; .scl 2; .type 32; .endef\n.seh_proc guarded\nguarded:\n"
  "pushq %rbp\n.seh_pushreg %rbp\nmovq %rsp, %rbp\n.seh_setframe %rbp, 0\nsubq $32, %rsp\n.seh_stackalloc 32\n.seh_endprologue\n.seh_handler guard_handler, @except\n"
  "movq %rcx, %rax\nmovq %rdx, %rcx\ncallq *%rax\nxorl %eax, %eax\njmp 1f\n.globl guarded_out\nguarded_out:\nmovl $1, %eax\n1:\naddq $32, %rsp\npopq %rbp\nret\n.seh_endproc\n");
__attribute__((used)) EXCEPTION_DISPOSITION guard_handler(EXCEPTION_RECORD *r, void *frame, CONTEXT *c, DISPATCHER_CONTEXT *d) {
  if (r->ExceptionFlags & 6) return ExceptionContinueSearch;                                    /* already unwinding */
  if (r->ExceptionCode >> 30 != 3) return ExceptionContinueSearch;                              /* notes to a debugger, not errors */
  (void)c; CONTEXT x; RtlUnwindEx(frame, guarded_out, r, 0, &x, d->HistoryTable); return ExceptionContinueSearch;
}

/* ---- One plugin ---- */
typedef struct Inst Inst;
typedef struct { const Steinberg_Vst_IComponentHandlerVtbl *v; Inst *o; } Handler;
typedef struct { const Steinberg_Vst_IComponentHandler2Vtbl *v; Inst *o; } Handler2;
typedef struct { const Steinberg_IPlugFrameVtbl *v; Inst *o; } Frame;
typedef struct { const Steinberg_Vst_IParamValueQueueVtbl *v; u32 id; double x; } Queue;
typedef struct { const Steinberg_Vst_IParameterChangesVtbl *v; int n, out; Queue q[128]; } Changes;
struct Inst {
  AEffect fx; Host host; int direct, kind, error; volatile LONG live, dead, refs;
  float rate; int max, on, split;                          /* split: left and right both carry sound */
  wchar_t *path; char *id; Blob want[2], chunk; char name[128]; int latency;
  int nin, nout, chin[MAXBUS], chout[MAXBUS], mi, mo;      /* buses, and which ones are the main pair */
  float *mem, *bin[MAXBUS][MAXCH], *bout[MAXBUS][MAXCH];
  /* VST3 */
  Steinberg_Vst_IComponent *comp; Steinberg_Vst_IAudioProcessor *proc; Steinberg_Vst_IEditController *ctl; int own; Steinberg_Vst_IConnectionPoint *ca, *cb;
  Steinberg_IPlugView *view; Handler handler; Handler2 handler2; Frame frame; Changes in, out; struct Steinberg_Vst_ProcessContext time;
  /* CLAP */
  clap_host_t chost; const clap_plugin_t *cp; const clap_plugin_gui_t *cgui; const clap_plugin_params_t *cpar; const clap_plugin_state_t *cst; const clap_plugin_timer_support_t *ctim;
  int started, shown; int64_t steady; volatile LONG callback, flush; struct { clap_id id; uint32_t ms; ULONGLONG next; } timer[8]; clap_id nextid;
  Rect16 rect;
  struct Par { uint32_t id; void *cookie; double lo, hi; char name[64]; } *par; int npar; struct { uint32_t id; void *cookie; double v; } set[32]; int nset; clap_event_param_value_t evt; /* parameters, for plugins without a window */
};
static HMODULE self; static DWORD intls; /* set while a thread is inside process() */

static void *grab(size_t n) { return calloc(1, n ? n : 1); }
static int same(const Steinberg_TUID a, const Steinberg_TUID b) { return !memcmp(a, b, 16); }
static char *utf8(const wchar_t *w) { int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, 0, 0, 0, 0); char *s = grab(n + 1); WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, 0, 0); return s; }
static wchar_t *wide(const char *s) { int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, 0, 0); wchar_t *w = grab((n + 1) * sizeof *w); MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n); return w; }

/* ---- Files stay loaded until the process ends. Unloading one that still has a thread would take the sound down. ---- */
typedef struct Module { struct Module *next; wchar_t *path; HMODULE h; int kind, error; Steinberg_IPluginFactory *fac; const clap_plugin_factory_t *cfac; } Module;
static Module *modules; static CRITICAL_SECTION lock;
static int isdir(const wchar_t *p) { DWORD a = GetFileAttributesW(p); return a != INVALID_FILE_ATTRIBUTES && a & FILE_ATTRIBUTE_DIRECTORY; }
typedef struct { Module *m; } OpenArg;
extern const Steinberg_Vst_IHostApplicationVtbl hostv; static struct { const Steinberg_Vst_IHostApplicationVtbl *v; } hostapp;
static void openmodule(void *x) {
  Module *m = ((OpenArg *)x)->m; wchar_t f[1200];
  if (isdir(m->path)) { const wchar_t *b = wcsrchr(m->path, L'\\'); _snwprintf(f, 1199, L"%ls\\Contents\\x86_64-win%ls", m->path, b ? b : L"\\"); } else wcsncpy(f, m->path, 1199);
  f[1199] = 0; m->h = LoadLibraryExW(f, 0, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
  if (!m->h) m->h = LoadLibraryExW(f, 0, LOAD_WITH_ALTERED_SEARCH_PATH);
  if (!m->h) { m->error = GetLastError() == ERROR_BAD_EXE_FORMAT ? 3 : E_LOAD; return; }
  HMODULE me; GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_PIN | GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS, (LPCWSTR)(void *)openmodule, &me); /* plugins keep pointers to us */
  if (m->kind == 1) {
    BOOL (*init)(void) = (void *)GetProcAddress(m->h, "InitDll"); void *(CB *get)(void) = (void *)GetProcAddress(m->h, "GetPluginFactory");
    if (!get) { m->error = E_KIND; return; } if (init && !init()) { m->error = E_LOAD; return; }
    m->fac = get(); if (!m->fac) { m->error = E_LOAD; return; }
    Steinberg_IPluginFactory3 *f3 = 0; if (m->fac->lpVtbl->queryInterface(m->fac, Steinberg_IPluginFactory3_iid, (void **)&f3) == OK && f3) { f3->lpVtbl->setHostContext(f3, (struct Steinberg_FUnknown *)&hostapp); f3->lpVtbl->release(f3); }
  } else {
    const clap_plugin_entry_t *e = (void *)GetProcAddress(m->h, "clap_entry"); if (!e) { m->error = E_KIND; return; }
    char *p = utf8(m->path); int ok = clap_version_is_compatible(e->clap_version) && e->init(p); free(p); if (!ok) { m->error = E_LOAD; return; }
    m->cfac = e->get_factory(CLAP_PLUGIN_FACTORY_ID); if (!m->cfac) m->error = E_KIND;
  }
}
static Module *module(const wchar_t *path, int kind) {
  EnterCriticalSection(&lock); Module *m; for (m = modules; m; m = m->next) if (!_wcsicmp(m->path, path)) break;
  if (!m) { m = grab(sizeof *m); m->path = _wcsdup(path); m->kind = kind; m->next = modules; modules = m; OpenArg a = {m}; if (guarded(openmodule, &a)) m->error = E_CRASH; }
  LeaveCriticalSection(&lock); return m;
}
static int kindof(const wchar_t *p) { const wchar_t *e = wcsrchr(p, L'.'); return e && !_wcsicmp(e, L".vst3") ? 1 : e && !_wcsicmp(e, L".clap") ? 2 : 0; }

/* ---- What a VST3 plugin may ask of its host ---- */
#define PLAIN(T) static u32 CB T##_add(void *t) { (void)t; return 100; } static u32 CB T##_rel(void *t) { (void)t; return 100; }
#define QI(T, iid1, iid2) static R CB T##_qi(void *t, const Steinberg_TUID i, void **o) { if (same(i, Steinberg_FUnknown_iid) || same(i, iid1) || same(i, iid2)) { *o = t; return OK; } *o = 0; return Steinberg_kNoInterface; }

/* Memory stream */
typedef struct { const Steinberg_IBStreamVtbl *v; volatile LONG refs; Blob b; size_t cap; int64_t at; } Stream;
static R CB st_qi(void *t, const Steinberg_TUID i, void **o) { if (same(i, Steinberg_FUnknown_iid) || same(i, Steinberg_IBStream_iid)) { *o = t; InterlockedIncrement(&((Stream *)t)->refs); return OK; } *o = 0; return Steinberg_kNoInterface; }
static u32 CB st_add(void *t) { return InterlockedIncrement(&((Stream *)t)->refs); }
static u32 CB st_rel(void *t) { Stream *s = t; LONG n = InterlockedDecrement(&s->refs); if (!n) { free(s->b.p); free(s); } return n; }
static R CB st_read(void *t, void *b, i32 n, i32 *got) { Stream *s = t; int64_t left = (int64_t)s->b.n - s->at; if (n < 0) n = 0; if (n > left) n = left < 0 ? 0 : (i32)left; if (n) memcpy(b, s->b.p + s->at, n); s->at += n; if (got) *got = n; return OK; }
static int grow(Stream *s, size_t need) { if (need > 64u << 20) return 0; if (need > s->cap) { size_t c = s->cap ? s->cap : 4096; while (c < need) c *= 2; uint8_t *p = realloc(s->b.p, c); if (!p) return 0; memset(p + s->cap, 0, c - s->cap); s->b.p = p; s->cap = c; } return 1; }
static R CB st_write(void *t, void *b, i32 n, i32 *did) { Stream *s = t; if (did) *did = 0; if (n < 0 || !grow(s, (size_t)s->at + n)) return Steinberg_kResultFalse; if (n) memcpy(s->b.p + s->at, b, n); s->at += n; if (s->at > s->b.n) s->b.n = (uint32_t)s->at; if (did) *did = n; return OK; }
static R CB st_seek(void *t, int64_t p, i32 mode, int64_t *r) { Stream *s = t; int64_t a = mode == 0 ? p : mode == 1 ? s->at + p : (int64_t)s->b.n + p; if (a < 0) a = 0; if (a > 64 << 20) return Steinberg_kResultFalse; s->at = a; if (r) *r = a; return OK; }
static R CB st_tell(void *t, int64_t *p) { if (!p) return Steinberg_kInvalidArgument; *p = ((Stream *)t)->at; return OK; }
static const Steinberg_IBStreamVtbl stv = {st_qi, st_add, st_rel, st_read, st_write, (void *)st_seek, (void *)st_tell};
static Stream *stream(Blob b) { Stream *s = grab(sizeof *s); s->v = &stv; s->refs = 1; if (b.n) { grow(s, b.n); memcpy(s->b.p, b.p, b.n); s->b.n = b.n; } return s; }
#define IS(s) ((struct Steinberg_IBStream *)(s))

/* Messages between the two halves of a plugin */
typedef struct Attr { struct Attr *next; char *id; int64_t i; double f; void *d; u32 n; } Attr;
typedef struct Msg Msg; typedef struct { const Steinberg_Vst_IAttributeListVtbl *v; volatile LONG refs; Attr *a; Msg *m; } Attrs;
struct Msg { const Steinberg_Vst_IMessageVtbl *v; volatile LONG refs; char *id; Attrs at; };
static Attr *attr(Attrs *l, const char *id, int make) { for (Attr *a = l->a; a; a = a->next) if (!strcmp(a->id, id)) return a; if (!make) return 0; Attr *a = grab(sizeof *a); a->id = _strdup(id); a->next = l->a; return l->a = a; }
static void wipe(Attrs *l) { for (Attr *a = l->a, *n; a; a = n) { n = a->next; free(a->id); free(a->d); free(a); } l->a = 0; }
static u32 CB ms_rel(void *t) { Msg *m = t; LONG n = InterlockedDecrement(&m->refs); if (!n) { wipe(&m->at); free(m->id); free(m); } return n; }
static u32 CB ms_add(void *t) { return InterlockedIncrement(&((Msg *)t)->refs); }
static u32 CB al_add(void *t) { Attrs *l = t; return l->m ? ms_add(l->m) : (u32)InterlockedIncrement(&l->refs); }
static u32 CB al_rel(void *t) { Attrs *l = t; if (l->m) return ms_rel(l->m); LONG n = InterlockedDecrement(&l->refs); if (!n) { wipe(l); free(l); } return n; }
static R CB al_qi(void *t, const Steinberg_TUID i, void **o) { if (same(i, Steinberg_FUnknown_iid) || same(i, Steinberg_Vst_IAttributeList_iid)) { al_add(t); *o = t; return OK; } *o = 0; return Steinberg_kNoInterface; }
static R CB al_si(void *t, const char *id, int64_t v) { if (!id) return Steinberg_kInvalidArgument; attr(t, id, 1)->i = v; return OK; }
static R CB al_gi(void *t, const char *id, int64_t *v) { Attr *a = id ? attr(t, id, 0) : 0; if (!a) return Steinberg_kResultFalse; *v = a->i; return OK; }
static R CB al_sf(void *t, const char *id, double v) { if (!id) return Steinberg_kInvalidArgument; attr(t, id, 1)->f = v; return OK; }
static R CB al_gf(void *t, const char *id, double *v) { Attr *a = id ? attr(t, id, 0) : 0; if (!a) return Steinberg_kResultFalse; *v = a->f; return OK; }
static R CB al_sb(void *t, const char *id, const void *d, u32 n) { if (!id || (!d && n) || n > 64u << 20) return Steinberg_kInvalidArgument; Attr *a = attr(t, id, 1); void *c = grab(n); if (n) memcpy(c, d, n); free(a->d); a->d = c; a->n = n; return OK; }
static R CB al_gb(void *t, const char *id, const void **d, u32 *n) { Attr *a = id ? attr(t, id, 0) : 0; if (!a || !a->d) { *d = 0; *n = 0; return Steinberg_kResultFalse; } *d = a->d; *n = a->n; return OK; }
static R CB al_ss(void *t, const char *id, const Steinberg_Vst_TChar *s) { return s ? al_sb(t, id, s, (u32)(wcslen((const wchar_t *)s) + 1) * 2) : Steinberg_kInvalidArgument; }
static R CB al_gs(void *t, const char *id, Steinberg_Vst_TChar *s, u32 n) { Attr *a = id ? attr(t, id, 0) : 0; if (!a || !a->d || n < 2) return Steinberg_kResultFalse; u32 k = a->n < n ? a->n : n; memcpy(s, a->d, k); s[k / 2 - 1] = 0; return OK; }
static const Steinberg_Vst_IAttributeListVtbl alv = {al_qi, al_add, al_rel, (void *)al_si, (void *)al_gi, al_sf, al_gf, al_ss, al_gs, al_sb, al_gb};
static R CB ms_qi(void *t, const Steinberg_TUID i, void **o) { if (same(i, Steinberg_FUnknown_iid) || same(i, Steinberg_Vst_IMessage_iid)) { ms_add(t); *o = t; return OK; } *o = 0; return Steinberg_kNoInterface; }
static const char *CB ms_id(void *t) { return ((Msg *)t)->id; }
static void CB ms_set(void *t, const char *s) { Msg *m = t; free(m->id); m->id = s ? _strdup(s) : 0; }
static struct Steinberg_Vst_IAttributeList *CB ms_at(void *t) { return (void *)&((Msg *)t)->at; }
static const Steinberg_Vst_IMessageVtbl msv = {ms_qi, ms_add, ms_rel, ms_id, ms_set, ms_at};

PLAIN(ho) QI(ho, Steinberg_Vst_IHostApplication_iid, Steinberg_Vst_IHostApplication_iid)
static R CB ho_name(void *t, Steinberg_Vst_String128 n) { (void)t; memset(n, 0, 256); memcpy(n, L"Passband", 18); return OK; }
static R CB ho_make(void *t, Steinberg_TUID c, Steinberg_TUID i, void **o) {
  (void)t; (void)i; *o = 0;
  if (same(c, Steinberg_Vst_IMessage_iid)) { Msg *m = grab(sizeof *m); m->v = &msv; m->refs = 1; m->at.v = &alv; m->at.m = m; *o = m; return OK; }
  if (same(c, Steinberg_Vst_IAttributeList_iid)) { Attrs *l = grab(sizeof *l); l->v = &alv; l->refs = 1; *o = l; return OK; }
  return Steinberg_kResultFalse;
}
const Steinberg_Vst_IHostApplicationVtbl hostv = {ho_qi, ho_add, ho_rel, ho_name, ho_make};

/* Parameter changes, one point each */
PLAIN(pq) QI(pq, Steinberg_Vst_IParamValueQueue_iid, Steinberg_Vst_IParamValueQueue_iid)
static u32 CB pq_id(void *t) { return ((Queue *)t)->id; }
static i32 CB pq_n(void *t) { (void)t; return 1; }
static R CB pq_get(void *t, i32 i, i32 *at, double *v) { if (i) return Steinberg_kInvalidArgument; *at = 0; *v = ((Queue *)t)->x; return OK; }
static R CB pq_put(void *t, i32 at, double v, i32 *i) { (void)at; ((Queue *)t)->x = v; if (i) *i = 0; return OK; }
static const Steinberg_Vst_IParamValueQueueVtbl pqv = {pq_qi, pq_add, pq_rel, pq_id, pq_n, pq_get, pq_put};
PLAIN(pc) QI(pc, Steinberg_Vst_IParameterChanges_iid, Steinberg_Vst_IParameterChanges_iid)
static i32 CB pc_n(void *t) { return ((Changes *)t)->n; }
static struct Steinberg_Vst_IParamValueQueue *CB pc_get(void *t, i32 i) { Changes *c = t; return i >= 0 && i < c->n ? (void *)&c->q[i] : 0; }
static struct Steinberg_Vst_IParamValueQueue *CB pc_put(void *t, const u32 *id, i32 *at) {
  Changes *c = t; int i; for (i = 0; i < c->n; i++) if (c->q[i].id == *id) break;
  if (i == c->n) { if (c->n == 128) { if (!c->out) return 0; i = 127; } else c->n++; }
  c->q[i].v = &pqv; c->q[i].id = *id; if (at) *at = i; return (void *)&c->q[i];
}
static const Steinberg_Vst_IParameterChangesVtbl pcv = {pc_qi, pc_add, pc_rel, pc_n, pc_get, pc_put};
/* Notes: there never are any */
static struct { const Steinberg_Vst_IEventListVtbl *v; } events;
PLAIN(ev) QI(ev, Steinberg_Vst_IEventList_iid, Steinberg_Vst_IEventList_iid)
static i32 CB ev_n(void *t) { (void)t; return 0; } static R CB ev_get(void *t, i32 i, struct Steinberg_Vst_Event *e) { (void)t; (void)i; (void)e; return Steinberg_kResultFalse; } static R CB ev_put(void *t, struct Steinberg_Vst_Event *e) { (void)t; (void)e; return OK; }
static const Steinberg_Vst_IEventListVtbl evv = {ev_qi, ev_add, ev_rel, ev_n, ev_get, ev_put};
/* Edits made in the plugin's window */
static R CB ch_qi(void *t, const Steinberg_TUID i, void **o) { Inst *p = ((Handler *)t)->o; if (same(i, Steinberg_FUnknown_iid) || same(i, Steinberg_Vst_IComponentHandler_iid)) { *o = &p->handler; return OK; } if (same(i, Steinberg_Vst_IComponentHandler2_iid)) { *o = &p->handler2; return OK; } *o = 0; return Steinberg_kNoInterface; }
PLAIN(ch)
static R CB ch_ok(void *t, u32 id) { (void)t; (void)id; return OK; }
static R CB ch_edit(void *t, u32 id, double v) { struct Steinberg_Vst_IParamValueQueue *q = pc_put(&((Handler *)t)->o->in, &id, 0); if (q) ((Queue *)q)->x = v < 0 ? 0 : v > 1 ? 1 : v; return OK; }
static R CB ch_restart(void *t, i32 f) { (void)t; (void)f; return OK; }
static const Steinberg_Vst_IComponentHandlerVtbl chv = {ch_qi, ch_add, ch_rel, ch_ok, ch_edit, ch_ok, ch_restart};
static R CB c2_dirty(void *t, Steinberg_TBool b) { (void)t; (void)b; return OK; } static R CB c2_open(void *t, const char *n) { (void)t; (void)n; return Steinberg_kResultFalse; } static R CB c2_g(void *t) { (void)t; return OK; }
static const Steinberg_Vst_IComponentHandler2Vtbl c2v = {ch_qi, ch_add, ch_rel, c2_dirty, c2_open, c2_g, c2_g};
PLAIN(fr) QI(fr, Steinberg_IPlugFrame_iid, Steinberg_IPlugFrame_iid)
static void resized(Inst *p, int w, int h) { p->rect.right = (int16_t)w; p->rect.bottom = (int16_t)h; p->host(&p->fx, 15, w, h, 0, 0); }
static R CB fr_size(void *t, struct Steinberg_IPlugView *v, struct Steinberg_ViewRect *r) { resized(((Frame *)t)->o, r->right - r->left, r->bottom - r->top); v->lpVtbl->onSize(v, r); return OK; }
static const Steinberg_IPlugFrameVtbl frv = {fr_qi, fr_add, fr_rel, fr_size};

/* ---- What a CLAP plugin may ask of its host ---- */
#define CI(h) ((Inst *)(h)->host_data)
static bool in_audio(void) { return TlsGetValue(intls) != 0; }
static bool tc_main(const clap_host_t *h) { (void)h; return !in_audio(); } static bool tc_audio(const clap_host_t *h) { (void)h; return in_audio(); }
static const clap_host_thread_check_t ctc = {tc_main, tc_audio};
static void cr_rescan(const clap_host_t *h, uint32_t f) { (void)h; (void)f; } static void cr_clear(const clap_host_t *h, clap_id i, uint32_t f) { (void)h; (void)i; (void)f; } static void cr_flush(const clap_host_t *h) { InterlockedExchange(&CI(h)->flush, 1); }
static const clap_host_params_t cpr = {cr_rescan, cr_clear, cr_flush};
static void cn(const clap_host_t *h) { (void)h; }
static const clap_host_state_t cstv = {cn}; static const clap_host_latency_t clat = {cn};
static void clogit(const clap_host_t *h, int32_t s, const char *m) { (void)h; (void)s; (void)m; } static const clap_host_log_t clg = {clogit};
static bool cg_size(const clap_host_t *h, uint32_t w, uint32_t he) { resized(CI(h), (int)w, (int)he); return true; } static bool cg_no(const clap_host_t *h) { (void)h; return false; } static void cg_closed(const clap_host_t *h, bool d) { (void)h; (void)d; }
static const clap_host_gui_t cgi = {cn, cg_size, cg_no, cg_no, cg_closed};
static bool cp_flag(const clap_host_t *h, uint32_t f) { (void)h; (void)f; return false; } static const clap_host_audio_ports_t cap = {cp_flag, cr_rescan};
static bool tm_add(const clap_host_t *h, uint32_t ms, clap_id *id) { Inst *p = CI(h); for (int i = 0; i < 8; i++) if (!p->timer[i].ms) { p->timer[i].ms = ms < 10 ? 10 : ms; p->timer[i].next = 0; *id = p->timer[i].id = ++p->nextid; return true; } return false; }
static bool tm_del(const clap_host_t *h, clap_id id) { Inst *p = CI(h); for (int i = 0; i < 8; i++) if (p->timer[i].ms && p->timer[i].id == id) { p->timer[i].ms = 0; return true; } return false; }
static const clap_host_timer_support_t ctm = {tm_add, tm_del};
static const void *cext(const clap_host_t *h, const char *id) {
  (void)h; static const struct { const char *n; const void *p; } L[] = {{"clap.thread-check", &ctc}, {"clap.params", &cpr}, {"clap.state", &cstv}, {"clap.latency", &clat}, {"clap.log", &clg}, {"clap.gui", &cgi}, {"clap.audio-ports", &cap}, {"clap.timer-support", &ctm}};
  for (unsigned i = 0; i < sizeof L / sizeof *L; i++) if (!strcmp(L[i].n, id)) return L[i].p; return 0;
}
static void crequest(const clap_host_t *h) { InterlockedExchange(&CI(h)->callback, 1); }
static uint32_t ce_n(const clap_input_events_t *l) { (void)l; return 0; } static const clap_event_header_t *ce_get(const clap_input_events_t *l, uint32_t i) { (void)l; (void)i; return 0; } static bool ce_put(const clap_output_events_t *l, const clap_event_header_t *e) { (void)l; (void)e; return true; }
static const clap_input_events_t noin = {0, ce_n, ce_get};
static uint32_t se_n(const clap_input_events_t *l) { return ((Inst *)l->ctx)->nset; }
static const clap_event_header_t *se_get(const clap_input_events_t *l, uint32_t i) {
  Inst *p = l->ctx; clap_event_param_value_t *e = &p->evt; memset(e, 0, sizeof *e); e->header.size = sizeof *e; e->header.type = CLAP_EVENT_PARAM_VALUE; e->note_id = -1; e->port_index = e->channel = e->key = -1;
  e->param_id = p->set[i].id; e->cookie = p->set[i].cookie; e->value = p->set[i].v; return &e->header;
} static const clap_output_events_t noout = {0, ce_put};
static int64_t cs_read(const clap_istream_t *s, void *b, uint64_t n) { i32 got; st_read(s->ctx, b, n > 1 << 30 ? 1 << 30 : (i32)n, &got); return got; }
static int64_t cs_write(const clap_ostream_t *s, const void *b, uint64_t n) { i32 did; return st_write(s->ctx, (void *)b, n > 1 << 30 ? 1 << 30 : (i32)n, &did) == OK ? did : -1; }

/* ---- Creating ---- */
static void hex(const uint8_t *b, char *o) { for (int i = 0; i < 16; i++) sprintf(o + i * 2, "%02X", b[i]); }
typedef void (*Each)(void *, const char *id, const char *name, int effect);
static void classes(Module *m, Each f, void *x) {
  if (m->kind == 1) {
    Steinberg_IPluginFactory2 *f2 = 0; m->fac->lpVtbl->queryInterface(m->fac, Steinberg_IPluginFactory2_iid, (void **)&f2);
    for (int i = 0, n = m->fac->lpVtbl->countClasses(m->fac); i < n && i < 2000; i++) {
      struct Steinberg_PClassInfo2 c = {0}; struct Steinberg_PClassInfo c1 = {0}; char id[33];
      if (!f2 || f2->lpVtbl->getClassInfo2(f2, i, &c) != OK) { if (m->fac->lpVtbl->getClassInfo(m->fac, i, &c1) != OK) continue; memcpy(c.cid, c1.cid, 16); memcpy(c.category, c1.category, 32); memcpy(c.name, c1.name, 64); }
      if (strncmp(c.category, "Audio Module Class", 18)) continue; hex((uint8_t *)c.cid, id); c.name[63] = c.subCategories[127] = 0; f(x, id, c.name, !strstr(c.subCategories, "Instrument"));
    }
    if (f2) f2->lpVtbl->release(f2);
  } else for (uint32_t i = 0, n = m->cfac->get_plugin_count(m->cfac); i < n && i < 2000; i++) {
    const clap_plugin_descriptor_t *d = m->cfac->get_plugin_descriptor(m->cfac, i); if (!d || !d->id) continue; int fx = 1;
    for (const char *const *s = d->features; s && *s; s++) { if (!strcmp(*s, "instrument") || !strcmp(*s, "note-effect") || !strcmp(*s, "note-detector")) fx = 0; if (!strcmp(*s, "audio-effect")) { fx = 1; break; } }
    f(x, d->id, d->name ? d->name : d->id, fx);
  }
}
typedef struct { const char *want; char id[256], name[128]; int found; } Find;
static void findone(void *x, const char *id, const char *name, int fx) { Find *f = x; if (f->found || (f->want && *f->want ? strcmp(f->want, id) : !fx)) return; f->found = 1; snprintf(f->id, 256, "%s", id); snprintf(f->name, 128, "%s", name); }

static void create3(Inst *p, Module *m, Find *f) {
  uint8_t cid[16]; for (int i = 0; i < 16; i++) { unsigned v = 0; sscanf(f->id + i * 2, "%2x", &v); cid[i] = (uint8_t)v; }
  if (m->fac->lpVtbl->createInstance(m->fac, (char *)cid, (char *)Steinberg_Vst_IComponent_iid, (void **)&p->comp) != OK || !p->comp) { p->comp = 0; p->error = E_START; return; }
  struct Steinberg_FUnknown *ctx = (void *)&hostapp;
  if (p->comp->lpVtbl->initialize(p->comp, ctx) != OK) { p->error = E_START; return; }
  if (p->comp->lpVtbl->queryInterface(p->comp, Steinberg_Vst_IAudioProcessor_iid, (void **)&p->proc) != OK || !p->proc) { p->proc = 0; p->error = E_KIND; return; }
  Blob none = {0};
  if (p->want[0].n) { Stream *s = stream(p->want[0]); p->comp->lpVtbl->setState(p->comp, IS(s)); st_rel(s); }
  if (p->direct) { /* the controls are only needed to show and edit them */
    if (p->comp->lpVtbl->queryInterface(p->comp, Steinberg_Vst_IEditController_iid, (void **)&p->ctl) != OK || !p->ctl) {
      Steinberg_TUID c; p->ctl = 0;
      if (p->comp->lpVtbl->getControllerClassId(p->comp, c) == OK && m->fac->lpVtbl->createInstance(m->fac, (char *)c, (char *)Steinberg_Vst_IEditController_iid, (void **)&p->ctl) == OK && p->ctl) { p->own = 1; p->ctl->lpVtbl->initialize(p->ctl, ctx); } else p->ctl = 0;
    }
    if (p->ctl) {
      p->ctl->lpVtbl->setComponentHandler(p->ctl, (void *)&p->handler);
      if (p->own && p->comp->lpVtbl->queryInterface(p->comp, Steinberg_Vst_IConnectionPoint_iid, (void **)&p->ca) == OK && p->ca && p->ctl->lpVtbl->queryInterface(p->ctl, Steinberg_Vst_IConnectionPoint_iid, (void **)&p->cb) == OK && p->cb) { p->ca->lpVtbl->connect(p->ca, p->cb); p->cb->lpVtbl->connect(p->cb, p->ca); }
      Stream *s = stream(none); if (p->comp->lpVtbl->getState(p->comp, IS(s)) == OK) { s->at = 0; p->ctl->lpVtbl->setComponentState(p->ctl, IS(s)); } st_rel(s);
      if (p->want[1].n) { s = stream(p->want[1]); p->ctl->lpVtbl->setState(p->ctl, IS(s)); st_rel(s); }
      if ((p->view = p->ctl->lpVtbl->createView(p->ctl, "editor"))) { if (p->view->lpVtbl->isPlatformTypeSupported(p->view, "HWND") == OK) p->fx.flags |= 1; else { p->view->lpVtbl->release(p->view); p->view = 0; } }
    }
  }
  /* Stereo if it can, mono if not. Side chains keep what they have and stay silent. */
  p->nin = p->comp->lpVtbl->getBusCount(p->comp, 0, 0); p->nout = p->comp->lpVtbl->getBusCount(p->comp, 0, 1);
  if (p->nin < 1 || p->nout < 1 || p->nin > MAXBUS || p->nout > MAXBUS) { p->error = E_LAYOUT; return; }
  Steinberg_Vst_SpeakerArrangement a[MAXBUS] = {0}, b[MAXBUS] = {0};
  for (int i = 0; i < p->nin; i++) p->proc->lpVtbl->getBusArrangement(p->proc, 0, i, &a[i]); for (int i = 0; i < p->nout; i++) p->proc->lpVtbl->getBusArrangement(p->proc, 1, i, &b[i]);
  a[0] = b[0] = Steinberg_Vst_SpeakerArr_kStereo; if (p->proc->lpVtbl->setBusArrangements(p->proc, a, p->nin, b, p->nout) != OK) { a[0] = b[0] = Steinberg_Vst_SpeakerArr_kMono; p->proc->lpVtbl->setBusArrangements(p->proc, a, p->nin, b, p->nout); }
  for (int d = 0; d < 2; d++) for (int i = 0, n = d ? p->nout : p->nin; i < n; i++) { struct Steinberg_Vst_BusInfo q = {0}; p->comp->lpVtbl->getBusInfo(p->comp, 0, d, i, &q); int c = q.channelCount; if (c < 0 || c > MAXCH) { p->error = E_LAYOUT; return; } (d ? p->chout : p->chin)[i] = c; }
  if (!p->chin[0] || !p->chout[0] || p->proc->lpVtbl->canProcessSampleSize(p->proc, 0) != OK) p->error = E_LAYOUT;
}
static void createc(Inst *p, Module *m, Find *f) {
  clap_version_t v = CLAP_VERSION_INIT; p->chost = (clap_host_t){v, p, "Passband", "M4TDOA", "https://github.com/M4TDOA/Passband", "3.1.0", cext, crequest, crequest, crequest};
  p->cp = m->cfac->create_plugin(m->cfac, &p->chost, f->id); if (!p->cp) { p->error = E_START; return; }
  if (!p->cp->init(p->cp)) { p->cp->destroy(p->cp); p->cp = 0; p->error = E_START; return; }
  p->cst = p->cp->get_extension(p->cp, "clap.state"); p->cpar = p->cp->get_extension(p->cp, "clap.params"); p->cgui = p->cp->get_extension(p->cp, "clap.gui"); p->ctim = p->cp->get_extension(p->cp, "clap.timer-support");
  const clap_plugin_audio_ports_t *ap = p->cp->get_extension(p->cp, "clap.audio-ports"); if (!ap) { p->error = E_LAYOUT; return; }
  for (int d = 0; d < 2; d++) { int n = (int)ap->count(p->cp, !d); if (n < 1 || n > MAXBUS) { p->error = E_LAYOUT; return; } if (d) p->nout = n; else p->nin = n;
    for (int i = 0; i < n; i++) { clap_audio_port_info_t q = {0}; if (!ap->get(p->cp, i, !d, &q) || q.channel_count > MAXCH) { p->error = E_LAYOUT; return; } (d ? p->chout : p->chin)[i] = q.channel_count; if (q.flags & 1) *(d ? &p->mo : &p->mi) = i; } }
  if (!p->chin[p->mi] || !p->chout[p->mo]) { p->error = E_LAYOUT; return; }
  if (p->want[0].n && p->cst) { Stream *s = stream(p->want[0]); clap_istream_t is = {s, cs_read}; p->cst->load(p->cp, &is); st_rel(s); }
  if (p->direct && p->cgui && p->cgui->is_api_supported(p->cp, "win32", false)) p->fx.flags |= 1;
}
static void create(void *x) {
  Inst *p = x; Module *m = module(p->path, p->kind); if (m->error) { p->error = m->error; return; }
  Find f = {.want = p->id}; classes(m, findone, &f); if (!f.found) { p->error = p->id && *p->id ? E_GONE : E_KIND; return; }
  free(p->id); p->id = _strdup(f.id); snprintf(p->name, sizeof p->name, "%s", f.name);
  if (p->kind == 1) create3(p, m, &f); else createc(p, m, &f);
}

/* ---- Running ---- */
static void activate(void *x) {
  Inst *p = x; if (p->on || p->error) return; int n = 0; if (p->max < 64) p->max = 64;
  for (int i = 0; i < p->nin; i++) n += p->chin[i]; for (int i = 0; i < p->nout; i++) n += p->chout[i];
  size_t stride = ((size_t)p->max + 15) & ~(size_t)15; free(p->mem); p->mem = grab((stride * n + 16) * sizeof(float)); float *at = (float *)(((uintptr_t)p->mem + 31) & ~(uintptr_t)31);
  for (int i = 0; i < p->nin; i++) for (int c = 0; c < p->chin[i]; c++, at += stride) p->bin[i][c] = at; for (int i = 0; i < p->nout; i++) for (int c = 0; c < p->chout[i]; c++, at += stride) p->bout[i][c] = at;
  if (p->kind == 1) {
    struct Steinberg_Vst_ProcessSetup s = {0, 0, p->max, p->rate}; if (p->proc->lpVtbl->setupProcessing(p->proc, &s) != OK) { p->error = E_START; return; }
    for (int i = 0; i < p->nin; i++) p->comp->lpVtbl->activateBus(p->comp, 0, 0, i, i == 0); for (int i = 0; i < p->nout; i++) p->comp->lpVtbl->activateBus(p->comp, 0, 1, i, i == 0);
    R r = p->comp->lpVtbl->setActive(p->comp, 1); if (r != OK && r != Steinberg_kNotImplemented) { p->error = E_START; return; }
    p->latency = (int)p->proc->lpVtbl->getLatencySamples(p->proc); p->proc->lpVtbl->setProcessing(p->proc, 1);
    p->time.sampleRate = p->rate; p->time.tempo = 120; p->time.timeSigNumerator = p->time.timeSigDenominator = 4; p->time.state = 1 << 10 | 1 << 13; /* tempo and signature are valid, nothing plays */
  } else {
    if (!p->cp->activate(p->cp, p->rate, 1, p->max)) { p->error = E_START; return; } p->started = 0;
    const clap_plugin_latency_t *l = p->cp->get_extension(p->cp, "clap.latency"); if (l) p->latency = (int)l->get(p->cp);
  }
  p->on = 1; p->fx.initialDelay = p->latency;
}
static void deactivate(void *x) {
  Inst *p = x; if (!p->on) return; p->on = 0;
  if (p->kind == 1) { p->proc->lpVtbl->setProcessing(p->proc, 0); p->comp->lpVtbl->setActive(p->comp, 0); }
  else { if (p->started) { TlsSetValue(intls, (void *)1); p->cp->stop_processing(p->cp); TlsSetValue(intls, 0); p->started = 0; } p->cp->deactivate(p->cp); }
}
/* One block through the plugin's own buffers. Returns 0 if there is nothing usable. */
static int block(Inst *p, int n) {
  int ok = 1;
  if (p->kind == 1) {
    struct Steinberg_Vst_AudioBusBuffers a[MAXBUS] = {0}, b[MAXBUS] = {0};
    for (int i = 0; i < p->nin; i++) { a[i].numChannels = p->chin[i]; a[i].Steinberg_Vst_AudioBusBuffers_channelBuffers32 = p->bin[i]; a[i].silenceFlags = i ? ~0ull : 0; }
    for (int i = 0; i < p->nout; i++) { b[i].numChannels = p->chout[i]; b[i].Steinberg_Vst_AudioBusBuffers_channelBuffers32 = p->bout[i]; }
    p->out.n = 0; struct Steinberg_Vst_ProcessData d = {0, 0, n, p->nin, p->nout, a, b, (void *)&p->in, (void *)&p->out, (void *)&events, (void *)&events, &p->time};
    ok = p->proc->lpVtbl->process(p->proc, &d) == OK; p->in.n = 0; p->time.projectTimeSamples += n; p->time.continousTimeSamples += n;
  } else {
    if (!p->started) { if (!p->cp->start_processing(p->cp)) return 0; p->started = 1; }
    clap_audio_buffer_t a[MAXBUS] = {0}, b[MAXBUS] = {0};
    for (int i = 0; i < p->nin; i++) { a[i].data32 = p->bin[i]; a[i].channel_count = p->chin[i]; a[i].constant_mask = i != p->mi ? ~0ull : 0; } for (int i = 0; i < p->nout; i++) { b[i].data32 = p->bout[i]; b[i].channel_count = p->chout[i]; }
    clap_process_t d = {p->steady, n, 0, a, b, p->nin, p->nout, &noin, &noout}; ok = p->cp->process(p->cp, &d) != CLAP_PROCESS_ERROR; p->steady += n;
  }
  return ok;
}
static void clear_side(Inst *p) { for (int i = 0; i < p->nin; i++) if (i != p->mi) for (int c = 0; c < p->chin[i]; c++) memset(p->bin[i][c], 0, p->max * sizeof(float)); }
typedef struct { Inst *p; float **in, **out; int n; } RunArg;
static void dry(float **in, float **out, int n) { for (int c = 0; c < 2; c++) if (out[c] != in[c]) memmove(out[c], in[c], n * sizeof(float)); }
static void runit(void *x) {
  RunArg *r = x; Inst *p = r->p; int ci = p->chin[p->mi], co = p->chout[p->mo]; float **a = p->bin[p->mi], **b = p->bout[p->mo];
  for (int at = 0; at < r->n;) {
    int n = r->n - at < p->max ? r->n - at : p->max; const float *l = r->in[0] + at, *q = p->split ? r->in[1] + at : l;
    if (ci == 1) for (int i = 0; i < n; i++) a[0][i] = 0.5f * (l[i] + q[i]); else { memcpy(a[0], l, n * 4); memcpy(a[1], q, n * 4); for (int c = 2; c < ci; c++) memset(a[c], 0, n * 4); }
    for (int c = 0; c < co; c++) memset(b[c], 0, n * 4);
    float *o[2] = {r->out[0] + at, r->out[1] + at};
    if (!block(p, n)) { float *i2[2] = {r->in[0] + at, r->in[1] + at}; dry(i2, o, n); at += n; continue; }
    for (int i = 0; i < n; i++) {
      float u = b[0][i], v = co > 1 ? b[1][i] : u; if (!p->split) u = v = 0.5f * (u + v);
      if (!(fabsf(u) < 16)) u = 0; if (!(fabsf(v) < 16)) v = 0; o[0][i] = u; o[1][i] = v; /* never let broken numbers or a runaway through */
    }
    at += n;
  }
}
static void process(AEffect *e, float **in, float **out, int32_t n) {
  Inst *p = e->object; if (n <= 0) return; if (!p->live || p->dead) { dry(in, out, n); return; }
  unsigned cs = _mm_getcsr(); _mm_setcsr(cs | 0x8040); TlsSetValue(intls, (void *)1); RunArg a = {p, in, out, n};
  if (guarded(runit, &a)) { InterlockedExchange(&p->dead, 1); p->error = E_CRASH; dry(in, out, n); }
  TlsSetValue(intls, 0); _mm_setcsr(cs);
}
static void nop(AEffect *e, float **in, float **out, int32_t n) { (void)e; (void)in; (void)out; (void)n; }

static void destroy(void *x) {
  Inst *p = x; deactivate(p);
  if (p->view) { p->view->lpVtbl->setFrame(p->view, 0); p->view->lpVtbl->release(p->view); p->view = 0; }
  if (p->ca && p->cb) { p->ca->lpVtbl->disconnect(p->ca, p->cb); p->cb->lpVtbl->disconnect(p->cb, p->ca); } if (p->ca) p->ca->lpVtbl->release(p->ca); if (p->cb) p->cb->lpVtbl->release(p->cb);
  if (p->ctl) { p->ctl->lpVtbl->setComponentHandler(p->ctl, 0); if (p->own) p->ctl->lpVtbl->terminate(p->ctl); p->ctl->lpVtbl->release(p->ctl); }
  if (p->proc) p->proc->lpVtbl->release(p->proc); if (p->comp) { p->comp->lpVtbl->terminate(p->comp); p->comp->lpVtbl->release(p->comp); }
  if (p->cp) p->cp->destroy(p->cp);
}
static void unref(Inst *p) { if (InterlockedDecrement(&p->refs)) return; free(p->mem); free(p->path); free(p->id); free(p->want[0].p); free(p->want[1].p); free(p->chunk.p); free(p->par); free(p); }

/* Small jobs plugins leave for the main thread */
static void idle(void *x) {
  Inst *p = x; if (!p->cp) return;
  if (InterlockedExchange(&p->callback, 0)) p->cp->on_main_thread(p->cp);
  ULONGLONG now = GetTickCount64(); for (int i = 0; i < 8; i++) if (p->timer[i].ms && p->ctim && now >= p->timer[i].next) { p->timer[i].next = now + p->timer[i].ms; p->ctim->on_timer(p->cp, p->timer[i].id); }
}

/* ---- Our own main thread, used inside Windows audio ---- */
typedef struct Job { struct Job *next; void (*f)(void *); Inst *p; HANDLE done; volatile LONG refs; int crashed; } Job;
static Job *first, **last = &first; static HANDLE wake; static Inst *all[64];
static void dropjob(Job *j) { if (!InterlockedDecrement(&j->refs)) { CloseHandle(j->done); free(j); } }
static void start(void *x) { Inst *p = x; if (!p->comp && !p->cp) create(p); if (!p->error) { activate(p); if (p->on) clear_side(p); } }
static DWORD WINAPI worker(void *x) {
  (void)x; CoInitializeEx(0, COINIT_APARTMENTTHREADED); SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
  for (;;) {
    MsgWaitForMultipleObjects(1, &wake, FALSE, 15, QS_ALLINPUT);
    for (;;) {
      EnterCriticalSection(&lock); Job *j = first; if (j && !(first = j->next)) last = &first; LeaveCriticalSection(&lock); if (!j) break;
      Inst *p = j->p;
      if (!p->dead || j->f == destroy) { if (p->dead) { /* it crashed: leave its remains alone */ } else if (guarded(j->f, p)) { InterlockedExchange(&p->dead, 1); p->error = E_CRASH; } else if (j->f == start && p->on && !p->error) InterlockedExchange(&p->live, 1); }
      for (int i = 0; i < 64; i++) { if (j->f == start && !all[i]) { all[i] = p; break; } if (j->f == destroy && all[i] == p) all[i] = 0; }
      SetEvent(j->done); int gone = j->f == destroy && !p->dead; dropjob(j); if (gone) unref(p); /* a crashed plugin may still point to its instance */
    }
    MSG m; for (int k = 0; k < 200 && PeekMessageW(&m, 0, 0, 0, PM_REMOVE); k++) { TranslateMessage(&m); DispatchMessageW(&m); }
    for (int i = 0; i < 64; i++) if (all[i] && all[i]->live && !all[i]->dead && guarded(idle, all[i])) InterlockedExchange(&all[i]->dead, 1);
  }
  return 0;
}
/* Runs f on that thread. Returns 0 if it takes too long: it then finishes later, and sound is not held up. */
static int ask(Inst *p, void (*f)(void *), DWORD ms) {
  EnterCriticalSection(&lock); if (!wake) { wake = CreateEventW(0, 0, 0, 0); HMODULE me; GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_PIN | GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS, (LPCWSTR)(void *)ask, &me); HANDLE t = CreateThread(0, 1 << 20, worker, 0, 0, 0); if (t) CloseHandle(t); }
  Job *j = grab(sizeof *j); j->f = f; j->p = p; j->refs = 2; j->done = CreateEventW(0, 1, 0, 0); *last = j; last = &j->next; LeaveCriticalSection(&lock); SetEvent(wake);
  int ok = WaitForSingleObject(j->done, ms) == WAIT_OBJECT_0; dropjob(j); return ok;
}

/* ---- Settings ---- */
static uint8_t *piece(uint8_t *d, uint32_t n) { memcpy(d, &n, 4); return d + 4; }
static int getchunk(Inst *p, void **out) {
  Stream *a = stream((Blob){0}), *b = stream((Blob){0});
  if (p->error) { a->b.n = 0; if (p->want[0].n) { grow(a, p->want[0].n); memcpy(a->b.p, p->want[0].p, a->b.n = p->want[0].n); } if (p->want[1].n) { grow(b, p->want[1].n); memcpy(b->b.p, p->want[1].p, b->b.n = p->want[1].n); } }
  else if (p->kind == 1) { p->comp->lpVtbl->getState(p->comp, IS(a)); if (p->ctl) p->ctl->lpVtbl->getState(p->ctl, IS(b)); }
  else if (p->cst) { clap_ostream_t os = {a, cs_write}; if (!p->cst->save(p->cp, &os)) a->b.n = 0; }
  char *path = utf8(p->path); uint32_t lp = (uint32_t)strlen(path), li = (uint32_t)strlen(p->id ? p->id : ""), n = 5 + 16 + lp + li + a->b.n + b->b.n;
  free(p->chunk.p); uint8_t *d = p->chunk.p = grab(n); p->chunk.n = n; memcpy(d, "PBX1", 4); d[4] = (uint8_t)p->kind; d += 5;
  d = piece(d, lp); memcpy(d, path, lp); d += lp; d = piece(d, li); if (li) memcpy(d, p->id, li); d += li; d = piece(d, a->b.n); if (a->b.n) memcpy(d, a->b.p, a->b.n); d += a->b.n; d = piece(d, b->b.n); if (b->b.n) memcpy(d, b->b.p, b->b.n);
  free(path); st_rel(a); st_rel(b); *out = p->chunk.p; return (int)n;
}
static void params(Inst *p);
static int setchunk(Inst *p, const uint8_t *d, size_t n) {
  if (p->path || n < 21 || memcmp(d, "PBX1", 4) || d[4] < 1 || d[4] > 2) return 0; Blob b[4]; size_t at = 5;
  for (int i = 0; i < 4; i++) { uint32_t k; if (at + 4 > n) return 0; memcpy(&k, d + at, 4); at += 4; if (k > n - at) return 0; b[i].n = k; b[i].p = (uint8_t *)d + at; at += k; }
  char *s = grab(b[0].n + 1); memcpy(s, b[0].p, b[0].n); p->path = wide(s); free(s); p->id = grab(b[1].n + 1); memcpy(p->id, b[1].p, b[1].n); p->kind = d[4];
  for (int i = 0; i < 2; i++) if (b[2 + i].n) { p->want[i].p = grab(b[2 + i].n); memcpy(p->want[i].p, b[2 + i].p, p->want[i].n = b[2 + i].n); }
  if (kindof(p->path) != p->kind) p->error = E_KIND; if (p->direct && !p->error) { create(p); params(p); } return 1;
}

/* Editing happens without sound, but many plugins only take in changes while they process. So give them short silence. */
static void settle(Inst *p, int always) {
  if (p->error) return; if (p->cp) idle(p);
  int changed = p->kind == 1 ? p->in.n > 0 : InterlockedExchange(&p->flush, 0) || p->nset || always;
  if (!changed) return;
  if (p->kind == 2 && p->cpar) { clap_input_events_t in = {p, se_n, se_get}; p->cpar->flush(p->cp, &in, &noout); p->nset = 0; return; }
  if (p->kind == 1) { if (!p->on) { activate(p); if (p->on) clear_side(p); } if (p->on) { for (int c = 0; c < p->chin[p->mi]; c++) memset(p->bin[p->mi][c], 0, p->max * 4); TlsSetValue(intls, (void *)1); block(p, 64); TlsSetValue(intls, 0); } }
}
static void sizeup(Inst *p) {
  if (p->kind == 1 && p->view) { struct Steinberg_ViewRect r = {0}; if (p->view->lpVtbl->getSize(p->view, &r) == OK && r.right > r.left) { p->rect.right = (int16_t)(r.right - r.left); p->rect.bottom = (int16_t)(r.bottom - r.top); } }
  else if (p->kind == 2 && p->shown) { uint32_t w = 0, h = 0; if (p->cgui->get_size(p->cp, &w, &h) && w && h) { p->rect.right = (int16_t)w; p->rect.bottom = (int16_t)h; } }
}
static int editopen(Inst *p, HWND w) {
  if (p->error || !(p->fx.flags & 1)) return 0;
  if (p->kind == 1) { p->view->lpVtbl->setFrame(p->view, (void *)&p->frame); return p->view->lpVtbl->attached(p->view, w, "HWND") == OK; }
  if (!p->cgui->create(p->cp, "win32", false)) return 0; p->shown = 1; sizeup(p); clap_window_t cw = {.api = "win32", .win32 = w}; int ok = p->cgui->set_parent(p->cp, &cw); p->cgui->show(p->cp); return ok;
}
static void editclose(Inst *p) { if (p->kind == 1 && p->view) p->view->lpVtbl->removed(p->view); if (p->kind == 2 && p->shown) { p->cgui->destroy(p->cp); p->shown = 0; } }

static void params(Inst *p) {
  if (p->error) return; int n = p->kind == 1 ? (p->ctl ? p->ctl->lpVtbl->getParameterCount(p->ctl) : 0) : p->cpar ? (int)p->cpar->count(p->cp) : 0; if (n > 400) n = 400; if (n < 1) return; p->par = grab(n * sizeof *p->par);
  for (int i = 0; i < n; i++) {
    struct Par *q = &p->par[p->npar];
    if (p->kind == 1) { struct Steinberg_Vst_ParameterInfo f = {0}; if (p->ctl->lpVtbl->getParameterInfo(p->ctl, i, &f) != OK || f.flags & (1 << 1 | 1 << 4 | 1 << 15 | 1 << 16)) continue; q->id = f.id; q->hi = 1; WideCharToMultiByte(CP_UTF8, 0, (wchar_t *)f.title, -1, q->name, 63, 0, 0); } /* not the read-only, hidden, program and bypass ones */
    else { clap_param_info_t f = {0}; if (!p->cpar->get_info(p->cp, i, &f) || f.flags & (CLAP_PARAM_IS_HIDDEN | CLAP_PARAM_IS_READONLY | CLAP_PARAM_IS_BYPASS) || !(f.max_value > f.min_value)) continue; q->id = f.id; q->cookie = f.cookie; q->lo = f.min_value; q->hi = f.max_value; snprintf(q->name, 64, "%s", f.name); }
    p->npar++;
  }
  p->fx.numParams = p->npar;
}
static double pval(Inst *p, int i) { struct Par *q = &p->par[i]; if (p->kind == 1) return p->ctl->lpVtbl->getParamNormalized(p->ctl, q->id); double v = q->lo; for (int k = 0; k < p->nset; k++) if (p->set[k].id == q->id) return p->set[k].v; p->cpar->get_value(p->cp, q->id, &v); return v; }
static void setp(AEffect *e, int32_t i, float v) {
  Inst *p = e->object; if (i < 0 || i >= p->npar || p->error) return; struct Par *q = &p->par[i]; double x = v < 0 ? 0 : v > 1 ? 1 : v;
  if (p->kind == 1) { p->ctl->lpVtbl->setParamNormalized(p->ctl, q->id, x); ch_edit(&p->handler, q->id, x); return; }
  int k; for (k = 0; k < p->nset; k++) if (p->set[k].id == q->id) break; if (k == 32) return; if (k == p->nset) p->nset++; p->set[k].id = q->id; p->set[k].cookie = q->cookie; p->set[k].v = q->lo + x * (q->hi - q->lo);
}
static float getp(AEffect *e, int32_t i) { Inst *p = e->object; if (i < 0 || i >= p->npar || p->error) return 0; struct Par *q = &p->par[i]; return (float)((pval(p, i) - q->lo) / (q->hi - q->lo)); }
static void ptext(Inst *p, int i, char *o) { *o = 0; if (i < 0 || i >= p->npar || p->error) return; struct Par *q = &p->par[i]; if (p->kind == 1) { Steinberg_Vst_String128 w = {0}; p->ctl->lpVtbl->getParamStringByValue(p->ctl, q->id, pval(p, i), w); WideCharToMultiByte(CP_UTF8, 0, (wchar_t *)w, -1, o, 63, 0, 0); o[63] = 0; } else p->cpar->value_to_text(p->cp, q->id, pval(p, i), o, 64); }

static intptr_t disp(AEffect *e, int32_t op, int32_t i, intptr_t v, void *d, float o) {
  Inst *p = e->object;
  switch (op) {
    case 1: /* close */ InterlockedExchange(&p->live, 0); if (p->direct) { if (!p->error || p->comp || p->cp) destroy(p); unref(p); } else if (p->path) { ask(p, destroy, 4000); } else unref(p); return 0;
    case 7: if (d) ptext(p, i, d); return 0; case 8: if (d) strcpy(d, i >= 0 && i < p->npar ? p->par[i].name : ""); return 0;
    case 10: if (o >= 8000 && o <= 768000) p->rate = o; return 0;
    case 11: if (v > 0 && v <= 65536) p->max = (int)v; return 0;
    case 12: /* on, off. EAPO sets everything up before this */
      if (p->direct || !p->path || p->error) return 0;
      if (v && !p->live) { p->split = !p->host(e, 4, 1, 0, 0, 0); if (!ask(p, start, 6000)) p->error = 0; } else if (!v && p->live) { InterlockedExchange(&p->live, 0); ask(p, deactivate, 4000); } return 0;
    case 13: sizeup(p); if (!p->rect.right) { p->rect.right = 640; p->rect.bottom = 420; } *(Rect16 **)d = &p->rect; return 1;
    case 14: return p->direct ? editopen(p, d) : 0; case 15: if (p->direct) editclose(p); return 0;
    case 19: if (p->direct) settle(p, 0); return 0;
    case 23: if (!p->path) return 0; if (p->direct) settle(p, 1); return p->direct ? getchunk(p, d) : 0;
    case 24: return setchunk(p, d, v > 0 ? (size_t)v : 0);
    case 45: case 48: if (d) snprintf(d, 64, "%s", p->name[0] ? p->name : "Passband Bridge"); return 1;
    case 47: if (d) strcpy(d, "M4TDOA"); return 1; case 58: return 2400;
  }
  return 0;
}
EXPORT AEffect *VSTPluginMain(Host host) {
  Inst *p = grab(sizeof *p); if (!p) return 0; AEffect *e = &p->fx; p->host = host; p->refs = 1; p->rate = 48000; p->max = 480; p->split = 1;
  p->direct = host(0, 2, 0, 0, 0, 0) == 0x45415030; /* PassbandVst, which has a window and its own message loop */
  p->handler.v = &chv; p->handler2.v = &c2v; p->frame.v = &frv; p->handler.o = p->handler2.o = p->frame.o = p; p->in.v = p->out.v = &pcv; p->out.out = 1;
  e->magic = 0x56737450; e->dispatcher = disp; e->process = nop; e->setParameter = setp; e->getParameter = getp; e->numPrograms = 1; e->numInputs = e->numOutputs = 2; e->flags = 1 << 4 | 1 << 5; e->object = p; e->uniqueID = 0x50426272; e->version = 1; e->ratio = 1; e->processReplacing = process; return e;
}
/* For PassbandVst: lists what is in a file, and says why something did not work. */
EXPORT int PassbandList(const wchar_t *path, Each f, void *x) { int k = kindof(path); if (!k) return E_KIND; Module *m = module(path, k); if (!m->error) classes(m, f, x); return m->error; }
EXPORT int PassbandError(AEffect *e) { return ((Inst *)e->object)->error; }
EXPORT int PassbandReady(AEffect *e, float rate, int max) { Inst *p = e->object; if (p->direct && !p->error) { p->rate = rate; p->max = max; activate(p); deactivate(p); } return p->latency; }

BOOL WINAPI DllMain(HINSTANCE h, DWORD why, LPVOID r) {
  (void)r; if (why == DLL_PROCESS_ATTACH) { self = h; DisableThreadLibraryCalls(h); InitializeCriticalSection(&lock); intls = TlsAlloc(); hostapp.v = &hostv; events.v = &evv; } return TRUE;
}
