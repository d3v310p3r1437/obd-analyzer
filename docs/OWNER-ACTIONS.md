# Эзэмшигчээс шаардлагатай зүйлс

Хөгжүүлэлтийн явцад хүний шийдвэр, хяналт, худалдан авалт, туршилт шаардлагатай зүйлсийг энд бүртгэнэ.
Эзэмшигч эдгээрийг нэг дор шийдвэрлэнэ. Шийдвэрлэсэн бол `[x]` болгож, огноо болон шийдвэрийг товч бичнэ.

Статус: `[ ]` хүлээгдэж буй · `[x]` шийдвэрлэсэн · **(блок)** = дараагийн ажлыг хаадаг

## 1. Аюулгүй байдлын хяналт (SECURITY-REVIEW)

- [ ] **P0-05 командын протоколын сан** — `packages/protocol/` болон `docs/specs/command-protocol.md §6`-ийг
  хянаж батлах. Spec-д тодорхойгүй байсан 9 зүйлийг санал болгон шийдсэн: ctr/ts-ийн хүрээ (u32), kid-ийн
  тэмдэгт, хариу SMS-ийн `data`-д цэг байж болох, canonical JSON-ийн хязгаар, strict ECDSA P-256 (2026-12-17-нд Ed25519-өөс сольсон), QoS1 давталт ба
  `cmd_id` cache зэрэг.
- [ ] **P1-15 DTC арилгах урсгал** — `packages/core/src/session/` (`clearDtcs`, `WriteGate`),
  `apps/mobile/src/app/clear-dtcs.tsx`. Бодит машин руу бичих анхны үйлдэл.
- [ ] **P1-18 симуляторын handshake** — `AT#OBDSIM` амжилттай бол л DTC арилгахыг `OBDA_LIVE`-гүйгээр
  зөвшөөрнө (`ElmDriver.isSimulator`, `apps/mobile/src/connection/connection-store.ts`).
- [ ] **P2-01 UDS клиент** — `packages/core/src/uds/client.ts` (0x10 DiagnosticSessionControl-ийг write gate-гүйгээр
  татгалзана; `request()` зөвхөн 0x19/0x22/0x3E), `ElmDriver.requestTo` (ATSH/ATCRA-г буцааж сэргээх логик).
  Апп-д 0x10 ашиглах урсгал хараахан байхгүй.
  Үлдсэн 2 асуудал: SECURITY.md §2-ийн машины төлөвийн нөхцөл (хурд 0 / хөдөлгүүр унтраалттай) физик UDS хүсэлтэд
  session түвшинд хараахан шалгагдаагүй; ≤10 хүсэлт/с хязгаар `ElmDriver`-т биш, `UdsClient` instance тус бүрт явна.
- [ ] **P2-07 Backend v1 (auth/OTP, token, хуваалцах холбоос)** — `apps/backend/src/auth/`, `src/shared/crypto.ts`,
  `src/reports/report-service.ts` (share link), `src/nest/auth.guard.ts`, `src/config.ts`. Хянах зүйл: OTP-ийн HMAC
  pepper ба HKDF түлхүүрүүд, enumeration-гүй хариу, refresh rotation/reuse detection, `@Public()` 4 endpoint
  (OTP request/verify, refresh, share view), `X-Forwarded-For`-д итгэх нөхцөл, VIN/утасны дугаарын маск.
- [ ] **`EXPO_PUBLIC_OBDA_LIVE=1`-ийг хэрэглэгчийн build-д хэзээ идэвхжүүлэх** — bench/машин дээр DTC арилгах
  урсгалыг туршсаны дараа шийдэх. Одоо анхдагчаар хаалттай (бодит машин руу бичихгүй).
- [ ] **P3-05 C дээрх командын протокол** — `firmware/components/cmd/src/cmd_sms.c`, `cmd_mqtt.c`, `cmd_json.c`,
  `cmd_validate.c`, `firmware/components/crypto/src/crypto_mbedtls.c` (P-256 шалгалт: low-S, түлхүүр муруй дээр),
  `obda_common/src/b64url.c`, `packages/protocol/src/mqtt.ts`. Хянах зүйл:
  шалгалтын дараалал (spec §2.3/§3), MAC-ийг тогтмол хугацаагаар харьцуулах, `commit_ctr`-ийг `EXPIRED` үед ч
  тавьдаг (TS-ээс хатуу), JSON-ийн давхар түлхүүр ба `1.0`/`1e3` тоог татгалзах (TS зөвшөөрдөг), төхөөрөмжийн
  хязгаар (1024 байт, 48 зангилаа, гүн 4, ≤8 параметр), сервер түлхүүр ≤2 (ротаци). Хийгдээгүй: `cmd_id`-ийн сүүлийн
  64 cache (spec §4), kid хүснэгтийг NVS-д хадгалах, modem/MQTT-тэй холбох (P3-04).

- [ ] **P3-02 firmware-ийн командын whitelist** — `firmware/components/cmd/` (компайл хийгдсэн 8 команд, SMS/MQTT
  кодыг яг таг, том жижиг үсгийг ялгаж таних; бие/мотор руу нөлөөлөх бүх команд `requires_standstill`) болон
  `firmware/components/crypto/` (P3-05 хүртэл бүх функц "fail closed": MAC шалгалт хэзээ ч амжилттай болохгүй).
- [ ] **P4-02 firmware interlock** — `firmware/components/cmd/include/obda_interlock.h`, `obda_cmd_plan.h`,
  `obda_cmd_limits.h`, `obda_profile.h` ба `src/cmd_interlock.c`, `cmd_plan.c`, `cmd_limits.c`, `cmd_profile.c`.
  Хянах зүйл: SECURITY §2-ын хүснэгтийг кодтой тулгах, `docs/SECURITY.md` "§2 тодруулга — САНАЛ"-ын 8 шийдлийг батлах
  (хурд 0-ийг юугаар баталгаажуулах, UNLOCK-ийн 60 сек, гараашийн анхааруулга SMS-д байхгүй, ENGINE_STOP/автомат
  унтраалт, cold boot, `0x10` session-ийн хязгаар), fail-safe (уншаагүй/хуучирсан/ирээдүйн цаг = татгалзах),
  профайлын алхмыг дахин шалгах (verified, service жагсаалт, `expect`, `wake`). Хийгдээгүй: CAN executor (ISO-TP),
  MQTT/SMS-ээс gate руу холбох, kid тутмын хязгаар ба түүхийг RTC/NVS-д хадгалах, YAML → C профайл генератор.
- [ ] **P4-02 командын pipeline** — `firmware/components/cmd/include/obda_cmd_pipeline.h`, `src/cmd_pipeline.c`,
  `cmd_store_nvs.c`, `cmd_service_idf.c`, `cmd_store_mem.c`. Хянах зүйл: шалгалтын дараалал (counter-ийг interlock-оос
  өмнө NVS-д commit, EXPIRED үед ч), хариу өгөхгүй тохиолдлууд (FORMAT, UNKNOWN_KID, REVOKED, BAD_MAC, түгжээтэй kid,
  SMS REPLAY; MQTT FORMAT/BAD_SIGNATURE/SCHEMA), MQTT давтан хүргэлт (`cmd_id` cache, нэг `cmd_id` хоёр удаа
  гүйцэтгэгдэхгүй), cold boot-ын дараах аюулгүй байдал (түүх алдагдсан = ENGINE_START 30 мин хаалттай, remote-start
  сесс байхгүй, идэвхтэй байсан MAC түгжээ 15 мин дахин эхэлнэ), NVS-ийг хэзээ ч устгахгүй, түлхүүрийг RAM-аас арчих.
  **Санал болгосон шийдвэрүүд (батлах/өөрчлөх):** (1) kid-ийн role дугаар: 1 = viewer (STATUS/LOCATE), 2 = driver
  (+ кузов), 3 = owner (+ ENGINE_*), бусад = юу ч болохгүй — admin синк (spec §2) үүнийг ашиглана; (2) SMS хариуны
  `data`-д OK биш үед шалтгааны код (`1.R.LCK.150.PRECOND.SPEED_NOT_ZERO.<mac>`) — апп P4-05 үүнийг харуулах;
  (3) MQTT ack/result-ийн хэлбэр — 2026-12-19-нд backend-тэй нэгтгэсэн (`command-protocol.md §8`, golden
  `test-vectors/command-reply-v1.json`): хариу бүр гарын үсэгтэй командын `cmd`/`ctr`-тэй, ack `"status":"RECEIVED"`,
  `data` нь `{key: int|bool}` объект, давтан илгээсэн result `"replay":true`, data-гүй (байршлыг flash-д хадгалахгүй);
  cmd_id cache-д `cmd` нэмсэн тул NVS store-ийн хувилбар 2 (хуучин хувилбартай bench төхөөрөмж эхлэхгүй — `obda_cmd`
  namespace-ийг арчих хэрэгтэй); (4) SMS-ийн хариуг kid-д бүртгэсэн дугаар руу илгээнэ — дугаарыг admin синк өгнө (одоо модем SMS
  илгээж чадахгүй); (5) MQTT payload-ийн танихгүй `params` (жишээ нь `duration_min`)-ийг үл тоомсорлоно, ажиллах
  хугацаа config-ийн ≤ 15 мин.
- [ ] **P4-02 CAN executor ба SMS илгээх** — `firmware/components/cmd/include/obda_cmd_exec.h`, `src/cmd_exec.c`,
  `firmware/components/can/include/obda_can_bus.h`, `obda_isotp.h`, `obda_can_twai.h`, `src/isotp.c`,
  `src/can_twai_idf.c`, `firmware/components/modem/src/modem_link.c` (SMS илгээх), `cmd_service_idf.c`.
  Хянах зүйл: bus руу зөвхөн төлөвлөгөөний алхам, түүний tx ID, flow control, төлөвлөгөөнд байвал wake фрейм л явах
  (дүрэм 2, 4); executor төлөвлөгөөг дахин шалгах (service жагсаалт, `expect`-ийн эхний байт = эерэг SID, ID-ийн хүрээ);
  ≤10 хүсэлт/сек (wake болон цэвэрлэх алхам ч тоологдоно); алдааны дараа зөвхөн төлөвлөгөөний өөрийн `10 01`/`10 81`
  алхмыг илгээх; SMS хариу зөвхөн kid-ийн `sms_to` руу, дугаар/текст лог руу орохгүй, ESC-ээр prompt цуцлах.
  **Анхдагч утгууд (`unverified`, bench дээр батлах):** P2 200 ms, P2* 5 s, NRC 0x78 ≤6 удаа (нэг алхам ≤30 s),
  wake-ийн дараа 200 ms, ISO-TP padding `0xAA`, N_Bs/N_Cr 1 s, STmin 0, WAIT ≤8, хүлээн авах хариу ≤256 байт;
  suppress-positive-response (`10 8x`, `31 8x`) үед p2 дотор сөрөг хариу ирээгүй = амжилт. TWAI: 500 kbit/s
  (Kconfig-оор 250), пин TX 4 / RX 5 (placeholder, P3-08). SMS: `AT+CSMP=17,167,0,0` (GSM-7, 24 цаг), `AT+CMGS`
  хугацаа 60 s, ESC-ийн дараа 500 ms чимээгүй, дараалал 2, 5 мин TTL, дахин оролдохгүй (хугацаа дууссан SMS
  явсан байж болно).
  **Шийдвэр:** (1) `CONFIG_OBDA_CMD_CAN_EXECUTOR`-ийг хэзээ асаах (анхдагч унтраалттай; асаахад verified профайл ба
  машины төлөвийн feed хэрэгтэй); (2) plan нь модемын task дотор блоклож явна (хамгийн удаан ~8 × (30 s + 10 s)) —
  тусдаа task руу шилжүүлэх эсэх; (3) SMS-ийн timeout-ийн дараа дахин илгээхгүй байх (давхар SMS-ээс зайлсхийх) нь
  зөв эсэх; (4) `@`, `$`-ийг SMS-д хориглох/зөвшөөрөх (одоо `@` хориотой, хариунд хэрэглэгддэггүй).
  **Bench дээр шалгах:** USB-CAN анализатор + задаргааны ECU (эсвэл `tools/simulator` vcan) дээр — фреймийн
  дараалал, padding/DLC, 29 бит, flow control (BS/STmin), 0x78-ийн бодит хугацаа, хүсэлт хоорондын ≥100 ms,
  гүйцэтгэлийн бус үед bus дээр ack хийхгүй байх, driver дахин суулгах хугацаа; A7670 дээр `AT+CMGS` prompt,
  `+CMGS:`/`+CMS ERROR` хэлбэр, ESC-ийн хариу, MQTT publish-тэй зэрэг үед, Монголын операторуудаар SMS хүрэх хугацаа.
- [ ] **P4-02 машины төлөвийн feed, STATUS/LOCATE, профайл сонголт** — `firmware/components/vehicle/`
  (`obda_vstate.h`, `obda_vread.h`, `obda_vident.h`, `obda_vehicle_service.h`), `firmware/profiles/CMakeLists.txt`,
  `cmd_service_idf.c`/`cmd_pipeline.c`-ийн vehicle hook, `gnss.c` (RMC хурд). Хянах зүйл: interlock-ийн snapshot
  (утга бүр өөрийн цагтай; уншаагүй/хуучирсан/алдаатай = тодорхойгүй); гал/мотор хэд хэдэн эх үүсвэрээс — аль нэг шинэ
  эх үүсвэр YES гэвэл YES (зөрчилтэй үед аюулгүй тал), NO зөвхөн YES байхгүй ба NO байвал; тэжээлээс: DRIVING = гал
  асаалттай, цэнэглэх хүчдэл (>13.2 V) = мотор ажиллаж байна, гал унтраалттай = цэнэглэхгүй **ба** CAN чимээгүй; bus
  руу зөвхөн унших service (01, 02, 06, 09, 1A, 21, 22), verified ECU, зөвхөн DRIVING үед (дүрэм 4 — wake огт
  хэрэглэхгүй), мотор ажиллаж/хөдөлж байвал зөвхөн стандарт OBD (01–0A), executor-тэй хуваалцсан ≤10 хүсэлт/сек;
  STATUS/LOCATE (§8.2 түлхүүр, SMS `v12.6,L1,E0` / `47.9184,106.9177`) мэдэгдэхгүй утгыг орхино; VIN-ийн зөвхөн WMI
  үлдэнэ, хариуны буфер арчигдана, лог руу VIN орохгүй; профайл сонголт хоёр профайл тэнцвэл юу ч сонгохгүй.
  **Анхдагч утгууд (`unverified`, bench дээр батлах):** signal дахин унших 500 ms, алдаатай уншилтын дараа 1 s,
  эх үүсвэр нэгтгэх max age 2 s, STATUS-ийн утга ≤5 s, LOCATE-ийн fix ≤10 s; уншигч P2 200 ms, P2* 2 s, NRC 0x78 ≤2;
  Mode 09 хаяг `0x7E0`/`0x7E8` (Kconfig `OBDA_VEHICLE_OBD_TX/RX`), гал асаалт бүрт ≤3 оролдлого 10 s зайтай;
  сонголт deep sleep-д RTC санах ойд (index + sha256), тэжээл тасрахад алга болно, гал асаалт бүрт дахин шалгана
  (таарахгүй/тэнцсэн/3 удаа хариугүй → профайлгүй). Хэрэглэгчид үзэгдэх: гал унтраасны дараа CAN-ийн `ignition_on`
  уншилт ≤5 s хүртэл STATUS-д "асаалттай" гэж харагдана (YES давамгайлна).
  **Шийдвэр:** (1) `OBDA_VEHICLE_PROFILE_REQUIRE_CALID` (анхдагч асаалттай): WMI дангаараа таарвал профайл ачаалахгүй
  (WMI = үйлдвэрлэгч, загвар биш) — унтраах эсэх; (2) signal-ын туйлшрал: 1-бит = нэрлэсэн аюулгүй төлөв
  (`gear_park` 1 = P, `hood_closed`/`doors_closed` 1 = хаалттай, `ignition_on` 1 = асаалттай, `locked` 1 = түгжээтэй),
  `vehicle_speed` = `u8` км/ц; урвуу бит хэрэгтэй машинд schema өөрчлөх; `locked` шинэ нэр (зөвхөн STATUS);
  (3) "аль болох passive уншилт": schema-д broadcast signal байхгүй тул бүх signal хүсэлтээр уншигдана — broadcast
  (CAN ID + byte/bit, зөвхөн сонсох) signal-ыг schema-д нэмэх санал; (4) 21/22/1A service-ийг мотор ажиллаж/хөдөлж байхад
  илгээхгүй (SECURITY §2 "idle/хөдөлгөөнтэй үед зөвхөн стандарт OBD") — тиймээс remote-start-ын үеэр 0x22-оор
  уншдаг хаалга/араа тодорхойгүй болж LOCK г.м. татгалзагдаж болно; "idle" гэдгийг "мотор ажиллаж байна" гэж ойлгосон
  нь зөв эсэх; (5) Mode 09 уншилтын OBD хаягийг (стандарт, зөвхөн унших) verified гэж үзсэн; (6) ADC/GNSS UART
  драйвер (P3-08) байхгүй тул төхөөрөмж дээр бүх утга тодорхойгүй, STATUS/LOCATE `UNSUPPORTED`.
  **Bench дээр шалгах:** гал асаалт/унтраалтын үед тэжээлийн дээжээс гарсан гал/мотор, цэнэглэх хүчдэлийн босго
  (13.2 V) start-stop машинд, OBD 0D/0x22 хариуны хугацаа, Mode 09 02/04 хариу (11/29 бит, олон ECU хариулах),
  JDM машинд VIN-гүй үед CALID-аар сонголт, signal бүрийн туйлшрал ба байт/бит (trace-ээр), 10 хүсэлт/сек-ийг
  executor-тэй хамт, deep sleep-ээс сэрээд профайл сэргэх ба өөр машинд шилжүүлэхэд унах, GNSS RMC хурд зогсож байхад.
- [ ] **P4-02 үйлдвэрийн түлхүүр provisioning ба NVS encryption** (production-оос өмнө **(блок)**) — төхөөрөмж бүрийн
  `K_dev` (32 байт), серверийн P-256 нийтийн түлхүүр (1–2), `device_id`-г үйлдвэрт NVS-ийн `obda_keys` namespace-д
  (`k_dev`, `srv_pk0`, `srv_pk1`, `dev_id`) бичих хэрэгсэл ба процесс; репод бодит түлхүүр байхгүй (тест зөвхөн
  `docs/specs/test-vectors`-ийнх). Түлхүүргүй төхөөрөмж командын pipeline-аа эхлүүлэхгүй. NVS encryption-ийг (`nvs_keys`
  хуваалт аль хэдийн бий) flash encryption-тэй хамт release-д асаах. `nvs` хуваалт 24 KB: MQTT команд бүрт ~3 KB cache
  бичдэг тул flash-ийн элэгдэл ба хуваалтын хэмжээг bench дээр шалгах. NVS эвдэрсэн (`NO_FREE_PAGES`) төхөөрөмжийг
  яаж сэргээх (одоо устгахгүй, командыг хаана) — шийдэх. `CONFIG_OBDA_CMD_PIPELINE`-ийг хэзээ асаах (анхдагч унтраалттай).
- [ ] **P4-02 YAML → C профайл генератор** — `packages/vehicle-profiles/src/c-gen.ts`, `src/node/profiles-c.ts`,
  `firmware/profiles/` (генерацласан, гараар засахгүй). Төхөөрөмж юу гүйцэтгэхийг энэ шийднэ. Хянах зүйл: зөвхөн
  `actionWriteEligibility`-г давсан **ба** `obda_cmd_plan_build`-ийн бүх шалгалтыг (≤ 8 алхам, `0x10` зөвхөн 01/03/81/83,
  CAN id-ийн өргөн, `expect`, ≤ 10 сек) давсан action гарна; verified мөртлөө firmware татгалзах өгөгдөл = build алдаа
  (чимээгүй орхихгүй); unverified ECU/action/signal/wake огт гарахгүй (сэтгэгдэлд жагсаана). **Санал болгосон
  шийдвэрүүд (батлах/өөрчлөх):** (1) interlock signal-ын тогтсон нэр: `gear_park`, `hood_closed`, `doors_closed`,
  `ignition_on` (`bits`, урт 1, **1 = нэрлэсэн төлөв**: P, хаалттай, асаалттай), `vehicle_speed` (`u8`, км/ц,
  scale/bias-гүй) — бусад decode-ийг C-д гаргахгүй (төлөв "тодорхойгүй" = татгалзана); урвуу бит (1 = онгорхой)
  хэрэгтэй машин гарвал schema өөрчлөх санал; (2) `gear_park`/`hood_closed` verified бол `OBDA_PROFILE_CAP_GEAR`/
  `CAP_HOOD` асна (ENGINE_START-д шалгалт нэмэгдэнэ, хэзээ ч хасагдахгүй); (3) match өгөгдөл (WMI, CALID prefix),
  профайлын sha256, interlock signal-ууд `obda_profile.h`-д талбаргүй тул түр `firmware/profiles/include/obda_profile_set.h`
  -д; (4) `firmware/profiles/` ESP-IDF build-д хараахан холбогдоогүй (бодит профайл P2-03/P4-03-аар ирэхэд component
  болгоно).
- [ ] **Командын хугацаа ба төхөөрөмжийн цаг (2026-12-23, `fix/cmd-time-trust`)** — `docs/specs/command-protocol.md §10`,
  `firmware/components/cmd/src/cmd_clock.c`, `cmd_pipeline.c` (floor, `CLOCK_UNTRUSTED`, хадгалагдаагүй counter-ийг RTC-д),
  `cmd_sms.c`, `firmware/components/gnss/src/gnss.c` (`obda_nmea_rmc_time`), `packages/protocol/src/sms.ts`,
  `apps/mobile/src/remote/sms.ts`. Хянах/шийдэх зүйл: (1) **NITZ хийгдээгүй** — `+CTZV`/`*PSUTTZ`-ийг модемын URC-ээс
  уншиж `obda_cmd_service_set_wall_time`-д өгөх эсэх (сүлжээний цаг гарын үсэггүй, 2G хуурамч суурь станцаас ирж болно;
  floor ба 60 сек slack зөвхөн ухрахыг хязгаарлана); (2) GNSS-гүй (газар доорх гараж) үед UNLOCK/ENGINE_START
  `CLOCK_UNTRUSTED` болно — серверээс гарын үсэгтэй цагийн мессеж нэмэх эсэх; (3) slack 60 сек, RTC drift 2%, ирээдүйн
  `issued_at` хязгаар 300 сек — bench дээр RTC-ийн бодит зөрүүг хэмжиж батлах; (4) counter хадгалж чадаагүй үед тэжээл
  бүрэн тасарвал (cold boot) бага эрсдэлтэй команд дахин гүйцэтгэгдэж болох үлдэх эрсдэл (§10.7). Бодит GNSS/модем/
  төхөөрөмж дээр туршаагүй.

## 2. Утсан дээрх туршилт (блок) — P1-ийг бодитоор шалгах

Одоогоор бүх зүйлийг тест, симулятор, Metro bundle-аар л шалгасан. Утсан дээр нэг ч удаа ажиллуулаагүй.
Шаардлага: Android 12+ утас (эсвэл Android эмулятор + симулятор), iOS утас, BLE адаптер (§3).

Dev build хийх: `cd apps/mobile && npx expo run:android` (Android Studio) эсвэл
`npx eas-cli@latest build --profile development` (Expo бүртгэл хэрэгтэй).

- [ ] Симулятороор (адаптергүй): компьютер дээр `python -m obdsim --host 0.0.0.0 --ws-port 35080`, апп →
  Оношлогоо → Адаптер холбох → Симулятор. Шалгах: холболт, VIN, алдааны код, дэлгэрэнгүй, live data график,
  бичлэг, PDF тайлан ба хуваалцах. `engine-off.yaml` тохиргоотой симулятор дээр DTC арилгах.
- [ ] BLE адаптераар: зөвшөөрлийн урсгал (Android 12+/≤11, iOS), адаптер хайх, холбогдох, GATT профайл
  таних (FFF0/FFE0/Vgate — `verified: false`), салгалт ба дахин холболт.
- [ ] Native модулиуд: react-native-ble-plx, @shopify/react-native-skia (график), expo-sqlite (бичлэг),
  expo-print/expo-sharing (PDF) — утсан дээр унахгүй ажиллаж байгааг шалгах.
- [ ] Цайвар/бараан горим, Монгол/Англи хэл, жижиг дэлгэц дээрх харагдах байдал.
- [ ] Олдсон алдааг надад (Claude Code) өгвөл засна — дэлгэцийн зураг + алхмууд хангалттай.

## 3. Hardware ба өгөгдөл

- [ ] **P0-07 Hardware худалдан авалт** (блок: §2-ын BLE хэсэг, P1-19)
  - BLE адаптер ×2 — STN чиптэй (OBDLink CX, vLinker MC+/FD+ гэх мэт); iOS BLE дэмжлэгийг худалдан
    авахаас өмнө шалгах. Bluetooth Classic (SPP) адаптер iOS дээр ажиллахгүй.
  - USB-CAN анализатор
  - 12V тэжээлийн блок
  - Задаргааны ECU (bench туршилтад)
  - Telematics прототипэд (P3-01): ESP32-S3 + **SIMCom A7670SA** хөгжүүлэлтийн самбар эсвэл модуль, LTE антенн.
    A7670E биш: түүнд Mobicom, Unitel-ийн ашигладаг LTE B28 байхгүй (2026-12-22 шийдвэр). Худалдан авахдаа
    захиалгын кодны бүсийг шалгах (A7670**SA**-…); дэлгүүрийн нэр "A7670" гэж л бичигдсэн байж болно.
- [ ] **P2-01 UDS-ийг бодит адаптер дээр шалгах** (P0-07-ийн дараа) — ELM327/STN нь `7F xx 78` (response pending)-ийн
  дараа эцсийн хариуг хүлээдэг эсэх, ATCRA/flow control нь 7E0/7E8-аас өөр хаягтай ECU дээр ажиллах эсэх.
- [ ] **P0-08 Trace бичлэг** — эхлээд 5 туршилтын загварыг сонгох (§6). Машин бүрээс VIN, DTC, 20 PID-ийн
  лог бичиж `tools/simulator/traces/<make>/<id>/`-д хадгална (формат: `tools/simulator/README.md`). Бичлэг
  нэмэгдэхэд golden тест автоматаар үүснэ. "Саяхан арилгасан" үнэлгээний босго утгыг эдгээрээр тохируулна.
- [ ] **P1-19** — 5 машин дээрх хүлээн авах туршилт; crash reporting-д Sentry бүртгэл (DSN) хэрэгтэй.
- [ ] **P3-04 модем драйвер** (`firmware/components/modem`) — hardware-гүй хийсэн, bench дээр огт ажиллуулаагүй:
  - **Модемын загвар** — **шийдсэн (2026-12-22): SIMCom A7670SA** (`obda_modem_cmdset_a7670`; A76XX цуврал нэг AT
    гарын авлагатай тул A7670E-ээс команд ялгаагүй). A7670E-д LTE B28 байхгүй. Quectel EG915U сонговол шинэ
    командын хүснэгт + `+QMTRECV` хүлээн авах зам нэмнэ. LTE B3/B28, GSM 900/1800-ийг Монголын сүлжээнд шалгах (P3-01).
    Зурвасын жагсаалт дистрибьютерийн хуудаснаас; SIMCom-ын A7670SA-ийн албан ёсны spec-ээр нягтлах.
  - **APN** — анхдагч утгагүй (тохиргоонд заавал). Unitel, Mobicom, Skytel, G-Mobile-ийн data/IoT APN-ийг
    операторуудаас албан ёсоор авах; ямар SIM (энгийн эсвэл IoT/M2M, roaming гэж бүртгэгддэг эсэх) хэрэглэхийг
    шийдэх. `allow_roaming` анхдагч `true` (IoT SIM ихэвчлэн roaming гэж бүртгэгддэг) — зардлын үүднээс шалгах.
  - **SIM PIN** — firmware PIN оруулахгүй (PIN шаардвал `SIM_LOCKED` төлөвт зогсоно). PIN-гүй SIM ашиглах эсэх.
  - **ESP32 пин** (P3-08) — Kconfig "OBDA modem"-ийн placeholder: UART1, TX 17, RX 18, PWRKEY 21 (active high,
    NPN), RI 16 (active low). PCB-ийн дагуу засах. RI-г light sleep-ээс сэрээх эх үүсвэр болгохыг P3-03-тай уялдуулна.
  - **Bench дээр шалгах (`unverified`)** — `modem_cmds.c`-ийн бүх AT команд ба URC формат (`AT+CNMP=38/13`,
    `AT+CSSLCFG`, `AT+CMQTT*`, `+CMQTTRX*`), PWRKEY 100 ms / 2.6 s, ачаалах 8 s, RI-ийн импульс (SMS ≈120 ms,
    URC ≈60 ms, дуудлага ≥1 s), хугацаанууд (LTE 90 s, GSM 120 s, алдагдлын grace 30 s, LTE-г 15 мин тутам
    дахин оролдох, backoff 5 s…5 мин, 6 алдааны дараа power cycle). Модем унтсан үед (`AT+CSCLK`) UART-ийн эхний
    байт алдагдах эсэх.
  - **TLS сертификат хадгалах** — модемын файлын систем дэх `ca`, `client cert`, `client key` файлын нэрийг
    тохиргоонд өгнө; файлуудыг байршуулах, эргүүлэх, private key-г модем дотор хамгаалах нь P3-06/P4-01
    (provisioning). Mutual TLS 1.2 (`authmode 2`) тогтмол, шалгалтгүй горим байхгүй. TLS-ийн цагийн шалгалтад NITZ
    (`AT+CTZU=1`) ашиглана — сүлжээ цаг өгөхгүй бол handshake унах эсэхийг шалгах.
  - **SECURITY-REVIEW** (CLAUDE.md дүрэм 8) — SMS хүлээн авах зам (`modem_at.c` body/data дүрэм, `modem_link.c`
    SMS queue, устгах), TLS тохиргоо (`modem_cmds.c`), тохиргооны мөрийг AT команд руу оруулахын өмнөх charset шалгалт.

## 4. Агуулгын хяналт

- [ ] **P1-10 — 301 DTC-ийн Монгол агуулгыг засварчин хянах** (`packages/dtc-kb/data/P/*.yaml`).
  Хамгийн чухал: `severity` ба `drive_ok` зөв эсэх, шалтгааны дараалал, Монголын нөхцөлд (хүйтэн, JDM машин,
  түлшний чанар) нэмэх шалтгаан. Хянасан код бүрт `review: { status: reviewed, reviewer, date }` болгоно.
  Заавар: `docs/specs/dtc-kb.md`. Бүлгийн кодууд (жишээ нь мэдрэгчийн хэлхээ бага/өндөр) нийтлэг тексттэй.
- [ ] **P2-06 — худалдан авахын өмнөх шалгалтын оноог засварчин хянах**
  (`packages/core/src/prepurchase/assess.ts`, `DEFAULT_PREPURCHASE_THRESHOLDS`; `odometer.ts`). Бүгд heuristic:
  хэсгийн жин (DTC 3, MIL 1, readiness 1, саяхан арилгасан 2, одометр 2, Mode 06 1, гибрид батарей 1), олдвор
  тус бүрийн хасах оноо (MIL 25, хадгалагдсан код 10 + 5/код ≤30, байнгын код 15, саяхан арилгасан 25/10,
  одометрийн зөрүү 40 г.м.), ноцтой олдвортой бол оноо ≤50, түвшний хил 80/60/40, итгэлцлийн хил 0.8/0.5,
  одометрийн хүлцэл 50 км эсвэл 1%. Шийдэх зүйл: итгэлцэл "дунд" (жишээ нь одометр, Mode 06 шалгагдаагүй) үед
  "Сайн" түвшинг хэвээр харуулах уу эсвэл "Дунд" хүртэл бууруулах уу (одоо: хэвээр харуулж, шалгаагүй хэсгийг
  жагсаана). Бодит машины trace (P0-08)-аар босгыг шалгах.

- [ ] **P2-04 — гибрид батарейн босгыг засварчин хянах** (`packages/core/src/hybrid/battery.ts`,
  `DEFAULT_HYBRID_THRESHOLDS`). Бүгд heuristic (Toyota NiMH-ийн олон нийтийн туршлагаас): блокуудын зөрүү амрах
  үед ≤0.3 V хэвийн / 0.6 / 1.0 V, ачаалалтай эсвэл гүйдэл тодорхойгүй үед ×1.5; "амрах" = |гүйдэл| ≤ 5 A; сул блок
  = дундажаас (median) 0.3 V-оос илүү бага; дотоод эсэргүүцлийн харьцаа (хамгийн их / median) 1.2 → 2.0, блок
  ≥1.5× бол сул; температурын зөрүү 5/10 °C, 50 °C-аас дээш халуун; SOC 40–80%-иас гадуур бол анхааруулга. Эрүүл
  байдлын индекс 0–100 (сайн ≥85, дунд ≥70, муу ≥50) нь багтаамжийн (Ah) SOH биш, блокуудын тэнцвэрийн үнэлгээ.
  Шийдэх зүйл: ачаалалтай хэмжилтийг (жишээ нь хурдасгах үед) апп-д санал болгох эсэх. Бодит Prius/Aqua/Camry
  гибридийн trace (P0-08) болон батарейн профайл (P2-03)-аар тохируулах. Жишээ өгөгдөл (`hybrid/demo.ts`)
  зохиомол.

- [ ] **P2-09 — QR хуваалцах агуулга** (`apps/mobile/src/engineering/share-payload.ts`): одоо QR-д DTC, хэдэн
  live утга, протокол, цаг, VIN-ийн сүүлийн 6 тэмдэгт ордог (офлайн, хугацаагүй). Засварын газарт хангалттай эсэх,
  backend (P2-07) бэлэн болоход хугацаатай линк рүү шилжих эсэхийг шийдэх.

## 5. Мобайл апп ба дэлгүүр

- [ ] Аппын нэр болон ID-г батлах — одоогоор түр `OBD Туслах`, `mn.obda.assistant` (дэлгүүрт гаргасны дараа ID солих боломжгүй).
- [ ] Apple Developer ($99/жил), Google Play ($25), Expo (EAS) бүртгэл.
- [ ] Аппын icon, splash, дэлгүүрийн тайлбар, нууцлалын бодлого (privacy policy) — байршил, VIN, хувийн мэдээлэл.
- [ ] **Мобайл нэвтрэлт ба T2 дэлгэцүүд (P3-07)-ийн шийдвэрүүд** — код бэлэн; анхдагч build (`EXPO_PUBLIC_API_URL`
  байхгүй) сервер рүү юу ч илгээхгүй, нэвтрэх ба T2 хэсэг "Сервер тохируулаагүй" гэж харуулна:
  - [ ] **SECURITY-REVIEW** (CLAUDE.md дүрэм 8) — `apps/mobile/src/auth/` (OTP урсгал; refresh token-ийг expo-secure-store
    `WHEN_UNLOCKED_THIS_DEVICE_ONLY`-д, access token зөвхөн санах ойд; refresh single-flight; гарахад эхлээд утсан дээрээс
    устгаад дараа нь `POST /v1/auth/logout`), `apps/mobile/src/api/http.ts` (base URL https, token-ийн тэмдэгт шалгах,
    401 дээр нэг удаа дахин оролдох, алдааны мессежид утас/token/URL оруулахгүй). §6-ийн P2-08 "Мобайл AI дэлгэцийг
    backend-тэй холбох"-ийн `setSessionTokenProvider` холболт хийгдсэн.
  - [ ] **Build-ийн API URL** — EAS build profile бүрт `EXPO_PUBLIC_API_URL` (https; staging/production). Backend
    hosting-оос (§6) хамаарна.
  - [ ] **Газрын зургийн provider** — одоо tile-гүй статик харагдац + координат + гадны апп-д нээх холбоос (Android `geo:`,
    iOS Apple Maps, вэб OpenStreetMap). Апп дотор бодит газрын зураг хэрэгтэй бол react-native-maps (Google Maps API key,
    төлбөрийн бүртгэл) эсвэл MapLibre + tile үйлчилгээ (төлбөртэй/өөрийн tile сервер; OSM-ийн үндсэн tile серверийг
    апп-д ашиглах нь tile usage policy-д нийцэхгүй) — `setMapViewComponent` (`apps/mobile/src/map/MapView.tsx`)-оор
    залгана. Холбоос дарахад координат тухайн үйлчилгээ рүү очдгийг нууцлалын бодлогод тусгах.
  - [ ] **Push мэдэгдэл** — сэрэмжлүүлэг одоо апп нээхэд л харагдана. FCM/APNs эсвэл Expo Push Service сонгох (Firebase,
    Apple бүртгэл) — §6-ийн P3-06 "Push ба SMS сэрэмжлүүлэг"-тэй хамт.
  - [ ] **BLE provisioning** — `docs/specs/device-provisioning.md §8` саналыг батлах, апп талын сан (Espressif-ийн native
    provisioning сан Expo module-оор эсвэл гуравдагч RN wrapper) сонгох. Hardware (P3-01/P3-08)-ийн дараа.
  - [ ] **Гараж ↔ сервер** — PR #32-оор `/v1/sync`-тэй холбогдсон; шийдвэрүүд доорх "PR #32" хэсэгт.
  - [ ] **Текстийн хяналт** — `auth.*`, `devices.*`, `map.*` (`apps/mobile/src/i18n/locales/`); байршлын зөвшөөрлийн текст
    ("90 хоног хадгална") нууцлалын бодлоготой тааруулах.

- [ ] **Вэб хувилбар ба PWA-ийн шийдвэрүүд** — код бэлэн (`apps/mobile/*.web.ts(x)`, `apps/mobile/public/`, README "Вэб ба PWA"):
  - [ ] **SECURITY-REVIEW** (CLAUDE.md дүрэм 8) — `auth/secure-token-storage.web.ts` (refresh token sessionStorage-д; XSS
    гарвал уншигдана — backend httpOnly cookie-д шилжүүлэх эсэх), `remote/webauthn-step-up.ts` (вэб дээрх баталгаа: platform
    authenticator, `userVerification: "required"`, UV flag шалгана; утасны биометр шиг локал хаалга — сервер өөрөө шалгах ёстой),
    `remote/sms-stores.web.ts` (вэб дээр K_user хадгалахгүй, SMS нөөц байхгүй), `public/index.html` CSP, `public/sw.js`
    (API хариуг cache хийхгүй).
  - [ ] **Hosting ба домэйн** — HTTPS статик hosting, SPA fallback. API-тай нэг origin (reverse proxy) эсвэл backend-д CORS
    allowlist нэмэх (одоо CORS байхгүй). Вэб build-ийн `EXPO_PUBLIC_API_URL`.
  - [ ] **iPhone дээрх оношлогоо** — Safari Web Bluetooth дэмжихгүй. iPhone хэрэглэгчид оношлогоонд native апп (App Store)
    ашиглана; вэб дээр энэ тухай тайлбар харуулна.
  - [ ] **Брэнд icon** — PWA-д зориулж түр icon (`assets/brand/icon.svg`: хэмжүүр + шалгах тэмдэг) зурсан. Батлах эсвэл
    дизайнераар солих; native `icon.png`/splash одоо Expo-гийн загвар хэвээр.

- [ ] **Апп-ын алсын удирдлага (P4-05)-ийн шийдвэрүүд** — код бэлэн; анхдагчаар SMS түлхүүр (K_user) байхгүй тул SMS нөөц
  "тохируулаагүй" гэж харуулна, сервер рүү команд зөвхөн нэвтэрсэн, backend тохируулсан үед явна:
  - [ ] **SECURITY-REVIEW** (CLAUDE.md дүрэм 8) — `apps/mobile/src/remote/step-up.ts` ба `step-up-expo.ts` (биометр эсвэл
    утасны PIN; юу ч тохируулаагүй утсанд UNLOCK/ENGINE_*/SMS-ийг татгалзана; нэг баталгаа = нэг хүсэлт/SMS, 60 сек),
    `request.ts` (`confirm: true` зөвхөн баталгааны дараа, idempotencyKey), `sms.ts` ба `sms-stores.ts` (K_user,
    counter-ийг SMS бэлдэхээс өмнө хадгалж буцааж уншина, хэрэглэгч тус бүрийн secure-store түлхүүр
    `WHEN_UNLOCKED_THIS_DEVICE_ONLY`), `remote-store.ts` (дараалал: баталгаа → хүсэлт/SMS).
  - [ ] **K_user олгох урсгал** — spec §2-оор K_user = HKDF(K_dev, user_id, epoch); K_dev зөвхөн сервер (KMS) ба төхөөрөмжид.
    Апп K_user-ийг хэрхэн авахыг шийдэх: жишээ нь нэвтэрсэн, биометрээр баталсан хэрэглэгчид backend нэг удаагийн endpoint-оор
    `{kid, K_user}` өгөх (TLS, аудит, rate limit) ба төхөөрөмжид kid-ийг MQTT `admin`-аар sync хийх. Утас солих/апп дахин
    суулгахад counter 0-ээс эхлэх тул **шинэ kid (эсвэл epoch)** олгох ёстой (хуучин kid-ийн counter-ийг төхөөрөмж
    REPLAY гэж татгалзана); хуучин kid-ийг хүчингүй болгох. PR #32: олгох endpoint ба апп тал хийгдсэн (epoch-оор шинэ kid,
    `ctrFloor`); KMS ба kid хүснэгтийн sync үлдсэн — доорх "PR #32" хэсэг.
  - [ ] **Төхөөрөмжийн SIM дугаар** — одоо хэрэглэгч гараар оруулна (утсан дээр secure-store-д, дэлгэцэнд маскалж харуулна,
    лог руу бичихгүй). Provisioning/backend-ээс авах эсэх (ICCID-ийг апп руу явуулахгүй), M2M/data SIM-ийн дугаар SMS хүлээж
    авах эсэхийг оператороос тодруулах. Хариу SMS kid-д бүртгэлтэй утас руу ирэх тул тэр дугаарыг бүртгэх урсгал хэрэгтэй.
  - [ ] **ENGINE_START-ийг SMS-ээр** — SMS форматад гараашийн баталгааны талбар байхгүй (SECURITY §2 санал 4) тул апп SMS-ээр
    асаалт явуулахгүй. Хэрэгтэй бол spec-д талбар нэмэх эсэхийг шийдэх.
  - [ ] **Гараашийн баталгаа** — ENGINE_START-ийн өмнө "битүү гараж биш" гэсэн харилцах цонхны товчийг баталгаа гэж үзээд
    `params.garage_ack: true` илгээнэ. Тусдаа check box эсвэл давтан асуух шаардлагатай эсэх.
  - [ ] **Polling-ийн хугацаа** — хамгийн ихдээ 2 мин эсвэл `expiresAt` + 30 сек (1 с → 2 с → 5 с завсар); дараа нь
    "тодорхойгүй" гэж харуулж дахин илгээхгүй. Push/WebSocket-оор солих эсэх (§6 Push-тэй хамт).
  - [ ] **Текстийн хяналт** — `remote.*` (`apps/mobile/src/i18n/locales/`): статус, firmware-ийн татгалзах шалтгаан бүр
    (`remote.reason.*`), анхааруулга (гараж, CO, онгойлгох), биометрийн тайлбар (`app.json` Face ID текст). Механик/хуулийн
    талаас хянах.
  - [ ] **Утсан дээрх туршилт** — Face ID/Touch ID/Android биометр, PIN fallback, биометргүй утас, Android SMS апп
    ("unknown" хариу), iOS SMS composer. Backend P4-01 ба firmware бэлэн болсны дараа бүтэн урсгал.

- [ ] **Step-up, K_user, гараж sync, телеметрийн түүх (PR #32)-ийн шийдвэрүүд** — бүгд анхдагчаар аюулгүй/унтраалттай:
  - [ ] **SECURITY-REVIEW** (CLAUDE.md дүрэм 8) — `packages/protocol/src/step-up.ts`, `apps/backend/src/auth/step-up-service.ts`,
    `src/smskeys/`, `src/adapters/sms-key-vault.ts`, `sql/005_step_up.sql`; апп `src/auth/step-up-key.ts`,
    `src/remote/server-step-up.ts`, `src/remote/sms-key.ts`. Санал: `docs/specs/device-provisioning.md §9`.
  - [ ] **`STEP_UP_REQUIRED`** — анхдагч `0` (апп-ын `confirm`-д итгэнэ). `1` болгох үед түлхүүргүй нэвтэрсэн апп-ууд
    UNLOCK/ENGINE_*-д `step_up_not_enrolled` авч дахин нэвтрэх шаардлагатай. Challenge-ийн хугацаа 60 сек
    (`STEP_UP_CHALLENGE_TTL_SECONDS`).
  - [ ] **K_dev vault** — анхдагч `SMS_KEY_VAULT=none` (SMS түлхүүр олгохгүй, `503`). `local-dev` (JSON файл) зөвхөн хөгжүүлэлтэд,
    production татгалзана. Production-д KMS/HSM сонгох (AWS KMS, GCP KMS, Vault Transit г.м.; HKDF-ийг хаана хийх),
    үйлдвэрийн provisioning-той (§3) уялдуулах. Олгох хязгаар цагт 5 (`SMS_KEY_MAX_ISSUES_PER_HOUR`).
  - [ ] **VIN-ийг серверт илгээх** — анхдагчаар илгээхгүй; машины дэлгэц дээр хэрэглэгч машин тус бүрээр асаана (сервер
    зөвхөн keyed hash + сүүлийн 6-г хадгална). Унтраахад серверээс устгана. Нууцлалын бодлогод тусгах, текстийг хянах
    (`garage.vehicle.*`).
  - [ ] **Sync-ийн зөрчлийн дүрэм** — хоёр талд нэрлэсэн бол сервер ялна; өөр төхөөрөмж дээр устгасан бол утсан дээрээс
    (засвартай байсан ч) устна; утсан дээр устгасныг серверт дахин устгана; өөр төхөөрөмж VIN-ийг өөрчилбөл энэ утас VIN
    илгээхээ зогсооно. Хэрэглэгчид мэдэгдэл харуулна. Өөрөөр шийдэх бол (жишээ нь, хэрэглэгчээс асуух) хэлнэ үү.
  - [ ] **Гараж ба бүртгэл** — гараж эхний синк хийсэн бүртгэлд холбогдоно; гарсны дараа ч утсан дээр (VIN-тэй) үлдэнэ.
    Өөр бүртгэлээр нэвтэрвэл синк хийхгүй, "Энэ бүртгэлд ашиглах" дарвал хуучин бүртгэлийн машинууд утаснаас хасагдаж,
    зөвхөн утсан дээр байсан машинууд шинэ бүртгэлд орно. Гарахад гаражийг бүхэлд нь устгах эсэх (дундын утас)-ийг шийдэх.
    **Вэб: шийдсэн (2026-12-22, эзэмшигч "Гарахад устгадаг болго"):** вэбээс гарахад хөтөч дээрх гараж, тайлан (бүтэн
    VIN-тэй), засварын түүх, синкийн төлөв устна; бүртгэлд байгаа нь дахин нэвтрэхэд буцаж ирнэ, синк хийгдээгүй
    өөрчлөлт алдагдана (гарах асуултад тоог нь харуулна). Табыг хаагаад гараагүй бол хөтөч дээр үлдэнэ.
    `apps/mobile/src/sign-out/`. Утсан дээр хэвээр (энэ асуулт утасны хувьд нээлттэй).
  - [ ] **Утсан дээрх хадгалалт** — гараж (бүтэн VIN-тэй) `obda.db` SQLite-ийн `kv` хүснэгтэд шифрлэлтгүй (апп-ын sandbox).
    SQLCipher эсвэл VIN-ийг secure-store-д хадгалах шаардлагатай эсэх.
  - [ ] **Телеметрийн түүх** — нэг удаад 1 өдөр, өдөрт ≤ 3000 цэг, 30 хоног хүртэл ухрах (сервер 90 хоног хадгална, нэг
    хүсэлтэд ≤ 31 хоног); аялал = гал асаалттай/DRIVING дараалал, 10 мин завсраар тасална. Маршрут газрын зураггүй тойм
    (tile, key, сүлжээгүй); бодит газрын зураг — дээрх "Газрын зургийн provider".
  - [ ] **Тайлан, үйлчилгээний тэмдэглэлийн sync** — backend бэлэн, апп одоогоор зөвхөн машиныг синк хийнэ (бусад төрлийг алгасна).

## 6. Бизнесийн нээлттэй шийдвэрүүд (PLAN §11)

- [ ] Эхний 5 туршилтын загвар (Toyota гибрид, Land Cruiser гэх мэт) — P0-08, P2-03-ийг хаадаг
- [ ] M2M SIM-ийн түнш оператор
- [ ] Remote-start модулийн брэнд болон суурилуулах түнш засварын газар
- [ ] Бизнес загвар (адаптер/төхөөрөмжийн худалдаа + subscription)
- [ ] Cloud байршил (дотоодын дата төв эсвэл гадны cloud) — хувийн мэдээллийн хуулийн шаардлага; P2-07
  backend-ийг хаадаг
- [ ] **Backend (P2-07)-ийн шийдвэрүүд** — код бэлэн, гэхдээ production-д эхлэхээс татгалзана:
  - [ ] **SMS үйлчилгээ үзүүлэгч** (Монголын оператор/агрегатор эсвэл олон улсын) — үнэ, Unitel/Mobicom/Skytel/
    G-Mobile хамрах хүрээ, илгээгчийн нэр, гэрээ. Сонгосны дараа `SmsSender` адаптер бичнэ. **(блок)**
  - [ ] **Өгөгдлийн сангийн байршил ба hosting** — дээрх "Cloud байршил"-аас хамаарна (PostgreSQL + TimescaleDB,
    нөөцлөлт, шифрлэлт). `apps/backend/prisma/schema.prisma` төлөвлөгөөг батлах. **(блок)**
  - [ ] **OTP ба rate limit-ийн утгууд** — одоо: код 5 мин, 5 оролдлого, дахин илгээх 60 сек, нэг дугаарт
    5/цаг ба 10/өдөр, нэг IP-д 20 илгээлт/цаг ба 60 шалгалт/цаг, зөвхөн +976.
  - [ ] **Token-ий хугацаа** — одоо: access 15 мин, refresh 30 хоног, session-ий дээд нас 90 хоног;
    хуваалцах холбоос анхдагч 7, дээд 30 хоног.
  - [ ] **Өгөгдөл хадгалах хугацаа** — устгасан бичлэгийн tombstone, цуцлагдсан session, хугацаа нь дууссан
    холбоос, серверийн лог хэр удаан хадгалах; бүртгэл устгах үед нөөц (backup)-ээс хэзээ арилах.
  - [ ] **Хуулийн хяналт** — Хүний хувийн мэдээлэл хамгаалах тухай хууль (2021): нууцлалын бодлого, үйлчилгээний
    нөхцөл, зөвшөөрөл авах, экспорт/устгах эрх, VIN ба утасны дугаарыг хувийн мэдээлэл гэж үзэх эсэх,
    засварын газарт тайлан хуваалцах нөхцөл.
  - [ ] **Production-оос өмнөх нэмэлт ажил (хяналтаас)** — дараагийн PR-уудад хийх, утгыг нь эзэмшигч батална:
    хэрэглэгч бүрийн квот (машин, тайлан, тэмдэглэлийн тоо), жагсаалт/sync-ийн хуудаслалт ба хэрэглэгч тутмын
    хүсэлтийн хязгаар; өөр хүн нэг дугаарт OTP-ийн цаг/өдрийн хязгаарыг дуусгаж эзнийг нь түр нэвтрэхгүй болгох
    эрсдэл (CAPTCHA эсвэл төхөөрөмжийн баталгаажуулалт хэрэгтэй эсэх); бүртгэл устгах ба тэр үеийн sync-ийн
    уралдаан (race); хугацаа нь дууссан OTP, session, холбоос, tombstone-ийг цэвэрлэх ажил (TTL cleanup).
  - [ ] **Үндсэн өгөгдөл PostgreSQL дээр (`DATA_STORE=postgres`)** — код бэлэн (`sql/004_core_stores.sql`,
    `apps/backend/src/adapters/postgres/core.ts`); анхдагч `memory` хэвээр, production `memory`-г татгалзана:
    - [ ] **SECURITY-REVIEW** (нэвтрэлтийн өгөгдлийн хадгалалт) — зөвхөн HMAC/маск хадгалдаг эсэх (CHECK-ууд),
      OTP оролдлого ба refresh token-ийн rotation/дахин ашиглалтын атомар statement-ууд, хэрэглэгч устгах cascade.
    - [ ] **Migration-ийн эзэн ба DB эрх** — `db:migrate`-ийг хэн, ямар role-оор ажиллуулах (production-д
      `DB_MIGRATE_ON_START=0`); апп-ын role-д DDL эрх өгөхгүй байх (зөвхөн SELECT/INSERT/UPDATE/DELETE).
    - [ ] **Нөөцлөлт (backup)** — давтамж, шифрлэлт, PITR, хадгалах хугацаа, сэргээх туршилт; устгасан бүртгэл
      нөөцөөс хэдэн хоногийн дараа арилах (нууцлалын бодлогод бичих).
    - [ ] **Хувийн мэдээллийн хадгалах хугацаа** — OTP challenge 1 хоногийн дараа устна (анхдагч, retention
      ажил); хугацаа нь дууссан/ашигласан token, цуцлагдсан session, tombstone одоогоор устгагдахгүй — хэдэн
      хоног хадгалахыг шийдэх. Rate limiter (IP хаягтай түлхүүр) процесс дотор, DB-д бичигдэхгүй; олон instance
      бол Redis сонгох.
    - [ ] **Хуучин dev DB** — `004` нь `devices.user_id → users` FK нэмнэ; in-memory хэрэглэгчтэй холбосон
      төхөөрөмжтэй DB дээр migration татгалзана (dev DB-г шинээр үүсгэх).

- [ ] **AI оношилгоо (P2-08)-ийн шийдвэрүүд** — код бэлэн; анхдагч тохиргоо (`AI_PROVIDER=none`) нь зөвхөн
  мэдлэгийн сангаас (KB) хариу өгдөг тул ямар ч төлбөргүй, гадагш өгөгдөл явуулдаггүй:
  - [ ] **LLM үйлчилгээ үзүүлэгч ба зардал** — Anthropic адаптер бэлэн (`packages/diag-ai/src/anthropic/`,
    анхдагч загвар `claude-opus-5-5`, effort `medium`, server-side fallback асаалттай). Ашиглах бол
    `AI_PROVIDER=anthropic`, `ANTHROPIC_API_KEY`-г серверийн нууц хадгалалтад (репод биш) тавина. Өөр үйлчилгээ
    үзүүлэгч сонгох бол `LlmClient` интерфейсийн дор шинэ адаптер бичнэ. Хэрэглэгч тутам цагт 20 хүсэлт
    (`AI_MAX_REQUESTS_PER_USER_PER_HOUR`) — зардлын төсөвт тааруулж батлах.
  - [ ] **Хувийн мэдээлэл гадагш илгээх зөвшөөрөл** — LLM асаавал DTC, freeze frame, live утга, машины
    марк/загвар/он, хэрэглэгчийн бичсэн шинж тэмдэг гадаадын үйлчилгээ рүү явна (VIN, утас, нэр явахгүй; шинж
    тэмдгийн текстээс утас/имэйл/VIN-ийг арилгадаг). Нууцлалын бодлого ба зөвшөөрлийн текстэд тусгах.
  - [ ] **Embedding загвар ба pgvector hosting** — одоо гадны үйлчилгээгүй `hash-v1-384` (үгийн hashing);
    чанартай semantic хайлт хэрэгтэй бол embedding үйлчилгээ сонгох (`Embedder` интерфейс). pgvector-той
    PostgreSQL (`packages/diag-ai/sql/001_kb_pgvector.sql`) — дээрх DB hosting-оос хамаарна.
  - [ ] **Бодит загвартай eval ажиллуулах** — `OBDA_EVAL_PROVIDER=anthropic ANTHROPIC_API_KEY=… pnpm --filter
    @obda/diag-ai eval` (50 кейс; төлбөртэй). Аюулгүй байдлын шалгуур бүгд давах ёстой.
  - [ ] **Механикчийн хяналт** — `packages/diag-ai/src/messages.ts`-ийн анхааруулгын текст (яаралтай дугаар
    101 орсон), `safety.ts`-ийн мэргэжлийн засвар шаардах сэдвийн түлхүүр үгс ба хориотой зөвлөгөөний жагсаалт,
    `eval/cases.json`-ийн хүлээлтүүд. KB-ийн 301 бичлэг бүгд `draft` хэвээр.
  - [ ] **SECURITY-REVIEW** (CLAUDE.md дүрэм 8) — `apps/backend/src/ai/`, `/v1/ai/diagnose`, `/v1/kb/dtc/:code`,
    prompt injection-ий хамгаалалт (`packages/diag-ai/src/safety.ts`, `prompt.ts`).
  - [ ] **Мобайл AI дэлгэцийг backend-тэй холбох** (P2-08 апп) — апп анхдагчаар утсан дээрх KB-ийн офлайн
    хариу өгнө (сүлжээгүй). Backend ашиглах бол build-д `EXPO_PUBLIC_API_URL` (https; http зөвхөн localhost /
    10.0.2.2) тавьж, мобайл нэвтрэлт (P2-07 OTP) бэлэн болмогц `setSessionTokenProvider`
    (`apps/mobile/src/ai/index.ts`)-оор access token өгөх. Token байхгүй бол сервер рүү хүсэлт огт явахгүй.
    LLM асаахаас өмнө дээрх "гадагш илгээх зөвшөөрөл"-ийн текстийг апп дотор харуулах эсэхийг шийдэх.
  - [ ] **Апп дахь AI текстийн хяналт** — `apps/mobile/src/i18n/locales/{mn,en}.json`-ийн `ai.*` (анхааруулга
    "Мэргэжлийн засварчинд хандах", "засварчны оношлогоог орлохгүй" disclaimer, офлайн/алдааны мэдэгдэл)-ийг
    засварчин хянах.

- [ ] **Telematics backend (P3-06)-ийн шийдвэрүүд** — төхөөрөмж холбох, телеметр, сэрэмжлүүлгийн код бэлэн
  (`apps/backend/src/devices/`, `telemetry/`, `alerts/`; spec санал `docs/specs/device-provisioning.md`). Анхдагч
  тохиргоо гадагш юу ч илгээхгүй, төлбөргүй; production-д эхлэхээс татгалзана:
  - [ ] **SECURITY-REVIEW** (CLAUDE.md дүрэм 8) — claim урсгал (claim code-ийн hash, constant-time харьцуулалт,
    ижил `invalid_claim` хариу, төхөөрөмж тутам 5 буруу кодын дараа 1 цагийн түгжээ, хэрэглэгч тутам 10/цаг),
    unbind/шилжүүлэх үед өгөгдөл устгах ба key epoch, төхөөрөмжийн өгөгдөлд хандах эрх (өөрийнх биш = 404),
    `CertificateIssuer` порт, EMQX mTLS/ACL санал.
  - [ ] **Төхөөрөмжийн CA** (mTLS сертификат) — managed private CA эсвэл KMS/HSM дээрх өөрийн CA. Одоо
    `DEVICE_CA_PROVIDER=none` (юу ч гарын үсэг зурахгүй, production-д татгалзана). Сертификатын хугацаа 2 жил.
    **(блок)** T2 төхөөрөмжийг cloud-д холбоход.
  - [ ] **SECURITY-REVIEW: MQTT bridge, SQL адаптер (2-р хэсэг)** — `apps/backend/src/telemetry/mqtt-bridge.ts`
    (device id зөвхөн topic-оос, layout regex, бүртгэлгүй/эзэмшигчгүй ID-г татгалзах), `src/adapters/mqtt-transport.ts`
    (mTLS, `rejectUnauthorized` үргэлж), `src/config.ts` (production-д `mqtts://` + CA/cert/key, DB-д
    `sslmode=verify-full`), `src/adapters/postgres/` (параметртэй query, `(device_id, binding_id)` шүүлт),
    `deploy/emqx/` (хоёр listener, ACL: bridge-ийн эрхийг дотоод сүлжээний хаягаар хязгаарласан).
  - [ ] **EMQX hosting** (өөрөө байршуулах эсвэл EMQX Cloud) — `deploy/emqx/emqx.example.hocon`,
    `acl.example.conf`-ийг батлах (дотоод сүлжээний хаяг, rate limit, CRL-ийн эх үүсвэр). Одоо `MQTT_BRIDGE=none`.
  - [ ] **Backend-ийн MQTT клиент сертификат** — төхөөрөмжийн CA-аас тусдаа **service CA**, CN = `obda-backend-bridge`;
    түлхүүрийг хаана хадгалах (secret manager), эргүүлэх хугацаа. `MQTT_CERT_FILE`/`MQTT_KEY_FILE`/`MQTT_CA_FILE`.
  - [ ] **PostgreSQL + TimescaleDB hosting** — §6-ийн DB hosting-оос хамаарна (managed Timescale Cloud эсвэл
    өөрөө). `DEVICE_STORE=postgres`, `DATABASE_URL` (`sslmode=verify-full`), migration-ийг production-д тусад нь
    (`db:migrate`, `DB_MIGRATE_ON_START=0`) ажиллуулах эрх. Одоо анхдагч `memory`; CI-д `timescale/timescaledb:latest-pg16`.
  - [ ] **Үечилсэн ажлын давтамж ба ажиллуулах газар** — offline шалгалт 5 мин (`OFFLINE_SWEEP_INTERVAL_SECONDS`),
    retention өдөрт (`RETENTION_PURGE_INTERVAL_SECONDS`). Анхдагч процесс доторх `SCHEDULER=interval`; олон instance
    бол нэгээс бусдад нь `none`, эсвэл BullMQ (Redis) руу шилжих.
  - [ ] **Push ба SMS сэрэмжлүүлэг** — FCM/APNs (Firebase, Apple бүртгэл), SMS үйлчилгээ үзүүлэгч (дээрх P2-07-той
    ижил байж болно). Одоо `ALERT_NOTIFIER=log`: зөвхөн alert id/төрөл/ноцтой байдлыг логлоно, хэрэглэгч апп-аас
    (`GET /v1/devices/:id/alerts`) л харна.
  - [ ] **Сэрэмжлүүлгийн босго (heuristic, засварчин + bench)** — `apps/backend/src/alerts/rules.ts`
    `DEFAULT_ALERT_THRESHOLDS`: батарей 12.2/11.8 V (PLAN §5.2), hysteresis 0.2 V, гал асаалттай үед зөвхөн
    сайжирна; хөргөлтийн шингэн 110 °C (105 °C-д дуусна); зогсож байхад хөдөлгөөн = IMU эсвэл GNSS > 5 км/ц,
    15 мин тутамд нэг; offline = DRIVING/STANDBY үед 15 мин, SLEEP үед 26 цаг (P3-03-ийн heartbeat-тэй тааруулах).
  - [ ] **Хязгаар ба хадгалах хугацаа** — телеметр ба сэрэмжлүүлэг 90 хоног (`TELEMETRY_RETENTION_DAYS`,
    SECURITY §6), төхөөрөмж тутам минутад 60 мессеж, payload ≤ 2 KiB, төхөөрөмжийн цаг 5 мин урагш / 7 хоног
    хойш, хүрээний query ≤ 31 хоног, хуудас ≤ 1000. Unbind хийхэд тухайн эзэмшлийн телеметр, сэрэмжлүүлэг устна
    (өмнө нь экспортлох боломж хэрэгтэй эсэх).
  - [ ] **Оператор/үйлдвэрийн API-ийн нэвтрэлт** — `register`, `issueCertificate`, `setStatus` одоогоор HTTP-гүй
    (зөвхөн дотоод функц). Admin эрх, үйлдвэрийн provisioning хэрэгслийн загварыг шийдэх.

- [ ] **Алсын командын сервис (P4-01)-ийн шийдвэрүүд** — код бэлэн (`apps/backend/src/commands/`, REST гэрээ
  `docs/specs/command-protocol.md §7` санал). Анхдагч `COMMAND_SIGNER=none`: команд бүр `503 signer_not_configured`,
  юу ч гарын үсэг зурахгүй, илгээхгүй:
  - [ ] **SECURITY-REVIEW** (CLAUDE.md дүрэм 8) — `src/commands/` (whitelist/параметр, `confirm`, idempotency,
    эзэмшил = 404, rate limit, хариуг topic-ийн device id + `ctr`/`cmd`-оор тулгах), `src/adapters/command-signer.ts`
    (PEM-ийг Node crypto-оор задалж, гарын үсгийг `@obda/protocol`-оор зурна; эхлэхдээ self-test), `kid` гаргах
    арга (HMAC-ийн 40 бит), `sql/003_commands.sql` (аудитын trigger), `command-protocol.md §7`.
  - [ ] **KMS/HSM үйлчилгээ үзүүлэгч** (AWS KMS / GCP Cloud KMS / Azure Key Vault Managed HSM / дотоодын HSM) —
    ECDSA P-256 (`ECC_NIST_P256`, SHA-256) дэмжих (KMS-ийн DER гарын үсгийг `r || s` болгож low-S руу шилжүүлнэ), хоцрол (< 200 мс),
    үнэ, Монголоос/дата төвөөс хандах. Сонгосны дараа `CommandSigner` адаптер бичнэ. **(блок)** production-д алсын
    удирдлага асаахад. `local-dev` (`COMMAND_SIGNER_KEY_FILE`, PEM) зөвхөн хөгжүүлэлтэд; production-д эхлэхгүй.
  - [ ] **Түлхүүрийн ёслол ба эргүүлэлт** — production түлхүүрийг KMS дотор үүсгэх (экспортлогдохгүй), хэн
    байлцах, public key-г (65 байт, uncompressed) firmware-д pin хийх (≤ 2 түлхүүр зэрэг, SECURITY §4), эргүүлэх
    хугацаа ба алдагдсан үеийн журам (шинэ түлхүүрийг OTA/`admin`-аар түгээх). Аудит бүрт `signerKeyId` (public
    key-ийн SHA-256-ийн 16 hex) бичигдэнэ.
  - [ ] **Аудитын хадгалах хугацаа** — одоо хязгааргүй (DB устгахыг зөвшөөрөхгүй); хэдэн жил, бүртгэл устгасан
    хэрэглэгчийн `user_id`-г хадгалах эсэх (хуулийн зөвлөх), архивлах газар. Командын бичлэг 90 хоног
    (`COMMAND_RETENTION_DAYS`), unbind-д устна.
  - [ ] **Rate limit-ийн утгууд** (`apps/backend/src/config.ts` `DEFAULT_COMMAND_POLICY`) — төхөөрөмж: бүгд 6/мин;
    STATUS/LOCATE 1/сек ба 6/мин; кузов 1/2 сек ба 4/мин; ENGINE_START 1/мин, 2/30 мин, 3/24 цаг; ENGINE_STOP
    6/10 мин. Хэрэглэгч: 20/мин, 200/өдөр. Хариу: төхөөрөмж тутам 60/мин. Командын хугацаа 30 сек
    (`COMMAND_TTL_SECONDS`), ack-ийн дараах хүлээлт 2 мин (`COMMAND_RESULT_TIMEOUT_SECONDS`). Rate limiter `DATA_STORE=postgres` үед бүх instance-д хуваалцсан PostgreSQL хүснэгт (`008_rate_limits`, түлхүүр зөвхөн HMAC), бусад үед
    процесс дотор (memory). Redis руу шилжих эсэх — ачаалал ихсэхэд л.
  - [ ] **Дараагийн ажил (шийдвэрийн дараа)** — kid хүснэгтийг төхөөрөмжид серверийн гарын үсэгтэй `admin`
    мессежээр синк хийх формат (spec-д байхгүй; түүнгүй firmware `DENIED UNKNOWN_KID` хариулна); `confirm`-ийг
    сервер дээр step-up token-оор баталгаажуулах эсэх (одоо апп биометрийн дараа тавьдаг гэдэгт итгэнэ); командын
    түүхийг `GET /v1/me/export`-д оруулах эсэх.

- [ ] **Kid хүснэгтийн синк (`command-protocol.md §9` санал, `KID_SYNC`)** — код бэлэн: `packages/protocol/src/kid-table.ts`,
  `apps/backend/src/commands/kid-sync-service.ts`, `firmware/components/cmd/` (`obda_admin.h`, `cmd_admin.c`, pipeline,
  NVS `kver`), golden `docs/specs/test-vectors/kid-table-v1.json`. **Анхдагч утгууд:** `KID_SYNC=off`; асаахад дахин
  илгээх завсар 60 сек (`KID_SYNC_RESEND_SECONDS`), хүснэгтийн хугацаа 5 мин (`KID_SYNC_TTL_SECONDS`), ack төхөөрөмж
  тутам 60/мин, ≤ 8 мөр, envelope ≤ 1024 байт, эзэмшигч `owner` + хуваалцалтын мөрүүд (`access-control.md §3`), `sms_to` илгээхгүй; төлөв санах ойд
  (production-д эхлэхгүй).
  - [ ] **SECURITY-REVIEW** — §9 бүхэлдээ, `kid-table-v1.json`, firmware-ийн шалгалт/хэрэгжүүлэлт (хүчингүй болголт
    буцахгүй, kid өөрчлөгдөхгүй, хоёр commit-ийн дараалал, хадгалж чадаагүй үеийн төлөв), backend-ийн хувилбар
    (`max(last + 1, unix_now, device cur_ver + 1)`) ба дахин илгээх логик.
  - [ ] **Тусдаа admin түлхүүр** — одоо командын түлхүүр kid хүснэгтийг ч зурна (түлхүүр алдагдвал хоёуланд нөлөөлнө).
    Тусдаа pinned слот хэрэгтэй эсэх.
  - [ ] **`sms_to`-ийн эх үүсвэр** — backend утасны дугаарыг ил хадгалдаггүй; хариу SMS-ийн дугаарыг хэрхэн бүртгэх
    (апп, P4-05) ба төхөөрөмжийн flash-д хувийн мэдээлэл хадгалах зөвшөөрөл. Түүнгүйгээр төхөөрөмж хариу SMS илгээхгүй.
  - [ ] **PostgreSQL store ба олон instance** — адаптер бэлэн (`src/adapters/postgres/kid-sync.ts`, migration
    `009_kid_sync`, `DEVICE_STORE=postgres` үед); үлдсэн шийдвэр нь аудитын хадгалах хугацаа (командын аудиттай хамт).
  - [ ] **Bench** — модемыг асаагч `v1/dev/{id}/admin`-д subscribe хийх (P3-06 provisioning), EMQX ACL
    (`deploy/emqx/acl.example.conf`: `admin` унших, `admin_ack` бичих), NVS-ийн `kver` бичих үед тэжээл тасалж шалгах.
    Firmware-ийн `obda_pipe_t` ~6 KB томорсон (admin scratch, static `.bss`) — RAM-ийг bench дээр шалгах.

- [ ] **Хэрэглэгчийн эрх — гэр бүлийн загвар (`docs/specs/access-control.md`)** — код бэлэн (`apps/backend/src/access/`,
  migration `006_access`). Судалгааны 10 шийдвэрийг доорх анхдагч утгаар хийсэн; бүгд `apps/backend/src/config.ts` →
  `DEFAULT_ACCESS_POLICY`-д нэг газар (тоонуудыг env-ээр солино). Батлах эсвэл өөрчлөх:
  1. [ ] Аль загвараас эхлэх — **гэр бүл** (флот, засварын газар дараа; `model: "family"`).
  2. [ ] Үүргийн жагсаалт — 9 үүрэг `src/access/roles.ts`; хэрэгжсэн нь эзэмшигч + жолооч, үзэгч, түр зочин.
  3. [ ] ENGINE_START эзэмшигчээс бусдад — **зөвхөн эзэмшигч тухайн жолоочид асаасан үед**, зочин/үзэгчид хэзээ ч
     (`ACCESS_ENGINE_FOR_SHARES=1`; `0` бол бүгдэд хаана). Ийм жолооч төхөөрөмж дээр `owner` key role авна.
  4. [ ] Kid хүснэгтийн хязгаар — машин тутам **5 хуваалцалт** (`ACCESS_MAX_SHARES_PER_DEVICE`, дээд тал 6: эзэмшигч
     + 6 нь 1024 байтын нэг мессежэнд багтах хамгийн их). Флотод хязгаар нэмэх эсвэл байгууллагын нэг kid — флотын шатанд.
  5. [ ] Хугацаатай эрхийг хэн хаах — **сервер** (дуусмагц командыг татгалзаж, `access-expiry` ажил kid-ийг цуцална).
     Firmware-д `not_after` нэмэх эсэх (spec өөрчлөлт, SECURITY-REVIEW).
  6. [ ] Засварчны хандалт — **тайлангийн хугацаатай холбоос** (түлхүүр өгөхгүй).
  7. [ ] Платформын ажилтан хэрэглэгчийн өгөгдөл харах — **үгүй** (route байхгүй); дэмжлэгийн зөвшөөрөлтэй хандалт дараа.
  8. [ ] Өөрийн үүрэг үүсгэх (custom role) — **v1-д үгүй**.
  9. [ ] Тоо хэмжээ — урилга 24 цаг, нэг удаа; зочин анхдагч 24 цаг, дээд тал 7 хоног; жолооч/үзэгчийн сонгох хугацаа
     ≤ 365 хоног эсвэл хугацаагүй; урилга цагт ≤ 10, урилга хүлээн авах оролдлого цагт ≤ 10.
  10. [ ] SMS нөөц түлхүүр хуваалцсан хүнд — **үгүй** (зөвхөн эзэмшигч); флотод ажлын бус цагт байршил нуух, төлбөр —
     флотын шатанд.
  - [ ] **SECURITY-REVIEW** — `src/access/`, командын үйлчилгээний эрхийн шалгалт, kid синк дэх хуваалцалтын мөр
    (`user_id = g_<grant>`), `share:<device>` step-up зорилго (`packages/protocol/src/step-up.ts`), migration `006_access`.
  - [ ] **Апп** — хуваалцах дэлгэц ба урилга хүлээн авах урсгал (тусдаа PR; урилгын token-ийг QR эсвэл холбоосоор
    дамжуулах арга — deep link домэйн шийдэгдээгүй).
- [ ] **Хэрэглэгчийн эрх — флот ба засварын газар (`docs/specs/access-control.md` §6)** — backend бэлэн
  (`apps/backend/src/access/org-service.ts`, migration `007_organizations`). Анхдагч утгууд `DEFAULT_ORG_POLICY`-д нэг газар:
  1. [ ] O1 Түлхүүрийн байр — гишүүн бүр **өөрийн kid**-тэй (хүн тус бүрийг цуцлах боломжтой), машины **6 байрыг** гэр бүлийн
     хуваалцалттай хуваана; илүү гишүүн машиныг харна, командгүй (`no_key_slot`). Олон диспетчертэй флотод: байгууллагын
     нэг kid (хүн тус бүрийг төхөөрөмж дээр цуцлах боломж алдагдана) эсвэл firmware-ийн мөр нэмэх (RAM, bench).
  2. [ ] O2 Owner/admin бүх машиныг харна, гэхдээ **түлхүүр зөвхөн өөрийгөө оруулсан бүлэгт**.
  3. [ ] O3 Мотор асаах — **зөвхөн машины эзэмшигч** тухайн флот менежер эсвэл жолоочид машин тус бүрээр асаана
     (`ORGS_ENGINE_FOR_MEMBERS=1`; `0` бол бүгдэд хаана). Байгууллагын эзэмшигч, админд мотор асаах эрх байхгүй.
  4. [ ] O4 Засварын газар — машины эзэмшигчийн **нэг удаагийн код**оор (24 цаг хүчинтэй), хандалт анхдагч **24 цаг**,
     дээд тал **7 хоног**, зөвхөн унших, машин тутам ≤ 3 газар.
  5. [ ] O5 Засварын газар машины **байрлал харахгүй**, түлхүүр авахгүй.
  6. [ ] O6 Байгууллага үүсгэх — **нэвтэрсэн хэн ч** (платформын зөвшөөрөлгүй, төлбөргүй), хүн тутам ≤ 5; гишүүн ≤ 200, бүлэг
     ≤ 100, машин ≤ 500; гишүүний урилга **3 хоног**, нэг удаа; урилга цагт ≤ 30.
  - [ ] Үлдсэн шийдвэр: байгууллагын эзэмшил шилжүүлэх, төлбөр, ажлын бус цагт жолоочийн байрлал нуух (хуульч), вэб флот самбар.
  - [ ] **SECURITY-REVIEW** — `org-service.ts`, `access-service.ts` (түлхүүрийн байр), командын үйлчилгээний `no_key_slot`,
    kid синк дэх гишүүний мөр (`user_id = m_<member>`), migration `007_organizations`.

## 6а. Үнэгүй cloud pilot (`docs/deploy/pilot-free-cloud.md`)

- [ ] **Pilot бүртгэл ба нууц утга** — Supabase (Singapore, Data API унтраах, SSL CA), Render Blueprint
  (`render.yaml`, `DATABASE_URL`, Secret File `supabase-ca.crt`), Vercel (`apps/mobile`, `EXPO_PUBLIC_API_URL`),
  `CORS_ALLOWED_ORIGINS`, сонголтоор GitHub variable `PILOT_API_URL` (keep-alive). Алхмууд §3.
- [ ] **Pilot-ийн дараагийн шат: MQTT** — EMQX Serverless mTLS (custom client CA) дэмждэггүй. Үнэгүй VM дээр EMQX
  (mTLS хэвээр) эсвэл Serverless + нууц үгээр нэвтрэх (firmware/bridge өөрчлөлт, SECURITY-REVIEW). §5.
- [ ] **Pilot-ийн дараагийн шат: командын түлхүүр** — Render Secret File (үнэгүй, сул) эсвэл cloud KMS (бараг
  үнэгүй, adapter бичих). §5.
- [ ] **Өгөгдөл гадаадад** (Singapore) — 2023 оны журмыг хуульчаар шалгуулах; pilot-д зөвхөн зөвшөөрсөн туршигч.

## 7. Дараагийн үе шатуудын `[!]` даалгаврууд

- [ ] P2-10 — засварын газруудын туршилт
- [ ] P3-01, P3-08, P3-09 — dev board, PCB, талбайн туршилт
- [ ] P4-03, P4-04, P4-06 — body командын судалгаа, remote-start модуль, гадны pentest

- [ ] **Firmware release-ийн аюулгүй байдлын тохиргоо** (P3-02-оос; production төхөөрөмжөөс өмнө **(блок)**) —
  Secure Boot v2 гарын үсгийн түлхүүр болон OTA гарын үсгийн түлхүүрийг offline үүсгэж хадгалах (CI-д биш),
  flash encryption ба NVS encryption-ийг release горимд асаах, anti-rollback (eFuse secure version), JTAG унтраах.
  Эдгээр нь eFuse-ийг буцаах боломжгүйгээр шатаадаг тул dev board дээр туршихаас өмнө шийдэх.
  `firmware/sdkconfig.defaults`-д санаатайгаар асаагаагүй.
- [ ] **Firmware-ийн босго утгыг bench дээр шалгах** (P3-01/P3-08) — батарейн хүчдэлийн хил 13.2/12.2/11.8 V
  (`components/power`), LIS2DH12-ийн босгын алхам 16/32/62/186 mg (`components/imu`, datasheet-ээс),
  8 MB flash-ийн A/B хуваалт (`firmware/partitions.csv`, слот бүр 3 MB).
- [ ] **P3-03 тэжээлийн төлөвийн машиныг bench дээр шалгах** (P3-01/P3-08) — `firmware/components/power`-ийн анхдагч утгууд таамаг: гал асаалт 5 сек, унтраалт 30 сек, цэнэглэх хүчдэлийн hold 12.9 V (smart alternator-тай машин 12.9 V-оос доош унаж болно — CAN эсвэл хөдөлгөөн барина), батарейн debounce 60 сек, LOW_BATT-аас гарах 12.3 V, SLEEP таймер 30 мин, LOW_BATT таймер 2 цаг. Хэмжих зүйл: асаах үеийн хүчдэлийн уналт ба хугацаа, мотор унтарсны дараах surface charge, төлөв бүрийн дундаж гүйдэл (зорилт ≤ 3 mA @12V зогсож байхад), "last gasp" илгээх хүртэл супер конденсатор хүрэлцэх эсэх.
- [ ] **P3-03 шийдвэр: CAN урсгалыг гал асаалт гэж тооцох эсэх** — PLAN §5.2 "CAN идэвхтэй → DRIVING" гэсэн тул анхдагчаар асаалттай. Эрсдэл: зарим машинд хаалга онгойлгох/түлхүүрээр unlock хийхэд body CAN 1 минут орчим идэвхждэг тул гал унтраалттай байхад DRIVING болж OBD хүсэлт илгээж ECU сэрээж болзошгүй (CLAUDE.md дүрэм 4). Шинэ машинуудад OBD портын CAN gateway-ийн ард чимээгүй байдаг тул эсрэгээр CAN-аар илрэхгүй. Санал: профайл бүрт `can_counts_as_ignition`-ийг bench trace-ээр тогтоох; баталгаагүй машинд унтраах.
- [ ] **P3-03 шийдвэр: LOW_BATT дахь таймер сэрэлт** — PLAN §5.2-т LOW_BATT "зөвхөн SMS/RI-гаар сэрнэ" гэсэн. Таймергүй бол батарей цааш суларч байгааг хэмжихгүй тул CUTOFF-д орохгүй (модем асаалттай үлдэнэ). Код 2 цаг тутамд зөвхөн хүчдэл шалгахаар сэрдэг (телеметр илгээхгүй). Зөвшөөрвөл PLAN §5.2-ын хүснэгтэд нэмье.
- [ ] **P3-03 шийдвэр: гал асаалтын hardware оролт** — LOW_BATT/CUTOFF-оос сэрэхийн тулд PCB-д гал асаалт мэдрэх оролт хэрэгтэй (цэнэглэх хүчдэлийн comparator, ULP ADC эсвэл OBD pin 16-ийн хүчдэл хуваагч). P3-08 PCB rev A-д сонгоно.
- [ ] **P4-02 interlock-ийн босгыг bench дээр шалгах** (P3-01/P3-08, P4-03/P4-04) — `obda_interlock.h`-ийн анхдагч
  утгууд таамаг: хурдны уншилтын max age 1 сек, гал/мотор/араа/хаалга/capot 2 сек, батарей 5 сек; GNSS "зогсож
  байна" ≤ 1.0 км/ц; ангиллын завсар STATUS/LOCATE 1 сек, кузов 2 сек, ENGINE_START 60 сек. Spec-ээс авсан (config
  зөвхөн хатууруулна): батарей ≥ 12.0 V, UNLOCK-д мотор ≥ 60 сек унтарсан, ажиллах хугацаа ≤ 15 мин, 2 асаалтын дараа
  30 мин, хуваарьт ≤ 3/24 цаг, kid тутам ≤ 6 команд/мин, 5 буруу MAC → 15 мин түгжээ. Хэмжих зүйл: OBD 0D/body CAN
  хурдны шинэчлэлтийн давтамж, зогсож буй машинд GNSS хурдны шуугиан, гараж доторх fix, асаах үеийн хүчдэлийн уналт.
- [ ] **Асаах модуль (P4-04) bench шалгалт** (`docs/specs/remote-start-module.md`, бүх утга `unverified`) —
  Directed 4x05 ба Compustar CM800-S тус бүрт: activation импульсийн урт/завсар (анхдагч 400/600 мс), импульсийн тоо
  (модульд программчилсантай таарах), унтраах импульс (ялангуяа Compustar), status гаралт хэзээ идэвхждэг (зөвхөн
  алсаас асаасан үед үү, түлхүүрээр асаахад үү), асаалтыг баталгаажуулах хугацаа (анхдагч 30 сек), модулийн өөрийн
  ажиллах хугацааны хязгаар ба crank оролдлого; Directed-ийн механик хайрцгийн бэлэн горимын журам (exit window 60 сек
  анхдагч); T2-ийн open-drain гаралт ба утсан оролтуудын (гал асаалт, status, гар тоормос, хаалга, capot) PCB шат
  (P3-08); smart alternator-тай машинд "гал асаалтын утас + цэнэглэх хүчдэлгүй = унтарсан" дүрэм; хүйтэнд асаах үеийн
  хүчдэлийн уналт.
- [ ] **Реле асаах шат (T2 rev-B) bench ба машин дээрх шалгалт** (`remote-start-module.md` §8, бүгд `unverified`) —
  prime/crank/амралтын хугацаа хүйтэнд, tach comparator-ийн босго, стартерийн hardware хугацааны хязгаар, readback,
  гал хамгаалагчийн гүйдэл, тоормосоор шилжүүлэх (түлхүүр ON / OFF үед), iDatalink ADS-AL-CA-ийн GWR утас ба машин тус
  бүрийн тохиргоо (Toyota TL12 заавар), PCB pin map (P3-08). Мөн хууль, даатгалын асуудал (ANSI/CEA-885 механик
  хайрцгийг нийцээгүй гэж үздэг; Монголын хуульд тодорхой заалт олдоогүй).
- [ ] **Аюулгүй байдлын засвар 2026-12-24 (олдвор A–G)-ийн дараах bench ба суурилуулалт** (`SECURITY.md §2`
  тодруулга 1, 5, 12–17; `remote-start-module.md` §2.7–2.8, §8.4) — (1) машины хурдгүй суурилуулалтад **тоормосны
  дөрөөний утас ба GNSS** заавал (үгүй бол ENGINE_START `STANDSTILL_UNPROVABLE`); тоормосны оролтын edge interrupt
  богино дарахыг барьж байгаа эсэх; (2) 1 Hz GNSS ба хурдны max age 1 сек-ээс асаах дараалал дундуур `ABORTED` болох
  эсэх (GNSS 5 Hz эсвэл max age-ийг тааруулах); (3) реле шат: hardware таймерыг шалгаад `CONFIG_OBDA_RELAY_HW_TIMER_FITTED`,
  стартерийн readback pin заавал, P уншдаггүй машинд D/R-д crank хийхгүйг шалгах (§8.4); (4) status оролттой модульд
  унтраах импульс status оролтоор шийдэгдэж байгаа (модуль өөрөө унтраасны дараа хүчдэл өндөр байхад импульс өгөхгүй);
  (5) кузовын CAN төлөвлөгөө ≤ 10 сек-д багтаж буй эсэх (NRC 0x78-тай ECU). **Бодит машин/bench дээр туршаагүй.**
- [ ] **Backend: `remote_start_overdue` event** — firmware хугацаа хэтэрсэн ч зогсолт батлагдаагүй үед 5 мин тутам
  `v1/dev/{id}/event`-д `{"ts":…,"type":"remote_start_overdue","v":1}` илгээнэ. Backend-ийн `DEVICE_EVENT_TYPES`
  (`apps/backend/src/telemetry/schema.ts`) одоогоор зөвхөн `last_gasp` хүлээн авдаг тул энэ event татгалзагдана:
  төрлийг нэмж, апп-д сэрэмжлүүлэг (push) гаргах ажил хийгдээгүй.
- [ ] **Апп: шинэ interlock шалтгаан** — `STANDSTILL_UNPROVABLE`, `BRAKE_UNKNOWN`, `BRAKE_PRESSED`,
  `RELAY_HW_LIMIT_MISSING` (`apps/mobile/src/remote/status.ts`-ийн текстийн хүснэгтэд нэмэх; одоо ерөнхий текст гарна).
  Механик хайрцгийн opt-in-ийн өмнөх апп-ын анхааруулга (эзэмшигч зөвшөөрөх) хийгдээгүй.
- [ ] **Асаах модуль: StarLine хөгжүүлэгчийн түлхүүр** — StarLine-ийн cloud API-ийн app id/secret-ийг эзэмшигч өөрөө
  авна (бид бүртгэл үүсгэхгүй). Үүний дараа албан ёсны баримтаар HTTP client бичнэ. Шийдвэр: хэрэглэгчийн StarLine
  нэвтрэлтийг хэрхэн холбох (нууц үг хадгалахгүй, token-оор).
- [ ] **P4-02 шийдвэрүүд** — (1) remote-start модуль суурилуулсан эсэх (`remote_start_module_present`, анхдагч
  `false` = ENGINE_START/STOP `UNSUPPORTED`); (2) ~~араа уншиж чадахгүй машинд ENGINE_START зөвшөөрөх эсэх~~ — шийдсэн
  2026-12-22: хурдны хайрцгийг суурилуулалтад тохируулна, механикийг бэлэн горимоор асаана (`SECURITY.md §2` тодруулга 10); (3) ~~гал унтраалттай + IMU тайван байхыг LOCK/MIRROR-д "хурд 0" гэж тооцох эсэх~~ — шийдсэн
  2026-12-24: LOCK-д гал унтраалттай нь шинэхэн баталгаатай бол GNSS шаардахгүй (IMU ашиглахгүй), MIRROR хатуу хэвээр;
  (4) ~~SMS-ээр ENGINE_START хийх үед гараашийн баталгааг яаж дамжуулах~~ — шийдсэн 2026-12-24: SMS-ээр ENGINE_START
  татгалзсан хэвээр.

## Шийдвэрлэсэн

- [x] 2026-12-24 — Аюулгүй байдлын хяналтын санал болгосноор (`SECURITY.md §2` тодруулга, PR "stop paths and
  takeover…"): өөрсдийн асаасан сессийг унтраахад GNSS ≤ 1 км/ц + асаалтаас хойш тоормос дарагдаагүй бол зогсож байна;
  START/UNLOCK хатуу; зогсолтыг баталж чадахгүй суурилуулалтад ENGINE_START татгалзана; реле шатанд анхны тоормос =
  takeover; LOCK-д гал унтраалттай бол GNSS шаардахгүй; өөрсдийн сесс дотор хатуу зогсолттой үед UNLOCK; ангиллын
  завсар 1/2/60 сек/байхгүй; механик remote start = суурилуулалтын opt-in (анхдагч унтраалттай, суурилуулагчийн
  баталгаа, апп-ын анхааруулга, хуульч/даатгал, реле шатанд үгүй); P уншдаггүй автоматад стартерийг аюулгүйн
  унтраалганы өмнөөс холбож D/R-д шалгах; реле шатны hardware таймер заавал (Kconfig-оор баталгаажуулна); SMS-ээр
  ENGINE_START татгалзсан хэвээр.

- [x] 2026-12-17 — MQTT командын гарын үсэг Ed25519 → ECDSA P-256 (mbedTLS 3.6-д Ed25519 байхгүй; нэмэлт сан
  шаардахгүй, CLAUDE.md дүрэм 5 хэвээр). Сонголтыг эзэмшигч Claude-д даатгасан.
- [x] 2026-09-30 — GitHub репо: `https://github.com/d3v310p3r1437/obd-analyzer`
- [x] 2026-09-30 — README болон баримт бичгүүд Монгол хэлээр (код, identifier, commit англиар — CLAUDE.md)
- [x] 2026-09-30 — P1-10-ыг хийж, дараа нь P1-11 (апп)
- [x] 2026-10-02 — Эзэмшигчээс хамааралтай бүх зүйлийг энэ файлд тэмдэглэж, дараа нь нэг мөр шийдэх
