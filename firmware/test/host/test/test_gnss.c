#include "obda_gnss.h"
#include "unity.h"

void setUp(void) {}
void tearDown(void) {}

static const obda_gnss_fix_t k_untouched = {true, 123, 456};

static void expect_fix(const char *sentence, int32_t lat_e7, int32_t lon_e7)
{
    obda_gnss_fix_t fix = {false, 0, 0};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_nmea_parse_rmc(sentence, &fix));
    TEST_ASSERT_TRUE(fix.valid);
    TEST_ASSERT_EQUAL_INT32(lat_e7, fix.lat_e7);
    TEST_ASSERT_EQUAL_INT32(lon_e7, fix.lon_e7);
}

static void expect_no_fix(const char *sentence)
{
    obda_gnss_fix_t fix = k_untouched;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_nmea_parse_rmc(sentence, &fix));
    TEST_ASSERT_FALSE(fix.valid);
    TEST_ASSERT_EQUAL_INT32(0, fix.lat_e7);
    TEST_ASSERT_EQUAL_INT32(0, fix.lon_e7);
}

static void expect_parse_error(const char *sentence)
{
    obda_gnss_fix_t fix = k_untouched;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_nmea_parse_rmc(sentence, &fix));
    TEST_ASSERT_TRUE(fix.valid);
    TEST_ASSERT_EQUAL_INT32(123, fix.lat_e7);
    TEST_ASSERT_EQUAL_INT32(456, fix.lon_e7);
}

static void test_checksum(void)
{
    TEST_ASSERT_TRUE(obda_nmea_checksum_ok("$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W*6A"));
    TEST_ASSERT_TRUE(
        obda_nmea_checksum_ok("$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W*6a\r\n"));
    TEST_ASSERT_FALSE(obda_nmea_checksum_ok("$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W*6B"));
    TEST_ASSERT_FALSE(obda_nmea_checksum_ok("$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W"));
    TEST_ASSERT_FALSE(obda_nmea_checksum_ok("$GPRMC*6"));
    TEST_ASSERT_FALSE(obda_nmea_checksum_ok("$GPRMC*6G"));
    TEST_ASSERT_FALSE(obda_nmea_checksum_ok("GPRMC*00"));
    TEST_ASSERT_FALSE(obda_nmea_checksum_ok("$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W*6A junk"));
    TEST_ASSERT_FALSE(obda_nmea_checksum_ok(NULL));
}

static void test_rmc_classic_example(void)
{
    expect_fix("$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W*6A", 481173000, 115166667);
}

static void test_rmc_ulaanbaatar_multi_constellation(void)
{
    expect_fix("$GNRMC,083015.00,A,4755.10560,N,10655.06300,E,0.02,,161226,,,A*50", 479184267, 1069177167);
}

static void test_rmc_south_and_west_are_negative(void)
{
    expect_fix("$GNRMC,083015.00,A,3352.12800,S,15112.60000,W,0.02,,161226,,,A*50", -338688000, -1512100000);
}

static void test_rmc_extreme_valid_coordinates(void)
{
    expect_fix("$GNRMC,083015.00,A,9000.0000,N,18000.0000,E,0.02,,161226,,,A*53", 900000000, 1800000000);
}

static void test_rmc_extra_fraction_digits_are_dropped(void)
{
    expect_fix("$GNRMC,083015.00,A,4755.105601234,N,10655.063,E,0.02,,161226,,,A*54", 479184267, 1069177167);
}

static void test_rmc_without_fix(void)
{
    expect_no_fix("$GNRMC,083015.00,V,,,,,,,161226,,,N*6C");
    /* Status A but mode indicator N (data not valid). */
    expect_no_fix("$GNRMC,083015.00,A,4755.10560,N,10655.06300,E,0.02,,161226,,,N*5F");
}

static void test_rmc_rejects_bad_input(void)
{
    /* wrong checksum */
    expect_parse_error("$GNRMC,083015.00,A,4755.10560,N,10655.06300,E,0.02,,161226,,,A*51");
    /* not an RMC sentence */
    expect_parse_error("$GNGGA,083015.00,4755.10560,N,10655.06300,E,1,08,1.0,1350.0,M,,M,,*5E");
    /* latitude above 90 degrees */
    expect_parse_error("$GNRMC,083015.00,A,9000.0001,N,10655.063,E,0.02,,161226,,,A*69");
    /* 60 minutes */
    expect_parse_error("$GNRMC,083015.00,A,4760.000,N,10655.063,E,0.02,,161226,,,A*54");
    /* missing a degree digit */
    expect_parse_error("$GNRMC,083015.00,A,475.1056,N,10655.063,E,0.02,,161226,,,A*55");
    /* bad hemisphere */
    expect_parse_error("$GNRMC,083015.00,A,4755.1056,X,10655.063,E,0.02,,161226,,,A*76");
}

static void test_rmc_null_arguments(void)
{
    obda_gnss_fix_t fix;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_nmea_parse_rmc(NULL, &fix));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG,
                          obda_nmea_parse_rmc("$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W*6A", NULL));
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_checksum);
    RUN_TEST(test_rmc_classic_example);
    RUN_TEST(test_rmc_ulaanbaatar_multi_constellation);
    RUN_TEST(test_rmc_south_and_west_are_negative);
    RUN_TEST(test_rmc_extreme_valid_coordinates);
    RUN_TEST(test_rmc_extra_fraction_digits_are_dropped);
    RUN_TEST(test_rmc_without_fix);
    RUN_TEST(test_rmc_rejects_bad_input);
    RUN_TEST(test_rmc_null_arguments);
    return UNITY_END();
}
