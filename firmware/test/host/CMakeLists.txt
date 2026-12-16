# Host unit tests for the hardware-free parts of the firmware components (Unity + CTest).
#   cmake -B build && cmake --build build && ctest --test-dir build --output-on-failure
# Unity is fetched at a pinned tag. To build offline, point OBDA_UNITY_DIR at a Unity checkout
# (for example $IDF_PATH/components/unity/unity): cmake -B build -DOBDA_UNITY_DIR=/path/to/unity
# mbedTLS (the crypto component's backend, same 3.6 line as ESP-IDF v5.4) is fetched as a pinned
# release tarball; OBDA_MBEDTLS_DIR points at a local mbedTLS 3.6 source tree instead.
# OpenSSL (libssl-dev) is needed only by test_mqtt, as a TEST-ONLY Ed25519 verifier: the firmware
# has no Ed25519 yet (docs/OWNER-ACTIONS.md section 1) and fails closed.
cmake_minimum_required(VERSION 3.16)
project(obda_firmware_host_tests C)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_C_EXTENSIONS OFF)

option(OBDA_SANITIZE "Build with AddressSanitizer and UndefinedBehaviorSanitizer" ON)
set(OBDA_UNITY_DIR "" CACHE PATH "Unity source directory (empty = fetch the pinned tag)")
set(OBDA_MBEDTLS_DIR "" CACHE PATH "mbedTLS 3.6 source directory (empty = fetch the pinned release)")

if(OBDA_UNITY_DIR)
  add_library(unity STATIC "${OBDA_UNITY_DIR}/src/unity.c")
  target_include_directories(unity PUBLIC "${OBDA_UNITY_DIR}/src")
else()
  include(FetchContent)
  FetchContent_Declare(
    unity
    GIT_REPOSITORY https://github.com/ThrowTheSwitch/Unity.git
    GIT_TAG v2.6.1
    GIT_SHALLOW TRUE
  )
  FetchContent_MakeAvailable(unity) # defines the `unity` library target
endif()

# mbedTLS: only the mbedcrypto library is built, with its default configuration (HKDF on).
set(ENABLE_TESTING OFF CACHE BOOL "" FORCE)
set(ENABLE_PROGRAMS OFF CACHE BOOL "" FORCE)
set(MBEDTLS_FATAL_WARNINGS OFF CACHE BOOL "" FORCE)
set(USE_SHARED_MBEDTLS_LIBRARY OFF CACHE BOOL "" FORCE)
set(USE_STATIC_MBEDTLS_LIBRARY ON CACHE BOOL "" FORCE)
if(OBDA_MBEDTLS_DIR)
  add_subdirectory("${OBDA_MBEDTLS_DIR}" mbedtls EXCLUDE_FROM_ALL)
else()
  include(FetchContent)
  FetchContent_Declare(
    mbedtls
    URL https://github.com/Mbed-TLS/mbedtls/releases/download/mbedtls-3.6.2/mbedtls-3.6.2.tar.bz2
    URL_HASH SHA256=8b54fb9bcf4d5a7078028e0520acddefb7900b3e66fec7f7175bb5b7d85ccdca
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
    EXCLUDE_FROM_ALL
  )
  FetchContent_MakeAvailable(mbedtls) # defines the `mbedcrypto` library target
endif()

set(OBDA_WARNINGS -Wall -Wextra -Wpedantic -Wconversion -Wsign-conversion -Wshadow -Werror)
set(COMPONENTS_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../components")

# Production sources that build without ESP-IDF. Component glue that needs IDF stays out.
# The firmware's Ed25519 (crypto_ed25519_unavailable.c, always fails) is a separate library so
# that test_mqtt can link the test-only OpenSSL verifier in its place.
add_library(obda_components STATIC
  "${COMPONENTS_DIR}/obda_common/src/obda_err.c"
  "${COMPONENTS_DIR}/obda_common/src/b64url.c"
  "${COMPONENTS_DIR}/power/src/power.c"
  "${COMPONENTS_DIR}/modem/src/modem.c"
  "${COMPONENTS_DIR}/can/src/can.c"
  "${COMPONENTS_DIR}/kline/src/kline.c"
  "${COMPONENTS_DIR}/gnss/src/gnss.c"
  "${COMPONENTS_DIR}/imu/src/imu.c"
  "${COMPONENTS_DIR}/cmd/src/cmd_whitelist.c"
  "${COMPONENTS_DIR}/cmd/src/cmd_validate.c"
  "${COMPONENTS_DIR}/cmd/src/cmd_json.c"
  "${COMPONENTS_DIR}/cmd/src/cmd_sms.c"
  "${COMPONENTS_DIR}/cmd/src/cmd_mqtt.c"
  "${COMPONENTS_DIR}/crypto/src/crypto_mbedtls.c"
  "${COMPONENTS_DIR}/ota/src/ota_version.c"
)
foreach(component obda_common power modem can kline gnss imu cmd crypto ota)
  target_include_directories(obda_components PUBLIC "${COMPONENTS_DIR}/${component}/include")
endforeach()
target_include_directories(obda_components PRIVATE "${COMPONENTS_DIR}/cmd/src")
target_compile_options(obda_components PRIVATE ${OBDA_WARNINGS})
target_link_libraries(obda_components PUBLIC mbedcrypto)

set(OBDA_CRYPTO_INCLUDES "${COMPONENTS_DIR}/crypto/include" "${COMPONENTS_DIR}/obda_common/include")
add_library(obda_ed25519_firmware STATIC "${COMPONENTS_DIR}/crypto/src/crypto_ed25519_unavailable.c")
target_include_directories(obda_ed25519_firmware PRIVATE ${OBDA_CRYPTO_INCLUDES})
target_compile_options(obda_ed25519_firmware PRIVATE ${OBDA_WARNINGS})

find_package(OpenSSL REQUIRED COMPONENTS Crypto)
add_library(obda_ed25519_openssl_testonly STATIC "support/ed25519_openssl_testonly.c")
target_include_directories(obda_ed25519_openssl_testonly PRIVATE ${OBDA_CRYPTO_INCLUDES})
target_link_libraries(obda_ed25519_openssl_testonly PUBLIC OpenSSL::Crypto)
target_compile_options(obda_ed25519_openssl_testonly PRIVATE ${OBDA_WARNINGS})

add_library(obda_test_support STATIC "support/vectors.c")
target_include_directories(obda_test_support PUBLIC support)
target_link_libraries(obda_test_support PUBLIC obda_components unity)
target_compile_options(obda_test_support PRIVATE ${OBDA_WARNINGS})
target_compile_definitions(obda_test_support PUBLIC
  OBDA_TEST_VECTORS_DIR="${CMAKE_CURRENT_SOURCE_DIR}/../../../docs/specs/test-vectors")

if(OBDA_SANITIZE AND NOT MSVC)
  set(OBDA_SANITIZE_FLAGS -fsanitize=address,undefined -fno-sanitize-recover=all -fno-omit-frame-pointer)
  target_compile_options(obda_components PUBLIC ${OBDA_SANITIZE_FLAGS})
  target_link_options(obda_components PUBLIC ${OBDA_SANITIZE_FLAGS})
endif()

enable_testing()
foreach(name common power modem can kline gnss imu cmd crypto ota b64url json sms mqtt)
  add_executable(test_${name} "test/test_${name}.c")
  if(name STREQUAL "mqtt")
    target_link_libraries(test_${name} PRIVATE obda_test_support obda_components obda_ed25519_openssl_testonly unity)
  else()
    target_link_libraries(test_${name} PRIVATE obda_test_support obda_components obda_ed25519_firmware unity)
  endif()
  target_compile_options(test_${name} PRIVATE ${OBDA_WARNINGS})
  add_test(NAME ${name} COMMAND test_${name})
  set_tests_properties(${name} PROPERTIES TIMEOUT 30)
endforeach()
