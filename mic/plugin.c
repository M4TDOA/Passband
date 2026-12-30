/* Passband Mic: the voice chain Equalizer APO runs on a microphone.
   Loaded twice per mic. Stage 0 cleans the voice. Stage 1 mixes in other audio and limits.
   On an output it runs as stage 2: the volume normalizer.
   Written from the public binary interface; contains no Steinberg SDK code. */
#include "shared.h"
#include "rnnoise/include/rnnoise.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <xmmintrin.h>
#ifdef _WIN32
#include <windows.h>
#define EXPORT __declspec(dllexport)
#else
#define EXPORT __attribute__((visibility("default")))
#endif

#define FRAME 480
#define LOOK 64
#define PI 3.14159265358979

typedef struct { float b0, b1, b2, a1, a2, x1, x2, y1, y2; } Bq;
/* Volume normalizer. Listens the way ears do (less bass, more presence), then moves slowly toward one loudness. */
typedef struct { Bq hp[2], sh[2]; float ms, g, want; int n; } Lev;
typedef struct { double pos; int live; float gain, lvl; uint32_t lastw; int stale; float fade, eL, eR; Lev lev; float extra; int out; } Tap;

/* Steady-noise remover: learns the constant part of the sound (fans, hiss) and turns those frequencies down.
   Minimum tracking with a decision-directed Wiener gain. Runs before the network, which handles changing noise. */
#define SN 512
#define SH 256
#define SB (SN / 2 + 1)
typedef struct { float in[SN], ola[SN], out[SH]; int fill, frames, sub; float P[SB], mn[SB], mc[SB], hist[6][SB], G[SB], prev[SB]; } Steady;
static float swin[SN], stw[SN]; static int srev[SN], sready;
static void sinit(void) {
  if (sready) return;
  for (int i = 0; i < SN; i++) { swin[i] = sqrtf(0.5f - 0.5f * cosf(2 * PI * (i + 0.5f) / SN)); int r = 0; for (int b = 0; b < 9; b++) if (i >> b & 1) r |= 256 >> b; srev[i] = r; }
  for (int i = 0; i < SN / 2; i++) { stw[2 * i] = cosf(2 * PI * i / SN); stw[2 * i + 1] = -sinf(2 * PI * i / SN); }
  sready = 1;
}
static void sfft(float *re, float *im, int inv) {
  for (int i = 0; i < SN; i++) { int j = srev[i]; if (j > i) { float t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (int l = 2; l <= SN; l <<= 1) for (int i = 0; i < SN; i += l) for (int k = 0; k < l / 2; k++) {
    float c = stw[2 * (k * SN / l)], s = stw[2 * (k * SN / l) + 1]; if (inv) s = -s; int a = i + k, b = a + l / 2;
    float x = re[b] * c - im[b] * s, y = re[b] * s + im[b] * c; re[b] = re[a] - x; im[b] = im[a] - y; re[a] += x; im[a] += y;
  }
}
static void steady_frame(Steady *z, float floor_) {
  float re[SN], im[SN]; for (int i = 0; i < SN; i++) { re[i] = z->in[i] * swin[i]; im[i] = 0; }
  sfft(re, im, 0);
  int roll = ++z->sub >= 48; /* six blocks of about a quarter second */
  for (int k = 0; k < SB; k++) {
    float p = re[k] * re[k] + im[k] * im[k] + 1e-14f;
    z->P[k] = z->frames ? z->P[k] * 0.85f + p * 0.15f : p;
    if (!z->frames) { z->mn[k] = z->mc[k] = z->P[k]; for (int h = 0; h < 6; h++) z->hist[h][k] = z->P[k]; }
    if (z->P[k] < z->mc[k]) z->mc[k] = z->P[k];
    if (roll) { float m = z->mc[k]; for (int h = 5; h > 0; h--) { z->hist[h][k] = z->hist[h - 1][k]; m = fminf(m, z->hist[h][k]); } z->hist[0][k] = z->mc[k]; z->mn[k] = m; z->mc[k] = z->P[k]; }
    float nz = fminf(z->mn[k], z->mc[k]) * 2.4f, post = p / nz, xi = 0.96f * z->prev[k] / nz + 0.04f * fmaxf(post - 1, 0);
    float g = xi / (1 + xi); g = fmaxf(g, floor_); z->prev[k] = g * g * p; z->G[k] = g;
  }
  if (roll) z->sub = 0;
  if (z->frames < 1000000) z->frames++;
  for (int k = 0; k < SB; k++) { float g = k && k < SB - 1 ? 0.25f * z->G[k - 1] + 0.5f * z->G[k] + 0.25f * z->G[k + 1] : z->G[k]; re[k] *= g; im[k] *= g; if (k && k < SB - 1) { re[SN - k] = re[k]; im[SN - k] = -im[k]; } }
  sfft(re, im, 1);
  for (int i = 0; i < SN; i++) z->ola[i] += re[i] * swin[i] / SN;
  memcpy(z->out, z->ola, sizeof z->out); memmove(z->ola, z->ola + SH, (SN - SH) * 4); memset(z->ola + SN - SH, 0, SH * 4); memmove(z->in, z->in + SH, (SN - SH) * 4);
}
static inline float steady(Steady *z, float x, float floor_) {
  float y = z->out[z->fill]; z->in[SN - SH + z->fill] = x; if (++z->fill == SH) { steady_frame(z, floor_); z->fill = 0; } return y;
}

typedef struct {
  int slot, stage, mono, level; Lev lev; float sr, cushion;
  PbControl *ctl; PbFeed *feed; PbControl own;
  float c[PB_PARAMS]; int have;
  Bq hp[2], eq[PB_BANDS], ds; int nbands;
  Steady st; DenoiseState *rnn; float in[FRAME], prev[FRAME], out[FRAME]; int fill, nrlive; float nrmix;
  float eL, eR, wL, wR, ing, outg;
  float genv, ggain; int hold;
  float dsH, dsF, dsG, cenv, cgr;
  float dL[LOOK], dR[LOOK], pk[LOOK]; int di; float lg;
  Tap tap[PB_SOURCES]; float duck, venv;
  float mi, mo, mf; uint32_t beat; float vad; int vadh;
#ifdef _WIN32
  HANDLE f1, m1, f2, m2;
#endif
} Mic;

static inline float clampf(float v, float lo, float hi, float d) { return v >= lo && v <= hi ? v : v < lo ? lo : v > hi ? hi : d; }
static inline float db2(float d) { return powf(10.f, d / 20.f); }
static inline float lin2db(float x) { return 20.f * log10f(x + 1e-9f); }
static inline float bq(Bq *f, float x) {
  float y = f->b0 * x + f->b1 * f->x1 + f->b2 * f->x2 - f->a1 * f->y1 - f->a2 * f->y2;
  f->x2 = f->x1; f->x1 = x; f->y2 = f->y1; f->y1 = y; return y;
}
/* type: 0 bell, 1 low shelf, 2 high shelf, 3 low cut, 4 high cut, 5 notch. Same maths as the output EQ. */
static void design(Bq *o, int t, double f, double g, double q, double sr) {
  double A = pow(10, g / 40), w = 2 * PI * fmin(f, sr * 0.49) / sr, s = sin(w), c = cos(w), al = s / (2 * q), be = 2 * sqrt(A) * al;
  double b0, b1, b2, a0, a1, a2;
  switch (t) {
    case 1: b0 = A * ((A + 1) - (A - 1) * c + be); b1 = 2 * A * ((A - 1) - (A + 1) * c); b2 = A * ((A + 1) - (A - 1) * c - be); a0 = (A + 1) + (A - 1) * c + be; a1 = -2 * ((A - 1) + (A + 1) * c); a2 = (A + 1) + (A - 1) * c - be; break;
    case 2: b0 = A * ((A + 1) + (A - 1) * c + be); b1 = -2 * A * ((A - 1) + (A + 1) * c); b2 = A * ((A + 1) + (A - 1) * c - be); a0 = (A + 1) - (A - 1) * c + be; a1 = 2 * ((A - 1) - (A + 1) * c); a2 = (A + 1) - (A - 1) * c - be; break;
    case 3: b0 = b2 = (1 + c) / 2; b1 = -(1 + c); a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; break;
    case 4: b0 = b2 = (1 - c) / 2; b1 = 1 - c; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; break;
    case 5: b0 = b2 = 1; b1 = -2 * c; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; break;
    default: b0 = 1 + al * A; b1 = -2 * c; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * c; a2 = 1 - al / A;
  }
  o->b0 = b0 / a0; o->b1 = b1 / a0; o->b2 = b2 / a0; o->a1 = a1 / a0; o->a2 = a2 / a0;
}

static void lev_init(Lev *v, double sr) { memset(v, 0, sizeof *v); v->g = 1; for (int c = 0; c < 2; c++) { design(&v->hp[c], 3, 60, 0, 0.6, sr); design(&v->sh[c], 2, 1700, 4, 0.7, sr); } }
/* mode 1 gentle, 2 strong. Returns the gain for this sample. Pauses and background noise never get turned up. */
static inline float lev_run(Lev *v, float l, float r, int mode, float sr) {
  const float target = mode == 2 ? -17.f : -19.f, part = mode == 2 ? 1.f : 0.75f, most = mode == 2 ? 18.f : 9.f, tau = mode == 2 ? 0.5f : 1.5f, up = mode == 2 ? 10.f : 4.f, down = mode == 2 ? 45.f : 25.f;
  float a = bq(&v->sh[0], bq(&v->hp[0], l)), b = bq(&v->sh[1], bq(&v->hp[1], r)), e = 0.5f * (a * a + b * b);
  /* Loud onsets are noticed ten times faster than quiet passages. */
  v->ms += (e > v->ms * 8 ? 10.f : 1.f) / (tau * sr) * (e - v->ms);
  if (++v->n >= 64) {
    v->n = 0; float loud = 10 * log10f(v->ms + 1e-12f), now = lin2db(v->g);
    if (loud > -52) v->want = clampf((target - loud) * part, -20, most, 0);
    float d = clampf(v->want - now, -down * 64 / sr, up * 64 / sr, 0); v->g = db2(now + d);
  }
  return v->g;
}

/* Copies settings out of shared memory. Every value is range checked: this runs inside Windows audio. */
static void params(Mic *m) {
  static const float lim[P_BANDS + 1][3] = { {0,3,0},{-24,36,0},{0,300,0},{0,1,0},{0,1,0},{-90,0,-60},{0,80,20},{0,1,0},{0,1,0},{0,1,0},{-60,0,-20},{1,20,3},
    {0.5f,100,8},{20,1000,150},{-24,24,0},{-20,-0.3f,-1},{0,8,0},{0,8,0},{0,8,0},{0,8,0},{0,8,0},{0,8,0},{0,40,0},{0,40,0},{0,40,0},{0,40,0},{0,40,0},{0,40,0},
    {0,3,0},{0,3,0},{0,3,0},{0,3,0},{0,3,0},{0,3,0},{0,1,0},{0,PB_BANDS,0} };
  _Static_assert(P_BANDS == 35 && P_BAND0 + PB_BANDS * 5 == PB_PARAMS, "layout");
  float n[PB_PARAMS]; int i, changed = !m->have;
  const volatile float *src = m->ctl->slot[m->slot].p;
  for (i = 0; i < PB_PARAMS; i++) { n[i] = src[i]; if (!(n[i] == n[i])) n[i] = 0; if (n[i] != m->c[i]) changed = 1; }
  if (!changed) return;
  float raw[PB_PARAMS]; memcpy(raw, n, sizeof n);
  for (i = 0; i <= P_BANDS; i++) n[i] = clampf(n[i], lim[i][0], lim[i][1], lim[i][2]);
  if (n[P_LOWCUT] > 10) { design(&m->hp[0], 3, n[P_LOWCUT], 0, 0.5412, m->sr); design(&m->hp[1], 3, n[P_LOWCUT], 0, 1.3066, m->sr); }
  m->nbands = (int)n[P_BANDS];
  for (i = 0; i < m->nbands; i++) {
    float *b = n + P_BAND0 + i * 5;
    int t = (int)clampf(b[0], 0, 5, 0);
    double g = clampf(b[2], -24, 24, 0); if (!(b[4] > 0.5f)) { t = 0; g = 0; }
    design(&m->eq[i], t, clampf(b[1], 20, 20000, 1000), g, clampf(b[3], 0.1f, 20, 1), m->sr);
  }
  memcpy(m->c, raw, sizeof raw);
  for (i = 0; i < PB_PARAMS; i++) m->own.slot[0].p[i] = n[i];
  m->have = 1;
}
#define C(k) (m->own.slot[0].p[k])

static void meters(Mic *m) {
  volatile float *o = m->ctl->slot[m->slot].m;
  if (m->stage == 0) { o[M_IN] = m->mi; o[M_OUT] = m->mo; o[M_GATE] = m->ggain; o[M_COMP] = m->cgr; o[M_DEESS] = lin2db(m->dsG); o[M_VAD] = m->vad; o[M_RATE] = m->sr; o[M_BEAT] = (float)(m->beat++ & 0xffff); }
  else { o[M_FINAL] = m->mf; for (int i = 0; i < PB_SOURCES; i++) o[M_FEED0 + i] = m->tap[i].lvl; o[M_MIXBEAT] = (float)(m->beat++ & 0xffff); }
}

static void voice(Mic *m, float **in, float **out, int n) {
  const float sr = m->sr;
  const float kE = 1 - expf(-1 / (0.2f * sr)), kG = 1 - expf(-1 / (0.02f * sr)), kGA = 1 - expf(-1 / (0.002f * sr)), kGR = 1 - expf(-1 / (0.09f * sr));
  const float kPk = expf(-n / (0.25f * sr));
  float pi = 0, po = 0;
  if (C(P_ON) < 0.5f) { /* bypass: the raw microphone, used while tuning */
    for (int i = 0; i < n; i++) { float a = in[0][i], b = in[1][i]; pi = fmaxf(pi, fmaxf(fabsf(a), fabsf(b))); out[0][i] = a; out[1][i] = b; }
    m->mi = fmaxf(pi, m->mi * kPk); m->mo = m->mi; m->cgr = 0; m->ggain = 1; m->dsG = 1; m->nrlive = 0; return;
  }
  const float ingT = db2(C(P_INGAIN)), outT = C(P_MUTE) > 0.5f ? 0 : db2(C(P_OUTGAIN));
  const float gOpen = db2(C(P_GATE_T)), gClose = gOpen * 0.63f, gFloor = db2(-C(P_GATE_R));
  const float ct = C(P_COMP_T), cr = 1 - 1 / C(P_COMP_R), kA = 1 - expf(-1 / (C(P_COMP_A) * 0.001f * sr)), kR = 1 - expf(-1 / (C(P_COMP_REL) * 0.001f * sr));
  const float dsT = 0.62f - 0.42f * C(P_DEESS_A), dsMin = db2(-3 - 12 * C(P_DEESS_A));
  const float kD = 1 - expf(-1 / (0.004f * sr));
  const int level = C(P_ON) > 1.5f;
  const int nr = C(P_NR) > 0.01f, net = m->rnn && fabsf(sr - 48000) < 1; /* the network only knows 48 kHz */
  const float sFloor = db2(-24 * C(P_NR));
  if (nr && !m->nrlive) { m->fill = 0; memset(&m->st, 0, sizeof m->st); memset(m->in, 0, sizeof m->in); memset(m->prev, 0, sizeof m->prev); memset(m->out, 0, sizeof m->out); }
  m->nrlive = nr;
  for (int i = 0; i < n; i++) {
    float a = in[0][i], b = in[1][i];
    if (!(fabsf(a) < 16)) a = 0; if (!(fabsf(b) < 16)) b = 0; /* a damaged sample must never reach a filter */
    /* Many USB mics carry the voice on one side only. Follow whichever side has it. */
    m->eL += kE * (a * a - m->eL); m->eR += kE * (b * b - m->eR);
    float tL = 0.5f, tR = 0.5f;
    if (m->eR < m->eL * 0.01f) { tL = 1; tR = 0; } else if (m->eL < m->eR * 0.01f) { tL = 0; tR = 1; }
    m->wL += kG * (tL - m->wL); m->wR += kG * (tR - m->wR);
    float x = a * m->wL + b * m->wR;
    pi = fmaxf(pi, fabsf(x));
    if (nr) x = steady(&m->st, x, sFloor);
    if (nr && net) {
      float y = m->out[m->fill];
      m->in[m->fill] = x * 32768.f;
      if (++m->fill == FRAME) {
        float o[FRAME]; m->vad = rnnoise_process_frame(m->rnn, o, m->in);
        if (m->vad > 0.35f) m->vadh = 25; else if (m->vadh > 0) m->vadh--; /* frames of 10 ms */
        float k = C(P_NR);
        for (int j = 0; j < FRAME; j++) m->out[j] = (o[j] * k + m->prev[j] * (1 - k)) / 32768.f;
        memcpy(m->prev, m->in, sizeof m->in); m->fill = 0;
      }
      x = y;
    }
    /* After noise removal: the network was trained on untouched microphones. */
    m->ing += kG * (ingT - m->ing); x *= m->ing;
    if (C(P_LOWCUT) > 10) x = bq(&m->hp[1], bq(&m->hp[0], x));
    if (C(P_GATE) > 0.5f) {
      m->genv = fmaxf(fabsf(x), m->genv * (1 - 1 / (0.03f * sr)));
      if (m->genv > gOpen && (!(nr && net) || m->vadh > 0)) m->hold = (int)(0.18f * sr); else if (m->hold > 0 && m->genv < gClose) m->hold--;
      float t = m->hold > 0 ? 1 : gFloor; m->ggain += (t > m->ggain ? kGA : kGR) * (t - m->ggain); x *= m->ggain;
    } else m->ggain = 1;
    for (int j = 0; j < m->nbands; j++) x = bq(&m->eq[j], x);
    if (C(P_DEESS) > 0.5f) {
      float h = bq(&m->ds, x);
      m->dsH += kD * (h * h - m->dsH); m->dsF += kD * (x * x - m->dsF);
      float r = sqrtf(m->dsH / (m->dsF + 1e-7f)), t = r > dsT ? fmaxf(dsMin, powf(dsT / r, 2.5f)) : 1;
      m->dsG += kD * (t - m->dsG); x -= h * (1 - m->dsG);
    } else m->dsG = 1;
    if (C(P_COMP) > 0.5f) {
      float l = lin2db(fabsf(x)), o = l - ct, g = o <= -3 ? 0 : o >= 3 ? o * cr : cr * (o + 3) * (o + 3) / 12;
      m->cenv += (g > m->cenv ? kA : kR) * (g - m->cenv); m->cgr = m->cenv; x *= db2(-m->cenv);
    } else m->cgr = 0;
    m->outg += kG * (outT - m->outg); x *= m->outg;
    if (level) x *= lev_run(&m->lev, x, x, 1, sr);
    if (!(fabsf(x) < 1e6f)) x = 0;
    po = fmaxf(po, fabsf(x)); out[0][i] = x; out[1][i] = x;
  }
  m->mi = fmaxf(pi, m->mi * kPk); m->mo = fmaxf(po, m->mo * kPk);
}

static inline float herm(float a, float b, float c, float d, float t) {
  float c1 = 0.5f * (c - a), c2 = a - 2.5f * b + 2 * c - 0.5f * d, c3 = 0.5f * (d - a) + 1.5f * (b - c);
  return ((c3 * t + c2) * t + c1) * t + b;
}

static void mix(Mic *m, float **in, float **out, int n) {
  const float sr = m->sr, kS = 1 - expf(-1 / (0.02f * sr)), kPk = expf(-n / (0.25f * sr)), ceil_ = db2(C(P_CEIL)), kRel = 1 - expf(-1 / (0.08f * sr));
  const float kUp = 1 - expf(-1 / (0.03f * sr)), kDn = 1 - expf(-1 / (0.5f * sr)), kE = 1 - expf(-1 / (0.2f * sr));
  float add[2][256], pf = 0; int done = 0;
  while (done < n) {
    int k = n - done > 256 ? 256 : n - done; memset(add, 0, sizeof add);
    float ve = m->venv; float duckv = m->duck;
    for (int i = 0; i < k; i++) { float v = fabsf(in[0][done + i]); if (!(v < 16)) v = 0; ve = fmaxf(v, ve * (1 - 1 / (0.25f * sr))); }
    m->venv = ve; float dt = ve > 0.02f ? 1.f : 0.f;
    for (int s = 0; m->feed && s < PB_SOURCES; s++) {
      Tap *t = &m->tap[s]; PbRing *r = &m->feed->ring[s]; float send = C(P_SEND0 + s), rate = clampf(r->rate, 8000, 384000, 48000), pk = 0;
      uint32_t w = r->w; double step = rate / sr;
      if (w == t->lastw) t->stale += k; else { t->stale = 0; t->lastw = w; }
      double want = rate * (m->cushion + t->extra); /* waiting audio that absorbs the difference between two clocks */
      const int flag = (int)(C(P_MONO0 + s) + 0.5f), sum = flag & 1, level = flag & 2;
      double have = t->live ? (double)(uint32_t)(w - (uint32_t)(int64_t)floor(t->pos)) : 0;
      if (t->live && (have > PB_RING - 4096 || have > rate * 0.25)) t->live = 0;
      if (!t->live && t->stale < sr * 0.05 && (send > 0 || t->gain > 1e-4f) && w > want + 8) {
        /* It ran dry although the source never stopped: this PC delivers late, so hold a little more from now on. */
        if (t->out > 0 && t->out < sr * 0.15f) { t->extra = fminf(t->extra + 0.015f, 0.09f); want = rate * (m->cushion + t->extra); }
        t->out = 0;
        if (w > want + 8) { t->live = 1; t->pos = (double)(w - (uint32_t)want); have = want; t->fade = 0; } }
      if (!t->live) { if (t->out > 0 && t->out < sr) t->out += k; t->lvl *= kPk; continue; }
      step *= 1 + clampf((float)((have - want) / want), -1, 1, 0) * 0.004;
      float d2 = db2(-C(P_DUCK0 + s));
      float dk = duckv;
      for (int i = 0; i < k; i++) {
        int64_t p = (int64_t)floor(t->pos); 
        if ((int32_t)(w - (uint32_t)p) < 4) { t->live = 0; t->out = 1; break; }
        float fr = (float)(t->pos - p);
        t->gain += kS * (send - t->gain); if (t->fade < 1) t->fade += 1 / (0.01f * sr);
        dk += (dt > dk ? kUp : kDn) * (dt - dk);
        float g = t->gain * fminf(t->fade, 1) * (1 + (d2 - 1) * dk);
        float vv[2];
        for (int ch = 0; ch < 2; ch++) {
          #define S(o) r->s[(((uint32_t)(p + (o))) & (PB_RING - 1)) * 2 + ch]
          float v = herm(S(-1), S(0), S(1), S(2), fr) ; vv[ch] = fabsf(v) < 64 ? v : 0;
        }
        if (sum) { /* a cable on one side only keeps its full level */
          t->eL += kE * (vv[0] * vv[0] - t->eL); t->eR += kE * (vv[1] * vv[1] - t->eR);
          float a = t->eR < t->eL * 0.01f ? vv[0] : t->eL < t->eR * 0.01f ? vv[1] : 0.5f * (vv[0] + vv[1]); vv[0] = vv[1] = a;
        }
        float lift = level ? lev_run(&t->lev, vv[0], vv[1], 1, sr) : 1;
        vv[0] *= g * lift; vv[1] *= g * lift;
        if (m->mono) add[0][i] += 0.5f * (vv[0] + vv[1]); else { add[0][i] += vv[0]; add[1][i] += vv[1]; }
        pk = fmaxf(pk, fmaxf(fabsf(vv[0]), fabsf(vv[1])));
        t->pos += step;
      }
      if (t->pos > 4294967296.0) t->pos -= 4294967296.0;
      t->lvl = fmaxf(pk, t->lvl * kPk);
    }
    for (int i = 0; i < k; i++) m->duck += (dt > m->duck ? kUp : kDn) * (dt - m->duck);
    for (int i = 0; i < k; i++) {
      float a = in[0][done + i] + add[0][i], b = in[1][done + i] + add[1][i];
      if (!(fabsf(a) < 1e6f)) a = 0; if (!(fabsf(b) < 1e6f)) b = 0;
      if (m->stage == 2 && m->level) { float g = lev_run(&m->lev, a, b, m->level, sr); a *= g; b *= g; }
      int j = m->di; float ol = m->dL[j], or_ = m->dR[j]; m->dL[j] = a; m->dR[j] = b; m->pk[j] = fmaxf(fabsf(a), fabsf(b)); m->di = (j + 1) % LOOK;
      float hi = 0; for (int q = 0; q < LOOK; q++) hi = fmaxf(hi, m->pk[q]);
      float want = hi > ceil_ ? ceil_ / hi : 1;
      m->lg += (want < m->lg ? 0.09f : kRel) * (want - m->lg);
      ol = clampf(ol * m->lg, -ceil_, ceil_, 0); or_ = clampf(or_ * m->lg, -ceil_, ceil_, 0);
      pf = fmaxf(pf, fmaxf(fabsf(ol), fabsf(or_))); out[0][done + i] = ol; out[1][done + i] = or_;
    }
    done += k;
  }
  m->mf = fmaxf(pf, m->mf * kPk);
}

EXPORT void pb_run(Mic *m, float **in, float **out, int n) {
  unsigned cs = _mm_getcsr(); _mm_setcsr(cs | 0x8040); /* no denormals */
  params(m);
  if (m->stage == 0) voice(m, in, out, n); else mix(m, in, out, n);
  meters(m); _mm_setcsr(cs);
}
EXPORT void pb_rate(Mic *m, float sr) { m->sr = clampf(sr, 8000, 384000, 48000); m->have = 0; memset(&m->ds, 0, sizeof(Bq)); design(&m->ds, 3, 5200, 0, 0.707, m->sr); lev_init(&m->lev, m->sr); for (int i = 0; i < PB_SOURCES; i++) lev_init(&m->tap[i].lev, m->sr); }
/* Used on its own by the app, for sound files. */
EXPORT void pb_level(Mic *m, int level) { m->level = level; }
EXPORT Mic *pb_new(void) {
  Mic *m = calloc(1, sizeof *m); if (!m) return 0;
  sinit();
  m->cushion = 0.045f; m->ctl = &m->own; m->wL = m->wR = 0.5f; m->ing = m->outg = m->ggain = m->dsG = m->lg = 1; m->rnn = rnnoise_create(NULL); pb_rate(m, 48000); return m;
}
EXPORT void pb_free(Mic *m) { if (m) { if (m->rnn) rnnoise_destroy(m->rnn); free(m); } }
EXPORT void pb_cushion(Mic *m, float s) { m->cushion = clampf(s, 0.01f, 0.2f, 0.045f); }
EXPORT void pb_attach(Mic *m, PbControl *c, PbFeed *f, int slot, int stage) { if (c) m->ctl = c; m->feed = f; m->slot = slot; m->stage = stage; m->have = 0; }

#ifdef _WIN32
static HMODULE self;
BOOL WINAPI DllMain(HINSTANCE h, DWORD why, LPVOID r) { (void)r; if (why == DLL_PROCESS_ATTACH) { self = h; DisableThreadLibraryCalls(h); } return TRUE; }
static void *map(const wchar_t *name, size_t size, int write, HANDLE *f, HANDLE *mp) {
  wchar_t p[MAX_PATH + 32]; DWORD n = GetModuleFileNameW(self, p, MAX_PATH); while (n && p[n - 1] != L'\\') n--; lstrcpyW(p + n, name);
  *f = CreateFileW(p, GENERIC_READ | (write ? GENERIC_WRITE : 0), FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0, OPEN_EXISTING, 0, 0);
  if (*f == INVALID_HANDLE_VALUE) { *f = 0; return 0; }
  LARGE_INTEGER z; if (!GetFileSizeEx(*f, &z) || z.QuadPart < (LONGLONG)size) { CloseHandle(*f); *f = 0; return 0; }
  *mp = CreateFileMappingW(*f, 0, write ? PAGE_READWRITE : PAGE_READONLY, 0, 0, 0);
  void *v = *mp ? MapViewOfFile(*mp, write ? FILE_MAP_ALL_ACCESS : FILE_MAP_READ, 0, 0, size) : 0;
  if (!v) { if (*mp) CloseHandle(*mp); CloseHandle(*f); *f = *mp = 0; }
  return v;
}
static void closemaps(Mic *m) {
  if (m->ctl != &m->own) UnmapViewOfFile(m->ctl);
  if (m->feed) UnmapViewOfFile(m->feed);
  if (m->m1) CloseHandle(m->m1); if (m->f1) CloseHandle(m->f1); if (m->m2) CloseHandle(m->m2); if (m->f2) CloseHandle(m->f2);
  m->ctl = &m->own; m->feed = 0; m->m1 = m->f1 = m->m2 = m->f2 = 0;
}
static void openmaps(Mic *m) {
  closemaps(m);
  PbControl *c = map(L"mic2.bin", sizeof(PbControl), 1, &m->f1, &m->m1);
  if (c && c->magic == PB_MAGIC) m->ctl = c;
  else if (c) { UnmapViewOfFile(c); CloseHandle(m->m1); CloseHandle(m->f1); m->m1 = m->f1 = 0; }
  if (m->stage == 1) m->feed = map(L"feed2.bin", sizeof(PbFeed), 0, &m->f2, &m->m2);
  m->have = 0;
}
#else
static void closemaps(Mic *m) { (void)m; }
static void openmaps(Mic *m) { m->have = 0; }
#endif

typedef struct AEffect AEffect;
struct AEffect {
  int32_t magic; intptr_t (*dispatcher)(AEffect *, int32_t, int32_t, intptr_t, void *, float);
  void (*process)(AEffect *, float **, float **, int32_t); void (*setParameter)(AEffect *, int32_t, float); float (*getParameter)(AEffect *, int32_t);
  int32_t numPrograms, numParams, numInputs, numOutputs, flags; intptr_t r1, r2; int32_t initialDelay, q1, q2; float ratio;
  void *object, *user; int32_t uniqueID, version;
  void (*processReplacing)(AEffect *, float **, float **, int32_t); void (*processDouble)(AEffect *, double **, double **, int32_t); char future[56];
};
static void setp(AEffect *e, int32_t i, float v) { Mic *m = e->object; if (i == 0) m->slot = (int)clampf(v, 0, PB_SLOTS - 1, 0); if (i == 1) m->stage = (int)clampf(v + 0.5f, 0, 2, 0); if (i == 2) m->mono = v > 0.5f; if (i == 3) m->level = (int)clampf(v + 0.5f, 0, 2, 0); }
static float getp(AEffect *e, int32_t i) { Mic *m = e->object; return i == 0 ? m->slot : i == 1 ? m->stage : i == 2 ? m->mono : m->level; }
static void run(AEffect *e, float **in, float **out, int32_t n) { pb_run(e->object, in, out, n); }
static void nop(AEffect *e, float **in, float **out, int32_t n) { (void)e; (void)in; (void)out; (void)n; }
static intptr_t disp(AEffect *e, int32_t op, int32_t i, intptr_t v, void *p, float o) {
  Mic *m = e->object; (void)v;
  switch (op) {
    case 1: closemaps(m); if (m->rnn) rnnoise_destroy(m->rnn); free(m); free(e); return 0;   /* close */
    case 8: if (p) strcpy(p, i == 0 ? "Slot" : i == 1 ? "Stage" : i == 2 ? "Mono" : "Level"); return 0;                         /* parameter name */
    case 10: pb_rate(m, o); return 0;                                                      /* sample rate */
    case 12: if (v) openmaps(m); return 0;                                                 /* resume, after settings */
    case 45: case 48: if (p) strcpy(p, "Passband Mic"); return 1;
    case 47: if (p) strcpy(p, "M4TDOA"); return 1;
    case 58: return 2400;
  }
  return 0;
}
EXPORT AEffect *VSTPluginMain(void *host) {
  (void)host; AEffect *e = calloc(1, sizeof *e); Mic *m = e ? pb_new() : 0; if (!m) { free(e); return 0; }
  e->magic = 0x56737450; e->dispatcher = disp; e->process = nop; e->setParameter = setp; e->getParameter = getp; e->numPrograms = 1; e->numParams = 4;
  e->numInputs = e->numOutputs = 2; e->flags = 1 << 4; e->object = m; e->uniqueID = 0x50426D63; e->version = 1; e->ratio = 1; e->processReplacing = run; return e;
}
