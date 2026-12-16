# Host unit tests for the hardware-free parts of the firmware components (Unity + CTest).
#   cmake -B build && cmake --build build && ctest --test-dir build --output-on-failure
# Unity is fetched at a pinned tag. To build offline, point OBDA_UNITY_DIR at a Unity checkout
# (for example $IDF_PATH/components/unity/unity): cmake -B build -DOBDA_UNITY_DIR=/path/to/unity
cmake_minimum_required(VERSION 3.16)
project(obda_firmware_host_tests C)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_C_EXTENSIONS OFF)

option(OBDA_SANITIZE "Build with AddressSanitizer and UndefinedBehaviorSanitizer" ON)
set(OBDA_UNITY_DIR "" CACHE PATH "Unity source directory (empty = fetch the pinned tag)")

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

set(OBDA_WARNINGS -Wall -Wextra -Wpedantic -Wconversion -Wsign-conversion -Wshadow -Werror)
set(COMPONENTS_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../components")

# Production sources that build without ESP-IDF. Component glue that needs IDF stays out.
add_library(obda_components STATIC
  "${COMPONENTS_DIR}/obda_common/src/obda_err.c"
  "${COMPONENTS_DIR}/power/src/power.c"
  "${COMPONENTS_DIR}/modem/src/modem.c"
  "${COMPONENTS_DIR}/can/src/can.c"
  "${COMPONENTS_DIR}/kline/src/kline.c"
  "${COMPONENTS_DIR}/gnss/src/gnss.c"
  "${COMPONENTS_DIR}/imu/src/imu.c"
  "${COMPONENTS_DIR}/cmd/src/cmd_whitelist.c"
  "${COMPONENTS_DIR}/crypto/src/crypto_stub.c"
  "${COMPONENTS_DIR}/ota/src/ota_version.c"
)
foreach(component obda_common power modem can kline gnss imu cmd crypto ota)
  target_include_directories(obda_components PUBLIC "${COMPONENTS_DIR}/${component}/include")
endforeach()
target_compile_options(obda_components PRIVATE ${OBDA_WARNINGS})

if(OBDA_SANITIZE AND NOT MSVC)
  set(OBDA_SANITIZE_FLAGS -fsanitize=address,undefined -fno-sanitize-recover=all -fno-omit-frame-pointer)
  target_compile_options(obda_components PUBLIC ${OBDA_SANITIZE_FLAGS})
  target_link_options(obda_components PUBLIC ${OBDA_SANITIZE_FLAGS})
endif()

enable_testing()
foreach(name common power modem can kline gnss imu cmd crypto ota)
  add_executable(test_${name} "test/test_${name}.c")
  target_link_libraries(test_${name} PRIVATE obda_components unity)
  target_compile_options(test_${name} PRIVATE ${OBDA_WARNINGS})
  add_test(NAME ${name} COMMAND test_${name})
  set_tests_properties(${name} PROPERTIES TIMEOUT 30)
endforeach()
target_compile_definitions(test_cmd PRIVATE
  OBDA_TEST_VECTORS_DIR="${CMAKE_CURRENT_SOURCE_DIR}/../../../docs/specs/test-vectors")
target_compile_definitions(test_cmd PRIVATE
  OBDA_TEST_VECTORS_DIR="${CMAKE_CURRENT_SOURCE_DIR}/../../../docs/specs/test-vectors")
