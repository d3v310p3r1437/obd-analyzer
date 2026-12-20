#include "obda_gnss.h"
#include "unity.h"

void setUp(void) {}
void tearDown(void) {}

static const obda_gnss_fix_t k_untouched = {true, 123, 456, true, 789u};

static void expect_fix(const char *sentence, int32_t lat_e7, int32_t lon_e7)
{
    obda_gnss_fix_t fix = {false, 0, 0, false, 0u};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_nmea_parse_rmc(sentence, &fix));
    TEST_ASSERT_TRUE(fix.valid);
    TEST_ASSERT_EQUAL_INT32(lat_e7, fix.lat_e7);
    TEST_ASSERT_EQUAL_INT32(lon_e7, fix.lon_e7);
}

static void expect_speed(const char *sentence, bool speed_valid, uint16_t kmh_x10)
{
    obda_gnss_fix_t fix = k_untouched;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_nmea_parse_rmc(sentence, &fix));
    TEST_ASSERT_TRUE(fix.valid);
    TEST_ASSERT_EQUAL(speed_valid, fix.speed_valid);
    TEST_ASSERT_EQUAL_UINT16(kmh_x10, fix.speed_kmh_x10);
}

static void expect_no_fix(const char *sentence)
{
    obda_gnss_fix_t fix = k_untouched;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_nmea_parse_rmc(sentence, &fix));
    TEST_ASSERT_FALSE(fix.valid);
    TEST_ASSERT_EQUAL_INT32(0, fix.lat_e7);
    TEST_ASSERT_EQUAL_INT32(0, fix.lon_e7);
    TEST_ASSERT_FALSE(fix.speed_valid);
    TEST_ASSERT_EQUAL_UINT16(0u, fix.speed_kmh_x10);
}

static void expect_parse_error(const char *sentence)
{
    obda_gnss_fix_t fix = k_untouched;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_nmea_parse_rmc(sentence, &fix));
    TEST_ASSERT_TRUE(fix.valid);
    TEST_ASSERT_EQUAL_INT32(123, fix.lat_e7);
    TEST_ASSERT_EQUAL_INT32(456, fix.lon_e7);
    TEST_ASSERT_TRUE(fix.speed_valid);
    TEST_ASSERT_EQUAL_UINT16(789u, fix.speed_kmh_x10);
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

/* Speed over ground (knots) -> 0.1 km/h, for the interlock's GNSS standstill check. */
static void test_rmc_speed_over_ground(void)
{
    /* 22.4 kn = 41.48 km/h */
    expect_speed("$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W*6A", true, 415u);
    /* 0.02 kn = 0.04 km/h; 0.27 kn = 0.50 km/h */
    expect_speed("$GNRMC,083015.00,A,4755.10560,N,10655.06300,E,0.02,,161226,,,A*50", true, 0u);
    expect_speed("$GNRMC,083015.00,A,4755.10560,N,10655.06300,E,0.27,,161226,,,A*57", true, 5u);
    /* empty field: a fix without a speed */
    expect_speed("$GNRMC,083015.00,A,4755.10560,N,10655.06300,E,,,161226,,,A*4C", false, 0u);
    /* absurd values are capped (still counts as moving) */
    expect_speed("$GNRMC,083015.00,A,4755.10560,N,10655.06300,E,99999.9,,161226,,,A*62", true, UINT16_MAX);
    expect_parse_error("$GNRMC,083015.00,A,4755.10560,N,10655.06300,E,1.2.3,,161226,,,A*7C");
    expect_parse_error("$GNRMC,083015.00,A,4755.10560,N,10655.06300,E,x5,,161226,,,A*01");
    expect_parse_error("$GNRMC,083015.00,A,4755.10560,N,10655.06300,E,5.,,161226,,,A*57");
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
    RUN_TEST(test_rmc_speed_over_ground);
    RUN_TEST(test_rmc_null_arguments);
    return UNITY_END();
}
