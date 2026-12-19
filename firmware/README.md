# firmware — T2 telematics төхөөрөмж (ESP32-S3, ESP-IDF v5.x)

P3-02 skeleton. Одоогоор төхөөрөмж зөвхөн асаж, хувилбараа лог руу бичнэ. CAN, K-Line, модем, сүлжээг
**эхлүүлэхгүй**, команд хүлээн авахгүй (CLAUDE.md дүрэм 4: гал унтраалттай үед ECU-г сэрээхгүй).
Эдгээр нь P3-03 (тэжээл), P3-04 (модем), P3-05 (протокол), P4-02 (interlock)-оор нэмэгдэнэ.

## Бүтэц

```
firmware/
  CMakeLists.txt        ESP-IDF төсөл, PROJECT_VER (MAJOR.MINOR.PATCH)
  sdkconfig.defaults    esp32s3, 8 MB flash, A/B хуваалт, rollback
  partitions.csv        nvs, otadata, phy_init, nvs_keys, ota_0 (3 MB), ota_1 (3 MB)
  main/main.c           app_main
  components/
    obda_common         алдааны код (obda_err_t), fail-safe tri-state (UNKNOWN = аюултай)
    power               тэжээлийн төлөвийн машин, гал асаалт илрүүлэх, сэрэх эх үүсвэр (PLAN §5.2)
    modem               LTE/GSM; AT хариу parse (+CSQ → dBm)
    can                 TWAI; OBD хариуны ID, ≤10 хүсэлт/сек хязгаар (SECURITY §2)
    kline               ISO 9141-2 / 14230 checksum
    gnss                NMEA checksum, RMC → 1e-7 градус (float-гүй)
    imu                 LIS2DH12 сэрээх босгын регистр
    cmd                 whitelist, SMS/MQTT команд шалгах, strict JSON, interlock (SECURITY §2), гүйцэтгэх
                        төлөвлөгөө (зөвхөн verified профайлын алхам), kid-ийн хурдны хязгаар — SECURITY-REVIEW
    crypto              mbedTLS: HMAC/HKDF, тогтмол хугацааны харьцуулалт, ECDSA P-256 шалгалт
    ota                 хувилбар parse, downgrade хориглох (SECURITY §5)
  test/host/            Unity + CTest host тест
```

Компонент бүр `include/obda_<нэр>.h` (public API) ба `src/` (hardware-гүй цэвэр C) гэсэн хэсэгтэй. ESP-IDF-ийн
драйвертай холбох код (TWAI, UART, I2C) дараагийн даалгавруудад компонент дотроо тусдаа файлаар нэмэгдэнэ;
host тест зөвхөн `src/`-ийн цэвэр хэсгийг шалгана.

## Командууд

```
cd firmware && idf.py build                    # ESP-IDF v5.x орчинд (target нь sdkconfig.defaults-аас esp32s3)
cd firmware/test/host && cmake -B build && cmake --build build && ctest --test-dir build --output-on-failure
```

Host тест Unity-г (v2.6.1) CMake FetchContent-оор татна. Интернэтгүй үед бэлэн Unity хавтсыг заана:
`cmake -B build -DOBDA_UNITY_DIR=$IDF_PATH/components/unity/unity`. Анхдагчаар ASan/UBSan болон `-Werror`
асаалттай (`-DOBDA_SANITIZE=OFF` унтраана).

Host тест mbedTLS 3.6.2-ийг (ESP-IDF v5.4.1-тэй ижил) хувилбарын архиваар, SHA256-аар шалган татна; бэлэн хавтас:
`-DOBDA_MBEDTLS_DIR=$IDF_PATH/components/mbedtls/mbedtls`. Тест өөрийн envelope-д гарын үсэг зурахдаа
`test/host/support/p256_sign_testonly.c`-ийг (mbedTLS, зөвхөн тест) ашиглана; firmware зөвхөн шалгана.

## Аюулгүй байдал

- Командын whitelist нь `docs/specs/command-protocol.md §1`-тэй яг тэнцүү байх ёстой. Host тест нь хүснэгтийг
  spec-ийн жагсаалт болон `docs/specs/test-vectors/sms-v1.json`-тэй тулгана. Шинэ команд нэмэхэд spec,
  SECURITY.md, whitelist, векторыг зэрэг өөрчилнө.
- Криптографийг өөрөө бичихгүй (CLAUDE.md дүрэм 5): mbedTLS ашиглаж, `docs/specs/test-vectors/`-оор шалгана.
- Secure Boot v2, flash encryption, NVS encryption, anti-rollback-ийг энд санаатайгаар асаагаагүй: eFuse-ийг
  буцаах боломжгүй шатаадаг бөгөөд эзэмшигчийн offline түлхүүр шаарддаг (`docs/OWNER-ACTIONS.md`).
- Хүчдэлийн хил, IMU-ийн алхам зэрэг утгууд datasheet/PLAN-аас — bench дээр шалгана.
- Interlock (P4-02, `obda_interlock.h`, `obda_cmd_plan.h`, `obda_cmd_limits.h`): MAC/гарын үсэг зөв командыг
  машины төлөвийн snapshot-оор шалгаж ALLOW эсвэл тодорхой шалтгаан буцаана. Уншаагүй, хуучирсан (max age-ээс
  хэтэрсэн) эсвэл ирээдүйн цагтай утга = тодорхойгүй = татгалзана (CLAUDE.md дүрэм 3). Зөвшөөрсөн командыг зөвхөн
  профайлын `verified` алхмууд руу хөрвүүлнэ (дүрэм 7); гал асаагүй үед зөвхөн verified `wake` фреймтэй үйлдэл
  явна (дүрэм 4). CAN руу илгээх executor хараахан байхгүй; профайл одоогоор гараар бичсэн C хүснэгт
  (`test/host/support/profile_fixture.c` нь зөвхөн тестийн, бодит машин биш). Босгууд bench дээр батлагдана.
- Командын pipeline (`obda_cmd_pipeline.h`): SMS/MQTT мессеж → шалгалт → replay хамгаалалт → kid тутмын хязгаар →
  эрх → interlock + төлөвлөгөө → executor → хариу. Гадаад бүх зүйл порт: store (`obda_cmd_store_nvs.h` = NVS +
  RTC, `obda_cmd_store_mem.h` = host тест), цаг, машины төлөв, executor, хариу (SMS/MQTT). Counter-ийг гүйцэтгэхээс
  өмнө NVS-д commit хийнэ; түлхүүргүй эсвэл уншиж чадаагүй төлөвтэй үед эхлэхгүй. Төхөөрөмж дээрх glue
  (`obda_cmd_service.h`) нь `CONFIG_OBDA_CMD_PIPELINE` (menuconfig "OBDA remote commands", анхдагч **унтраалттай**)-ийн
  ард; асаасан ч модем, CAN executor эхлэхгүй, бүх команд UNSUPPORTED. Түлхүүрийг үйлдвэрт `obda_keys` namespace-д
  бичнэ (`docs/OWNER-ACTIONS.md`). Модемын task-ийн stack (6 KB) дээр ECDSA шалгалтыг bench дээр хэмжих.
