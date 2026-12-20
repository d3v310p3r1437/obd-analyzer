# Generated vehicle-profile tables (packages/vehicle-profiles build:profiles:c) as an ESP-IDF
# component (added through EXTRA_COMPONENT_DIRS in firmware/CMakeLists.txt). Only the real set is
# built; test/ holds the host-test fixture and never ships.
idf_component_register(
    SRCS "obda_profiles.c"
    INCLUDE_DIRS "include" "."
    REQUIRES cmd
)
