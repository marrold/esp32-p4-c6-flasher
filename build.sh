#!/bin/bash
# Builds the ESP32-C6 firmware, the flasher for the ESP32-P4 and the web page into site/.
# Needs ESP-IDF 5.5.7 in the environment; or: ./build.sh docker
#   ./build.sh fake   also builds the flasher with a model of the C6, for test/run.py
set -euo pipefail
cd "$(dirname "$0")"
HOSTED=2.13.1
IDF_IMAGE=espressif/idf:v5.5.7
VERSION=${VERSION:-$(git describe --tags --always --dirty 2>/dev/null || echo unknown)}   # shown on the page

if [ "${1:-}" = docker ]; then
  mkdir -p build   # or it would belong to root
  exec docker run --rm -e VERSION="$VERSION" -v "$PWD:/project" -w /project "$IDF_IMAGE" ./build.sh "${@:2}"
fi
mkdir -p build/c6 site

# --- ESP32-C6: Espressif's ESP-Hosted co-processor firmware, unchanged
if [ ! -d build/slave ]; then
  (cd build && idf.py create-project-from-example "espressif/esp_hosted=$HOSTED:slave")
fi
[ ! -f c6.dependencies.lock ] || cp c6.dependencies.lock build/slave/dependencies.lock
(cd build/slave && { [ -f sdkconfig ] || idf.py set-target esp32c6; } && idf.py build)
cp build/slave/dependencies.lock c6.dependencies.lock
cp build/slave/build/network_adapter.bin build/c6/
# DIO is a must: a QIO image (ESP-Hosted 2.1 to 2.8) on a C6 with an older bootloader makes the C6
# refuse every later update (espressif/esp-hosted-mcu issue 143)
grep -q '^CONFIG_ESPTOOLPY_FLASHMODE_DIO=y' build/slave/sdkconfig
(cd build/slave/build && esptool.py --chip esp32c6 merge_bin -o ../../c6/c6-complete.bin @flash_args)

# --- ESP32-P4
p4() {  # name, extra sdkconfig files
  local dir=build/$1 defaults="sdkconfig.defaults"
  for f in "${@:2}"; do defaults="$defaults;$f"; done
  (cd firmware && idf.py -B "../$dir" -DIDF_TARGET=esp32p4 -DSDKCONFIG="../$dir/sdkconfig" -DSDKCONFIG_DEFAULTS="$defaults" build)
  (cd "$dir" && esptool.py --chip esp32p4 merge_bin -o "$OLDPWD/build/flasher-$1.bin" @flash_args)
}
p4 v3 sdkconfig.v3
p4 v1 sdkconfig.v1
if [ "${1:-}" = fake ]; then
  p4 fake sdkconfig.v3 sdkconfig.fake
fi

# --- web page
rm -rf site && mkdir -p site/firmware && cp -r web/. site/
cp build/flasher-v3.bin build/flasher-v1.bin build/c6/c6-complete.bin site/firmware/
python3 - "$HOSTED" "$VERSION" <<'PY'
import hashlib, json, pathlib, sys
f = pathlib.Path("site/firmware")
def entry(name, **more):
    data = (f / name).read_bytes()
    return {"file": "firmware/" + name, "size": len(data), "sha256": hashlib.sha256(data).hexdigest(), **more}
json.dump({"version": sys.argv[2], "c6Version": sys.argv[1],
           "p4": [entry("flasher-v3.bin", minRev=300, maxRev=399), entry("flasher-v1.bin", minRev=100, maxRev=199)],
           "c6": entry("c6-complete.bin")}, open("site/manifest.json", "w"), indent=1)
PY
cat site/manifest.json
