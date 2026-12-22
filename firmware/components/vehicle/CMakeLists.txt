# Vehicle-state service. vstate.c, vread.c and vident.c are pure C and also built by the host tests
# (firmware/test/host); vehicle_service_idf.c is the ESP-IDF glue (locks, RTC memory, TWAI bus) and
# builds only here. app_main starts it only with CONFIG_OBDA_CMD_PIPELINE (default off); it sends
# read requests on the bus only with CONFIG_OBDA_CMD_CAN_EXECUTOR (default off).
idf_component_register(
    SRCS "src/vstate.c" "src/vread.c" "src/vident.c" "src/vehicle_service_idf.c"
    INCLUDE_DIRS "include"
    REQUIRES obda_common power gnss can cmd profiles
    PRIV_REQUIRES esp_hw_support esp_system freertos log esp_driver_gpio
)
