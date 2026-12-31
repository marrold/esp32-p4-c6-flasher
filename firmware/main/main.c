/*
   Runs once on an ESP32-P4 to update the ESP-Hosted firmware of the ESP32-C6 next to it.

     1. reach the C6 over SDIO and ask for its version
     2. send the embedded firmware into the C6's unused slot, let the C6 check it
     3. restart, which resets the C6 too
     4. ask for the version again: only the expected answer counts as success

   Progress goes to the console as lines "@C6 {json}", which the web page reads (web/app.js):

     start    target, p4rev
     link     (the C6 answers)
     version  c6: "2.12.0", or null when the firmware is too old to say
     progress done, total (bytes)
     restart  (the image was accepted)
     result   status: updated | current | newer | failed; from, c6: versions or null;
              failed also has step: link | begin | write | end | activate | restart | version, and error
*/

#include "c6.h"

#include <esp_app_desc.h>
#include <esp_app_format.h>
#include <esp_attr.h>
#include <esp_chip_info.h>
#include <esp_flash.h>
#include <esp_log.h>
#include <esp_system.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>

#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#define CHUNK          1400        // what one ESP-Hosted request carries, also with old firmware
#define PENDING        0x43365550  // "the update was accepted; check it"
#define VERIFY_BOOTS   3
#define FORCE_ADDR     0x1F000     // unused flash below the app: the web page puts FORCE here to flash the same version again
#define FORCE          0x46

extern const uint8_t image_start[] asm("_binary_network_adapter_bin_start");
extern const uint8_t image_end[] asm("_binary_network_adapter_bin_end");

/* Kept through esp_restart(). Contents are random after power-on, hence the check of the reset reason. */
RTC_NOINIT_ATTR static struct {
  uint32_t     pending;
  uint32_t     boots;
  bool         from_known;
  c6_version_t from;
} s_state;

static void report(const char *fmt, ...) {
  char    line[256];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(line, sizeof(line), fmt, ap);
  va_end(ap);
  printf("\n@C6 %s\n", line);
  fflush(stdout);
}

/* "2.13.1" with quotes, or null */
static const char *json_version(bool known, c6_version_t v, char *buf, size_t size) {
  if (!known)
    return "null";
  snprintf(buf, size, "\"%u.%u.%u\"", (unsigned)v.major, (unsigned)v.minor, (unsigned)v.patch);
  return buf;
}

static int compare(c6_version_t a, c6_version_t b) {
  if (a.major != b.major)
    return a.major > b.major ? 1 : -1;
  if (a.minor != b.minor)
    return a.minor > b.minor ? 1 : -1;
  return a.patch == b.patch ? 0 : a.patch > b.patch ? 1 : -1;
}

/* The end of the run. Repeated, for a page that has to open the serial port again after the restart. */
static void __attribute__((noreturn)) finish(const char *status, bool known, c6_version_t now, const char *step, esp_err_t err) {
  char from[24], c6[24];
  s_state.pending = 0;
  for (;;) {
    if (step)
      report("{\"event\":\"result\",\"status\":\"%s\",\"from\":%s,\"c6\":%s,\"step\":\"%s\",\"error\":\"%s\"}", status,
             json_version(s_state.from_known, s_state.from, from, sizeof(from)), json_version(known, now, c6, sizeof(c6)),
             step, esp_err_to_name(err));
    else
      report("{\"event\":\"result\",\"status\":\"%s\",\"from\":%s,\"c6\":%s}", status,
             json_version(s_state.from_known, s_state.from, from, sizeof(from)), json_version(known, now, c6, sizeof(c6)));
    vTaskDelay(pdMS_TO_TICKS(3000));
  }
}

static bool ask_version(c6_version_t *v, int attempts) {
  for (int i = 0; i < attempts; i++) {
    if (c6_get_version(v) == ESP_OK)
      return true;
    vTaskDelay(pdMS_TO_TICKS(500));
  }
  return false;
}

/* After the restart: does the C6 run the new firmware? */
static void __attribute__((noreturn)) verify(c6_version_t target) {
  c6_version_t now = {0};
  s_state.boots++;
  esp_err_t  err   = c6_connect();
  const bool known = err == ESP_OK && ask_version(&now, 5);
  if (known && compare(now, target) == 0)
    finish("updated", true, now, NULL, ESP_OK);
  if (!known && s_state.boots < VERIFY_BOOTS)
    esp_restart();   // a C6 that did not come up in time gets another reset
  if (err != ESP_OK)
    finish("failed", false, now, "restart", err);
  finish("failed", known, now, "version", ESP_ERR_INVALID_VERSION);
}

void app_main(void) {
  // the version of the embedded image, from the image itself
  const esp_app_desc_t *desc =
      (const esp_app_desc_t *)(image_start + sizeof(esp_image_header_t) + sizeof(esp_image_segment_header_t));
  c6_version_t target;
  unsigned     major, minor, patch;
  if (desc->magic_word != ESP_APP_DESC_MAGIC_WORD || sscanf(desc->version, "%u.%u.%u", &major, &minor, &patch) != 3) {
    ESP_LOGE("flasher", "built without a usable ESP32-C6 image");
    return;
  }
  target = (c6_version_t){major, minor, patch};

  esp_chip_info_t chip;
  esp_chip_info(&chip);
  report("{\"event\":\"start\",\"target\":\"%u.%u.%u\",\"p4rev\":%d}", major, minor, patch, chip.revision);

  if (esp_reset_reason() == ESP_RST_SW && s_state.pending == PENDING)
    verify(target);
  memset(&s_state, 0, sizeof(s_state));

  const c6_version_t none = {0};
  esp_err_t          err  = c6_connect();
  if (err != ESP_OK)
    finish("failed", false, none, "link", err);
  report("{\"event\":\"link\"}");

  c6_version_t now = {0};
  char         buf[24];
  s_state.from_known = ask_version(&now, 2);
  s_state.from       = now;
  report("{\"event\":\"version\",\"c6\":%s}", json_version(s_state.from_known, now, buf, sizeof(buf)));
  uint8_t    force = 0;
  const int  order = s_state.from_known ? compare(now, target) : -1;
  if (order > 0)
    finish("newer", true, now, NULL, ESP_OK);
  if (order == 0 && (esp_flash_read(NULL, &force, FORCE_ADDR, 1) != ESP_OK || force != FORCE))
    finish("current", true, now, NULL, ESP_OK);

  // Nothing before activate() (or end(), with old firmware) changes what the C6 starts next time.
  if ((err = c6_ota_begin()) != ESP_OK)
    finish("failed", s_state.from_known, now, "begin", err);
  static uint8_t chunk[CHUNK];
  const size_t   total = image_end - image_start;
  int            shown = -1;
  for (size_t done = 0; done < total;) {
    const size_t len = total - done < CHUNK ? total - done : CHUNK;
    memcpy(chunk, image_start + done, len);
    if ((err = c6_ota_write(chunk, len)) != ESP_OK)
      finish("failed", s_state.from_known, now, "write", err);
    done += len;
    const int percent = (int)(done * 100 / total);
    if (percent != shown) {
      shown = percent;
      report("{\"event\":\"progress\",\"done\":%u,\"total\":%u}", (unsigned)done, (unsigned)total);
    }
  }
  if ((err = c6_ota_end()) != ESP_OK)
    finish("failed", s_state.from_known, now, "end", err);
  const c6_version_t has_activate = {2, 6, 0};
  if (s_state.from_known && compare(now, has_activate) >= 0 && (err = c6_ota_activate()) != ESP_OK)
    finish("failed", true, now, "activate", err);

  s_state.pending = PENDING;
  s_state.boots   = 0;
  report("{\"event\":\"restart\"}");
  vTaskDelay(pdMS_TO_TICKS(2500));
  esp_restart();
}
