idf_component_register(
    SRCS "src/cmd_whitelist.c" "src/cmd_validate.c" "src/cmd_json.c" "src/cmd_sms.c" "src/cmd_mqtt.c"
    INCLUDE_DIRS "include"
    PRIV_INCLUDE_DIRS "src"
    REQUIRES obda_common crypto
)
