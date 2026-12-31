/* A model of the ESP32-C6 for tests in an emulator. The scenario is the byte at SCENARIO_ADDR in flash. */

#include "c6.h"

#include <esp_attr.h>
#include <esp_flash.h>
#include <esp_log.h>
#include <esp_system.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>

#include <string.h>

#define SCENARIO_ADDR 0x3FF000

enum {
  FACTORY,         // does not know its version; updates
  V2_12,           // 2.12.0: updates, needs activate()
  CURRENT,         // has the target version already; can be flashed again, needs activate()
  NEWER,           // 3.1.0
  NO_LINK,         // never answers
  REJECTS,         // 2.7.0: refuses the image in end()
  WRITE_FAILS,     // stops answering half way
  DEAD_AFTER,      // the new firmware does not start
  UNCHANGED_AFTER, // still the old version after the update
};

extern const uint8_t image_start[] asm("_binary_network_adapter_bin_start");
extern const uint8_t image_end[] asm("_binary_network_adapter_bin_end");

RTC_NOINIT_ATTR static uint32_t s_updated;  // survives esp_restart(), as the C6's flash does
static uint8_t s_scenario;
static size_t  s_received;
static bool    s_ended;

esp_err_t c6_connect(void) {
  if (esp_reset_reason() != ESP_RST_SW)
    s_updated = 0;
  ESP_ERROR_CHECK(esp_flash_read(NULL, &s_scenario, SCENARIO_ADDR, 1));
  if (s_scenario == 0xFF)
    s_scenario = FACTORY;
  ESP_LOGW("fake", "FAKE ESP32-C6, scenario %d", s_scenario);
  vTaskDelay(pdMS_TO_TICKS(300));
  return s_scenario == NO_LINK || (s_scenario == DEAD_AFTER && s_updated == 1) ? ESP_ERR_TIMEOUT : ESP_OK;
}

esp_err_t c6_get_version(c6_version_t *v) {
  if (s_scenario == CURRENT || (s_updated == 1 && s_scenario != UNCHANGED_AFTER)) {
    *v = (c6_version_t){2, 13, 1};
    return ESP_OK;
  }
  switch (s_scenario) {
    case V2_12:   *v = (c6_version_t){2, 12, 0}; return ESP_OK;
    case NEWER:   *v = (c6_version_t){3, 1, 0}; return ESP_OK;
    case REJECTS: *v = (c6_version_t){2, 7, 0}; return ESP_OK;
    default:      return ESP_FAIL;
  }
}

esp_err_t c6_ota_begin(void) {
  s_received = 0;
  return ESP_OK;
}

esp_err_t c6_ota_write(uint8_t *data, size_t len) {
  if (s_received + len > (size_t)(image_end - image_start) || memcmp(data, image_start + s_received, len) != 0)
    return ESP_ERR_INVALID_CRC;
  s_received += len;
  vTaskDelay(pdMS_TO_TICKS(5));  // a transfer that lasts a few seconds
  if (s_scenario == WRITE_FAILS && s_received > 600000)
    return ESP_ERR_TIMEOUT;
  return ESP_OK;
}

esp_err_t c6_ota_end(void) {
  if (s_received != (size_t)(image_end - image_start) || s_scenario == REJECTS)
    return ESP_ERR_INVALID_RESPONSE;
  s_ended = true;
  if (s_scenario != V2_12 && s_scenario != CURRENT)
    s_updated = 1;
  return ESP_OK;
}

esp_err_t c6_ota_activate(void) {
  if (!s_ended || (s_scenario != V2_12 && s_scenario != CURRENT))
    return ESP_ERR_INVALID_STATE;
  s_updated = 1;
  return ESP_OK;
}
