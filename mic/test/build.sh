#!/bin/sh
# Builds the test effects and the harness that drives the bridge the way Equalizer APO does. Run mic/build.sh first.
set -e; cd "$(dirname "$0")/.."; mkdir -p out/t
CC="x86_64-w64-mingw32-gcc -O2 -static -s"
$CC -DVST3 -shared -o out/t/test.vst3 test/plug.c; $CC -shared -o out/t/test.clap test/plug.c; $CC -municode -o out/t/drive.exe test/drive.c
cp out/PassbandBridge.dll out/PassbandVst.exe test/run.ps1 out/t/
