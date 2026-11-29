#!/bin/zsh
set -e
cd "$(dirname "$0")"
VERSION="$(cat VERSION)"
OUT="../build/LLMWidget.app"
rm -rf "$OUT"
mkdir -p "$OUT/Contents/MacOS"
swiftc -O -o "$OUT/Contents/MacOS/LLMWidget" Sources/main.swift -framework AppKit -framework WebKit
cat > "$OUT/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.jibdori.llmwidget</string>
<key>CFBundleName</key><string>LLMWidget</string>
<key>CFBundleExecutable</key><string>LLMWidget</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${VERSION}</string>
<key>CFBundleVersion</key><string>${VERSION}</string>
<key>LSUIElement</key><true/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
EOF
codesign --force --sign - "$OUT" >/dev/null 2>&1 || true
echo "built $OUT v$VERSION"
