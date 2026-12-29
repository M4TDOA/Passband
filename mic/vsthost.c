/* PassbandVst: opens one VST2 plugin in its own process, so a crashing plugin cannot take Passband down.
   PassbandVst info <dll> <outfile>            writes what the plugin is, plus its starting settings
   PassbandVst edit <dll> <statefile> <title>  shows the plugin's window and keeps the file up to date
   File lines: I|name|value   C|base64   P|name|value */
#include <windows.h>
#include <wincrypt.h>
#include <shellapi.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
typedef struct AEffect AEffect;
struct AEffect {
  int32_t magic; intptr_t (*dispatcher)(AEffect *, int32_t, int32_t, intptr_t, void *, float);
  void (*process)(AEffect *, float **, float **, int32_t); void (*setParameter)(AEffect *, int32_t, float); float (*getParameter)(AEffect *, int32_t);
  int32_t numPrograms, numParams, numInputs, numOutputs, flags; intptr_t r1, r2; int32_t initialDelay, q1, q2; float ratio;
  void *object, *user; int32_t uniqueID, version;
  void (*processReplacing)(AEffect *, float **, float **, int32_t); void *processDouble; char future[56];
};
typedef struct { int16_t top, left, bottom, right; } Rect16;
static HWND wnd; static AEffect *fx; static wchar_t *file;
static char *state(void); static void put(const wchar_t *p, const char *a, const char *b);
static void fit(int w, int h) { RECT r = {0, 0, w, h}; if (!wnd || w < 40 || h < 20) return; AdjustWindowRectEx(&r, GetWindowLongW(wnd, GWL_STYLE), FALSE, 0); SetWindowPos(wnd, 0, 0, 0, r.right - r.left, r.bottom - r.top, SWP_NOMOVE | SWP_NOZORDER); }
static intptr_t host(AEffect *e, int32_t op, int32_t i, intptr_t v, void *p, float o) {
  (void)e; (void)o;
  switch (op) {
    case 1: return 2400;                                   /* version */
    case 2: return 0x45415030;                             /* current id */
    case 15: fit(i, (int)v); return 1;                     /* resize window */
    case 16: return 48000; case 17: return 480;            /* rate, block */
    case 32: if (p) strcpy(p, "M4TDOA"); return 1;
    case 33: if (p) strcpy(p, "Passband"); return 1;
    case 37: return p && (!strcmp(p, "sizeWindow") || !strcmp(p, "startStopProcess"));
  }
  return 0;
}
static void clean(char *s) { s[255] = 0; for (; *s; s++) if (*s == '|' || *s == '"' || (unsigned char)*s < 32) *s = ' '; }
static char *state(void) {
  size_t cap = 1 << 16, n = 0; char *o = malloc(cap); o[0] = 0;
  if (fx->flags & 32) {
    BYTE *d = 0; int len = (int)fx->dispatcher(fx, 23, 1, 0, &d, 0); DWORD c = 0;
    if (len > 0 && d && len < 8000000 && CryptBinaryToStringA(d, len, CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF, 0, &c)) { o = realloc(o, c + 16); strcpy(o, "C|"); CryptBinaryToStringA(d, len, CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF, o + 2, &c); strcat(o, "\n"); }
  } else for (int i = 0; i < fx->numParams && i < 2000; i++) {
    char b[512] = {0}; fx->dispatcher(fx, 8, i, 0, b, 0); clean(b); if (n + 600 > cap) o = realloc(o, cap *= 2); n += sprintf(o + n, "P|%s|%.6g\n", b, fx->getParameter(fx, i));
  }
  return o;
}
static void put(const wchar_t *p, const char *a, const char *b) {
  wchar_t t[MAX_PATH + 8]; swprintf(t, MAX_PATH + 8, L"%ls.new", p); FILE *f = _wfopen(t, L"wb"); if (!f) return; fputs(a, f); fputs(b, f); fclose(f); MoveFileExW(t, p, MOVEFILE_REPLACE_EXISTING);
}
static void load(const wchar_t *p) {
  FILE *f = _wfopen(p, L"rb"); if (!f) return; fseek(f, 0, SEEK_END); long n = ftell(f); rewind(f); char *s = calloc(n + 1, 1); fread(s, 1, n, f); fclose(f);
  for (char *l = strtok(s, "\r\n"); l; l = strtok(0, "\r\n")) {
    if (l[0] == 'C' && l[1] == '|' && fx->flags & 32) { DWORD c = 0; if (CryptStringToBinaryA(l + 2, 0, CRYPT_STRING_BASE64, 0, &c, 0, 0) && c) { BYTE *d = malloc(c); CryptStringToBinaryA(l + 2, 0, CRYPT_STRING_BASE64, d, &c, 0, 0); fx->dispatcher(fx, 24, 1, c, d, 0); } }
    if (l[0] == 'P' && l[1] == '|' && !(fx->flags & 32)) { char *v = strrchr(l, '|'); if (v <= l + 2) continue; *v = 0; for (int i = 0; i < fx->numParams; i++) { char b[512] = {0}; fx->dispatcher(fx, 8, i, 0, b, 0); clean(b); if (!strcmp(b, l + 2)) fx->setParameter(fx, i, (float)atof(v + 1)); } }
  }
}
static LRESULT CALLBACK proc(HWND h, UINT m, WPARAM w, LPARAM l) { if (m == WM_CLOSE) { put(file, state(), ""); DestroyWindow(h); return 0; } if (m == WM_DESTROY) { PostQuitMessage(0); return 0; } return DefWindowProcW(h, m, w, l); }
int WINAPI wWinMain(HINSTANCE hi, HINSTANCE hp, PWSTR cl, int sh) {
  (void)hp; (void)cl; (void)sh; int n; wchar_t **a = CommandLineToArgvW(GetCommandLineW(), &n); if (n < 4) return 2;
  SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX); int edit = !lstrcmpW(a[1], L"edit");
  OleInitialize(0); wchar_t dir[MAX_PATH]; lstrcpynW(dir, a[2], MAX_PATH); wchar_t *sl = wcsrchr(dir, L'\\'); if (sl) { *sl = 0; SetDllDirectoryW(dir); }
  HMODULE m = LoadLibraryExW(a[2], 0, LOAD_WITH_ALTERED_SEARCH_PATH); if (!m) return GetLastError() == ERROR_BAD_EXE_FORMAT ? 3 : 4;
  AEffect *(*entry)(void *) = (void *)GetProcAddress(m, "VSTPluginMain"); if (!entry) return GetProcAddress(m, "GetPluginFactory") ? 6 : 5;
  fx = entry(host); if (!fx || fx->magic != 0x56737450) return 5;
  fx->dispatcher(fx, 0, 0, 0, 0, 0); fx->dispatcher(fx, 10, 0, 0, 0, 48000); fx->dispatcher(fx, 11, 0, 480, 0, 0);
  if (!edit) {
    char nm[512] = {0}, info[900]; fx->dispatcher(fx, 45, 0, 0, nm, 0); if (!nm[0]) fx->dispatcher(fx, 48, 0, 0, nm, 0); clean(nm);
    sprintf(info, "I|name|%s\nI|window|%d\nI|inputs|%d\nI|synth|%d\n", nm, fx->flags & 1, fx->numInputs, (fx->flags >> 8) & 1); put(a[3], info, state()); ExitProcess(0);
  }
  file = a[3]; load(a[3]); if (!(fx->flags & 1)) return 7;
  WNDCLASSW c = {0}; c.lpfnWndProc = proc; c.hInstance = hi; c.lpszClassName = L"PassbandVst"; c.hCursor = LoadCursorW(0, IDC_ARROW); c.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1); RegisterClassW(&c);
  wnd = CreateWindowExW(0, c.lpszClassName, n > 4 ? a[4] : L"Plugin", WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_CLIPCHILDREN, CW_USEDEFAULT, CW_USEDEFAULT, 640, 420, 0, 0, hi, 0);
  Rect16 *r = 0; fx->dispatcher(fx, 13, 0, 0, &r, 0); if (r) fit(r->right - r->left, r->bottom - r->top);
  fx->dispatcher(fx, 14, 0, 0, wnd, 0); r = 0; fx->dispatcher(fx, 13, 0, 0, &r, 0); if (r) fit(r->right - r->left, r->bottom - r->top);
  ShowWindow(wnd, SW_SHOW); SetForegroundWindow(wnd); SetTimer(0, 0, 30, 0);
  char *last = state(); int k = 0; MSG g;
  while (GetMessageW(&g, 0, 0, 0) > 0) {
    if (g.message == WM_TIMER && !g.hwnd) { fx->dispatcher(fx, 19, 0, 0, 0, 0); if (++k % 20 == 0) { char *s = state(); if (strcmp(s, last)) { put(a[3], s, ""); free(last); last = s; } else free(s); } }
    TranslateMessage(&g); DispatchMessageW(&g);
  }
  ExitProcess(0);
}
