#!/bin/sh
# Builds the plugin for Windows, and a native copy for the tests.
cd "$(dirname "$0")"; mkdir -p out
SRC="plugin.c rnnoise/src/denoise.c rnnoise/src/rnn.c rnnoise/src/rnn_data.c rnnoise/src/kiss_fft.c rnnoise/src/celt_lpc.c rnnoise/src/pitch.c"
F="-O3 -msse2 -ffast-math -fno-finite-math-only -Irnnoise/include -Wno-unused-result"
x86_64-w64-mingw32-gcc $F -shared -static -s -o out/PassbandMic.dll $SRC &&
x86_64-w64-mingw32-gcc -O2 -municode -mwindows -static -s -o out/PassbandVst.exe vsthost.c -lcrypt32 -lole32 -lshell32 -lcomctl32 -lgdi32 &&
x86_64-w64-mingw32-gcc -O2 -I. -Isdk -shared -static -s -o out/PassbandBridge.dll bridge.c -lole32 -luser32 &&
gcc $F -fPIC -shared -o out/libmic.so $SRC -lm
# The app itself links the same mixer for its own outputs.
for t in x86_64-w64-mingw32- ""; do d=out/lib${t:+win}; mkdir -p $d; (cd $d && rm -f *.o *.a; for f in $SRC; do ${t}gcc $F -I../../rnnoise/include -c ../../$f; done; ${t}ar rcs libpbmic.a *.o; rm -f *.o); done
