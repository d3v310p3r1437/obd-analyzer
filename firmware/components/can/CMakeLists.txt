# isotp.c and can.c are pure C and also built by the host tests (firmware/test/host);
# can_twai_idf.c is the ESP-IDF TWAI glue (bus port, bus lock) and builds only here.
idf_component_register(
    SRCS "src/can.c" "src/isotp.c" "src/can_twai_idf.c"
    INCLUDE_DIRS "include"
    REQUIRES obda_common
    PRIV_REQUIRES driver esp_timer freertos log
)
