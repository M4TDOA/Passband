/* Small effects for testing the bridge, some of them broken on purpose. Built as VST3 (-DVST3) and as CLAP. Never shipped. */
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
enum { GAIN, MONO, SIDE, CRASHRUN, CRASHSTART, HANG, NANS, LOUD, SYNTH, PLAIN2, KINDS };
static const char *NAMES[KINDS] = {"Test Gain", "Test Mono", "Test Sidechain", "Test Crash Run", "Test Crash Start", "Test Hang", "Test NaN", "Test Loud", "Test Synth", "Test Plain"};
static void startup(int k) { if (k == CRASHSTART) *(volatile int *)0 = 1; if (k == HANG) Sleep(9000); }
static void sound(int k, float g, float **in, float **out, int ci, int co, float *side, int n) {
  static int blocks; if (k == CRASHRUN && ++blocks > 20) *(volatile int *)0 = 1;
  for (int i = 0; i < n; i++) for (int c = 0; c < co; c++) { float x = in[c < ci ? c : 0][i] * g + (side ? side[i] * 100 : 0); out[c][i] = k == NANS ? NAN : k == LOUD ? x * 1e9f : x; }
}
static LRESULT CALLBACK wp(HWND h, UINT m, WPARAM w, LPARAM l) { return DefWindowProcA(h, m, w, l); }
static HWND child(HWND p) { WNDCLASSA c = {0}; c.lpfnWndProc = wp; c.hInstance = GetModuleHandleA(0); c.lpszClassName = "PbTest"; RegisterClassA(&c); return CreateWindowExA(0, "PbTest", "", WS_CHILD | WS_VISIBLE, 0, 0, 300, 200, p, 0, c.hInstance, 0); }
#ifdef VST3
#include "../sdk/vst3_c_api.h"
#define CB SMTG_STDMETHODCALLTYPE
typedef Steinberg_tresult R; typedef Steinberg_int32 i32;
#define OK Steinberg_kResultOk
static int eq(const void *a, const void *b) { return !memcmp(a, b, 16); }
static uint8_t id_of(const char *c) { return (uint8_t)c[15]; }
static void cid(Steinberg_TUID c, int k, int ctl) { memcpy(c, ctl ? "PASSBANDTESTCTL" : "PASSBANDTESTPLG", 15); c[15] = (char)k; }
/* processor */
typedef struct { const Steinberg_Vst_IComponentVtbl *v; const Steinberg_Vst_IAudioProcessorVtbl *a; const Steinberg_Vst_IConnectionPointVtbl *c; LONG refs; int k, mono, active; float gain; int greeted; struct Steinberg_Vst_IHostApplication *host; struct Steinberg_Vst_IConnectionPoint *peer; } Comp;
#define FROM(T, m, t) ((T *)((char *)(t) - offsetof(T, m)))
static R qi(Comp *p, const Steinberg_TUID i, void **o) { if (eq(i, Steinberg_FUnknown_iid) || eq(i, Steinberg_Vst_IComponent_iid) || eq(i, Steinberg_IPluginBase_iid)) *o = &p->v; else if (eq(i, Steinberg_Vst_IAudioProcessor_iid)) *o = &p->a; else if (eq(i, Steinberg_Vst_IConnectionPoint_iid)) *o = &p->c; else { *o = 0; return Steinberg_kNoInterface; } p->refs++; return OK; }
#define BASE(n, m) static R CB n##_qi(void *t, const Steinberg_TUID i, void **o) { return qi(FROM(Comp, m, t), i, o); } static uint32_t CB n##_ad(void *t) { return ++FROM(Comp, m, t)->refs; } static uint32_t CB n##_re(void *t) { Comp *p = FROM(Comp, m, t); int r = --p->refs; if (!r) { free(p); } return r; }
BASE(k, v) BASE(a, a) BASE(c, c)
static R CB k_init(void *t, struct Steinberg_FUnknown *h) { Comp *p = t; startup(p->k); return h && h->lpVtbl->queryInterface(h, Steinberg_Vst_IHostApplication_iid, (void **)&p->host) == OK ? OK : Steinberg_kResultFalse; }
static R CB k_term(void *t) { (void)t; return OK; }
static R CB k_ctl(void *t, Steinberg_TUID c) { cid(c, ((Comp *)t)->k, 1); return OK; }
static R CB k_io(void *t, i32 m) { (void)t; (void)m; return Steinberg_kNotImplemented; }
static i32 CB k_count(void *t, i32 ty, i32 d) { Comp *p = t; return ty ? 0 : d ? 1 : p->k == SYNTH ? 0 : p->k == SIDE ? 2 : 1; }
static R CB k_info(void *t, i32 ty, i32 d, i32 i, struct Steinberg_Vst_BusInfo *b) { Comp *p = t; (void)ty; memset(b, 0, sizeof *b); b->direction = d; b->channelCount = i ? 1 : p->mono || p->k == MONO ? 1 : 2; b->busType = i ? 1 : 0; return OK; }
static R CB k_route(void *t, struct Steinberg_Vst_RoutingInfo *a, struct Steinberg_Vst_RoutingInfo *b) { (void)t; (void)a; (void)b; return Steinberg_kNotImplemented; }
static R CB k_bus(void *t, i32 m, i32 d, i32 i, Steinberg_TBool s) { (void)t; (void)m; (void)d; (void)i; (void)s; return OK; }
static R CB k_act(void *t, Steinberg_TBool s) { ((Comp *)t)->active = s; return OK; }
static R CB k_set(void *t, struct Steinberg_IBStream *s) { float g; i32 n = 0; if (s->lpVtbl->read(s, &g, 4, &n) == OK && n == 4) ((Comp *)t)->gain = g; return OK; }
static R CB k_get(void *t, struct Steinberg_IBStream *s) { return s->lpVtbl->write(s, &((Comp *)t)->gain, 4, 0); }
static const Steinberg_Vst_IComponentVtbl kv = {k_qi, k_ad, k_re, k_init, k_term, k_ctl, (void *)k_io, (void *)k_count, (void *)k_info, k_route, (void *)k_bus, k_act, k_set, k_get};
static R CB a_arr(void *t, Steinberg_Vst_SpeakerArrangement *i, i32 ni, Steinberg_Vst_SpeakerArrangement *o, i32 no) { Comp *p = FROM(Comp, a, t); (void)ni; (void)no; Steinberg_Vst_SpeakerArrangement w = p->k == MONO ? Steinberg_Vst_SpeakerArr_kMono : Steinberg_Vst_SpeakerArr_kStereo; return i[0] == w && o[0] == w ? OK : Steinberg_kResultFalse; }
static R CB a_get(void *t, i32 d, i32 i, Steinberg_Vst_SpeakerArrangement *o) { Comp *p = FROM(Comp, a, t); (void)d; *o = i || p->k == MONO ? Steinberg_Vst_SpeakerArr_kMono : Steinberg_Vst_SpeakerArr_kStereo; return OK; }
static R CB a_size(void *t, i32 s) { (void)t; return s ? Steinberg_kResultFalse : OK; }
static uint32_t CB a_lat(void *t) { (void)t; return 32; } static uint32_t CB a_tail(void *t) { (void)t; return 0; }
static R CB a_setup(void *t, struct Steinberg_Vst_ProcessSetup *s) { return !FROM(Comp, a, t)->active && s->sampleRate > 0 ? OK : Steinberg_kResultFalse; }
static R CB a_on(void *t, Steinberg_TBool s) { (void)t; (void)s; return OK; }
static R CB a_run(void *t, struct Steinberg_Vst_ProcessData *d) {
  Comp *p = FROM(Comp, a, t); if (!p->active) return Steinberg_kResultFalse;
  if (d->inputParameterChanges) { struct Steinberg_Vst_IParameterChanges *c = d->inputParameterChanges; for (i32 i = 0; i < c->lpVtbl->getParameterCount(c); i++) { struct Steinberg_Vst_IParamValueQueue *q = c->lpVtbl->getParameterData(c, i); i32 at; double v; if (q->lpVtbl->getParameterId(q) == 7 && q->lpVtbl->getPoint(q, q->lpVtbl->getPointCount(q) - 1, &at, &v) == OK) p->gain = (float)v; } }
  if (d->numSamples && d->numOutputs) sound(p->k, p->gain, d->inputs[0].Steinberg_Vst_AudioBusBuffers_channelBuffers32, d->outputs[0].Steinberg_Vst_AudioBusBuffers_channelBuffers32, d->inputs[0].numChannels, d->outputs[0].numChannels, d->numInputs > 1 ? d->inputs[1].Steinberg_Vst_AudioBusBuffers_channelBuffers32[0] : 0, d->numSamples);
  return OK;
}
static const Steinberg_Vst_IAudioProcessorVtbl av = {a_qi, a_ad, a_re, (void *)a_arr, (void *)a_get, a_size, a_lat, a_setup, a_on, a_run, a_tail};
static R CB c_con(void *t, struct Steinberg_Vst_IConnectionPoint *o) { FROM(Comp, c, t)->peer = o; return OK; } static R CB c_dis(void *t, struct Steinberg_Vst_IConnectionPoint *o) { (void)o; FROM(Comp, c, t)->peer = 0; return OK; }
static R CB c_note(void *t, struct Steinberg_Vst_IMessage *m) { struct Steinberg_Vst_IAttributeList *a = m->lpVtbl->getAttributes(m); int64_t v = 0; const void *d; uint32_t n; if (!strcmp(m->lpVtbl->getMessageID(m), "hello") && a->lpVtbl->getInt(a, "n", (void *)&v) == OK && v == 42 && a->lpVtbl->getBinary(a, "b", &d, &n) == OK && n == 3 && !memcmp(d, "abc", 3)) FROM(Comp, c, t)->greeted = 1; return OK; }
static const Steinberg_Vst_IConnectionPointVtbl cv = {c_qi, c_ad, c_re, c_con, c_dis, c_note};
/* controller */
typedef struct { const Steinberg_Vst_IEditControllerVtbl *v; const Steinberg_Vst_IConnectionPointVtbl *c; LONG refs; int k; double val; struct Steinberg_Vst_IComponentHandler *h; struct Steinberg_Vst_IHostApplication *host; } Ctl;
static R CB e_qi(void *t, const Steinberg_TUID i, void **o) { Ctl *p = t; if (eq(i, Steinberg_Vst_IConnectionPoint_iid)) *o = &p->c; else if (eq(i, Steinberg_FUnknown_iid) || eq(i, Steinberg_Vst_IEditController_iid)) *o = t; else { *o = 0; return Steinberg_kNoInterface; } p->refs++; return OK; }
static uint32_t CB e_ad(void *t) { return ++((Ctl *)t)->refs; } static uint32_t CB e_re(void *t) { int r = --((Ctl *)t)->refs; if (!r) free(t); return r; }
static R CB e_init(void *t, struct Steinberg_FUnknown *h) { h->lpVtbl->queryInterface(h, Steinberg_Vst_IHostApplication_iid, (void **)&((Ctl *)t)->host); return OK; } static R CB e_term(void *t) { (void)t; return OK; }
static R CB e_comp(void *t, struct Steinberg_IBStream *s) { float g; i32 n = 0; s->lpVtbl->read(s, &g, 4, &n); if (n == 4) ((Ctl *)t)->val = g; return OK; } static R CB e_set(void *t, struct Steinberg_IBStream *s) { char b[4]; i32 n = 0; s->lpVtbl->read(s, b, 4, &n); (void)t; return n == 4 && !memcmp(b, "CTRL", 4) ? OK : Steinberg_kResultFalse; } static R CB e_get(void *t, struct Steinberg_IBStream *s) { (void)t; return s->lpVtbl->write(s, "CTRL", 4, 0); }
static i32 CB e_n(void *t) { (void)t; return 1; } static R CB e_info(void *t, i32 i, struct Steinberg_Vst_ParameterInfo *p) { (void)t; (void)i; memset(p, 0, sizeof *p); p->id = 7; memcpy(p->title, L"Gain", 10); return OK; }
static R CB e_str(void *t, uint32_t i, double v, Steinberg_Vst_String128 s) { (void)t; (void)i; (void)v; s[0] = 0; return OK; } static R CB e_from(void *t, uint32_t i, Steinberg_Vst_TChar *s, double *v) { (void)t; (void)i; (void)s; (void)v; return Steinberg_kResultFalse; }
static double CB e_plain(void *t, uint32_t i, double v) { (void)t; (void)i; return v; } static double CB e_val(void *t, uint32_t i) { (void)i; return ((Ctl *)t)->val; } static R CB e_put(void *t, uint32_t i, double v) { (void)i; ((Ctl *)t)->val = v; return OK; } static R CB e_hand(void *t, struct Steinberg_Vst_IComponentHandler *h) { ((Ctl *)t)->h = h; return OK; }
typedef struct { const Steinberg_IPlugViewVtbl *v; LONG refs; Ctl *c; HWND w; struct Steinberg_IPlugFrame *f; } View;
static R CB w_qi(void *t, const Steinberg_TUID i, void **o) { (void)i; (void)t; *o = 0; return Steinberg_kNoInterface; } static uint32_t CB w_ad(void *t) { return ++((View *)t)->refs; } static uint32_t CB w_re(void *t) { int r = --((View *)t)->refs; if (!r) free(t); return r; }
static R CB w_type(void *t, const char *s) { if (((View *)t)->c->k == PLAIN2) return Steinberg_kResultFalse; return strcmp(s, "HWND") ? Steinberg_kResultFalse : OK; }
static R CB w_att(void *t, void *p, const char *s) { View *v = t; (void)s; v->w = child(p); struct Steinberg_ViewRect r = {0, 0, 360, 240}; if (v->f) v->f->lpVtbl->resizeView(v->f, t, &r); v->c->h->lpVtbl->beginEdit(v->c->h, 7); v->c->h->lpVtbl->performEdit(v->c->h, 7, 0.25); v->c->h->lpVtbl->endEdit(v->c->h, 7); return v->w ? OK : Steinberg_kResultFalse; } /* opening the window turns the gain to 0.25 */
static R CB w_rem(void *t) { DestroyWindow(((View *)t)->w); return OK; } static R CB w_wheel(void *t, float d) { (void)t; (void)d; return OK; } static R CB w_key(void *t, Steinberg_char16 a, int16_t b, int16_t c) { (void)t; (void)a; (void)b; (void)c; return Steinberg_kResultFalse; }
static R CB w_size(void *t, struct Steinberg_ViewRect *r) { (void)t; r->left = r->top = 0; r->right = 300; r->bottom = 200; return OK; } static R CB w_on(void *t, struct Steinberg_ViewRect *r) { (void)t; (void)r; return OK; } static R CB w_foc(void *t, Steinberg_TBool s) { (void)t; (void)s; return OK; } static R CB w_frame(void *t, struct Steinberg_IPlugFrame *f) { ((View *)t)->f = f; return OK; } static R CB w_can(void *t) { (void)t; return Steinberg_kResultFalse; }
static const Steinberg_IPlugViewVtbl wv = {w_qi, w_ad, w_re, w_type, w_att, w_rem, w_wheel, w_key, w_key, w_size, w_on, w_foc, w_frame, w_can, w_on};
static struct Steinberg_IPlugView *CB e_view(void *t, const char *n) { (void)n; View *v = calloc(1, sizeof *v); v->v = &wv; v->refs = 1; v->c = t; return (void *)v; }
static const Steinberg_Vst_IEditControllerVtbl ev = {e_qi, e_ad, e_re, e_init, e_term, e_comp, e_set, e_get, e_n, e_info, (void *)e_str, (void *)e_from, (void *)e_plain, (void *)e_plain, (void *)e_val, (void *)e_put, e_hand, e_view};
static R CB q_qi(void *t, const Steinberg_TUID i, void **o) { return e_qi(FROM(Ctl, c, t), i, o); } static uint32_t CB q_ad(void *t) { return ++FROM(Ctl, c, t)->refs; } static uint32_t CB q_re(void *t) { return e_re(FROM(Ctl, c, t)); }
static R CB q_con(void *t, struct Steinberg_Vst_IConnectionPoint *o) { Ctl *p = FROM(Ctl, c, t); struct Steinberg_Vst_IMessage *m = 0; Steinberg_TUID i; memcpy(i, Steinberg_Vst_IMessage_iid, 16); if (p->host->lpVtbl->createInstance(p->host, i, i, (void **)&m) != OK) return Steinberg_kResultFalse; m->lpVtbl->setMessageID(m, "hello"); struct Steinberg_Vst_IAttributeList *a = m->lpVtbl->getAttributes(m); a->lpVtbl->setInt(a, "n", 42); a->lpVtbl->setBinary(a, "b", "abc", 3); o->lpVtbl->notify(o, m); m->lpVtbl->release(m); return OK; }
static R CB q_ok(void *t, struct Steinberg_Vst_IConnectionPoint *o) { (void)t; (void)o; return OK; } static R CB q_note(void *t, struct Steinberg_Vst_IMessage *m) { (void)t; (void)m; return OK; }
static const Steinberg_Vst_IConnectionPointVtbl qv = {q_qi, q_ad, q_re, q_con, q_ok, q_note};
/* factory */
static R CB f_qi(void *t, const Steinberg_TUID i, void **o) { if (eq(i, Steinberg_FUnknown_iid) || eq(i, Steinberg_IPluginFactory_iid) || eq(i, Steinberg_IPluginFactory2_iid)) { *o = t; return OK; } *o = 0; return Steinberg_kNoInterface; } static uint32_t CB f_n(void *t) { (void)t; return 9; }
static R CB f_inf(void *t, struct Steinberg_PFactoryInfo *i) { (void)t; memset(i, 0, sizeof *i); return OK; } static i32 CB f_count(void *t) { (void)t; return KINDS * 2; }
static R CB f_c1(void *t, i32 i, struct Steinberg_PClassInfo *c) { (void)t; (void)i; (void)c; return Steinberg_kResultFalse; }
static R CB f_c2(void *t, i32 i, struct Steinberg_PClassInfo2 *c) { (void)t; memset(c, 0, sizeof *c); int k = i / 2; cid(c->cid, k, i & 1); strcpy(c->category, i & 1 ? "Component Controller Class" : "Audio Module Class"); strcpy(c->name, NAMES[k]); strcpy(c->subCategories, k == SYNTH ? "Instrument|Synth" : "Fx"); return OK; }
static R CB f_make(void *t, const char *c, const char *i, void **o) { (void)t; if (!memcmp(c, "PASSBANDTESTPLG", 15)) { Comp *p = calloc(1, sizeof *p); p->v = &kv; p->a = &av; p->c = &cv; p->k = id_of(c); p->gain = 0.5f; R r = qi(p, (const char *)i, o); return r; } Ctl *p = calloc(1, sizeof *p); p->v = &ev; p->c = &qv; p->k = id_of(c); return e_qi(p, (const char *)i, o); }
static const Steinberg_IPluginFactory2Vtbl fv = {f_qi, f_n, f_n, f_inf, (void *)f_count, (void *)f_c1, f_make, (void *)f_c2}; static struct { const Steinberg_IPluginFactory2Vtbl *v; } fac = {&fv};
__declspec(dllexport) int InitDll(void) { return 1; } __declspec(dllexport) int ExitDll(void) { return 1; } __declspec(dllexport) void *CB GetPluginFactory(void) { return &fac; }
#else
#include "../sdk/clap/entry.h"
#include "../sdk/clap/factory/plugin-factory.h"
#include "../sdk/clap/ext/audio-ports.h"
#include "../sdk/clap/ext/gui.h"
#include "../sdk/clap/ext/latency.h"
#include "../sdk/clap/ext/params.h"
#include "../sdk/clap/ext/state.h"
#include "../sdk/clap/ext/thread-check.h"
#include "../sdk/clap/ext/timer-support.h"
typedef struct { clap_plugin_t c; const clap_host_t *h; const clap_host_thread_check_t *tc; int k; float gain, pending; int ticks, wrong; HWND w; clap_id timer; } P;
#define G(x) ((P *)(x)->plugin_data)
static const char *FX[] = {"audio-effect", 0}, *SY[] = {"instrument", 0}; static clap_plugin_descriptor_t D[KINDS]; static char ids[KINDS][32];
static void main_only(P *p) { if (!p->tc->is_main_thread(p->h)) p->wrong = 1; }
static bool init(const clap_plugin_t *c) { P *p = G(c); startup(p->k); p->tc = p->h->get_extension(p->h, "clap.thread-check"); const clap_host_timer_support_t *t = p->h->get_extension(p->h, "clap.timer-support"); if (!p->tc || !t) return false; main_only(p); t->register_timer(p->h, 20, &p->timer); return true; }
static void destroy(const clap_plugin_t *c) { free(G(c)); } static bool act(const clap_plugin_t *c, double r, uint32_t a, uint32_t b) { main_only(G(c)); return r > 0 && a && b; } static void deact(const clap_plugin_t *c) { main_only(G(c)); }
static bool startp(const clap_plugin_t *c) { P *p = G(c); if (!p->tc->is_audio_thread(p->h)) p->wrong = 1; return true; } static void stopp(const clap_plugin_t *c) { startp(c); } static void reset(const clap_plugin_t *c) { (void)c; }
static clap_process_status run(const clap_plugin_t *c, const clap_process_t *d) { P *p = G(c); startp(c); if (p->wrong) return CLAP_PROCESS_ERROR; sound(p->k, p->gain, d->audio_inputs[0].data32, d->audio_outputs[0].data32, d->audio_inputs[0].channel_count, d->audio_outputs[0].channel_count, d->audio_inputs_count > 1 ? d->audio_inputs[1].data32[0] : 0, d->frames_count); return CLAP_PROCESS_CONTINUE; }
static uint32_t ap_n(const clap_plugin_t *c, bool in) { int k = G(c)->k; return in && k == SYNTH ? 0 : in && k == SIDE ? 2 : 1; } static bool ap_get(const clap_plugin_t *c, uint32_t i, bool in, clap_audio_port_info_t *o) { (void)in; memset(o, 0, sizeof *o); o->flags = i ? 0 : 1; o->channel_count = i || G(c)->k == MONO ? 1 : 2; return true; }
static const clap_plugin_audio_ports_t ap = {ap_n, ap_get};
static bool sv(const clap_plugin_t *c, const clap_ostream_t *s) { return s->write(s, &G(c)->gain, 4) == 4; } static bool ld(const clap_plugin_t *c, const clap_istream_t *s) { return s->read(s, &G(c)->gain, 4) == 4; } static const clap_plugin_state_t st = {sv, ld};
static uint32_t pn(const clap_plugin_t *c) { (void)c; return 1; } static bool pi(const clap_plugin_t *c, uint32_t i, clap_param_info_t *o) { (void)c; (void)i; memset(o, 0, sizeof *o); o->max_value = 1; strcpy(o->name, "Gain"); return true; } static bool pv(const clap_plugin_t *c, clap_id i, double *v) { (void)i; *v = G(c)->gain; return true; } static bool pt(const clap_plugin_t *c, clap_id i, double v, char *b, uint32_t n) { (void)c; (void)i; snprintf(b, n, "%g", v); return true; } static bool tp(const clap_plugin_t *c, clap_id i, const char *s, double *v) { (void)c; (void)i; *v = atof(s); return true; }
static void fl(const clap_plugin_t *c, const clap_input_events_t *i, const clap_output_events_t *o) { (void)o; P *p = G(c); for (uint32_t k = 0; k < i->size(i); k++) { const clap_event_param_value_t *e = (void *)i->get(i, k); if (e->header.type == CLAP_EVENT_PARAM_VALUE) p->gain = (float)e->value; } if (p->pending) { p->gain = p->pending; p->pending = 0; } } static const clap_plugin_params_t pr = {pn, pi, pv, pt, tp, fl};
static void tick(const clap_plugin_t *c, clap_id i) { (void)i; main_only(G(c)); G(c)->ticks++; } static const clap_plugin_timer_support_t tm = {tick}; static uint32_t lat(const clap_plugin_t *c) { (void)c; return 32; } static const clap_plugin_latency_t la = {lat};
static bool g_api(const clap_plugin_t *c, const char *a, bool f) { return G(c)->k != PLAIN2 && !f && !strcmp(a, "win32"); } static bool g_pref(const clap_plugin_t *c, const char **a, bool *f) { (void)c; *a = "win32"; *f = false; return true; } static bool g_make(const clap_plugin_t *c, const char *a, bool f) { return g_api(c, a, f); } static void g_del(const clap_plugin_t *c) { DestroyWindow(G(c)->w); } static bool g_scale(const clap_plugin_t *c, double s) { (void)c; (void)s; return false; } static bool g_get(const clap_plugin_t *c, uint32_t *w, uint32_t *h) { (void)c; *w = 300; *h = 200; return true; } static bool g_no(const clap_plugin_t *c) { (void)c; return false; }
static bool g_hint(const clap_plugin_t *c, clap_gui_resize_hints_t *h) { (void)c; (void)h; return false; } static bool g_adj(const clap_plugin_t *c, uint32_t *w, uint32_t *h) { (void)c; (void)w; (void)h; return false; } static bool g_set(const clap_plugin_t *c, uint32_t w, uint32_t h) { (void)c; (void)w; (void)h; return false; } static bool g_par(const clap_plugin_t *c, const clap_window_t *w) { P *p = G(c); p->w = child(w->win32); p->pending = 0.25f; const clap_host_params_t *hp = p->h->get_extension(p->h, "clap.params"); hp->request_flush(p->h); const clap_host_gui_t *hg = p->h->get_extension(p->h, "clap.gui"); hg->request_resize(p->h, 360, 240); return p->w; } static bool g_tr(const clap_plugin_t *c, const clap_window_t *w) { (void)c; (void)w; return false; } static void g_title(const clap_plugin_t *c, const char *t) { (void)c; (void)t; } static bool g_yes(const clap_plugin_t *c) { (void)c; return true; }
static const clap_plugin_gui_t gu = {g_api, g_pref, g_make, g_del, g_scale, g_get, g_no, g_hint, g_adj, g_set, g_par, g_tr, g_title, g_yes, g_yes};
static const void *ext(const clap_plugin_t *c, const char *i) { (void)c; return !strcmp(i, "clap.audio-ports") ? (void *)&ap : !strcmp(i, "clap.state") ? (void *)&st : !strcmp(i, "clap.params") ? (void *)&pr : !strcmp(i, "clap.timer-support") ? (void *)&tm : !strcmp(i, "clap.latency") ? (void *)&la : !strcmp(i, "clap.gui") ? (void *)&gu : 0; }
static void onmain(const clap_plugin_t *c) { main_only(G(c)); }
static uint32_t n(const clap_plugin_factory_t *f) { (void)f; return KINDS; } static const clap_plugin_descriptor_t *desc(const clap_plugin_factory_t *f, uint32_t i) { (void)f; return i < KINDS ? &D[i] : 0; }
static const clap_plugin_t *make(const clap_plugin_factory_t *f, const clap_host_t *h, const char *id) { (void)f; for (int k = 0; k < KINDS; k++) if (!strcmp(id, ids[k])) { P *p = calloc(1, sizeof *p); p->c = (clap_plugin_t){&D[k], p, init, destroy, act, deact, startp, stopp, reset, run, ext, onmain}; p->h = h; p->k = k; p->gain = 0.5f; return &p->c; } return 0; }
static const clap_plugin_factory_t fac = {n, desc, make};
static bool ein(const char *p) { (void)p; for (int k = 0; k < KINDS; k++) { sprintf(ids[k], "ca.m4tdoa.test%d", k); D[k] = (clap_plugin_descriptor_t){CLAP_VERSION_INIT, ids[k], NAMES[k], "M4TDOA", "", "", "", "1", "", k == SYNTH ? SY : FX}; } return true; } static void ede(void) {} static const void *efa(const char *i) { return strcmp(i, CLAP_PLUGIN_FACTORY_ID) ? 0 : &fac; }
CLAP_EXPORT const clap_plugin_entry_t clap_entry = {CLAP_VERSION_INIT, ein, ede, efa};
#endif
