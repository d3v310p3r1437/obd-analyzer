# OBD Assistant telematics firmware (T2 device, ESP32-S3). ESP-IDF v5.x project.
# Build: idf.py set-target esp32s3 && idf.py build
cmake_minimum_required(VERSION 3.16)

# Firmware version (strict MAJOR.MINOR.PATCH, see components/ota). OTA refuses anything that is not newer.
set(PROJECT_VER "0.1.0")

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(obda_firmware)
