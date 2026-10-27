#!/bin/bash
# Builds the client for the demo (same-origin: the server serves it) into a
# side folder and swaps it in only if the build succeeds, so a broken build
# never leaves the running demo without a page.
set -e
cd "$(dirname "$0")/../client"
rm -rf build-next
REACT_APP_SERVER_URL= GENERATE_SOURCEMAP=false BUILD_PATH=build-next npx react-scripts build
rm -rf build-prev
[ -d build ] && mv build build-prev
mv build-next build
rm -rf build-prev
echo "demo build swapped in: $(ls build/static/js/main.*.js)"
