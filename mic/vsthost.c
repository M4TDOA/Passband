/* PassbandVst: opens one plugin in its own process, so a crashing plugin cannot take Passband down.
   PassbandVst info <plugin> <outfile> [bridge] [id]            writes what the plugin is, plus its starting settings
   PassbandVst edit <plugin> <statefile> <title> [bridge]       shows the plugin's window and keeps the file up to date
   VST3 and CLAP plugins open through PassbandBridge.dll, the same way they run later. id picks one plugin from a file that holds several.
   File lines: I|name|value   C|base64   P|name|value   L|id|name */
#include <windows.h>
#include <wincrypt.h>
#include <shellapi.h>
#include <commctrl.h>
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
/* A plain window with one slider per parameter, for plugins that have none of their own */
static HWND *bars, *vals; static int rows, scroll;
#define ROW 34
static void say(int i) { char t[256] = {0}; wchar_t w[256]; fx->dispatcher(fx, 7, i, 0, t, 0); t[255] = 0; if (!t[0]) sprintf(t, "%d%%", (int)(fx->getParameter(fx, i) * 100 + 0.5f)); MultiByteToWideChar(CP_UTF8, 0, t, -1, w, 255); w[255] = 0; SetWindowTextW(vals[i], w); }
static void sliders(HWND h, HINSTANCE hi) {
  INITCOMMONCONTROLSEX ic = {sizeof ic, ICC_BAR_CLASSES}; InitCommonControlsEx(&ic); HFONT f = CreateFontW(-15, 0, 0, 0, FW_NORMAL, 0, 0, 0, DEFAULT_CHARSET, 0, 0, CLEARTYPE_QUALITY, 0, L"Segoe UI");
  rows = fx->numParams > 400 ? 400 : fx->numParams; bars = calloc(rows, sizeof *bars); vals = calloc(rows, sizeof *vals);
  for (int i = 0; i < rows; i++) {
    char n[512] = {0}; wchar_t w[256]; fx->dispatcher(fx, 8, i, 0, n, 0); n[255] = 0; MultiByteToWideChar(CP_UTF8, 0, n, -1, w, 255); w[255] = 0; int y = 10 + i * ROW;
    HWND l = CreateWindowExW(0, L"STATIC", w, WS_CHILD | WS_VISIBLE | SS_ENDELLIPSIS | SS_NOPREFIX, 14, y + 5, 170, 22, h, 0, hi, 0); bars[i] = CreateWindowExW(0, TRACKBAR_CLASSW, w, WS_CHILD | WS_VISIBLE | WS_TABSTOP | TBS_HORZ | TBS_NOTICKS, 188, y, 240, 30, h, (HMENU)(intptr_t)(1000 + i), hi, 0);
    vals[i] = CreateWindowExW(0, L"STATIC", L"", WS_CHILD | WS_VISIBLE | SS_ENDELLIPSIS | SS_NOPREFIX, 436, y + 5, 110, 22, h, 0, hi, 0); SendMessageW(l, WM_SETFONT, (WPARAM)f, 0); SendMessageW(vals[i], WM_SETFONT, (WPARAM)f, 0);
    SendMessageW(bars[i], TBM_SETRANGE, 0, MAKELPARAM(0, 1000)); SendMessageW(bars[i], TBM_SETPAGESIZE, 0, 50); SendMessageW(bars[i], TBM_SETPOS, 1, (int)(fx->getParameter(fx, i) * 1000 + 0.5f)); say(i);
  }
  int all = rows * ROW + 20, see = all > 560 ? 560 : all; fit(560 + (all > see ? GetSystemMetrics(SM_CXVSCROLL) : 0), see);
  SCROLLINFO s = {sizeof s, SIF_RANGE | SIF_PAGE, 0, all - 1, (UINT)see, 0, 0}; SetScrollInfo(h, SB_VERT, &s, TRUE); if (all <= see) ShowScrollBar(h, SB_VERT, FALSE);
}
static LRESULT CALLBACK proc(HWND h, UINT m, WPARAM w, LPARAM l) { if (m == WM_CLOSE) { fx->dispatcher(fx, 19, 0, 0, 0, 0); put(file, state(), ""); if (fx->flags & 1) fx->dispatcher(fx, 15, 0, 0, 0, 0); DestroyWindow(h); return 0; }
  if (m == WM_HSCROLL && rows) for (int i = 0; i < rows; i++) if (bars[i] == (HWND)l) { fx->setParameter(fx, i, SendMessageW(bars[i], TBM_GETPOS, 0, 0) / 1000.f); say(i); }
  if ((m == WM_VSCROLL || m == WM_MOUSEWHEEL) && rows) {
    SCROLLINFO s = {sizeof s, SIF_ALL, 0, 0, 0, 0, 0}; GetScrollInfo(h, SB_VERT, &s); int y = s.nPos, c = LOWORD(w);
    if (m == WM_MOUSEWHEEL) y -= GET_WHEEL_DELTA_WPARAM(w) / 2; else y = c == SB_LINEUP ? y - ROW : c == SB_LINEDOWN ? y + ROW : c == SB_PAGEUP ? y - (int)s.nPage : c == SB_PAGEDOWN ? y + (int)s.nPage : c == SB_THUMBTRACK ? s.nTrackPos : y;
    s.fMask = SIF_POS; s.nPos = y; SetScrollInfo(h, SB_VERT, &s, TRUE); GetScrollInfo(h, SB_VERT, &s); if (s.nPos != scroll) { ScrollWindowEx(h, 0, scroll - s.nPos, 0, 0, 0, 0, SW_SCROLLCHILDREN | SW_INVALIDATE | SW_ERASE); scroll = s.nPos; } return 0;
  }
  if (m == WM_CTLCOLORSTATIC) return (LRESULT)GetSysColorBrush(COLOR_WINDOW); if (m == WM_DESTROY) { PostQuitMessage(0); return 0; } return DefWindowProcW(h, m, w, l); }
typedef struct { char *o; size_t n, cap; int effects, all; } List;
static void each(void *x, const char *id, const char *name, int effect) {
  List *l = x; l->all++; if (!effect) return; l->effects++; char a[256], b[256]; snprintf(a, 256, "%s", id); snprintf(b, 256, "%s", name); clean(a); clean(b);
  if (l->n + 600 > l->cap) l->o = realloc(l->o, l->cap += 1 << 16); l->n += sprintf(l->o + l->n, "L|%s|%s\n", a, b);
}
static size_t lump(BYTE *d, const char *s) { DWORD n = (DWORD)strlen(s); memcpy(d, &n, 4); memcpy(d + 4, s, n); return n + 4; }
int WINAPI wWinMain(HINSTANCE hi, HINSTANCE hp, PWSTR cl, int sh) {
  (void)hp; (void)cl; (void)sh; int n; wchar_t **a = CommandLineToArgvW(GetCommandLineW(), &n); if (n < 4) return 2;
  SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX); int edit = !lstrcmpW(a[1], L"edit");
  OleInitialize(0); wchar_t dir[MAX_PATH]; lstrcpynW(dir, a[2], MAX_PATH); wchar_t *sl = wcsrchr(dir, L'\\'); if (sl) { *sl = 0; SetDllDirectoryW(dir); }
  const wchar_t *dot = wcsrchr(a[2], L'.'), *via = n > (edit ? 5 : 4) ? a[edit ? 5 : 4] : L""; int k = dot && !_wcsicmp(dot, L".vst3") ? 1 : dot && !_wcsicmp(dot, L".clap") ? 2 : 0, (*error)(AEffect *) = 0, (*ready)(AEffect *, float, int) = 0; if (k && !*via) return 4;
  HMODULE m = LoadLibraryExW(k ? via : a[2], 0, LOAD_WITH_ALTERED_SEARCH_PATH); if (!m) return GetLastError() == ERROR_BAD_EXE_FORMAT ? 3 : 4;
  AEffect *(*entry)(void *) = (void *)GetProcAddress(m, "VSTPluginMain"); if (!entry) return GetProcAddress(m, "GetPluginFactory") ? 6 : 5;
  fx = entry(host); if (!fx || fx->magic != 0x56737450) return 5;
  fx->dispatcher(fx, 0, 0, 0, 0, 0); fx->dispatcher(fx, 10, 0, 0, 0, 48000); fx->dispatcher(fx, 11, 0, 480, 0, 0);
  if (k) { error = (void *)GetProcAddress(m, "PassbandError"); ready = (void *)GetProcAddress(m, "PassbandReady"); }
  if (k && !edit) {
    int (*list)(const wchar_t *, void (*)(void *, const char *, const char *, int), void *) = (void *)GetProcAddress(m, "PassbandList"); List l = {calloc(1 << 16, 1), 0, 1 << 16, 0, 0}; int e = list(a[2], each, &l); if (e) ExitProcess(e);
    const wchar_t *id = n > 5 ? a[5] : L""; if (!l.effects) { put(a[3], "I|synth|1\n", ""); ExitProcess(l.all ? 0 : 5); } if (!*id && l.effects > 1) { put(a[3], l.o, ""); ExitProcess(20); }
    char path[2400], i8[600]; WideCharToMultiByte(CP_UTF8, 0, a[2], -1, path, 2400, 0, 0); WideCharToMultiByte(CP_UTF8, 0, id, -1, i8, 600, 0, 0); BYTE c[3200]; memcpy(c, "PBX1", 4); c[4] = (BYTE)k; size_t t = 5; t += lump(c + t, path); t += lump(c + t, i8); t += lump(c + t, ""); t += lump(c + t, "");
    fx->dispatcher(fx, 24, 1, (intptr_t)t, c, 0);
  }
  if (!edit) {
    int late = k ? ready(fx, 48000, 480) : fx->initialDelay; if (k && error(fx)) ExitProcess(error(fx));
    char nm[512] = {0}, info[900]; fx->dispatcher(fx, 45, 0, 0, nm, 0); if (!nm[0]) fx->dispatcher(fx, 48, 0, 0, nm, 0); clean(nm);
    sprintf(info, "I|name|%s\nI|window|%d\nI|inputs|%d\nI|synth|%d\nI|delay|%d\n", nm, fx->flags & 1 || fx->numParams > 0, fx->numInputs, (fx->flags >> 8) & 1, late); put(a[3], info, state()); ExitProcess(0);
  }
  file = a[3]; load(a[3]); if (k && error(fx)) ExitProcess(error(fx)); if (!(fx->flags & 1) && fx->numParams < 1) return 7;
  WNDCLASSW c = {0}; c.lpfnWndProc = proc; c.hInstance = hi; c.lpszClassName = L"PassbandVst"; c.hCursor = LoadCursorW(0, IDC_ARROW); c.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1); RegisterClassW(&c);
  wnd = CreateWindowExW(0, c.lpszClassName, n > 4 ? a[4] : L"Plugin", WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_CLIPCHILDREN | (fx->flags & 1 ? 0 : WS_VSCROLL), CW_USEDEFAULT, CW_USEDEFAULT, 640, 420, 0, 0, hi, 0);
  if (fx->flags & 1) {
    Rect16 *r = 0; fx->dispatcher(fx, 13, 0, 0, &r, 0); if (r) fit(r->right - r->left, r->bottom - r->top);
    fx->dispatcher(fx, 14, 0, 0, wnd, 0); r = 0; fx->dispatcher(fx, 13, 0, 0, &r, 0); if (r) fit(r->right - r->left, r->bottom - r->top);
  } else sliders(wnd, hi);
  ShowWindow(wnd, SW_SHOW); SetForegroundWindow(wnd); if (rows) SetFocus(bars[0]); SetTimer(0, 0, 30, 0);
  char *last = state(); int beat = 0; MSG g;
  while (GetMessageW(&g, 0, 0, 0) > 0) {
    if (g.message == WM_TIMER && !g.hwnd) { fx->dispatcher(fx, 19, 0, 0, 0, 0); if (++beat % 20 == 0) { char *s = state(); if (strcmp(s, last)) { put(a[3], s, ""); free(last); last = s; } else free(s); } }
    if (rows && IsDialogMessageW(wnd, &g)) continue;
    TranslateMessage(&g); DispatchMessageW(&g);
  }
  ExitProcess(0);
}
