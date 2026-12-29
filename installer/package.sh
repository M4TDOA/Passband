#!/bin/sh
# Collects the build into dist/ and makes the setup and portable zip.
set -e
cd "$(dirname "$0")/.."
R=target/x86_64-pc-windows-gnu/release
rm -rf dist; mkdir -p dist/Passband
cp $R/passband.exe dist/Passband/Passband.exe
cp $R/WebView2Loader.dll mic/out/PassbandVst.exe Licenses.txt LICENSE engine/* dist/Passband/
chmod 644 dist/Passband/*
(cd installer && makensis -V2 passband.nsi)
(cd dist && zip -qr Passband-Portable.zip Passband)
(cd dist && sha256sum Passband-Setup.exe Passband-Portable.zip > SHA256SUMS.txt)
