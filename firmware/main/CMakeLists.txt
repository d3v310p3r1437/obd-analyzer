idf_component_register(
    SRCS "main.c"
    INCLUDE_DIRS "."
    REQUIRES obda_common power modem can kline gnss imu cmd crypto ota esp_app_format
)
