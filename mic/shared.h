/* Memory shared by the app and the plugin, through two small files next to the plugin. */
#ifndef PB_SHARED
#define PB_SHARED
#include <stdint.h>
#define PB_MAGIC 0x32434D50u
#define PB_SLOTS 4      /* microphones */
#define PB_SOURCES 6    /* mixer strips */
#define PB_RING 32768   /* frames, power of two */
#define PB_PARAMS 96
#define PB_METERS 32
#define PB_BANDS 12
typedef struct { volatile float p[PB_PARAMS]; volatile float m[PB_METERS]; } PbSlot;
typedef struct { uint32_t magic, version, pad[14]; PbSlot slot[PB_SLOTS]; } PbControl;
typedef struct { volatile uint32_t w; volatile float rate; uint32_t pad[14]; volatile float s[PB_RING * 2]; } PbRing;
typedef struct { PbRing ring[PB_SOURCES]; } PbFeed;
/* Parameter numbers. ui/mic.js uses the same list. */
enum { P_ON, P_INGAIN, P_LOWCUT, P_NR, P_GATE, P_GATE_T, P_GATE_R, P_DEESS, P_DEESS_A, P_COMP, P_COMP_T, P_COMP_R,
  P_COMP_A, P_COMP_REL, P_OUTGAIN, P_CEIL, P_SEND0, P_DUCK0 = P_SEND0 + PB_SOURCES, P_MONO0 = P_DUCK0 + PB_SOURCES, P_MUTE = P_MONO0 + PB_SOURCES, P_BANDS, P_BAND0 };
enum { M_IN, M_OUT, M_GATE, M_COMP, M_DEESS, M_VAD, M_BEAT, M_RATE, M_FINAL, M_FEED0, M_MIXBEAT = M_FEED0 + PB_SOURCES };
#endif
