# The pure-C sources are also built by the host tests (firmware/test/host); modem_port_idf.c is
# the ESP-IDF glue (UART, GPIO, task) and builds only here.
idf_component_register(
    SRCS "src/modem.c" "src/modem_at.c" "src/modem_cmds.c" "src/modem_link.c" "src/modem_port_idf.c"
    INCLUDE_DIRS "include"
    REQUIRES obda_common
    PRIV_REQUIRES esp_driver_uart esp_driver_gpio esp_timer esp_hw_support
)
