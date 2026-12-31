if(CONFIG_C6_FAKE)
    set(c6 "c6_fake.c")
else()
    set(c6 "c6_hosted.c")
endif()

idf_component_register(
    SRCS "main.c" ${c6}
    INCLUDE_DIRS "."
    # build.sh puts the ESP32-C6's firmware there
    EMBED_FILES "${CMAKE_CURRENT_LIST_DIR}/../../build/c6/network_adapter.bin"
    REQUIRES esp_event esp_app_format bootloader_support spi_flash
)
