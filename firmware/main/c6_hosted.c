#include "c6.h"

#include <esp_event.h>
#include <esp_hosted.h>
#include <esp_hosted_api_types.h>
#include <esp_hosted_event.h>
#include <esp_hosted_ota.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>

static SemaphoreHandle_t s_up;

static void on_transport_up(void *arg, esp_event_base_t base, int32_t id, void *data) { xSemaphoreGive(s_up); }

esp_err_t c6_connect(void) {
  s_up = xSemaphoreCreateBinary();
  ESP_ERROR_CHECK(esp_event_loop_create_default());
  ESP_ERROR_CHECK(esp_event_handler_register(ESP_HOSTED_EVENT, ESP_HOSTED_EVENT_TRANSPORT_UP, on_transport_up, NULL));
  if (esp_hosted_init() != ESP_OK)
    return ESP_FAIL;
  // Its result does not say whether the C6 answered (2.13.1 returns ESP_OK either way): the event does.
  for (int attempt = 0; attempt < 3; attempt++) {
    esp_hosted_connect_to_slave();
    if (xSemaphoreTake(s_up, pdMS_TO_TICKS(5000)) == pdTRUE)
      return ESP_OK;
  }
  return ESP_ERR_TIMEOUT;
}

esp_err_t c6_get_version(c6_version_t *v) {
  esp_hosted_coprocessor_fwver_t f   = {0};
  const esp_err_t                err = esp_hosted_get_coprocessor_fwversion(&f);
  if (err != ESP_OK)
    return err;
  if (f.major1 == 0 && f.minor1 == 0 && f.patch1 == 0)
    return ESP_ERR_NOT_SUPPORTED;
  *v = (c6_version_t){f.major1, f.minor1, f.patch1};
  return ESP_OK;
}

esp_err_t c6_ota_begin(void) { return esp_hosted_slave_ota_begin(); }
esp_err_t c6_ota_write(uint8_t *data, size_t len) { return esp_hosted_slave_ota_write(data, len); }
esp_err_t c6_ota_end(void) { return esp_hosted_slave_ota_end(); }
esp_err_t c6_ota_activate(void) { return esp_hosted_slave_ota_activate(); }
