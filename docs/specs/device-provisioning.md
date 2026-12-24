# Төхөөрөмж бүртгэх, холбох, телеметр — v1 (САНАЛ)

> **Статус: САНАЛ** (P3-06, `SECURITY-REVIEW` хүлээгдэж буй). Backend-ийн хэсэг (`apps/backend/src/devices/`,
> `telemetry/`, `alerts/`, MQTT bridge, PostgreSQL/TimescaleDB адаптер, үечилсэн ажлууд) энэ баримтын дагуу
> хийгдсэн. EMQX брокер, CA хараахан байршаагүй — EMQX тохиргоо (`deploy/emqx/`) нь хэрэгжүүлэхээс өмнө хянах
> жишээ. Topic-ууд нь `command-protocol.md §4`-тэй ижил
> (`v1/dev/{device_id}/...`); шинэ topic нэмээгүй.

## 1. Нэр томьёо

| Нэр | Утга |
|---|---|
| `device_id` | Үйлдвэрээс өгөх ID, жишээ нь `OBDA0000000001`. Тэмдэгт: `[A-Za-z0-9_-]{1,64}` (command-protocol §6.2). Сертификатын CN-тэй тэнцүү |
| Claim code | Төхөөрөмжийн шошгон дээр хэвлэсэн нэг удаагийн код: Crockford base32-ийн 12 тэмдэгт (60 бит), `XXXX-XXXX-XXXX` |
| Binding | Нэг эзэмшлийн хугацаа: хэрэглэгч төхөөрөмжийг өөрийн нэг машинд холбосон. Телеметр, сэрэмжлүүлэг binding-д харьяалагдана |
| Key epoch | Эзэмшигч солигдох бүрт +1 (SECURITY §4: хуучин эзэмшигчийн `kid` хүчингүй) |

## 2. Үйлдвэрт бүртгэх (provisioning)

1. Firmware анх асахдаа түлхүүрийн хос (ECDSA P-256) үүсгэж, хувийн түлхүүрийг encrypted NVS-д (эсвэл ESP32-S3-ийн
   Digital Signature peripheral-д) хадгална. **Хувийн түлхүүр төхөөрөмжөөс хэзээ ч гарахгүй.** USB-ээр зөвхөн
   PKCS#10 CSR (CN = `device_id`) гаргана.
2. Provisioning хэрэгсэл (үйлдвэрийн компьютер, интернэтгүй сүлжээ):
   - `generateClaimCode()` — CSPRNG-ээс код үүсгэнэ;
   - `DeviceService.register({ deviceId, hardwareRev, firmwareVersion, claimCode })` — серверт зөвхөн
     `HMAC(device-claim key, device_id, code)` хадгалагдана;
   - `DeviceService.issueCertificate(deviceId, csrPem)` — тохируулсан CA (`CertificateIssuer` порт) гарын үсэг
     зурна; сервер зөвхөн serial, SHA-256 fingerprint, хугацааг хадгална; хуучин сертификатыг revoke хийнэ;
   - сертификат + CA chain-ийг төхөөрөмж рүү бичнэ; шошго (device_id + claim code, QR) хэвлэнэ.
3. Сертификатын хугацаа: 2 жил (SECURITY §4), OTA-гаар шинэчилнэ.
4. Эдгээр функцэд одоогоор **HTTP маршрут байхгүй** — оператор/үйлдвэрийн нэвтрэлтийн загварыг (mTLS-тэй
   admin API, эсвэл зөвхөн дотоод CLI) эзэмшигч шийднэ.
5. `K_dev` (SMS HMAC-ийн эх түлхүүр, command-protocol §2)-ийг KMS-д бүртгэх нь энэ хэсгийн дараагийн алхам
   (P4 command service-тэй хамт).

CA-гийн анхдагч адаптер `none`: юу ч гарын үсэг зурахгүй, `503 not_configured` буцаана, production-д эхлэхээс
татгалзана. X.509-ийг энэ репод өөрсдөө хэрэгжүүлэхгүй (CLAUDE.md дүрэм 5) — managed private CA эсвэл
KMS/HSM дээрх CA-г адаптероор дуудна.

## 3. Хэрэглэгч төхөөрөмжөө холбох (claim)

`POST /v1/devices/claim` `{ deviceId, claimCode, vehicleId, locationConsent }` (нэвтэрсэн хэрэглэгч).

- Код: том/жижиг үсэг, зай, `-` хамаагүй; Crockford-ийн дагуу `O→0`, `I/L→1`.
- Шалгах дараалал: хэрэглэгчийн хязгаар (10 оролдлого/цаг) → машин нь тухайн хэрэглэгчийнх мөн эсэх → төхөөрөмж
  → түгжээ → кодын hash (constant-time) → төлөв → эзэмшигчтэй эсэх → машинд өөр төхөөрөмж байгаа эсэх.
- **Үл мэдэгдэх төхөөрөмж, буруу код, түгжээтэй төхөөрөмж — бүгд ижил `400 invalid_claim`** (ID-г шалгаж
  олох боломжгүй). Код зөв бол (төхөөрөмж гарт байгаа гэсэн үг) дараагийн хариу тодорхой байж болно:
  `409 device_unavailable`, `409 already_claimed`, `409 vehicle_has_device`.
- Төхөөрөмж тус бүр 5 буруу кодын дараа 1 цаг түгжигдэнэ (зөв код ч хүлээн авахгүй).
- `locationConsent` заавал (SECURITY §6); `false` бол байршлыг ingest үед хаяж, хадгалахгүй.
- Нэг машинд нэг төхөөрөмж.

Бусад: `GET /v1/devices`, `GET /v1/devices/:id`, `PATCH /v1/devices/:id` (`vehicleId`, `locationConsent`;
зөвшөөрлөө цуцлахад тухайн binding-ийн хадгалсан бүх байршил устна), `DELETE /v1/devices/:id` (unbind).
Өөрийнх биш төхөөрөмж = `404` (байхгүйтэй ижил).

**Unbind / шилжүүлэх:** эзэмшигч unbind хийхэд binding-ийн телеметр, сэрэмжлүүлэг устаж, key epoch +1 болно.
Шинэ эзэмшигч шошгон дээрх кодоор дахин claim хийнэ — өмнөх эзэмшигчийн өгөгдлийг харахгүй. Хулгайч төхөөрөмжийг
эзэмшигчтэй байхад нь claim хийж чадахгүй. `REVOKE`-ийг MQTT `admin` topic-оор төхөөрөмж рүү илгээх нь command
service-ийн ажил (P4). Бүртгэлээ устгахад бүх төхөөрөмж ингэж чөлөөлөгдөнө.

## 4. EMQX: mTLS ба ACL (санал)

Жишээ тохиргоо (байршуулаагүй, бодит брокер дээр шалгаагүй): `deploy/emqx/emqx.example.hocon`,
`deploy/emqx/acl.example.conf`.

- Хоёр TLS listener, өөр юу ч үгүй (tcp/ws хаалттай):
  - **8883 (нийтийн):** төхөөрөмж. Зөвхөн **төхөөрөмжийн CA**-ийн клиент сертификат; `verify_peer`,
    `fail_if_no_peer_cert`, CRL шалгалт. `peer_cert_as_username = cn`, `peer_cert_as_clientid = cn` тул
    `clientid = username = CN = device_id` — төхөөрөмж өөр ID-аар холбогдож чадахгүй. Wildcard ба shared
    subscription хаалттай, `max_packet_size` 4 KB.
  - **8884 (зөвхөн дотоод сүлжээ):** backend bridge. Тусдаа **service CA**-ийн сертификат (CN =
    `obda-backend-bridge` → username); client id нь backend-ийн өөрийнх (`MQTT_CLIENT_ID`), тиймээс хэд хэдэн
    instance зэрэг холбогдоно.
- Нэвтрэлт = TLS handshake дахь клиент сертификат. Нууц үг ашиглахгүй.
- ACL (эхний таарсан дүрэм, таараагүй бол татгалзаж салгана): bridge зөвхөн дотоод сүлжээний хаягаас
  `$share/obda/v1/dev/+/{telemetry,event,ack,result,state}`-д subscribe, `v1/dev/+/{cmd,admin}`-д publish хийнэ;
  энэ нэрээр өөр юу ч үгүй, дотоод сүлжээнээс өөр юу ч үгүй. Төхөөрөмж зөвхөн `v1/dev/${clientid}/...` дээр
  (publish: ack/result/state/telemetry/event; subscribe: cmd/admin).
- Retired/suspended төхөөрөмж: сертификат revoke (CRL) + backend ingest `inactive` гэж татгалзана; идэвхтэй
  session-ийг EMQX REST API-аар салгах нь дараагийн алхам.
- Хоёр ба түүнээс олон backend instance: shared subscription (`$share/obda/...`) мессежийг хуваана.

### 4.1. Backend MQTT bridge (`apps/backend/src/telemetry/mqtt-bridge.ts`)

- `MqttTransport` порт; адаптер `MqttJsTransport` (MQTT.js, MQTT 5, `rejectUnauthorized` үргэлж асаалттай,
  backend-ийн клиент сертификат + түлхүүр + брокерын CA). Анхдагч `MQTT_BRIDGE=none` — брокер руу огт холбогдохгүй.
- Subscribe: `$share/obda/v1/dev/+/telemetry` (QoS 0), `$share/obda/v1/dev/+/event` (QoS 1).
- **Итгэлцэл:** `device_id`-г зөвхөн topic-оос авна (EMQX ACL нь CN-тэй уясан). Bridge нь хоёрдогч хамгаалалт:
  `^v1/dev/[A-Za-z0-9_-]{1,64}/(telemetry|event)$`-д таарахгүй topic-ийг хаяна; `TelemetryIngest` нь бүртгэлгүй
  (`unknown_device`), идэвхгүй (`inactive`), эзэмшигчгүй (`unclaimed`) ID-г юу ч хадгалахаас өмнө татгалзана.
  Payload-д ID-ийн түлхүүр байвал strict schema татгалзана.
- Нэг зэрэг боловсруулах мессеж ≤ `MQTT_MAX_IN_FLIGHT` (64); илүүг хаяж `overloaded` гэж тоолно (queue-гүй).
- Үр дүнг шалтгаанаар тоолж 5 минут тутам нэг мөр логлоно (ID, payload хэзээ ч үгүй); store-ийн алдааг
  минутад нэгээс илүүгүй, зөвхөн алдааны нэрээр.
- Production: `MQTT_BRIDGE=mqtt` бол `mqtts://` + `MQTT_CA_FILE` + `MQTT_CERT_FILE` + `MQTT_KEY_FILE` заавал,
  үгүй бол эхлэхээс татгалзана. Dev: `mqtt://` зөвхөн loopback брокерт.

## 5. Payload (төхөөрөмж → сервер, JSON v1)

Command protocol-ийн адил snake_case; зөвхөн бүхэл тоо (firmware float хэвлэхгүй); үл мэдэгдэх түлхүүр → татгалзана.

`v1/dev/{device_id}/telemetry` (QoS 0):

| Түлхүүр | Төрөл | Заавал | Тайлбар |
|---|---|---|---|
| `v` | `1` | ✓ | |
| `ts` | u32 | ✓ | Unix секунд (төхөөрөмжийн цаг) |
| `pwr` | `DRIVING`·`STANDBY`·`SLEEP`·`LOW_BATT`·`CUTOFF` | ✓ | PLAN §5.2 |
| `vbat_mv` | 0…40000 | ✓ | Батарейн хүчдэл, мВ |
| `ign` | bool | ✓ | Гал асаалт |
| `lat_e7`, `lon_e7` | int, 1e-7 градус | — | Хоёулаа эсвэл аль нь ч биш (`obda_gnss_fix_t`) |
| `spd_kmh` | 0…400 | — | GNSS хурд |
| `dtc` | `["P0301", …]` ≤ 64 | — | Энэ удаа уншсан хадгалагдсан DTC; байхгүй = уншаагүй |
| `motion` | bool | — | IMU (LIS2DH12) хөдөлгөөний сэрэлт |
| `coolant_c` | −40…215 | — | Хөргөлтийн шингэний температур (PID 05) |

`v1/dev/{device_id}/event` (QoS 1): `{ "v": 1, "ts": …, "type": "last_gasp", "vbat_mv"?: … }` — батарей
салгах үед супер конденсаторын тэжээлээр илгээх сүүлчийн мессеж.

Серверийн шалгалт: `ts` нь серверийн цагаас 5 минутаас илүү урагш биш, 7 хоногоос илүү хуучин биш, мөн одоогийн
эзэмшигч claim хийхээс өмнөх биш (өмнөх эзэмшигчийн buffer). Эзэмшигчгүй төхөөрөмжийн өгөгдлийг хадгалахгүй.
Татгалзсан мессеж бүрийг логлохгүй — шалтгааныг (`IngestRejection`) bridge тоолно.

Хадгалалт: `TelemetryStore` порт. Анхдагч in-memory (`DEVICE_STORE=memory`); `DEVICE_STORE=postgres` +
`DATABASE_URL` үед PostgreSQL/TimescaleDB адаптер (`apps/backend/src/adapters/postgres/`). Migration:
`apps/backend/sql/001_telemetry_timescale.sql` (hypertable `device_telemetry`, 1 өдрийн chunk; DB-ийн retention
policy-гүй — `TELEMETRY_RETENTION_DAYS`-ийн дагуу retention job устгана), `002_devices.sql` (төхөөрөмжийн бүртгэл).
Бүх query параметртэй; telemetry/alert query бүр `(device_id, binding_id)`-аар шүүнэ.

## 6. Сэрэмжлүүлэг (alerts)

Цэвэр функцүүд (`apps/backend/src/alerts/rules.ts`). **Бүх босго heuristic** — OWNER-ACTIONS "P3-06".

| Төрөл | Нөхцөл | Ноцтой байдал |
|---|---|---|
| `battery_low` | Гал унтраалттай, V < 12.2 V; 12.4 V-д буцна (hysteresis 0.2 V) | warning |
| `battery_cutoff` | Гал унтраалттай, V < 11.8 V; 12.0 V-д буцна | critical |
| `battery_disconnected` | `last_gasp` event | critical |
| `motion_while_parked` | Гал унтраалттай, IMU `motion` эсвэл GNSS хурд > 5 км/ц; 15 минутад нэгээс илүүгүй | critical |
| `new_dtc` | Өмнөх уншилтад байгаагүй код | warning |
| `overheat` | Хөргөлтийн шингэн ≥ 110 °C; 105 °C-аас доош буухад дуусна | critical |
| `device_offline` | DRIVING/STANDBY үед 15 мин, SLEEP үед 26 цаг мессежгүй (LOW_BATT/CUTOFF үед хүлээгдэх чимээгүй тул үгүй) | warning |

- Гал асаалттай үед (асаах үеийн хүчдэлийн уналт) батарейн түвшин зөвхөн сайжирна.
- Хуучин (buffer-ээс ирсэн) дээжийг хадгална, гэхдээ дүрмээр шалгахгүй.
- Сэрэмжлүүлэгт байршил оруулахгүй. `AlertNotifier` порт; анхдагч `log` нь зөвхөн alert id, төрөл, ноцтой
  байдлыг логлоно. Push (FCM/APNs) ба SMS — эзэмшигчийн шийдвэр.
- `device_offline` шалгалт (`AlertService.sweepOffline`, 5 мин тутам) болон retention
  (`TelemetryService.purgeExpired`, өдөрт нэг, эхлэхэд 1 минутын дараа) нь `Scheduler` портоор явна: анхдагч
  `SCHEDULER=interval` (процесс дотор, давхцахгүй); тестэд `none`. Олон instance үед нэгээс бусдад нь
  `SCHEDULER=none` (эсвэл дараа нь BullMQ).

## 7. Нээлттэй асуудал

1. CA сонголт ба оператор/үйлдвэрийн API-ийн нэвтрэлт.
2. SLEEP үеийн heartbeat интервал (P3-03) — `offlineSleepMs`-ийг үүнтэй тааруулна.
3. Телеметрийн бүрэн экспорт (`GET /v1/me/export`-д одоогоор зөвхөн төхөөрөмжийн жагсаалт орно).
4. Төхөөрөмжийн SIM (ICCID, дугаар) — SMS нөөц сувагт хэрэгтэй; хадгалах бол hash + маск, логд хэзээ ч үгүй.
5. Retired/suspended төхөөрөмжийн идэвхтэй MQTT session-ийг EMQX REST API-аар салгах (API-ийн нэвтрэлт).
6. Хэрэглэгчийн хүснэгтүүд (`DATA_STORE`) PostgreSQL-д шилжихэд `devices.user_id`-д foreign key нэмэх.

## 8. Санал: BLE provisioning (P3-07)

> **Статус: САНАЛ, хэрэгжүүлээгүй.** T2 hardware (P3-01/P3-08) бэлэн болоогүй тул апп-д зөвхөн placeholder дэлгэц
> (`apps/mobile/src/app/devices/provision.tsx`) бий, BLE код бичээгүй. Батлахаас өмнө `SECURITY-REVIEW`.
> Cloud claim (§3) нь BLE-гүйгээр бүрэн ажиллана — BLE нь суурилуулах үеийн туслах суваг.

**Зорилго**

1. Суурилуулах үед ойроос шалгах (cloud-гүйгээр): модемын бүртгэл (`+CREG`/`+CEREG`), RAT (LTE/GSM), дохио
   (`+CSQ`), оператор, GNSS fix байгаа эсэх, хүчдэл, тэжээлийн төлөв, firmware хувилбар.
2. SIM-ийн APN тохиргоо (M2M SIM-ийн APN операторын анхдагчаас өөр байж болно).
3. MQTT холболтыг турших ("cloud-д холбогдсон уу?").

Хамрахгүй: алсын команд (T3), `K_user`/kid бүртгэл (P4, тусдаа spec), OTA, CAN/OBD хүсэлт.

**Тээвэр ба аюулгүй байдал**

- ESP-IDF-ийн `protocomm` (BLE transport, `network_provisioning`-ийн суурь) **Security 2** (SRP6a + AES-GCM) — ESP-IDF-д
  бэлэн; өөрсдөө криптограф зохиохгүй (CLAUDE.md дүрэм 5). Апп талд SRP6a-г TS-ээр бичихгүй (`@noble/*`-д байхгүй) —
  Espressif-ийн native provisioning санг (Android/iOS) Expo module-оор ороох эсвэл гуравдагч RN wrapper ашиглана
  (эзэмшигчийн шийдвэр, OWNER-ACTIONS §5 "P3-07").
- PoP (SRP нууц үг) = шошгон дээрх claim code (60 бит). Үйлдвэрт зөвхөн SRP salt + verifier-ийг төхөөрөмжид бичнэ
  (кодыг өөрийг нь төхөөрөмжид хадгалахгүй). Серверийн keyed hash (§2)-аас тусдаа.
- Provisioning цонх: байнга advertise хийхгүй (батарей, tracking). Зөвхөн (a) эзэмшигчгүй үед асаалтаас хойш 15 минут,
  эсвэл (b) машин дотор физик үйлдлээр (товч эсвэл гал асаалтын дараалал — PCB rev A-тай хамт тодорхойлно) 10 минут.
  Advertising нэр `OBDA-` + санамсаргүй 4 тэмдэгт; `device_id`-г advertising-д оруулахгүй; resolvable private address.
- PoP-ийн буруу оролдлого 5 удаа → provisioning 1 цаг хаагдана (§3-ын claim түгжээтэй ижил).
- Нэг зэрэг нэг холболт; 5 минут идэвхгүй бол салгана.

**Endpoint-ууд** (protocomm custom endpoint, protobuf; firmware бүх талбарыг хязгаартай шалгана)

| Endpoint | Чиглэл | Агуулга |
|---|---|---|
| `obda-info` | унших | `device_id`, hw rev, fw хувилбар, тэжээлийн төлөв, `vbat_mv`, модем (бүртгэл, RAT, CSQ, оператор), GNSS (fix байгаа эсэх, хиймэл дагуулын тоо) — **координат биш** |
| `obda-apn` | бичих | APN (≤ 63 тэмдэгт, `[A-Za-z0-9.-]`), сонголтоор user/password; хадгалаад модем дахин холбогдоно |
| `obda-test` | команд | MQTT холболт турших; үр дүн: `ok` / алдааны код |

BLE-ээр түүхий AT команд, CAN фрейм, UDS хүсэлт, whitelist команд хүлээн авахгүй (CLAUDE.md дүрэм 2-той ижил зарчим).
ICCID, утасны дугаарыг `obda-info`-д оруулахгүй (дүрэм 6).

**Апп-ын урсгал (санал)**: cloud claim (§3) → "Bluetooth-ээр шалгах" → скан (`OBDA-`) → PoP = шошгоны код →
`obda-info` харуулах → шаардлагатай бол APN → `obda-test` → төхөөрөмжийн хуудас. Android 12+ `BLUETOOTH_SCAN`
(`neverForLocation`) + `BLUETOOTH_CONNECT` (P1-12-тэй ижил); iOS-д зөвхөн foreground.

**Нээлттэй асуулт**

1. Claim code-ийг BLE PoP-д давхар ашиглах уу, эсвэл шошгон дээр 2 дахь код хэвлэх үү? Давхар бол өмнөх эзэмшигч
   (шошгыг харсан хүн) эзэмшил шилжсэний дараа ч PoP-ийг мэднэ — тиймээс эзэмшигчтэй үед цонх зөвхөн (b) физик
   үйлдлээр нээгдэх ёстой, эсвэл claim бүрт серверээс MQTT-ээр шинэ PoP verifier илгээх.
2. Физик үйлдэл: товч (PCB-д нэмэх) эсвэл гал асаалтын дараалал.
3. Эзэмшигчтэй үед APN-ийг BLE-ээр өөрчлөхийг зөвшөөрөх эсэх (буруу APN = төхөөрөмж cloud-аас тасрах; SMS нөөц суваг үлдэнэ).

## 9. Санал: серверээр шалгах step-up ба SMS түлхүүр (K_user) олгох (P4-05, SECURITY-REVIEW)

Хэрэгжүүлсэн (PR #32), анхдагчаар унтраалттай. Хүний хяналт, батлалт хүлээнэ.

**Step-up түлхүүр.** Апп OTP-ээр нэвтрэх бүрт CSPRNG-ээс шинэ P-256 түлхүүрийн хос үүсгэж нийтийн түлхүүрийг
`POST /v1/auth/otp/verify`-д `stepUpPublicKey` (65 байт uncompressed, base64url) болгон илгээнэ. Сервер үүнийг зөвхөн
тэр OTP-тэй хамт, тухайн session-д бүртгэнэ (хулгайлсан token-оор түлхүүр бүртгүүлэх боломжгүй). Нууц түлхүүр утасны
secure store-д л хадгалагдана: биометртэй утсанд `requireAuthentication` (уншихад систем биометр асууна), зөвхөн
PIN-тэй утсанд `WHEN_PASSCODE_SET_THIS_DEVICE_ONLY` (`SECURITY.md §3 нэмэлт 3`). Вэб нэвтрэлт `client: "web"`
илгээж вэб session болно.

**Challenge.** `POST /v1/auth/step-up/challenge { purpose }` → `{ challengeId, nonce, expiresAt }` (≤ 60 сек, нэг удаагийн,
session + purpose-д холбогдсон). `purpose` = `cmd:<device_id>:<COMMAND>`, `smskey:<device_id>`, `smskey-revoke:<device_id>`, хуваалцах
(`share:<device>:invite|workshop|engine:<member>|org:<org>`, `org:<org>:invite`) эсвэл бүртгэлийн үйлдэл
(`account:delete|export|logout_all`, `device:unbind:<device>`) — `@obda/protocol` `isStepUpPurpose`. Апп биометр/PIN-ээр
баталсны дараа `OBDA-STEPUP-v1|<challengeId>|<nonce>|<sessionId>|<purpose>`-ийг ECDSA P-256/SHA-256 (RFC 6979, low-S,
`r||s` 64 байт)-аар гарын үсэг зурж `X-Obda-Step-Up: <challengeId>.<base64url sig>` толгойгоор илгээнэ. Сервер
challenge-ийг атомараар авч устгана (буруу гарын үсэгтэй ч дахин ашиглагдахгүй), session, хэрэглэгч, purpose, хугацааг
шалгана. Алдаа бүр ижил `403 step_up_invalid`; толгой байхгүй бол `403 step_up_required`; түлхүүргүй session
`409 step_up_not_enrolled` (дахин нэвтрэх).

**Командууд.** `STEP_UP_REQUIRED=1` (2026-12-оос анхдагч; production, `PILOT_MODE` `0`-ийг татгалзана) үед UNLOCK,
ENGINE_START, ENGINE_STOP-д `cmd:<device>:<COMMAND>` баталгаа заавал. Вэб session-оос эдгээр команд ба SMS түлхүүрийг
`403 web_client_not_allowed`-ээр үргэлж татгалзана.

**SMS түлхүүр.** `GET /v1/devices/:id/sms-key` → `{ enabled, kid, epoch }` (түлхүүргүй). `POST /v1/devices/:id/sms-key`
(`smskey:<device>` step-up заавал) → `{ deviceId, kid, epoch, key, ctrFloor, issuedAt }`; `key` = K_user =
HKDF(K_dev, user_id, epoch) (command-protocol §2), `kid` нь MQTT командын kid-тэй ижил (нэг kid хүснэгтийн мөр).
Зөвхөн одоогийн эзэмшигч, идэвхтэй төхөөрөмж, цагт 5 удаа. Сервер түлхүүрийг хадгалахгүй, логлохгүй. `ctrFloor` =
серверийн unix секунд: апп тэр kid-ийн counter-ийг үүнээс доош эхлүүлэхгүй, тиймээс дахин суулгасан/шинэ утас
төхөөрөмжийн өмнө харсан counter-ийг давтахгүй. Эзэмшигч солигдох эсвэл салгахад epoch +1 → шинэ kid ба түлхүүр; апп
`status`-ийн kid өөрчлөгдвөл хуучин түлхүүрээ устгана. "Энэ утас алдагдсан": `POST /v1/devices/:id/sms-key/lost` → `{ deviceId, revokedKid, kid, epoch, gen }` —
хэрэглэгчийн түлхүүрийн үе `gen` +1 (command-protocol §2), хуучин kid kid хүснэгтээр машин дээр хүчингүй болно; гарт
байгаа утас шинэ kid-ийн түлхүүрийг дахин авна. Grant болон status-д `gen` нэмэгдсэн; K_user = HKDF(K_dev, user_id,
epoch[, gen]). K_dev-ийн vault: `SMS_KEY_VAULT=none` (анхдагч, `503
sms_keys_not_configured`) эсвэл `local-dev` (JSON файл, production-д татгалзана); бодит KMS — OWNER-ACTIONS §5.

**Нээлттэй асуулт.** (1) Production-д K_dev-ийн KMS (HSM-д HKDF хийх эсэх). (2) Төхөөрөмжийн kid хүснэгтийг шинэ kid-ээр
шинэчлэх `admin` мессеж (command-protocol, өөр ажил). (3) ~~`STEP_UP_REQUIRED`-ийг хэзээ асаах~~ —
2026-12-оос анхдагчаар асаалттай (түлхүүргүй хуучин нэвтрэлт дахин нэвтэрнэ).
