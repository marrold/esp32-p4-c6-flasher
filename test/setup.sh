#!/bin/bash
# Gets what the tests need into build/test-tools: Espressif's emulator, checked against its known hash, and the
# ROM of the older ESP32-P4 from the ESP-IDF image. Then:  . build/test-tools/env
set -euo pipefail
cd "$(dirname "$0")/.."
EMU=1.7.0
EMU_COMMIT=b6a3fa9c29d4c1f4ae53bf5849239dbc34f92b08
EMU_NAME=esp-emu-$EMU-x86_64-unknown-linux-gnu
T=build/test-tools
mkdir -p $T
curl -fsSL --retry 3 -o $T/emu.tgz "https://github.com/espressif/esp-emulator/releases/download/v$EMU/$EMU_NAME.tar.gz"
curl -fsSL --retry 3 -o $T/make-efuse.py "https://raw.githubusercontent.com/espressif/esp-emulator/$EMU_COMMIT/tools/make-efuse.py"
sha256sum -c - <<SUMS
1f76d0a7857846cbbb5d2f0c2ab56bc1c3109097722e003b859b9c6b544dc95d  $T/emu.tgz
5685ff8ab7f32471beeacee820377e86645b913bb870a1be107685dfc0d88d44  $T/make-efuse.py
SUMS
tar xzf $T/emu.tgz -C $T
docker run --rm --entrypoint sh "$(sed -n 's/^IDF_IMAGE=//p' build.sh)" -c 'cat /opt/esp/tools/esp-rom-elfs/*/esp32p4_rev0_rom.elf' > $T/p4-v1-rom.elf
cat > $T/env <<ENV
export ESP_EMU=$PWD/$T/$EMU_NAME/esp-emu MAKE_EFUSE=$PWD/$T/make-efuse.py P4_V1_ROM=$PWD/$T/p4-v1-rom.elf
ENV
[ -x "$T/$EMU_NAME/esp-emu" ] && [ -s $T/p4-v1-rom.elf ]
