# The pure-C sources are also built by the host tests (firmware/test/host). cmd_store_nvs.c and
# cmd_service_idf.c are the ESP-IDF glue (NVS, RTC memory, FreeRTOS, modem port, TWAI bus) and
# build only here; app_main starts them only with CONFIG_OBDA_CMD_PIPELINE (default off), and the
# CAN executor is wired in only with CONFIG_OBDA_CMD_CAN_EXECUTOR (default off).
idf_component_register(
    SRCS "src/cmd_whitelist.c" "src/cmd_validate.c" "src/cmd_json.c" "src/cmd_sms.c" "src/cmd_mqtt.c"
         "src/cmd_admin.c" "src/cmd_profile.c" "src/cmd_interlock.c" "src/cmd_plan.c" "src/cmd_limits.c"
         "src/cmd_clock.c" "src/cmd_pipeline.c" "src/cmd_exec.c" "src/cmd_startmod.c" "src/cmd_startmod_exec.c" "src/cmd_relay_start.c"
         "src/cmd_store_nvs.c" "src/cmd_service_idf.c"
    INCLUDE_DIRS "include"
    PRIV_INCLUDE_DIRS "src"
    REQUIRES obda_common crypto power can modem
    PRIV_REQUIRES nvs_flash esp_hw_support esp_rom esp_system freertos log esp_driver_gpio
)
