# ESP32-P4 WiFi chip updater

Many ESP32-P4 boards get their WiFi from an ESP32-C6 that runs Espressif's [ESP-Hosted](https://github.com/espressif/esp-hosted-mcu) firmware, and often come with a very old version of it. [This web page](https://marrold.github.io/esp32-p4-c6-flasher/) updates that firmware through the board's USB cable, without wires to the ESP32-C6:

1. it saves the program on the ESP32-P4, unless you skip that
2. it flashes a temporary program onto the ESP32-P4, which sends the new firmware to the ESP32-C6 over SDIO
3. the temporary program restarts both chips and asks the ESP32-C6 for its version. Only the expected answer counts as success
4. it restores your program, unless you skip that

The page needs Chrome, Edge or Opera on a computer. It installs ESP-Hosted 2.13.1.

## Boards

The ESP32-C6 has to be connected as on Espressif's ESP32-P4-Function-EV-Board:

| Signal | ESP32-P4 pin |
| --- | --- |
| SDIO CLK, CMD | GPIO 18, 19 |
| SDIO D0 to D3 | GPIO 14 to 17 |
| ESP32-C6 reset | GPIO 54 |

The Waveshare ESP32-P4-Module-DEV-KIT is one of these boards. Some, such as the M5Stack Tab5, use other pins and are not supported. Chip revisions v1.x and v3.x have their own builds, and the page picks the right one.

**Status:** has updated the ESP32-C6 on a Waveshare ESP32-P4-Module-DEV-KIT (ESP32-P4 v3.2) from its factory firmware. Every kind of failure is tested in an emulator with a model of the ESP32-C6. Chip revision v1.x has only been tested in the emulator.

## Risks

- The page can't save or bring back the old ESP32-C6 firmware. To keep a copy, read the chip by cable before the update: connect it as described below and run `esptool --chip esp32c6 --port PORT read-flash 0 ALL c6-stock.bin`.
- If the transfer fails, the ESP32-C6 keeps its old firmware.
- If the new firmware is installed but doesn't start, the ESP32-C6 has to be repaired by cable.
- ESP32-C6 firmware 2.1 to 2.8 that was itself installed over an older version may refuse every update ([issue 143](https://github.com/espressif/esp-hosted-mcu/issues/143)). That also needs the cable. This updater goes straight to a version without the fault.

## Repairing the ESP32-C6 by cable

You need a USB-serial adapter with 3.3 V signals and access to the ESP32-C6's serial pins. On the Waveshare ESP32-P4-Module-DEV-KIT they are on connector P2 (SH1.0, 4 pins). These steps follow from the board's schematic and have not been tried:

| P2 pin | Signal | Connect to |
| --- | --- | --- |
| 1 | C6_U0TXD | adapter RX |
| 2 | C6_U0RXD | adapter TX |
| 3 | GND | adapter GND |
| 4 | C6_IO9 | GND, while the board starts |

1. Unplug the board and connect the pins as above, with pin 4 to GND.
2. Hold the board's BOOT button while you plug in its power, so that the ESP32-P4 stays in download mode and leaves the ESP32-C6 alone.
3. Download `c6-complete.bin` from the page and run `esptool --chip esp32c6 --port PORT write-flash 0x0 c6-complete.bin` with the adapter's port.
4. Disconnect the pins and restart the board. The page can then confirm the version.

## Building

```sh
./build.sh docker                          # ESP-IDF 5.5.7 in Docker; result in site/
python3 -m http.server -d site 8000        # then open http://localhost:8000
```

`firmware/` is the temporary program, `web/` the page. The ESP32-C6 firmware is the example `slave` of the component `espressif/esp_hosted`, unchanged; its version is `HOSTED` at the top of `build.sh`, and must match `firmware/main/idf_component.yml`.

`test/run.py` checks the program in [Espressif's emulator](https://github.com/espressif/esp-emulator), and `test/page.py` the whole page in Chromium against the emulator. To run them:

```sh
./build.sh docker fake && test/setup.sh && . build/test-tools/env
pip install -r test/requirements.txt && playwright install chromium
test/run.py
test/page.py
```

## Releasing

GitHub Actions builds and tests every pull request and every push to `main`, and publishes nothing. A version tag on `main` makes a release: the same build and tests, then a GitHub release with the firmware files, and then that build becomes the public page. So the page always is the latest release.

```sh
git tag -a v1.2.0 -m v1.2.0 && git push origin v1.2.0
```

Versions belong to the updater, not to ESP-Hosted. Raise the first number when boards lose support or the page works differently, the second for a new ESP-Hosted version or feature, the third for fixes. Try a new ESP-Hosted version on a real board before tagging it: the tests only have a model of the ESP32-C6.

To take a bad release back, revert the change on `main` and tag that as the next version.

## Licence

Apache License 2.0. The licences of the parts it contains are listed in [web/licenses.html](web/licenses.html).
