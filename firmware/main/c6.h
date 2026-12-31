/* The ESP32-C6, as seen from the ESP32-P4: over ESP-Hosted (c6_hosted.c) or a model (c6_fake.c). */

#pragma once

#include <esp_err.h>

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
  uint32_t major, minor, patch;
} c6_version_t;

/* Resets the C6 and waits until its firmware answers on the SDIO link. */
esp_err_t c6_connect(void);

/* The version of the running firmware. Fails with firmware too old to know the question
   (before about 1.0; the one many boards are delivered with). */
esp_err_t c6_get_version(c6_version_t *v);

/* The update goes to the C6's unused firmware slot. end() makes the C6 check the image. */
esp_err_t c6_ota_begin(void);
esp_err_t c6_ota_write(uint8_t *data, size_t len);
esp_err_t c6_ota_end(void);

/* Selects the new slot. Only for running firmware from 2.6.0; older firmware does it in end(). */
esp_err_t c6_ota_activate(void);
